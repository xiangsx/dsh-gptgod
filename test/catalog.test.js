import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  allRouteIds, buildProviders, FALLBACK_CONTEXT_WINDOW, FALLBACK_MAX_TOKENS, formatOf, isChatModel, modelProfile,
} from '../lib/catalog.js'

const OPTIONS = {
  prefix: 'gptgod',
  displayName: 'GPT-GOD',
  modelBaseURL: 'https://gptgod.online/api/',
  credentialRef: 'GPTGOD_DEVICE_TOKEN',
}

// Shapes copied from production `/user/info?lite=1` rows (2026-12-01).
const claudeFable = {
  model: 'claude-fable-5',
  cap: {
    preferred_format: 'claude', status: 'partial', context_window: 1_000_000, max_output_tokens: 128000,
    temperature: -1, vision: -1, reasoning: 1,
    by_format: {
      claude: { status: 'ok', max_output_tokens: 128000, reasoning: 1, reasoning_shape: 'adaptive', vision: 1, temperature: -1 },
      openai: { status: 'error', vision: -1 },
    },
  },
}
const gptOss = {
  model: 'gpt-oss-20b',
  file_accept: 'image/*',
  cap: {
    preferred_format: 'openai', status: 'ok', context_window: 131072, max_output_tokens: 32768,
    max_tokens_param: 'max_tokens', reasoning: 1, reasoning_param: 1, reasoning_style: 'reasoning_content',
    by_format: { openai: { status: 'ok', max_tokens_param: 'max_tokens', reasoning: 1 } },
  },
}
const gpt5 = { model: 'gpt-5.5', cap: { preferred_format: 'responses', status: 'ok', context_window: 400000, max_output_tokens: 128000, reasoning: 1 } }
const gemini = { model: 'gemini-3-pro', cap: { preferred_format: 'gemini', status: 'ok', vision: 1 } }

test('non-chat, hidden and rejected rows are left out', () => {
  assert.equal(isChatModel({ model: 'gpt-image-1', kind: 'image' }), false)
  assert.equal(isChatModel({ model: 'tts-1', hiddenInSelect: true }), false)
  assert.equal(isChatModel({ model: 'x', cap: { status: 'failed' } }), false)
  // `error` is channel trouble during the probe, not a verdict on the model.
  assert.equal(isChatModel({ model: 'x', cap: { status: 'error' } }), true)
  assert.equal(isChatModel({ model: 'unprobed' }), true)
  assert.equal(isChatModel({ model: '*' }), false)
  // Ids end up in the user's profile file.
  assert.equal(isChatModel({ model: 'a\nb' }), false)
  assert.equal(isChatModel({ model: 'x'.repeat(129) }), false)
  assert.equal(isChatModel({ model: 'with space' }), false)
})

test('models split into one route per gateway format', () => {
  const providers = buildProviders([claudeFable, gptOss, gpt5, gemini, { model: 'dall-e-3', kind: 'image' }], OPTIONS)
  assert.deepEqual(Object.keys(providers), ['gptgod', 'gptgod-claude', 'gptgod-gpt', 'gptgod-gemini'])
  assert.deepEqual(
    Object.fromEntries(Object.entries(providers).map(([id, p]) => [id, [p.api, p.baseURL, p.apiKeyEnv]])),
    {
      gptgod: ['openai-completions', 'https://gptgod.online/api/v1', 'GPTGOD_DEVICE_TOKEN'],
      'gptgod-claude': ['anthropic-messages', 'https://gptgod.online/api', 'GPTGOD_DEVICE_TOKEN'],
      'gptgod-gpt': ['openai-responses', 'https://gptgod.online/api/v1', 'GPTGOD_DEVICE_TOKEN'],
      'gptgod-gemini': ['google-generative-ai', 'https://gptgod.online/api/v1beta', 'GPTGOD_DEVICE_TOKEN'],
    },
  )
  assert.equal(providers['gptgod-claude'].displayName, 'GPT-GOD · Claude')
  assert.deepEqual(providers.gptgod.compat, { supportsDeveloperRole: false })
  assert.equal(providers['gptgod-claude'].compat, undefined)
})

