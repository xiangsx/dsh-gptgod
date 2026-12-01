/**
 * The GPT-GOD sign-in, credential lifecycle, and model catalog sync.
 *
 * What this plugin holds, and what each can do:
 *   - DeepSeek Harness refresh token (90 days, single use, rotated on every
 *     exchange) in the `gptgod/account` grant record — accepted only by
 *     `/user/dsh/token` and `/user/dsh/logout`; it cannot produce a website session;
 *   - device token `gat-…` (12 hours, bound to one group) under a credential
 *     reference — accepted by the model endpoints and `/user/dsh/catalog`, refused
 *     by every god-agent product endpoint. `llm-pi-ai` resolves the reference per
 *     request, so a renewal takes effect without touching settings.
 * A website session exists only during sign-in; the server deletes it when it
 * issues the refresh token.
 *
 * Every profile under one `$DSH_HOME` shares the credentials document, while
 * each profile has its own `llm-pi-ai` settings. The refresh-token exchange runs
 * inside `modifyRecord`, whose cross-process lock re-reads the document first,
 * so two profiles renewing together never spend the same token twice.
 */

import { createHash, randomUUID } from 'node:crypto'
import { hostname } from 'node:os'
import qrcode from 'qrcode-generator'
import {
  ERR_ACCESS, ERR_LIMIT, ERR_NOT_LOGIN, ERR_PARAMS, ERR_PASSWORD, ERR_USER_NOT_EXIST, GptgodApiError,
} from './api.js'
import { allRouteIds, buildProviders } from './catalog.js'

const RECORD_VERSION = 2
/** Renew the device token when less than this is left of its 12 hours. */
const RENEW_BEFORE_MS = 60 * 60 * 1000
const TICK_MS = 5 * 60 * 1000
const EMAIL_PATTERN = /^[^\s@]{1,64}@[^\s@]{1,255}$/
const MD5_PATTERN = /^[0-9a-f]{32}$/
const QR_CODE_PATTERN = /^[A-Z0-9]{4,16}$/
const GROUP_PATTERN = /^[A-Za-z0-9._-]{1,64}$/

