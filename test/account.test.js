import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { GptgodAccount } from '../lib/account.js'
import { GptgodApiError } from '../lib/api.js'
import { resolveConfig } from '../lib/config.js'

const HOUR = 60 * 60 * 1000
const md5 = s => createHash('md5').update(s).digest('hex')

/** In-memory stand-in for `ctx.credentials` (refs + records). */
function fakeCredentials() {
  const refs = new Map()
  const records = new Map()
  return {
    refs, records,
    async resolve(ref) { return refs.has(ref) ? { value: refs.get(ref), source: 'store' } : undefined },
    async set(ref, value) { refs.set(ref, value) },
    async unset(ref) { refs.delete(ref) },
    async readRecord(key) { return structuredClone(records.get(key)) },
    async modifyRecord(key, mutate) {
      const next = await mutate(structuredClone(records.get(key)))
      if (next === undefined) return structuredClone(records.get(key))
      records.set(key, structuredClone(next))
      return next
    },
    async deleteRecord(key) { records.delete(key) },
  }
}

/** In-memory stand-in for `ctx.settings` holding one `llm-pi-ai` section. */
function fakeSettings(initial = { user: { api: 'openai-completions' } }) {
  const providers = structuredClone(initial)
  const writes = []
  return {
    providers, writes,
    describe() { return [{ ns: 'llm-pi-ai', value: { providers: structuredClone(providers) } }] },
    async mutate(ns, ops) {
      assert.equal(ns, 'llm-pi-ai')
      writes.push(ops)
      for (const op of ops) {
        const [, id] = op.path
        if (op.op === 'set') providers[id] = structuredClone(op.value)
        else delete providers[id]
      }
    },
  }
}

const MODELS = {
  default: [
    { model: 'gpt-4o', cap: { preferred_format: 'openai', status: 'ok', context_window: 128000, max_output_tokens: 16384 } },
    { model: 'claude-sonnet-5', cap: { preferred_format: 'claude', status: 'ok', context_window: 200000 } },
    { model: 'dall-e-3', kind: 'image' },
  ],
  'claude-code-max': [
    { model: 'claude-opus-5', cap: { preferred_format: 'claude', status: 'ok', context_window: 1000000 } },
  ],
}

/**
 * Scripted GPT-GOD with the server-side rules that matter here: a session dies
 * when traded for a refresh token, refresh tokens are single use, device tokens
 * are bound to one group, logout kills everything issued under the login.
 */
function fakeApi() {
  let n = 0
  const calls = []
  const live = { sessions: new Set(), refresh: new Map(), tokens: new Map() }
  const api = {
    calls, live,
    qrStatus: 'pending',
    async qrCreate(who) { calls.push(['qrCreate', who]); return { code: 'ABCD2345', secret: 's3cret', expires_in: 180 } },
    async qrPoll(code, secret) {
      calls.push(['qrPoll', code, secret])
      return api.qrStatus === 'approved' ? { status: 'approved', token: 'one-time' } : { status: api.qrStatus }
    },
    async tokenLogin(token) {
      calls.push(['tokenLogin', token])
      live.sessions.add('sess-qr')
      return 'sess-qr'
    },
    async passwordLogin(email, passwordMd5) {
      calls.push(['passwordLogin', email, passwordMd5])
      if (email !== 'u@example.com') throw new GptgodApiError(-7, '用户不存在')
      if (passwordMd5 !== md5('hunter2')) throw new GptgodApiError(-6, '密码错误')
      live.sessions.add('sess-pw')
      return 'sess-pw'
    },
    async dshRefreshToken(session) {
      calls.push(['dshRefreshToken', session])
      assert.ok(live.sessions.delete(session), 'session must be live')
      const token = `rt-${++n}`
      live.refresh.set(token, true)
      return token
    },
    async dshToken(refreshToken, { deviceId, groupCode }) {
      calls.push(['dshToken', refreshToken, groupCode, deviceId])
      if (!live.refresh.delete(refreshToken)) throw new GptgodApiError(-2, 'refresh token invalid or expired')
      const next = `rt-${++n}`
      live.refresh.set(next, true)
      const token = `gat-${++n}`
      live.tokens.set(token, groupCode)
      return { token, expiresIn: 12 * 3600, refreshToken: next, uid: 7, email: 'u@example.com' }
    },
    async catalog(token) {
      calls.push(['catalog', token])
      const group = live.tokens.get(token)
      if (group === undefined) throw new GptgodApiError(-4, '尚未登陆')
      return { uid: 7, email: 'u@example.com', tokens: 99999, group, models: MODELS[group] ?? [] }
    },
    async revokeDeviceToken(token) { calls.push(['revokeDeviceToken', token]); live.tokens.delete(token) },
    async dshLogout(refreshToken) {
      calls.push(['dshLogout', refreshToken])
      live.refresh.clear()
      live.tokens.clear()
    },
    async groups() {
      return [{ code: 'default', name: '默认分组', multiplier: 1 }, { code: 'claude-code-max', name: 'claude-code-max', multiplier: 1.5 }]
    },
  }
  return api
}