test('a preferred format that did not probe ok is not used', () => {
  // Production default group, 2026-12-01: preferred claude, claude failed, /v1/messages 404.
  const failedClaude = {
    model: 'claude-sonnet-4-6',
    cap: { preferred_format: 'claude', status: 'error', by_format: { claude: { status: 'failed' }, openai: { status: 'error' } } },
  }
  assert.equal(formatOf(failedClaude), 'openai')
  const otherOk = { model: 'x', cap: { preferred_format: 'gemini', by_format: { gemini: { status: 'error' }, responses: { status: 'ok' } } } }
  assert.equal(formatOf(otherOk), 'responses')
  assert.equal(formatOf(claudeFable), 'claude')
  // Never probed: trust the preference.
  assert.equal(formatOf(gemini), 'gemini')
  assert.equal(formatOf({ model: 'y' }), 'openai')
})

test('Claude rows carry the thinking shape and temperature verdict of the claude format', () => {
  const profile = modelProfile(claudeFable, 'claude')
  assert.deepEqual(profile.compat, { forceAdaptiveThinking: true, supportsTemperature: false })
  // Per-format vision wins over the top-level openai-probe verdict.
  assert.deepEqual(profile.input, ['text', 'image'])
  // No `off`: with it, picking no effort sends `thinking: disabled`, which adaptive Claude refuses.
  assert.deepEqual(profile.reasoningEfforts, { low: 'low', medium: 'medium', high: 'high' })
  const budgetShape = modelProfile({
    model: 'claude-sonnet-4-5', cap: { preferred_format: 'claude', by_format: { claude: { status: 'ok', reasoning: 1, reasoning_shape: 'enabled' } } },
  }, 'claude')
  assert.deepEqual(budgetShape.reasoningEfforts, { off: null, low: 'low', medium: 'medium', high: 'high' })
  assert.equal(profile.contextWindow, 1_000_000)
  assert.equal(profile.maxTokens, 128000)
})

test('Chat Completions rows get effort levels only when reasoning_effort is accepted', () => {
  const accepted = modelProfile(gptOss, 'openai')
  assert.deepEqual(accepted.compat, { maxTokensField: 'max_tokens' })
  assert.ok(accepted.reasoningEfforts)
  // Vision unprobed, but the website accepts image uploads for it.
  assert.deepEqual(accepted.input, ['text', 'image'])

  const thinksAnyway = { model: 'r1', cap: { preferred_format: 'openai', reasoning: 1, reasoning_style: 'think_tag' } }
  assert.equal(modelProfile(thinksAnyway, 'openai').reasoningEfforts, undefined)
})

test('missing capacities fall back to small values, and output never exceeds context', () => {
  const bare = modelProfile({ model: 'mystery' }, 'openai')
  assert.equal(bare.contextWindow, FALLBACK_CONTEXT_WINDOW)
  assert.equal(bare.maxTokens, FALLBACK_MAX_TOKENS)
  assert.equal(bare.input, undefined)
  const tiny = modelProfile({ model: 'tiny', cap: { context_window: 8000, max_output_tokens: 32000 } }, 'openai')
  assert.equal(tiny.maxTokens, 8000)
})

test('duplicates collapse and an empty group yields no routes', () => {
  const providers = buildProviders([gpt5, gpt5], OPTIONS)
  assert.equal(providers['gptgod-gpt'].models.length, 1)
  assert.deepEqual(buildProviders([], OPTIONS), {})
  assert.deepEqual(buildProviders(undefined, OPTIONS), {})
})

test('owned route ids cover every format', () => {
  assert.deepEqual(allRouteIds('gptgod'), ['gptgod', 'gptgod-claude', 'gptgod-gpt', 'gptgod-gemini'])
})
