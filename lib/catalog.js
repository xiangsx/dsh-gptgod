/**
 * GPT-GOD model rows → DeepSeek Harness `llm-pi-ai` provider profiles.
 *
 * Input is `/user/info?lite=1&group=<code>`'s `models` array: one row per model
 * the group serves, each carrying the gateway's probed capability (`cap`).
 * Output is the `providers` entries this plugin owns in the `llm-pi-ai`
 * settings section, keyed by route id.
 *
 * A pi-ai route speaks exactly one wire protocol, so models are split by the
 * format the gateway prefers for them (`cap.preferred_format`).
 */

/** Gateway format → route id suffix, pi-ai protocol, and path under the model base URL. */
export const ROUTES = {
  openai: { suffix: '', api: 'openai-completions', path: '/v1', label: '' },
  claude: { suffix: '-claude', api: 'anthropic-messages', path: '', label: 'Claude' },
  responses: { suffix: '-gpt', api: 'openai-responses', path: '/v1', label: 'GPT' },
  gemini: { suffix: '-gemini', api: 'google-generative-ai', path: '/v1beta', label: 'Gemini' },
}

/**
 * Fallback capacities for models the gateway has no number for. pi-ai's own
 * defaults (1M context, 128k output) would have DeepSeek Harness size requests
 * that most upstreams reject, so these stay deliberately small.
 */
export const FALLBACK_CONTEXT_WINDOW = 128_000
export const FALLBACK_MAX_TOKENS = 16_384

const REASONING_LEVELS = { off: null, low: 'low', medium: 'medium', high: 'high' }
const MAX_TOKENS_FIELDS = new Set(['max_tokens', 'max_completion_tokens'])

/** Model ids are written into the user's profile file: printable, no wildcard, bounded. */
const MODEL_ID = /^[^\s*\u0000-\u001f\u007f]{1,128}$/

/** A probe verdict of `failed` means the upstream rejected the model outright. */
const UNUSABLE_STATUS = new Set(['failed'])

/**
 * Whether one model row is a chat model DeepSeek Harness can drive.
 * Rows with a `kind` (image, video, song, embedding, speech, …) are not chat
 * models; hidden rows are internal helpers the website does not offer either.
 * @param {Record<string, any>} row
 */
export function isChatModel(row) {
  if (typeof row?.model !== 'string' || !MODEL_ID.test(row.model)) return false
  if (row.kind) return false
  if (row.hiddenInSelect) return false
  return !UNUSABLE_STATUS.has(row.cap?.status)
}

/**
 * The gateway format this model is routed through: the preferred one when it
 * probed ok, else any other that did, else Chat Completions — the gateway's
 * translation path. `preferred_format` alone is not enough: on 2026-12-01 the
 * default group's Claude models preferred `claude` while that format probed
 * `failed`, and `/v1/messages` answered 404 where Chat Completions worked.
 */
export function formatOf(row) {
  const cap = row.cap ?? {}
  const byFormat = cap.by_format ?? {}
  const preferred = Object.hasOwn(ROUTES, cap.preferred_format) ? cap.preferred_format : 'openai'
  if (Object.keys(byFormat).length === 0) return preferred
  const order = [preferred, ...Object.keys(ROUTES).filter(format => format !== preferred)]
  return order.find(format => byFormat[format]?.status === 'ok') ?? 'openai'
}

/** Per-format probe facts, falling back to the model's top-level row. */
function facts(row, format) {
  const cap = row.cap ?? {}
  const byFormat = cap.by_format?.[format] ?? {}
  const pick = key => byFormat[key] ?? cap[key]
  return { cap, byFormat, pick }
}

function positive(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : undefined
}

/**
 * One pi-ai model profile.
 * @param {Record<string, any>} row
 * @param {keyof typeof ROUTES} format
 */
