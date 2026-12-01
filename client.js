window.__ModuleLoader__.load({
  id: '@gptgod/dsh-gptgod',
  factory: (require) => {
    const module = { exports: {} }
    const exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const React = require('react')
    const { createElement: h, useCallback, useEffect, useRef, useState } = React
    const primitives = require('@deepseek-ai/dsh-client-ui-primitives')
    const { Button, Input, SegmentedTabs } = primitives

    const LOCALE_NS = 'settings.gptgod'
    const QR_POLL_MS = 2000
    const BUSY_POLL_MS = 1500

    const zh = {
      title: 'GPT-GOD 账号',
      intro: '登录后，GPT-GOD 的全部对话模型会出现在模型选择器里，按 GPT-GOD 账号积分计费。',
      tabQr: '扫码登录',
      tabPassword: '账号密码',
      qrHint: '用已登录 GPT-GOD 的手机扫码，在手机上确认授权。',
      qrScanned: '已扫码，请在手机上点「确认授权」。',
      qrExpired: '二维码已过期',
      qrRejected: '已在手机上拒绝',
      qrRefresh: '重新生成',
      qrOpen: '没有手机？在浏览器中打开',
      qrCode: '短码',
      qrLoading: '正在生成二维码…',
      email: '邮箱',
      password: '密码',
      signIn: '登录',
      signingIn: '正在登录…',
      signedInAs: '已登录',
      balance: '积分余额',
      group: '分组',
      groupHint: '模型列表与计费倍率随分组变化。',
      models: '已添加 {count} 个模型',
      noModels: '这个分组暂时没有可用的对话模型',
      lastSync: '同步于 {time}',
      syncNow: '立即同步',
      syncing: '同步中…',
      signOut: '退出登录',
      working: '处理中…',
      recharge: '充值',
    }
    const en = {
      title: 'GPT-GOD account',
      intro: 'Sign in and every GPT-GOD chat model appears in the model picker, billed to your GPT-GOD credits.',
      tabQr: 'Scan QR code',
      tabPassword: 'Email & password',
      qrHint: 'Scan with a phone signed in to GPT-GOD, then approve on the phone.',
      qrScanned: 'Scanned. Tap "Approve" on your phone.',
      qrExpired: 'QR code expired',
      qrRejected: 'Declined on the phone',
      qrRefresh: 'New code',
      qrOpen: 'No phone? Open in a browser',
      qrCode: 'Code',
      qrLoading: 'Generating QR code…',
      email: 'Email',
      password: 'Password',
      signIn: 'Sign in',
      signingIn: 'Signing in…',
      signedInAs: 'Signed in',
      balance: 'Credits',
      group: 'Group',
      groupHint: 'The model list and price multiplier follow the group.',
      models: '{count} models added',
      noModels: 'This group has no chat models right now',
      lastSync: 'Synced {time}',
      syncNow: 'Sync now',
      syncing: 'Syncing…',
      signOut: 'Sign out',
      working: 'Working…',
      recharge: 'Top up',
    }

    const style = document.createElement('style')
    style.dataset.plugin = 'dsh-gptgod'
    style.textContent = `
      .gptgod-card{list-style:none;margin:16px 0;padding:16px;border:1px solid var(--dsw-alias-border-l2);border-radius:12px;background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-primary);display:flex;flex-direction:column;gap:12px;font-size:13px;line-height:20px}
      .gptgod-head{display:flex;align-items:baseline;justify-content:space-between;gap:12px}
      .gptgod-title{margin:0;font-size:14px;font-weight:600}
      .gptgod-muted{margin:0;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px}
      .gptgod-error{margin:0;color:var(--dsw-alias-state-error-primary);font-size:12px;line-height:18px;word-break:break-word}
      .gptgod-qr{display:flex;gap:16px;align-items:center}
      .gptgod-qr-img{width:168px;height:168px;flex:none;padding:8px;border-radius:8px;background:#fff;box-sizing:border-box}
            .gptgod-qr-side{display:flex;flex-direction:column;gap:8px;min-width:0}
      .gptgod-code{font-family:var(--ds-font-family-code);font-size:16px;letter-spacing:2px}
      .gptgod-form{display:flex;flex-direction:column;gap:8px;max-width:360px}
      .gptgod-row{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
      .gptgod-grid{display:grid;grid-template-columns:auto 1fr;gap:6px 16px;align-items:center}
      .gptgod-grid dt{color:var(--dsw-alias-label-secondary)}
      .gptgod-grid dd{margin:0;min-width:0}
      .gptgod-select{height:28px;max-width:100%;padding:0 8px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font-size:13px}
      .gptgod-routes{margin:0;padding:0;list-style:none;display:flex;flex-wrap:wrap;gap:6px}
      .gptgod-routes li{padding:0 8px;border:1px solid var(--dsw-alias-border-l2);border-radius:999px;font-size:12px;line-height:22px;color:var(--dsw-alias-label-secondary)}
      .gptgod-link{color:inherit;text-decoration:underline;text-underline-offset:2px}
    `
    document.head.appendChild(style)

    // MD5 of the UTF-8 password, computed here so the plain password never leaves
    // this page: GPT-GOD's login takes the MD5, and the host only ever sees that.
    function md5(text) {
      const bytes = new TextEncoder().encode(text)
      const words = new Uint32Array((((bytes.length + 8) >>> 6) + 1) * 16)
      for (let i = 0; i < bytes.length; i++) words[i >> 2] |= bytes[i] << ((i % 4) * 8)
      words[bytes.length >> 2] |= 0x80 << ((bytes.length % 4) * 8)
      words[words.length - 2] = bytes.length * 8
      const S = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21]
      const K = Array.from({ length: 64 }, (_, i) => (Math.abs(Math.sin(i + 1)) * 2 ** 32) >>> 0)
      let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476
      for (let off = 0; off < words.length; off += 16) {
        let a = a0, b = b0, c = c0, d = d0
        for (let i = 0; i < 64; i++) {
          let f, g
          if (i < 16) { f = (b & c) | (~b & d); g = i }
          else if (i < 32) { f = (d & b) | (~d & c); g = (5 * i + 1) % 16 }
          else if (i < 48) { f = b ^ c ^ d; g = (3 * i + 5) % 16 }
          else { f = c ^ (b | ~d); g = (7 * i) % 16 }
          const s = S[(i >> 4) * 4 + (i % 4)]
          const sum = (a + f + K[i] + words[off + g]) >>> 0
          a = d; d = c; c = b
          b = (b + ((sum << s) | (sum >>> (32 - s)))) >>> 0
        }
        a0 = (a0 + a) >>> 0; b0 = (b0 + b) >>> 0; c0 = (c0 + c) >>> 0; d0 = (d0 + d) >>> 0
      }
      return [a0, b0, c0, d0].map(w => Array.from({ length: 4 }, (_, i) => ((w >>> (i * 8)) & 0xff).toString(16).padStart(2, '0')).join('')).join('')
    }

    /** Only http(s) links are rendered; anything else from the host is dropped. */
    function safeHref(url) {
      try {
        const parsed = new URL(url)
        return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.href : undefined
      } catch {
        return undefined
      }
    }

    /** The host's SVG as an image: an <img> never runs script, whatever the markup holds. */
    function svgSrc(svg) {
      return typeof svg === 'string' && svg.startsWith('<svg')
        ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
        : undefined
    }

    function clockTime(ms) {
      if (!ms) return ''
      return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    }

    function createCard({ call, t }) {
      function QrPane({ refresh }) {
        const [qr, setQr] = useState(null)
        const [state, setState] = useState('loading')
        const [error, setError] = useState(null)
        const alive = useRef(true)

        const generate = useCallback(async () => {
          setState('loading')
          setError(null)
          const result = await call('qrStart').catch(e => ({ ok: false, error: e.message }))
          if (!alive.current) return
          if (!result.ok) {
            setError(result.error)
            setState('error')
            return
          }
          setQr(result)
          setState('pending')
        }, [])

        useEffect(() => {
          alive.current = true
          void generate()
          return () => { alive.current = false }
        }, [generate])

        useEffect(() => {
          if (state !== 'pending' && state !== 'scanned') return undefined
          const timer = setInterval(async () => {
            const result = await call('qrPoll').catch(e => ({ status: 'pending', error: e.message }))
            if (!alive.current) return
            if (result.status === 'approved') {
              setState('approved')
              refresh()
            } else if (result.status === 'expired' || result.status === 'rejected') {
              setState(result.status)
            } else if (result.status === 'scanned') {
              setState('scanned')
            } else if (result.status === 'error') {
              setError(result.error)
              setState('error')
            }
          }, QR_POLL_MS)
          return () => clearInterval(timer)
        }, [state, refresh])

        if (state === 'loading') return h('p', { className: 'gptgod-muted' }, t('qrLoading'))
        if (state === 'approved') return h('p', { className: 'gptgod-muted' }, t('signingIn'))
        const ended = state === 'expired' || state === 'rejected' || state === 'error'
        return h('div', { className: 'gptgod-qr' },
          qr && !ended && svgSrc(qr.svg) ? h('img', { className: 'gptgod-qr-img', src: svgSrc(qr.svg), alt: qr.code, width: 168, height: 168 }) : null,
          h('div', { className: 'gptgod-qr-side' },
            ended
              ? h('p', { className: state === 'error' ? 'gptgod-error' : 'gptgod-muted' },
                state === 'error' ? error : t(state === 'expired' ? 'qrExpired' : 'qrRejected'))
              : h('p', { className: 'gptgod-muted' }, t(state === 'scanned' ? 'qrScanned' : 'qrHint')),
            qr && !ended ? h('div', null,
              h('span', { className: 'gptgod-muted' }, `${t('qrCode')} `),
              h('span', { className: 'gptgod-code' }, qr.code)) : null,
            qr && !ended && safeHref(qr.url) ? h('a', { className: 'gptgod-link gptgod-muted', href: safeHref(qr.url), target: '_blank', rel: 'noreferrer noopener' }, t('qrOpen')) : null,
            ended ? h('div', null, h(Button, { variant: 'outline', size: 'sm', onClick: generate }, t('qrRefresh'))) : null,
          ))
      }

      function PasswordPane({ refresh }) {
        const [email, setEmail] = useState('')
        const [password, setPassword] = useState('')
        const [pending, setPending] = useState(false)
        const [error, setError] = useState(null)
        const submit = async (event) => {
          event.preventDefault()
          setPending(true)
          setError(null)
          const result = await call('passwordLogin', { email, passwordMd5: md5(password) })
            .catch(e => ({ ok: false, error: e.message }))
          setPending(false)
          setPassword('')
          if (result.ok) refresh()
          else setError(result.error)
        }
        return h('form', { className: 'gptgod-form', onSubmit: submit },
          h(Input, { type: 'email', autoComplete: 'username', placeholder: t('email'), value: email, onChange: e => setEmail(e.target.value), disabled: pending }),
          h(Input, { type: 'password', autoComplete: 'current-password', placeholder: t('password'), value: password, onChange: e => setPassword(e.target.value), disabled: pending }),
          error ? h('p', { className: 'gptgod-error' }, error) : null,
          h('div', null, h(Button, { variant: 'primary', size: 'sm', type: 'submit', disabled: pending }, pending ? t('signingIn') : t('signIn'))))
      }

      function SignedIn({ status, refresh }) {
        const [action, setAction] = useState(null)
        const [error, setError] = useState(null)
        const run = async (name, method, args) => {
          setAction(name)
          setError(null)
          const result = await call(method, args).catch(e => ({ ok: false, error: e.message }))
          setAction(null)
          if (!result.ok) setError(result.error)
          refresh()
        }
        const busy = action !== null || status.busy
        const groups = status.groups.length > 0 ? status.groups : [{ code: status.group, name: status.group }]
        return h(React.Fragment, null,
          h('dl', { className: 'gptgod-grid' },
            h('dt', null, t('signedInAs')),
            h('dd', null, status.email ?? '—'),
            status.balance === null ? null : h('dt', null, t('balance')),
            status.balance === null ? null : h('dd', { className: 'gptgod-row' },
              String(status.balance),
              safeHref(status.site) ? h('a', { className: 'gptgod-link gptgod-muted', href: safeHref(status.site), target: '_blank', rel: 'noreferrer noopener' }, t('recharge')) : null),
            h('dt', null, t('group')),
            h('dd', null,
              h('select', {
                className: 'gptgod-select',
                value: status.group ?? '',
                disabled: busy,
                onChange: e => run('group', 'selectGroup', { group: e.target.value }),
              }, groups.map(g => h('option', { key: g.code, value: g.code },
                g.multiplier && g.multiplier !== 1 ? `${g.name}（×${g.multiplier}）` : g.name))))),
          h('p', { className: 'gptgod-muted' }, t('groupHint')),
          status.routes.length === 0
            ? h('p', { className: 'gptgod-muted' }, status.lastSyncAt ? t('noModels') : t('working'))
            : h('div', { className: 'gptgod-form' },
              h('span', null, t('models', { count: status.modelCount })),
              h('ul', { className: 'gptgod-routes' }, status.routes.map(r => h('li', { key: r.id }, `${r.displayName} · ${r.models}`)))),
          error || status.lastError ? h('p', { className: 'gptgod-error' }, error || status.lastError) : null,
          h('div', { className: 'gptgod-row' },
            h(Button, { variant: 'outline', size: 'sm', disabled: busy, onClick: () => run('sync', 'syncNow', {}) },
              action === 'sync' ? t('syncing') : t('syncNow')),
            h(Button, { variant: 'ghost', size: 'sm', disabled: busy, onClick: () => run('logout', 'logout', {}) }, t('signOut')),
            status.lastSyncAt ? h('span', { className: 'gptgod-muted' }, t('lastSync', { time: clockTime(status.lastSyncAt) })) : null))
      }

      return function GptgodCard() {
        const [status, setStatus] = useState(null)
        const [error, setError] = useState(null)
        const [tab, setTab] = useState('qr')
        const refresh = useCallback(() => {
          call('status').then(setStatus, e => setError(e.message))
        }, [])
        useEffect(() => { refresh() }, [refresh])
        useEffect(() => {
          if (!status?.busy) return undefined
          const timer = setTimeout(refresh, BUSY_POLL_MS)
          return () => clearTimeout(timer)
        }, [status, refresh])

        let body
        if (status === null) {
          body = error ? h('p', { className: 'gptgod-error' }, error) : h('p', { className: 'gptgod-muted' }, t('working'))
        } else if (status.signedIn) {
          body = h(SignedIn, { status, refresh })
        } else {
          body = h(React.Fragment, null,
            h(SegmentedTabs, {
              size: 'sm', label: t('title'), value: tab, onChange: setTab,
              items: [
                { value: 'qr', label: t('tabQr'), id: 'gptgod-tab-qr' },
                { value: 'password', label: t('tabPassword'), id: 'gptgod-tab-password' },
              ],
            }),
            tab === 'qr' ? h(QrPane, { refresh }) : h(PasswordPane, { refresh }),
            status.lastError ? h('p', { className: 'gptgod-error' }, status.lastError) : null)
        }
        return h('section', { className: 'gptgod-card', 'aria-label': t('title') },
          h('div', { className: 'gptgod-head' },
            h('h3', { className: 'gptgod-title' }, t('title'))),
          status?.signedIn ? null : h('p', { className: 'gptgod-muted' }, t('intro')),
          body)
      }
    }

    const inject = ['slots', 'connection', 'locale']

    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(LOCALE_NS, { zh, en }), 'gptgod: locale')
      const t = ctx.locale.bind(LOCALE_NS)
      const connection = ctx.connection
      const call = async (method, args = {}) => {
        const response = await connection.rpc.call('/api', `gptgod/${method}`, { args })
        if (!response.ok) throw new Error(response.error?.message || `gptgod/${method} failed`)
        return response.value
      }
      const Card = createCard({ call, t })
      ctx.slots.inject('settings.models.footer', () => ctx.slots.register(
        { name: 'settings.models.footer', id: 'gptgod.account', order: 10, label: () => t('title') },
        Card,
      ))
    }

    exports.apply = apply
    exports.inject = inject
    exports.name = 'dsh-gptgod-client'
    return module.exports
  },
})
