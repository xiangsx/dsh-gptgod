/**
 * Client for the GPT-GOD endpoints this plugin is allowed to use — nothing else.
 *
 * Every JSON endpoint answers `{ code, msg, data }`; `code !== 0` is a business
 * error. Least privilege is the shape of this file:
 *   - a website session exists only for the seconds between sign-in and
 *     `/user/dsh/refresh-token`, which deletes it server-side;
 *   - what stays on disk is a DeepSeek Harness refresh token (only
 *     `/user/dsh/token` and `/user/dsh/logout` accept it) and a device token
 *     that the gateway accepts for model calls and `/user/dsh/catalog` only.
 */

/** Gateway error codes this plugin branches on (gpt-god-go `internal/errcode`). */
export const ERR_PARAMS = -2
export const ERR_NOT_LOGIN = -4
export const ERR_ACCESS = -5
export const ERR_PASSWORD = -6
export const ERR_USER_NOT_EXIST = -7
export const ERR_LIMIT = -10

export class GptgodApiError extends Error {
  /**
   * @param {number} code - envelope code; -1 for transport and parse failures.
   * @param {string} message
   * @param {number} [status] - HTTP status, when a response arrived.
   */
  constructor(code, message, status) {
    super(message)
    this.name = 'GptgodApiError'
    this.code = code
    this.status = status
  }
}

const SESSION_COOKIES = new Set(['EGG_SESS', 'EGG_SESS.sig'])

/**
 * The session cookie pair from a response, as a `Cookie` header value.
 * @param {Response} res
 * @returns {string | undefined}
 */
function sessionCookieOf(res) {
  const lines = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : []
  const pairs = []
  for (const line of lines) {
    const pair = line.split(';', 1)[0]
    const eq = pair.indexOf('=')
    if (eq <= 0) continue
    const name = pair.slice(0, eq).trim()
    const value = pair.slice(eq + 1).trim()
    if (SESSION_COOKIES.has(name) && value !== '') pairs.push(`${name}=${value}`)
  }
  return pairs.length === 2 ? pairs.join('; ') : undefined
}

export class GptgodApi {
  /**
   * @param {{ apiBase: string, userAgent: string, timeoutMs?: number, fetch?: typeof fetch }} options
   */
  constructor({ apiBase, userAgent, timeoutMs = 20_000, fetch: fetchImpl = globalThis.fetch }) {
    this.apiBase = apiBase.replace(/\/+$/, '')
    this.userAgent = userAgent
    this.timeoutMs = timeoutMs
    this.fetch = fetchImpl
  }

  /**
   * @param {string} path - e.g. `/user/login`.
   * @param {{ method?: string, json?: unknown, query?: Record<string, string>, session?: string, bearer?: string }} [init]
   * @returns {Promise<{ data: any, session?: string }>} `session` is set when the response issued one.
   */
  async call(path, { method, json, query, session, bearer } = {}) {
    const url = new URL(this.apiBase + path)
    for (const [k, v] of Object.entries(query ?? {})) url.searchParams.set(k, v)
    const headers = { 'user-agent': this.userAgent, accept: 'application/json' }
    if (json !== undefined) headers['content-type'] = 'application/json'
    if (session) headers.cookie = session
    if (bearer) headers.authorization = `Bearer ${bearer}`
    let res
    try {
      res = await this.fetch(url, {
        method: method ?? (json === undefined ? 'GET' : 'POST'),
        headers,
        body: json === undefined ? undefined : JSON.stringify(json),
        // A redirect would replay the credential headers to wherever it points.
        redirect: 'error',
        signal: AbortSignal.timeout(this.timeoutMs),
      })
    } catch (error) {
      throw new GptgodApiError(-1, `无法连接 GPT-GOD（${error?.message ?? error}）`)
    }
    let envelope
    try {
      envelope = await res.json()
    } catch {
      throw new GptgodApiError(-1, `GPT-GOD 返回了无法解析的响应（HTTP ${res.status}）`, res.status)
    }
    if (envelope?.code !== 0) {
      throw new GptgodApiError(
        typeof envelope?.code === 'number' ? envelope.code : -1,
        typeof envelope?.msg === 'string' && envelope.msg !== '' ? envelope.msg.slice(0, 200) : `HTTP ${res.status}`,
        res.status,
      )
    }
    return { data: envelope.data, session: sessionCookieOf(res) }
  }

  // ── sign-in: each path ends in a website session handed to dshRefreshToken ──

  /** @param {{ platform: string, device_name: string, app_version: string }} who */
  qrCreate(who) {
    return this.call('/user/qr-auth/create', { json: who }).then(r => r.data)
  }

  /** @returns {Promise<{ status: string, token?: string }>} */
  qrPoll(code, secret) {
    return this.call('/user/qr-auth/poll', { json: { code, secret } }).then(r => r.data)
  }

  /** One-time token from an approved QR code → session. */
  async tokenLogin(token) {
    const { session } = await this.call('/user/app-token-login', { json: { token } })
    if (!session) throw new GptgodApiError(-1, 'GPT-GOD 没有返回登录会话')
    return session
  }

  /** @param {string} passwordMd5 - 32 lowercase hex; the plain password never reaches this process. */
  async passwordLogin(email, passwordMd5) {
    const { session } = await this.call('/user/login', {
      json: { email, password: passwordMd5, auto_login: false },
    })
    if (!session) throw new GptgodApiError(-1, 'GPT-GOD 没有返回登录会话')
    return session
  }

  /**
   * Trade the fresh session for a DeepSeek Harness refresh token. The server
   * deletes the session in the same call, so none outlives sign-in.
   * @returns {Promise<string>}
   */
  dshRefreshToken(session, deviceName) {
    return this.call('/user/dsh/refresh-token', { json: { device_name: deviceName }, session })
      .then(r => r.data.refresh_token)
  }

  // ── model access ───────────────────────────────────────────────────────────

  /**
   * Spend the refresh token for a 12-hour device token bound to `groupCode`.
   * The refresh token rotates: the returned one replaces it.
   * @returns {Promise<{ token: string, expiresIn: number, refreshToken: string, uid?: number, email?: string }>}
   */
  async dshToken(refreshToken, { deviceId, groupCode }) {
    const { data } = await this.call('/user/dsh/token', {
      json: { refresh_token: refreshToken, device_id: deviceId, group_code: groupCode },
    })
    if (typeof data?.token !== 'string' || typeof data?.refresh_token !== 'string') {
      throw new GptgodApiError(-1, 'GPT-GOD 没有返回设备令牌')
    }
    return { token: data.token, expiresIn: data.expires_in, refreshToken: data.refresh_token, uid: data.uid, email: data.email }
  }

  /** Balance and the device token's group's models with their probed capabilities. */
  catalog(deviceToken) {
    return this.call('/user/dsh/catalog', { bearer: deviceToken }).then(r => r.data)
  }

  /** Revocation needs no session: holding the token proves the right to destroy it. */
  revokeDeviceToken(token) {
    return this.call('/user/device/token/revoke', { json: { token } })
  }

  /** Ends the login: the refresh token and every device token issued under it stop working. */
  dshLogout(refreshToken) {
    return this.call('/user/dsh/logout', { json: { refresh_token: refreshToken } })
  }

  /** Every group a user may pick; public. */
  groups() {
    return this.call('/user/groups').then(r => r.data)
  }
}