export function modelProfile(row, format) {
  const { cap, byFormat, pick } = facts(row, format)
  const contextWindow = positive(cap.context_window) ?? FALLBACK_CONTEXT_WINDOW
  const maxTokens = Math.min(
    positive(byFormat.max_output_tokens) ?? positive(cap.max_output_tokens) ?? FALLBACK_MAX_TOKENS,
    contextWindow,
  )
  const profile = { id: row.model, name: row.model, contextWindow, maxTokens }

  // Tri-state probes: 1 supported, -1 rejected, absent unknown. Images are only
  // declared on evidence — a model that claims images its endpoint refuses fails
  // every request that carries one.
  const vision = pick('vision')
  const imageByUpload = vision === undefined && typeof row.file_accept === 'string' && row.file_accept.includes('image')
  if (vision === 1 || imageByUpload) profile.input = ['text', 'image']

  // Without declared levels the Effort menu is hidden and the model's own default applies.
  const reasons = pick('reasoning') === 1
  const effortAccepted = format === 'openai' ? pick('reasoning_param') === 1 : true
  const adaptive = format === 'claude' && byFormat.reasoning_shape === 'adaptive'
  if (reasons && effortAccepted) {
    // A declared `off` makes pi-ai send `thinking: {type: "disabled"}` whenever no
    // effort is picked, and the adaptive generation can refuse it (claude-fable-5-2:
    // "requires adaptive thinking; omit thinking"). Without `off` nothing is sent
    // and the model's own default applies.
    const { off, ...levels } = REASONING_LEVELS
    profile.reasoningEfforts = adaptive ? levels : { ...REASONING_LEVELS }
  }

  const compat = {}
  if (format === 'openai') {
    const field = pick('max_tokens_param')
    if (MAX_TOKENS_FIELDS.has(field)) compat.maxTokensField = field
  }
  if (format === 'claude') {
    // Claude 4.6+ and the 5 series reject `budget_tokens`; the gateway records
    // which thinking shape actually worked.
    if (byFormat.reasoning_shape === 'adaptive') compat.forceAdaptiveThinking = true
    // The newest Claude generations answer `temperature is deprecated` with a 400.
    if (pick('temperature') === -1) compat.supportsTemperature = false
  }
  if (Object.keys(compat).length > 0) profile.compat = compat
  return profile
}

/**
 * Route-level compat: switches every model on the route needs.
 * Many relays behind the gateway reject the `developer` role pi-ai sends for
 * reasoning models, while `system` is accepted everywhere.
 */
function routeCompat(format) {
  if (format === 'openai' || format === 'responses') return { supportsDeveloperRole: false }
  return undefined
}

/**
 * Build every provider profile for one group's model rows.
 * @param {Array<Record<string, any>>} rows - `/user/info` `models`.
 * @param {{ prefix: string, displayName: string, modelBaseURL: string, credentialRef: string }} options
 * @returns {Record<string, Record<string, unknown>>} route id → `llm-pi-ai` provider profile; routes with no model are absent.
 */
export function buildProviders(rows, { prefix, displayName, modelBaseURL, credentialRef }) {
  const base = modelBaseURL.replace(/\/+$/, '')
  const buckets = new Map()
  const seen = new Set()
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!isChatModel(row) || seen.has(row.model)) continue
    seen.add(row.model)
    const format = formatOf(row)
    if (!buckets.has(format)) buckets.set(format, [])
    buckets.get(format).push(modelProfile(row, format))
  }
  const providers = {}
  for (const format of Object.keys(ROUTES)) {
    const models = buckets.get(format)
    if (models === undefined || models.length === 0) continue
    const route = ROUTES[format]
    models.sort((a, b) => a.id.localeCompare(b.id))
    const profile = {
      displayName: route.label ? `${displayName} · ${route.label}` : displayName,
      apiKeyEnv: credentialRef,
      api: route.api,
      baseURL: `${base}${route.path}`,
      models,
    }
    const compat = routeCompat(format)
    if (compat !== undefined) profile.compat = compat
    providers[`${prefix}${route.suffix}`] = profile
  }
  return providers
}

/** Every route id this plugin may own, whether or not the current group fills it. */
export function allRouteIds(prefix) {
  return Object.values(ROUTES).map(route => `${prefix}${route.suffix}`)
}