/** The refresh token is dead for good: revoked login, deleted or disabled account. Anything else is transient. */
function refreshRejected(error) {
  if (!(error instanceof GptgodApiError)) return false
  if (error.code === ERR_USER_NOT_EXIST || error.code === ERR_ACCESS) return true
  return error.code === ERR_PARAMS && /refresh token/i.test(error.message)
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/** Identifies which device token the record describes, without storing it twice. */
function fingerprint(token) {
  return createHash('sha256').update(token).digest('hex').slice(0, 16)
}

function grantPayload(record) {
  const payload = record?.kind === 'grant' ? record.payload : undefined
  return payload?.v === RECORD_VERSION && typeof payload.refreshToken === 'string' ? payload : undefined
}

/** Human text for a failed password sign-in. */
function passwordFailure(error) {
  if (!(error instanceof GptgodApiError)) return messageOf(error)
  if (error.code === ERR_PASSWORD) return '密码错误'
  if (error.code === ERR_USER_NOT_EXIST) return '账号不存在'
  if (error.code === ERR_LIMIT) return '登录失败次数过多，请稍后再试'
  return error.message
}

export class GptgodAccount {
  /**
   * @param {object} deps
   * @param {import('./api.js').GptgodApi} deps.api
   * @param {any} deps.credentials - `ctx.credentials`.
   * @param {any} deps.settings - `ctx.settings`.
   * @param {ReturnType<typeof import('./config.js').resolveConfig>} deps.config
   * @param {{ info: Function, warn: Function }} deps.logger
   * @param {string} deps.version - plugin version, shown on the QR approval page.
   * @param {() => number} [deps.now]
   */
  constructor({ api, credentials, settings, config, logger, version, now = Date.now }) {
    this.api = api
    this.credentials = credentials
    this.settings = settings
    this.config = config
    this.logger = logger
    this.version = version
    this.now = now
    this.recordKey = `${config.recordScope}/account`
    this.deviceName = `DeepSeek Harness · ${hostname()}`.slice(0, 64)

    /** @type {Record<string, any> | undefined} grant payload, as last read or written. */
    this.record = undefined
    this.account = undefined
    this.groups = []
    this.routes = []
    this.lastSyncAt = undefined
    this.lastWrittenProviders = undefined
    this.lastError = undefined
    this.pendingQr = undefined
    this.qrPolling = undefined
    this.busy = 0
    this.queue = Promise.resolve()
    this.disposed = false
  }

  // ── lifecycle ──────────────────────────────────────────────────────────────

  /** @returns {() => void} disposer */
  start() {
    void this.serial(() => this.resume()).catch(error => this.fail('启动时恢复登录失败', error))
    const timer = setInterval(() => {
      void this.serial(() => this.tick()).catch(error => this.fail('定时续期失败', error))
    }, TICK_MS)
    timer.unref?.()
    return () => {
      this.disposed = true
      clearInterval(timer)
    }
  }

  /** Run one state-changing operation at a time; UI calls and the timer share this line. */
  serial(task) {
    const run = this.queue.then(async () => {
      this.busy++
      try {
        return await task()
      } finally {
        this.busy--
      }
    })
    this.queue = run.catch(() => {})
    return run
  }

  async resume() {
    this.record = grantPayload(await this.credentials.readRecord(this.recordKey))
    // Signed out from another profile: this profile's providers would only fail with a missing credential.
    if (this.record === undefined) {
      await this.removeProviders()
      return
    }
    await this.sync()
  }

  async tick() {
    if (this.disposed || this.record === undefined) return
    await this.ensureDeviceToken()
    if (this.lastSyncAt === undefined || this.now() - this.lastSyncAt >= this.config.syncIntervalMs) {
      await this.sync()
    }
  }

  fail(context, error) {
    this.lastError = `${context}：${messageOf(error)}`
    this.logger.warn(`gptgod: ${this.lastError}`)
  }

  // ── record ─────────────────────────────────────────────────────────────────

  /** Merge fields into the record under the document lock; no-op when signed out meanwhile. */
  async patchRecord(fields) {
    const next = await this.credentials.modifyRecord(this.recordKey, async current => {
      const payload = grantPayload(current)
      return payload === undefined ? undefined : { kind: 'grant', payload: { ...payload, ...fields } }
    })
    this.record = grantPayload(next)
  }

  // ── device token ───────────────────────────────────────────────────────────

  async currentDeviceToken() {
    const hit = await this.credentials.resolve(this.config.credentialRef)
    return typeof hit?.value === 'string' && hit.value.startsWith('gat-') ? hit.value : undefined
  }

  /** The device token to use now, renewing it when missing, foreign, stale, or for another group. */
  async ensureDeviceToken({ force = false } = {}) {
    // Another profile may have renewed since; decide against the record on disk.
    const record = grantPayload(await this.credentials.readRecord(this.recordKey))
    if (record === undefined) {
      this.record = undefined
      throw new Error('已在其他 profile 中退出登录')
    }
    this.record = record
    const current = await this.currentDeviceToken()
    const fresh = current !== undefined
      && record.tokenHash === fingerprint(current)
      && record.tokenGroup === record.group
      && (record.tokenExpiresAt ?? 0) - this.now() > RENEW_BEFORE_MS
    return !force && fresh ? current : this.renewDeviceToken(current)
  }

  /**
   * Spend the refresh token for a new device token. The exchange runs under the
   * record lock against the token as it stands on disk, so a rotation another
   * profile just made is the one spent here.
   */
  async renewDeviceToken(previous) {
    let issued
    let rejected
    let next
    try {
      next = await this.credentials.modifyRecord(this.recordKey, async current => {
        const payload = grantPayload(current)
        if (payload === undefined) return undefined
        try {
          issued = await this.api.dshToken(payload.refreshToken, { deviceId: payload.deviceId, groupCode: payload.group })
        } catch (error) {
          if (!refreshRejected(error)) throw error
          rejected = error
          return undefined
        }
        return {
          kind: 'grant',
          payload: {
            ...payload,
            refreshToken: issued.refreshToken,
            uid: issued.uid ?? payload.uid,
            email: issued.email ?? payload.email,
            tokenGroup: payload.group,
            tokenHash: fingerprint(issued.token),
            tokenExpiresAt: this.now() + issued.expiresIn * 1000,
          },
        }
      })
    } catch (error) {
      throw new Error(`续期设备令牌失败：${messageOf(error)}`, { cause: error })
    }
    if (rejected !== undefined) {
      await this.clearLocal()
      throw new Error('登录已失效（可能在网站「登录设备」里移除了这台设备），请重新登录', { cause: rejected })
    }
    if (issued === undefined) {
      this.record = undefined
      throw new Error('已在其他 profile 中退出登录')
    }
    this.record = grantPayload(next)
    // Store the new one first: requests resolve the reference per call, so they
    // switch over before the old token is revoked.
    await this.credentials.set(this.config.credentialRef, issued.token)
    if (previous !== undefined && previous !== issued.token) {
      await this.api.revokeDeviceToken(previous).catch(error =>
        this.logger.warn(`gptgod: 吊销旧设备令牌失败：${messageOf(error)}`))
    }
    return issued.token
  }

  // ── catalog ────────────────────────────────────────────────────────────────

  async sync() {
    let token = await this.ensureDeviceToken()
    let catalog
    try {
      catalog = await this.api.catalog(token)
    } catch (error) {
      if (!(error instanceof GptgodApiError) || error.code !== ERR_NOT_LOGIN) throw error
      // The token was revoked or expired early; one fresh one, then give up.
      token = await this.ensureDeviceToken({ force: true })
      catalog = await this.api.catalog(token)
    }
    this.account = { uid: catalog.uid, email: catalog.email, balance: catalog.tokens }
    try {
      this.groups = (await this.api.groups())
        .filter(g => typeof g?.code === 'string' && GROUP_PATTERN.test(g.code))
        .map(g => ({ code: g.code, name: String(g.name || g.code).slice(0, 60), multiplier: g.multiplier }))
    } catch (error) {
      this.logger.warn(`gptgod: 读取分组列表失败：${messageOf(error)}`)
    }
    const providers = buildProviders(catalog.models, {
      prefix: this.config.providerPrefix,
      displayName: this.config.displayName,
      modelBaseURL: this.config.modelBaseURL,
      credentialRef: this.config.credentialRef,
    })
    await this.writeProviders(providers)
    this.routes = Object.entries(providers).map(([id, p]) => ({
      id, displayName: p.displayName, api: p.api, models: p.models.length,
    }))
    this.lastSyncAt = this.now()
    this.lastError = undefined
  }

  /** The `llm-pi-ai` providers currently configured in this profile. */
  currentProviders() {
    const section = this.settings.describe().find(d => d.ns === this.config.piAiEntry)
    if (section === undefined) {
      throw new Error(`当前 profile 没有可写的 ${this.config.piAiEntry} 配置，无法添加模型`)
    }
    const providers = section.value?.providers
    return providers !== null && typeof providers === 'object' ? providers : {}
  }

  /**
   * Make this profile's `llm-pi-ai` providers match `providers` for the routes
   * this plugin owns, in one settings write. Other providers are not touched.
   */
  async writeProviders(providers) {
    const serialized = JSON.stringify(providers)
    const existing = this.currentProviders()
    const owned = allRouteIds(this.config.providerPrefix)
    const stale = owned.filter(id => !Object.hasOwn(providers, id) && Object.hasOwn(existing, id))
    const missing = Object.keys(providers).some(id => !Object.hasOwn(existing, id))
    if (serialized === this.lastWrittenProviders && stale.length === 0 && !missing) return
    const ops = [
      ...Object.entries(providers).map(([id, value]) => ({ op: 'set', path: ['providers', id], value })),
      ...stale.map(id => ({ op: 'unset', path: ['providers', id] })),
    ]
    if (ops.length > 0) await this.settings.mutate(this.config.piAiEntry, ops)
    this.lastWrittenProviders = serialized
  }

  async removeProviders() {
    let existing
    try {
      existing = this.currentProviders()
    } catch {
      return
    }
    const ops = allRouteIds(this.config.providerPrefix)
      .filter(id => Object.hasOwn(existing, id))
      .map(id => ({ op: 'unset', path: ['providers', id] }))
    if (ops.length > 0) await this.settings.mutate(this.config.piAiEntry, ops)
    this.lastWrittenProviders = undefined
  }

  // ── sign-in ────────────────────────────────────────────────────────────────

  /** After any sign-in: trade the session away, fetch a device token, publish the models. */
  async finishLogin(session) {
    const refreshToken = await this.api.dshRefreshToken(session, this.deviceName)
    const payload = { v: RECORD_VERSION, refreshToken, deviceId: randomUUID(), group: this.config.defaultGroup }
    await this.credentials.modifyRecord(this.recordKey, async () => ({ kind: 'grant', payload }))
    this.record = payload
    this.lastError = undefined
    await this.renewDeviceToken(await this.currentDeviceToken())
    await this.sync()
  }

  qrStart() {
    return this.serial(async () => {
      if (this.record !== undefined) return { ok: false, error: '已经登录，请先退出' }
      const created = await this.api.qrCreate({
        platform: 'deepseek-harness',
        device_name: this.deviceName,
        app_version: `dsh-gptgod ${this.version}`,
      })
      if (typeof created?.code !== 'string' || !QR_CODE_PATTERN.test(created.code) || typeof created.secret !== 'string') {
        return { ok: false, error: 'GPT-GOD 返回了无效的二维码' }
      }
      const url = `${this.config.site}/qr?c=${created.code}`
      this.pendingQr = {
        code: created.code,
        secret: created.secret,
        expiresAt: this.now() + Math.min(Number(created.expires_in) || 180, 600) * 1000,
      }
      const qr = qrcode(0, 'M')
      qr.addData(url)
      qr.make()
      const svg = qr.createSvgTag({ cellSize: 4, margin: 2, scalable: true })
      return { ok: true, code: created.code, url, svg, expiresIn: Math.round((this.pendingQr.expiresAt - this.now()) / 1000) }
    }).catch(error => ({ ok: false, error: `生成二维码失败：${messageOf(error)}` }))
  }

  /** One poll of the pending QR code; the client calls this every couple of seconds. */
  async qrPoll() {
    // Polls are idempotent reads until approval; overlapping ones share a request.
    this.qrPolling ??= this.qrPollOnce().finally(() => { this.qrPolling = undefined })
    return this.qrPolling
  }

  async qrPollOnce() {
    const pending = this.pendingQr
    if (pending === undefined) return { status: this.record === undefined ? 'idle' : 'approved' }
    if (this.now() >= pending.expiresAt) {
      this.pendingQr = undefined
      return { status: 'expired' }
    }
    let result
    try {
      result = await this.api.qrPoll(pending.code, pending.secret)
    } catch (error) {
      if (error instanceof GptgodApiError && error.code === ERR_PARAMS) {
        this.pendingQr = undefined
        return { status: 'expired' }
      }
      return { status: 'pending', error: messageOf(error) }
    }
    if (result?.status === 'rejected') {
      this.pendingQr = undefined
      return { status: 'rejected' }
    }
    if (result?.status !== 'approved' || typeof result.token !== 'string') {
      return { status: result?.status === 'scanned' ? 'scanned' : 'pending' }
    }
    this.pendingQr = undefined
    return this.serial(async () => {
      const session = await this.api.tokenLogin(result.token)
      await this.finishLogin(session)
      return { status: 'approved' }
    }).catch(error => ({ status: 'error', error: `登录失败：${messageOf(error)}` }))
  }

  /**
   * @param {string} email
   * @param {string} passwordMd5 - hashed in the browser; the plain password never reaches the host.
   */
  passwordLogin(email, passwordMd5) {
    const address = typeof email === 'string' ? email.trim() : ''
    if (!EMAIL_PATTERN.test(address) || typeof passwordMd5 !== 'string' || !MD5_PATTERN.test(passwordMd5)) {
      return Promise.resolve({ ok: false, error: '请输入邮箱和密码' })
    }
    return this.serial(async () => {
      if (this.record !== undefined) return { ok: false, error: '已经登录，请先退出' }
      let session
      try {
        session = await this.api.passwordLogin(address, passwordMd5)
      } catch (error) {
        return { ok: false, error: passwordFailure(error) }
      }
      await this.finishLogin(session)
      return { ok: true }
    }).catch(error => ({ ok: false, error: `登录失败：${messageOf(error)}` }))
  }

  // ── account actions ────────────────────────────────────────────────────────

  selectGroup(code) {
    return this.serial(async () => {
      if (this.record === undefined) return { ok: false, error: '尚未登录' }
      if (typeof code !== 'string' || !GROUP_PATTERN.test(code)) return { ok: false, error: '请选择分组' }
      if (this.groups.length > 0 && !this.groups.some(g => g.code === code)) {
        return { ok: false, error: `分组不存在：${code}` }
      }
      if (code === this.record.group) return { ok: true }
      await this.patchRecord({ group: code })
      // A device token is bound to the group it was issued for; ensureDeviceToken sees the mismatch.
      await this.sync()
      return { ok: true }
    }).catch(error => ({ ok: false, error: messageOf(error) }))
  }

  syncNow() {
    return this.serial(async () => {
      if (this.record === undefined) return { ok: false, error: '尚未登录' }
      await this.sync()
      return { ok: true }
    }).catch(error => {
      this.fail('同步模型失败', error)
      return { ok: false, error: this.lastError }
    })
  }

  logout() {
    return this.serial(async () => {
      const payload = grantPayload(await this.credentials.readRecord(this.recordKey))
      if (payload !== undefined) {
        // Revokes the login itself, and with it the refresh token and every device token issued under it.
        await this.api.dshLogout(payload.refreshToken).catch(error =>
          this.logger.warn(`gptgod: 服务端退出登录失败：${messageOf(error)}`))
      }
      const token = await this.currentDeviceToken()
      if (token !== undefined) await this.api.revokeDeviceToken(token).catch(() => {})
      await this.clearLocal()
      return { ok: true }
    }).catch(error => ({ ok: false, error: messageOf(error) }))
  }

  /** Forget the login on this machine: record, device token, and this profile's providers. */
  async clearLocal() {
    this.record = undefined
    this.account = undefined
    this.routes = []
    this.lastSyncAt = undefined
    this.pendingQr = undefined
    await this.credentials.deleteRecord(this.recordKey)
    await this.credentials.unset(this.config.credentialRef)
    await this.removeProviders()
  }

  // ── view ───────────────────────────────────────────────────────────────────

  status() {
    const record = this.record
    return {
      signedIn: record !== undefined,
      email: this.account?.email ?? record?.email ?? null,
      uid: this.account?.uid ?? record?.uid ?? null,
      balance: this.account?.balance ?? null,
      group: record?.group ?? null,
      groups: this.groups,
      routes: this.routes,
      modelCount: this.routes.reduce((n, r) => n + r.models, 0),
      tokenExpiresAt: record?.tokenExpiresAt ?? null,
      lastSyncAt: this.lastSyncAt ?? null,
      busy: this.busy > 0,
      qrPending: this.pendingQr !== undefined,
      lastError: this.lastError ?? null,
      site: this.config.site,
    }
  }
}