function setup({ credentials = fakeCredentials(), settings = fakeSettings(), api = fakeApi() } = {}) {
  let now = Date.UTC(2026, 11, 1, 12)
  const warnings = []
  const account = new GptgodAccount({
    api, credentials, settings,
    config: resolveConfig({}),
    version: '0.1.0',
    logger: { info() {}, warn: m => warnings.push(m) },
    now: () => now,
  })
  return { account, api, credentials, settings, warnings, advance: ms => { now += ms } }
}

const ROUTES = ['gptgod', 'gptgod-claude']

test('password sign-in keeps no session: it is traded for a scoped refresh token at once', async () => {
  const { account, api, credentials, settings } = setup()
  assert.deepEqual(await account.passwordLogin('u@example.com', md5('hunter2')), { ok: true })

  assert.equal(api.live.sessions.size, 0)
  const record = credentials.records.get('gptgod/account')
  assert.equal(record.kind, 'grant')
  assert.equal(record.payload.group, 'default')
  assert.ok(api.live.refresh.has(record.payload.refreshToken))
  // The record never holds a session cookie or the device token itself.
  assert.ok(!JSON.stringify(record).includes('sess-'))
  assert.ok(!JSON.stringify(record).includes('gat-'))
  assert.match(credentials.refs.get('GPTGOD_DEVICE_TOKEN'), /^gat-/)

  assert.deepEqual(Object.keys(settings.providers).sort(), ['gptgod', 'gptgod-claude', 'user'])
  assert.deepEqual(settings.providers.gptgod.models.map(m => m.id), ['gpt-4o'])
  const status = account.status()
  assert.equal(status.signedIn, true)
  assert.equal(status.email, 'u@example.com')
  assert.equal(status.modelCount, 2)
  assert.ok(!JSON.stringify(status).includes('gat-') && !JSON.stringify(status).includes('rt-'))
})

test('the password arrives hashed; a plain one is refused before any request', async () => {
  const { account, api } = setup()
  assert.deepEqual(await account.passwordLogin('u@example.com', 'hunter2'), { ok: false, error: '请输入邮箱和密码' })
  assert.deepEqual(await account.passwordLogin('not-an-email', md5('x')), { ok: false, error: '请输入邮箱和密码' })
  assert.equal(api.calls.length, 0)
  assert.deepEqual(await account.passwordLogin('nobody@example.com', md5('x')), { ok: false, error: '账号不存在' })
  assert.deepEqual(await account.passwordLogin('u@example.com', md5('wrong')), { ok: false, error: '密码错误' })
  assert.equal(account.status().signedIn, false)
})

test('QR sign-in: the code carries no secret, approval completes the login', async () => {
  const { account, api } = setup()
  const started = await account.qrStart()
  assert.equal(started.ok, true)
  assert.equal(started.url, 'https://gptgod.online/qr?c=ABCD2345')
  assert.ok(!started.url.includes('s3cret') && !started.svg.includes('s3cret'))
  assert.match(started.svg, /^<svg/)
  assert.equal(api.calls[0][1].platform, 'deepseek-harness')

  assert.deepEqual(await account.qrPoll(), { status: 'pending' })
  api.qrStatus = 'scanned'
  assert.deepEqual(await account.qrPoll(), { status: 'scanned' })
  api.qrStatus = 'approved'
  assert.deepEqual(await account.qrPoll(), { status: 'approved' })
  assert.ok(api.calls.some(c => c[0] === 'tokenLogin' && c[1] === 'one-time'))
  assert.equal(api.live.sessions.size, 0)
  assert.equal(account.status().signedIn, true)
})

