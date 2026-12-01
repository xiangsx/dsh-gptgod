import { isIP } from 'node:net'

const DEFAULT_SITE = 'https://gptgod.online'
const GROUP_PATTERN = /^[A-Za-z0-9._-]{1,64}$/

/**
 * Names this plugin writes under. Deliberately not configurable: they decide
 * which credential and which `llm-pi-ai` providers the plugin may overwrite or
 * delete, and a config row able to point them elsewhere could make sign-out
 * erase another provider's key.
 */
export const OWNED = Object.freeze({
  credentialRef: 'GPTGOD_DEVICE_TOKEN',
  recordScope: 'gptgod',
  providerPrefix: 'gptgod',
  piAiEntry: 'llm-pi-ai',
})

function isPrivateHost(hostname) {
  const host = hostname.replace(/^\[|\]$/g, '')
  if (host === 'localhost') return true
  const family = isIP(host)
  if (family === 4) {
    const [a, b] = host.split('.').map(Number)
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
  }
  if (family === 6) return host === '::1' || /^f[cd]/i.test(host)
  return false
}

/**
 * An endpoint the plugin will send credentials to. HTTPS only, except
 * loopback and private-network hosts (a gateway on the LAN during development).
 */
function endpoint(value, key) {
  let url
  try {
    url = new URL(value)
  } catch {
    throw new TypeError(`gptgod: config.${key} must be an absolute URL`)
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new TypeError(`gptgod: config.${key} must not carry credentials, a query, or a fragment`)
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isPrivateHost(url.hostname))) {
    throw new TypeError(`gptgod: config.${key} must use https (http is allowed only for loopback and private-network hosts)`)
  }
  return url.href.replace(/\/+$/, '')
}

/**
 * Fill defaults and validate the patch-row config.
 * Every field is optional; the defaults point at production GPT-GOD.
 * @param {Record<string, unknown> | undefined} raw
 */
export function resolveConfig(raw = {}) {
  const str = (key, fallback) => {
    const value = raw?.[key]
    if (value === undefined || value === null || value === '') return fallback
    if (typeof value !== 'string') throw new TypeError(`gptgod: config.${key} must be a string`)
    return value
  }
  const site = endpoint(str('site', DEFAULT_SITE), 'site')
  const apiBase = endpoint(str('apiBase', `${site}/api`), 'apiBase')
  const displayName = str('displayName', 'GPT-GOD').trim()
  if (displayName === '' || displayName.length > 40) {
    throw new TypeError('gptgod: config.displayName must be 1–40 characters')
  }
  const config = {
    site,
    apiBase,
    // Model requests carry the device token, so they go to the same origin as
    // the account API — there is deliberately no separate knob for them.
    modelBaseURL: apiBase,
    defaultGroup: str('defaultGroup', 'default'),
    displayName,
    syncIntervalMs: raw?.syncIntervalMs ?? 30 * 60 * 1000,
    ...OWNED,
  }
  if (!GROUP_PATTERN.test(config.defaultGroup)) {
    throw new TypeError(`gptgod: config.defaultGroup must match ${GROUP_PATTERN}`)
  }
  if (!Number.isSafeInteger(config.syncIntervalMs) || config.syncIntervalMs < 60_000) {
    throw new TypeError('gptgod: config.syncIntervalMs must be an integer of at least 60000')
  }
  config.insecure = new URL(apiBase).protocol === 'http:'
  return config
}
