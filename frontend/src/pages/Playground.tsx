import { useEffect, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import {
  Button,
  FileInput,
  Group,
  NumberInput,
  SegmentedControl,
  Select,
  Textarea,
  TextInput,
} from '@mantine/core'
import { notifications } from '@mantine/notifications'
import { IconAlertTriangle, IconCopy, IconKey, IconPlayerPlay, IconStack2 } from '@tabler/icons-react'
import { useNavigate } from 'react-router-dom'
import { createApiKey, getSettings, listProxies } from '../api'
import { useAppContext } from '../ThemeContext'
import { t } from '../i18n'
import { getCapabilityLabel } from '../presets'
import { PageHeader } from '../components/ui/PageHeader'
import { EmptyState, PageSkeleton } from '../components/ui/States'
import { StatusPill } from '../components/ui/StatusPill'
import { formatDuration, formatNumber, httpTone } from '../lib/format'
import type { ProxyRow } from '../types/stats'
import { Field } from '../components/Field'

type Protocol = 'openai' | 'anthropic'

/** `/v1/models` 对外报的一条虚拟模型：能力徽标与思考等级都从这里来 */
interface PublicModelInfo {
  id: string
  capabilities?: string[]
  supported_parameters?: string[]
  reasoning?: { budget_tokens?: boolean; efforts?: string[]; default?: string }
}

/** 与后端 `ReasoningEffort::budget_tokens` 同一张表：Anthropic 协议只认预算，不认档位名 */
const EFFORT_BUDGET: Record<string, number> = {
  minimal: 1024,
  low: 2048,
  medium: 8192,
  high: 16384,
  xhigh: 32768,
}
const EFFORT_OFF = ['none', 'disabled']
const MAX_IMAGE_BYTES = 5 * 1024 * 1024

interface PlaygroundResult {
  ok: boolean
  status: number
  latency: number
  content?: string
  error?: string
  usage?: { input?: number; output?: number }
  model: string
  protocol: Protocol
}

export default function Playground() {
  const navigate = useNavigate()
  const { locale } = useAppContext()
  const [model, setModel] = useState('')
  const [protocol, setProtocol] = useState<Protocol>('openai')
  const [systemPrompt, setSystemPrompt] = useState(() => t(locale, 'sampleSystemPrompt'))
  const [message, setMessage] = useState(() => t(locale, 'sampleMessage'))
  const [maxTokens, setMaxTokens] = useState(256)
  const [temperature, setTemperature] = useState(0.7)
  // '' = 什么都不传，交给网关的默认等级（虚拟模型没配默认就是上游自己的行为）
  const [effort, setEffort] = useState('')
  const [imageFile, setImageFile] = useState<File | null>(null)
  const [imageDataUrl, setImageDataUrl] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [result, setResult] = useState<PlaygroundResult | null>(null)
  // 网关 Key 的明文只能取一次（创建/轮换那次响应），所以这里由用户粘贴或现场新建，
  // 只存在组件 state 里：不写 localStorage、不进 query cache，刷新即消失。
  const [apiKey, setApiKey] = useState('')
  const [keyBusy, setKeyBusy] = useState(false)

  const proxiesQuery = useQuery({
    queryKey: ['playground-proxies'],
    queryFn: async (): Promise<ProxyRow[]> => listProxies() as Promise<ProxyRow[]>,
  })

  // 公开端点（不需要 Key）：能力徽标与思考等级必须以网关对外报的口径为准，
  // 否则试验台显示的会和真实客户端看到的不一样。
  const modelsQuery = useQuery({
    queryKey: ['playground-public-models'],
    queryFn: async (): Promise<PublicModelInfo[]> => {
      const response = await fetch('/v1/models')
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const data = await response.json().catch(() => null)
      return Array.isArray(data?.data) ? data.data : []
    },
  })

  const settingsQuery = useQuery({
    queryKey: ['settings'],
    queryFn: () => getSettings(),
    staleTime: 60_000,
  })

  const adminPort = settingsQuery.data?.admin_port ?? 1994
  const proxies = proxiesQuery.data ?? []
  const proxy = proxies.find(item => item.name === model) || proxies[0]
  const publicModels = modelsQuery.data ?? []
  const modelInfo = publicModels.find(item => item.id === proxy?.name)
  const capabilities = modelInfo?.capabilities ?? []
  const efforts = modelInfo?.reasoning?.efforts ?? []
  const defaultEffort = modelInfo?.reasoning?.default
  const supportsVision = capabilities.some(cap => cap.toLowerCase() === 'vision')
  const effortsKey = efforts.join('|')
  const imageTooLarge = Boolean(imageFile && imageFile.size > MAX_IMAGE_BYTES)

  useEffect(() => {
    if (!model && proxies[0]) setModel(proxies[0].name)
  }, [model, proxies])

  // 换模型后原来选中的档位可能不在新模型的暴露列表里：清掉，别把上一个模型的档位发出去
  useEffect(() => {
    if (effort && !effortsKey.split('|').includes(effort)) setEffort('')
  }, [effort, effortsKey])

  useEffect(() => {
    if (!supportsVision && imageFile) setImageFile(null)
  }, [supportsVision, imageFile])

  useEffect(() => {
    if (!imageFile || imageFile.size > MAX_IMAGE_BYTES) {
      setImageDataUrl(null)
      return
    }
    const reader = new FileReader()
    reader.onload = () => setImageDataUrl(typeof reader.result === 'string' ? reader.result : null)
    reader.readAsDataURL(imageFile)
  }, [imageFile])

  // 现场新建一条只给本页用的 Key：返回里的 secret 是这条凭据唯一一次露面。
  const createAndFill = async () => {
    setKeyBusy(true)
    try {
      const stamp = new Date().toTimeString().slice(0, 5).replace(':', '')
      const created = await createApiKey({ name: `playground-${stamp}`, proxy_id: proxy?.id ?? null })
      setApiKey(created.secret || '')
      notifications.show({ message: t(locale, 'playgroundKeyFilled'), color: 'green' })
    } catch {
      notifications.show({ title: t(locale, 'createFailed'), message: '', color: 'red' })
    } finally {
      setKeyBusy(false)
    }
  }

  // Anthropic 侧没有「档位名」这个概念，只能换算成预算；max_tokens 给不够时网关会把预算
  // 夹到 1024 以下并放弃思考——那等于「选了等级却没生效」，所以上限要跟着预算走。
  const anthropicBudget = EFFORT_BUDGET[effort] ?? null
  const anthropicMaxTokens = anthropicBudget ? Math.max(maxTokens, anthropicBudget + 1024) : maxTokens

  const send = async () => {
    if (!proxy || !apiKey.trim() || !message.trim()) return
    setLoading(true)
    setResult(null)
    const started = performance.now()
    const isAnthropic = protocol === 'anthropic'
    try {
      const text = message.trim()
      const image = imageDataUrl ? /^data:([^;]+);base64,(.*)$/.exec(imageDataUrl) : null
      let body: Record<string, unknown>
      if (isAnthropic) {
        const content = image
          ? [
            { type: 'text', text },
            { type: 'image', source: { type: 'base64', media_type: image[1], data: image[2] } },
          ]
          : text
        body = {
          model: proxy.name,
          max_tokens: anthropicMaxTokens,
          system: systemPrompt.trim() || undefined,
          messages: [{ role: 'user', content }],
        }
        if (effort) {
          if (EFFORT_OFF.includes(effort)) {
            body.thinking = { type: 'disabled' }
          } else if (anthropicBudget) {
            body.thinking = { type: 'enabled', budget_tokens: anthropicBudget }
          }
          // 自定义档位名（如 max）在 Anthropic 协议里没有对应字段：不发，界面已提示
        }
      } else {
        const userContent = image
          ? [{ type: 'text', text }, { type: 'image_url', image_url: { url: imageDataUrl } }]
          : text
        const messages = systemPrompt.trim()
          ? [{ role: 'system', content: systemPrompt.trim() }, { role: 'user', content: userContent }]
          : [{ role: 'user', content: userContent }]
        body = {
          model: proxy.name,
          max_tokens: maxTokens,
          temperature,
          messages,
          stream: false,
        }
        if (effort) body.reasoning_effort = effort
      }
      const headers: Record<string, string> = { 'Content-Type': 'application/json' }
      const secret = apiKey.trim()
      if (isAnthropic) {
        headers['x-api-key'] = secret
        headers['anthropic-version'] = '2023-06-01'
      } else {
        headers.Authorization = `Bearer ${secret}`
      }
      const response = await fetch(isAnthropic ? '/v1/messages' : '/v1/chat/completions', {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      })
      const latency = performance.now() - started
      const data = await response.json().catch(() => null)
      if (!response.ok) {
        setResult({
          ok: false,
          status: response.status,
          latency,
          error: data?.error?.message || data?.error?.type || `HTTP ${response.status}`,
          model: proxy.name,
          protocol,
        })
        return
      }
      const content = isAnthropic
        ? (data?.content || []).map((part: { text?: string }) => part.text).filter(Boolean).join('\n')
        : data?.choices?.[0]?.message?.content
      const usage = isAnthropic
        ? { input: data?.usage?.input_tokens, output: data?.usage?.output_tokens }
        : { input: data?.usage?.prompt_tokens, output: data?.usage?.completion_tokens }
      setResult({
        ok: true,
        status: response.status,
        latency,
        content: content || t(locale, 'emptyResponse'),
        usage,
        model: proxy.name,
        protocol,
      })
    } catch (error) {
      setResult({
        ok: false,
        status: 0,
        latency: performance.now() - started,
        error: error instanceof Error ? error.message : t(locale, 'requestFailed'),
        model: proxy.name,
        protocol,
      })
    } finally {
      setLoading(false)
    }
  }

  if (proxiesQuery.isPending) return <PageSkeleton rows={4} />

  const canSend = Boolean(proxy && apiKey.trim() && message.trim()) && !loading
  const curlEffort = !effort
    ? ''
    : protocol === 'anthropic'
      ? EFFORT_OFF.includes(effort)
        ? ',"thinking":{"type":"disabled"}'
        : anthropicBudget
          ? `,"thinking":{"type":"enabled","budget_tokens":${anthropicBudget}}`
          : ''
      : `,"reasoning_effort":"${effort}"`
  const curl = proxy
    ? protocol === 'anthropic'
      ? `curl http://localhost:${adminPort}/v1/messages \\
  -H "Content-Type: application/json" \\
  -H "anthropic-version: 2023-06-01" \\
  -H "x-api-key: <your-api-key>" \\
  --data '{"model":"${proxy.name}","max_tokens":${anthropicMaxTokens},"messages":[{"role":"user","content":"${message.replace(/'/g, "\\'")}"}]${curlEffort}}'`
      : `curl http://localhost:${adminPort}/v1/chat/completions \\
  -H "Content-Type: application/json" \\
  -H "Authorization: Bearer <your-api-key>" \\
  --data '{"model":"${proxy.name}","messages":[{"role":"user","content":"${message.replace(/'/g, "\\'")}"}],"max_tokens":${maxTokens}${curlEffort}}'`
    : ''

  return (
    <div className="console-page">
      <PageHeader
        kicker={<>{t(locale, 'kickerTools')} <span className="console-kicker-sep" /> {t(locale, 'kickerPlayground')}</>}
        title={t(locale, 'playground')}
        subtitle={t(locale, 'playgroundDesc')}
        actions={
          <>
            <Button size="xs" variant="default" leftSection={<IconStack2 size={14} />} onClick={() => navigate('/models')}>
              {t(locale, 'openModel')}
            </Button>
            <Button
              size="xs"
              variant="default"
              leftSection={<IconCopy size={14} />}
              disabled={!proxy}
              onClick={() => {
                void navigator.clipboard.writeText(curl)
              }}
            >
              {t(locale, 'copyCurl')}
            </Button>
          </>
        }
      />

      {!proxy ? (
        <section className="console-panel">
          <EmptyState
            title={t(locale, 'noProxyYet')}
            description={t(locale, 'noProxyYetDesc')}
            action={<Button size="xs" onClick={() => navigate('/models')}>{t(locale, 'openVirtualModels')}</Button>}
          />
        </section>
      ) : (
        <>
          <div className="console-note warn">
            <IconAlertTriangle size={13} style={{ marginRight: 6, verticalAlign: -2 }} />
            {t(locale, 'playgroundKeyNote')}
          </div>
          {!apiKey.trim() && (
            <div className="console-note">
              <IconKey size={13} style={{ marginRight: 6, verticalAlign: -2 }} />
              <span>{t(locale, 'noKeyYet')} · {t(locale, 'noKeyYetDesc')}</span>
            </div>
          )}

          <div className="console-playground">
            <section className="console-panel">
              <div className="console-panel-head"><div className="console-panel-title">{t(locale, 'requests')}</div><span className="console-panel-sub">{protocol.toUpperCase()}</span></div>
              <div className="console-panel-body">
                <Field label={t(locale, 'proxy')}>
                  <Select
                    size="xs"
                    data={proxies.map(item => ({ value: item.name, label: item.name }))}
                    value={proxy.name}
                    onChange={value => setModel(value || proxy.name)}
                    allowDeselect={false}
                  />
                </Field>
                <div className="console-field">
                  <span className="console-meta-label">{t(locale, 'capabilities')}</span>
                  <span className="console-cap-list" style={{ justifyContent: 'flex-start' }}>
                    {capabilities.length
                      ? capabilities.map(cap => <span className="console-cap" key={cap}>{getCapabilityLabel(cap, locale)}</span>)
                      : '—'}
                  </span>
                </div>
                {efforts.length > 0 && (
                  <Field label={t(locale, 'playgroundEffortLabel')}>
                    <Select
                      size="xs"
                      data={[
                        { value: '', label: t(locale, 'playgroundEffortUnset') },
                        ...efforts.map(item => ({
                          value: item,
                          label: item === defaultEffort
                            ? `${item}${t(locale, 'playgroundEffortDefaultTag')}`
                            : item,
                        })),
                      ]}
                      value={effort}
                      onChange={value => setEffort(value || '')}
                      allowDeselect={false}
                    />
                  </Field>
                )}
                {efforts.length > 0 && (
                  <div className="console-note">{t(locale, 'playgroundEffortHint')}</div>
                )}
                {efforts.length > 0 && protocol === 'anthropic' && effort && !EFFORT_OFF.includes(effort) && !anthropicBudget && (
                  <div className="console-note warn">{t(locale, 'playgroundEffortAnthropicCustom', effort)}</div>
                )}
                {supportsVision && (
                  <Field label={t(locale, 'playgroundImageLabel')}>
                    <FileInput
                      size="xs"
                      accept="image/*"
                      clearable
                      value={imageFile}
                      onChange={setImageFile}
                      placeholder={t(locale, 'playgroundImagePlaceholder')}
                    />
                  </Field>
                )}
                {imageTooLarge && (
                  <div className="console-note warn">{t(locale, 'playgroundImageTooLarge')}</div>
                )}
                {imageDataUrl && (
                  <div className="console-field">
                    <span className="console-meta-label">{t(locale, 'playgroundImagePreview')}</span>
                    <img src={imageDataUrl} alt={imageFile?.name || ''} style={{ maxWidth: 160, maxHeight: 160, borderRadius: 4 }} />
                  </div>
                )}
                <div className="console-field">
                  <label>{t(locale, 'playgroundKeyLabel')}</label>
                  <Group gap={6} wrap="nowrap">
                    <TextInput
                      size="xs"
                      style={{ flexGrow: 1 }}
                      autoComplete="off"
                      placeholder={t(locale, 'playgroundKeyPlaceholder')}
                      value={apiKey}
                      onChange={event => setApiKey(event.currentTarget.value)}
                    />
                    <Button
                      size="xs"
                      variant="default"
                      style={{ flexShrink: 0 }}
                      leftSection={<IconKey size={13} />}
                      loading={keyBusy}
                      onClick={() => void createAndFill()}
                    >
                      {t(locale, 'playgroundKeyGenerate')}
                    </Button>
                  </Group>
                </div>
                <div className="console-field">
                  <label>{t(locale, 'protocolLabel')}</label>
                  <SegmentedControl
                    size="xs"
                    value={protocol}
                    onChange={value => setProtocol(value as Protocol)}
                    data={[
                      { value: 'openai', label: 'OpenAI' },
                      { value: 'anthropic', label: 'Anthropic' },
                    ]}
                  />
                </div>
                <Field label={t(locale, 'systemPrompt')}>
                  <Textarea
                    size="xs"
                    autosize
                    minRows={2}
                    maxRows={5}
                    value={systemPrompt}
                    onChange={event => setSystemPrompt(event.currentTarget.value)}
                  />
                </Field>
                <Field label={t(locale, 'messageLabel')}>
                  <Textarea
                    size="xs"
                    autosize
                    minRows={3}
                    maxRows={7}
                    value={message}
                    onChange={event => setMessage(event.currentTarget.value)}
                  />
                </Field>
                <div className="console-field-row">
                  <Field label={t(locale, 'maxTokensLabel')}>
                    <NumberInput size="xs" min={1} max={8192} value={maxTokens} onChange={value => setMaxTokens(Number(value) || 256)} />
                  </Field>
                  <Field label={t(locale, 'temperatureLabel')}>
                    <NumberInput size="xs" min={0} max={2} step={0.1} value={temperature} onChange={value => setTemperature(Number(value) || 0)} disabled={protocol === 'anthropic'} />
                  </Field>
                </div>
                <div className="console-route-actions">
                  <Button
                    size="sm"
                    leftSection={<IconPlayerPlay size={14} />}
                    loading={loading}
                    disabled={!canSend}
                    onClick={() => void send()}
                  >
                    {t(locale, 'sendTestRequest')}
                  </Button>
                </div>
              </div>
            </section>

            <section className="console-panel console-playground-response">
              <div className="console-panel-head">
                <div className="console-panel-title">{t(locale, 'responses')}</div>
                {result && <StatusPill tone={httpTone(result.status)}>{result.status || t(locale, 'errShort')}</StatusPill>}
              </div>
              <div className="console-panel-body">
                {loading ? (
                  <div className="console-response-box">{t(locale, 'requesting')}</div>
                ) : result ? (
                  <>
                    <div className={`console-response-box${result.ok ? '' : ' error'}`}>
                      {result.ok ? result.content : result.error}
                    </div>
                    <div className="console-metrics">
                      <div className="console-metric"><div className="k">{t(locale, 'thLatency')}</div><div className="v">{formatDuration(result.latency)}</div></div>
                      <div className="console-metric"><div className="k">{t(locale, 'inputTokens')}</div><div className="v">{formatNumber(result.usage?.input ?? 0)}</div></div>
                      <div className="console-metric"><div className="k">{t(locale, 'outputTokens')}</div><div className="v">{formatNumber(result.usage?.output ?? 0)}</div></div>
                      <div className="console-metric"><div className="k">{t(locale, 'model')}</div><div className="v console-mono">{result.model}</div></div>
                    </div>
                    <div className="console-trace-compact">
                      <div className="row"><span className={`console-dot ${result.ok ? 'ok' : 'err'}`} /><span>{t(locale, 'requestLabel')}</span><span>{result.protocol} · {result.status || t(locale, 'errShort')} · {formatDuration(result.latency)}</span></div>
                      <div className="row"><span className="console-dot idle" /><span>{t(locale, 'traceLabel')}</span><span>{t(locale, 'tracePending')}</span></div>
                    </div>
                  </>
                ) : (
                  <EmptyState title={t(locale, 'noResponseYet')} description={t(locale, 'noResponseYetDesc')} />
                )}
              </div>
            </section>
          </div>
        </>
      )}
    </div>
  )
}