test('a malformed QR code from the server is not rendered', async () => {
  const { account, api } = setup()
  api.qrCreate = async () => ({ code: '<script>', secret: 's', expires_in: 180 })
  assert.deepEqual(await account.qrStart(), { ok: false, error: 'GPT-GOD 返回了无效的二维码' })
})

test('an expired QR code is reported once and forgotten', async () => {
  const { account, advance } = setup()
  await account.qrStart()
  advance(181_000)
  assert.deepEqual(await account.qrPoll(), { status: 'expired' })
  assert.deepEqual(await account.qrPoll(), { status: 'idle' })
})

test('restart reuses a fresh device token without spending the refresh token', async () => {
  const shared = { credentials: fakeCredentials(), api: fakeApi() }
  const first = setup(shared)
  await first.account.passwordLogin('u@example.com', md5('hunter2'))
  const token = shared.credentials.refs.get('GPTGOD_DEVICE_TOKEN')
  const exchanges = shared.api.calls.filter(c => c[0] === 'dshToken').length

  const second = setup({ ...shared, settings: fakeSettings() })
  await second.account.resume()
  assert.equal(shared.credentials.refs.get('GPTGOD_DEVICE_TOKEN'), token)
  assert.equal(shared.api.calls.filter(c => c[0] === 'dshToken').length, exchanges)
  assert.deepEqual(Object.keys(second.settings.providers).sort(), ['gptgod', 'gptgod-claude', 'user'])
})

test('a profile that starts signed out drops providers left from an earlier login', async () => {
  const settings = fakeSettings({ user: { api: 'x' }, gptgod: { api: 'openai-completions' }, 'gptgod-claude': { api: 'anthropic-messages' } })
  const { account } = setup({ settings })
  await account.resume()
  assert.deepEqual(Object.keys(settings.providers), ['user'])
})

test('a device token that is not the one the record describes is replaced', async () => {
  const { account, credentials, api } = setup()
  await account.passwordLogin('u@example.com', md5('hunter2'))
  credentials.refs.set('GPTGOD_DEVICE_TOKEN', 'gat-pasted-by-hand')
  await account.tick()
  assert.notEqual(credentials.refs.get('GPTGOD_DEVICE_TOKEN'), 'gat-pasted-by-hand')
  assert.ok(api.calls.some(c => c[0] === 'revokeDeviceToken' && c[1] === 'gat-pasted-by-hand'))
})

test('the device token is renewed in its last hour, and the old one revoked after the switch', async () => {
  const { account, api, credentials, advance } = setup()
  await account.passwordLogin('u@example.com', md5('hunter2'))
  const old = credentials.refs.get('GPTGOD_DEVICE_TOKEN')
  advance(10 * HOUR)
  await account.tick()
  assert.equal(credentials.refs.get('GPTGOD_DEVICE_TOKEN'), old)
  advance(1.5 * HOUR)
  await account.tick()
  const renewed = credentials.refs.get('GPTGOD_DEVICE_TOKEN')
  assert.notEqual(renewed, old)
  assert.deepEqual(api.calls.filter(c => c[0] === 'revokeDeviceToken'), [['revokeDeviceToken', old]])
  assert.equal(api.live.tokens.has(old), false)
})

test('a revoked device token is replaced once when the catalog refuses it', async () => {
  const { account, api, credentials } = setup()
  await account.passwordLogin('u@example.com', md5('hunter2'))
  api.live.tokens.clear()
  assert.deepEqual(await account.syncNow(), { ok: true })
  assert.ok(api.live.tokens.has(credentials.refs.get('GPTGOD_DEVICE_TOKEN')))
})

test('a rejected refresh token signs this machine out and removes the providers', async () => {
  const { account, api, credentials, settings, advance } = setup()
  await account.passwordLogin('u@example.com', md5('hunter2'))
  api.live.refresh.clear() // removed from the website's device list
  advance(12 * HOUR)
  const result = await account.syncNow()
  assert.equal(result.ok, false)
  assert.match(result.error, /登录已失效/)
  assert.equal(credentials.records.has('gptgod/account'), false)
  assert.equal(credentials.refs.has('GPTGOD_DEVICE_TOKEN'), false)
  assert.deepEqual(Object.keys(settings.providers), ['user'])
  assert.equal(account.status().signedIn, false)
})

test('a transient failure keeps the login', async () => {
  const { account, api, credentials, advance } = setup()
  await account.passwordLogin('u@example.com', md5('hunter2'))
  api.dshToken = async () => { throw new GptgodApiError(-1, '无法连接 GPT-GOD') }
  advance(12 * HOUR)
  assert.equal((await account.syncNow()).ok, false)
  assert.equal(credentials.records.has('gptgod/account'), true)
  assert.equal(account.status().signedIn, true)
})

