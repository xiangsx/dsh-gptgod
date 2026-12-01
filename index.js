/**
 * dsh-gptgod — sign in to GPT-GOD from DeepSeek Harness and use its models.
 *
 * Host half. The sign-in card on the Models page (client.js) drives it through
 * the Remote methods below; the models themselves are ordinary `llm-pi-ai`
 * provider routes this plugin writes into the profile's settings, so they show
 * up in the native model picker and use DeepSeek Harness's own adapters.
 */

import { readFileSync } from 'node:fs'
import { platform } from 'node:os'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { GptgodAccount } from './lib/account.js'
import { GptgodApi } from './lib/api.js'
import { resolveConfig } from './lib/config.js'

export const name = 'gptgod'
export const inject = ['credentials', 'settings']

const { version } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'))

/** The OS part of the User-Agent, worded so the website's login list can name it. */
const UA_OS = { darwin: 'Macintosh; Mac OS X', win32: 'Windows', linux: 'Linux' }[platform()] ?? platform()

const REMOTE_METHODS = ['status', 'qrStart', 'qrPoll', 'passwordLogin', 'selectGroup', 'syncNow', 'logout']

/**
 * The Remote service for one account controller. Methods return result objects
 * instead of throwing: the gateway folds an unclassified throw into a generic
 * internal error, and the card needs the message.
 */
function remoteServiceFor(account) {
  return class GptgodRemote extends TypertRemoteService {
    constructor(ctx) {
      super(ctx, 'gptgod')
      // Source-mode Remote metadata, applied without a decorator build step.
      for (const method of REMOTE_METHODS) {
        Remote(this[method], {
          name: method, private: false, static: false,
          addInitializer: initialize => initialize.call(this),
        })
      }
    }

    status() { return account.status() }
    qrStart() { return account.qrStart() }
    qrPoll() { return account.qrPoll() }
    passwordLogin(email, passwordMd5) { return account.passwordLogin(email, passwordMd5) }
    selectGroup(group) { return account.selectGroup(group) }
    syncNow() { return account.syncNow() }
    logout() { return account.logout() }
  }
}

export function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig)
  if (config.insecure) {
    ctx.logger.warn(`gptgod: ${config.apiBase} is plain http; sign-in and model requests are not encrypted`)
  }
  const api = new GptgodApi({ apiBase: config.apiBase, userAgent: `dsh-gptgod/${version} (${UA_OS})` })
  const account = new GptgodAccount({
    api,
    credentials: ctx.credentials,
    settings: ctx.settings,
    config,
    version,
    logger: { info: (...a) => ctx.logger.info(...a), warn: (...a) => ctx.logger.warn(...a) },
  })
  ctx.effect(() => account.start(), 'gptgod: account lifecycle')
  ctx.plugin(remoteServiceFor(account))
}