test('switching group reissues the token for that group and replaces the routes', async () => {
  const { account, api, settings } = setup()
  await account.passwordLogin('u@example.com', md5('hunter2'))
  assert.deepEqual(await account.selectGroup('claude-code-max'), { ok: true })
  assert.deepEqual(api.calls.filter(c => c[0] === 'dshToken').map(c => c[2]), ['default', 'claude-code-max'])
  assert.deepEqual(Object.keys(settings.providers).sort(), ['gptgod-claude', 'user'])
  assert.deepEqual(settings.providers['gptgod-claude'].models.map(m => m.id), ['claude-opus-5'])
  assert.equal((await account.selectGroup('nope')).ok, false)
  assert.equal((await account.selectGroup('../x')).ok, false)
})

test('an unchanged catalog is not rewritten', async () => {
  const { account, settings } = setup()
  await account.passwordLogin('u@example.com', md5('hunter2'))
  const writes = settings.writes.length
  await account.syncNow()
  assert.equal(settings.writes.length, writes)
})

test('sign-out ends the server login and forgets everything locally, leaving other providers alone', async () => {
  const { account, api, credentials, settings } = setup()
  await account.passwordLogin('u@example.com', md5('hunter2'))
  assert.deepEqual(await account.logout(), { ok: true })
  assert.ok(api.calls.some(c => c[0] === 'dshLogout'))
  assert.equal(api.live.tokens.size, 0)
  assert.equal(api.live.refresh.size, 0)
  assert.equal(credentials.records.size, 0)
  assert.equal(credentials.refs.size, 0)
  assert.deepEqual(Object.keys(settings.providers), ['user'])
  for (const id of ROUTES) assert.equal(settings.providers[id], undefined)
})

test('settings writes only ever touch the plugin\'s own provider ids', async () => {
  const { account, settings } = setup({ settings: fakeSettings({ user: { api: 'x' }, 'gptgod-other': { api: 'y' } }) })
  await account.passwordLogin('u@example.com', md5('hunter2'))
  await account.selectGroup('claude-code-max')
  await account.logout()
  const touched = new Set(settings.writes.flat().map(op => op.path[1]))
  for (const id of touched) assert.ok(['gptgod', 'gptgod-claude', 'gptgod-gpt', 'gptgod-gemini'].includes(id), id)
  assert.deepEqual(Object.keys(settings.providers).sort(), ['gptgod-other', 'user'])
})

test('config: production by default, credentials only over https, owned names fixed', () => {
  const config = resolveConfig(undefined)
  assert.equal(config.apiBase, 'https://gptgod.online/api')
  assert.equal(config.modelBaseURL, 'https://gptgod.online/api')
  const dev = resolveConfig({ site: 'http://192.168.0.55:10088/' })
  assert.equal(dev.apiBase, 'http://192.168.0.55:10088/api')
  assert.equal(resolveConfig({ site: 'http://localhost:7001' }).site, 'http://localhost:7001')
  assert.throws(() => resolveConfig({ site: 'http://gptgod.online' }), /https/)
  // There is no separate model endpoint: the device token only goes where the account API is.
  assert.equal(resolveConfig({ modelBaseURL: 'https://evil.example/v1' }).modelBaseURL, 'https://gptgod.online/api')
  assert.throws(() => resolveConfig({ defaultGroup: '../x' }), /defaultGroup/)
  assert.equal(resolveConfig({ site: 'http://192.168.0.55:10088' }).insecure, true)
  assert.equal(resolveConfig({}).insecure, false)
  assert.throws(() => resolveConfig({ site: 'javascript:alert(1)' }))
  assert.throws(() => resolveConfig({ apiBase: 'https://user:pw@gptgod.online/api' }))
  // Names that decide what sign-out deletes cannot be redirected by config.
  const pinned = resolveConfig({ credentialRef: 'DEEPSEEK_API_KEY', providerPrefix: 'deepseek', piAiEntry: 'other' })
  assert.equal(pinned.credentialRef, 'GPTGOD_DEVICE_TOKEN')
  assert.equal(pinned.providerPrefix, 'gptgod')
  assert.equal(pinned.piAiEntry, 'llm-pi-ai')
})
