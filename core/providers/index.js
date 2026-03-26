'use strict';

/**
 * core/providers/index.js
 * Provider registry — resolves, instantiates, and runs providers
 * with automatic fallback when a provider is unavailable or exhausted.
 */

const { getConfig } = require('../db');
const { ClaudeCodeProvider } = require('./claude-code');
const { AnthropicProvider }  = require('./anthropic');
const { OpenAIProvider }     = require('./openai');

const PROVIDER_MAP = {
  'claude-code': ClaudeCodeProvider,
  'anthropic':   AnthropicProvider,
  'openai':      OpenAIProvider,
};

const PROVIDER_NAMES = Object.keys(PROVIDER_MAP);

/**
 * Build provider options from agent config + creds.
 */
function buildProviderOpts(name, creds, overrides = {}) {
  const allowedDirs = getConfig('allowed_work_dirs', '~/projects');
  const timeoutSec  = parseInt(getConfig('execution_timeout_sec', '600'), 10);
  const workDir     = (allowedDirs || '~/projects')
    .split(',')[0].trim().replace('~', process.env.HOME);

  const base = {
    timeoutMs:   timeoutSec * 1000,
    workDir,
    allowedDirs,
    ...overrides,
  };

  switch (name) {
    case 'anthropic': {
      const apiKey = creds?.get?.('ANTHROPIC_API_KEY') || process.env.ANTHROPIC_API_KEY || null;
      const model  = getConfig('anthropic_model', undefined);
      return { ...base, apiKey, ...(model ? { model } : {}) };
    }

    case 'openai': {
      const apiKey  = creds?.get?.('OPENAI_API_KEY') || process.env.OPENAI_API_KEY || null;
      const model   = getConfig('openai_model', undefined);
      const apiBase = getConfig('openai_api_base', undefined);
      return {
        ...base,
        apiKey,
        ...(model   ? { model }   : {}),
        ...(apiBase ? { apiBase } : {}),
      };
    }

    case 'claude-code':
    default:
      return base;
  }
}

/**
 * Create a provider instance by name.
 */
function createProvider(name, creds, overrides = {}) {
  const Ctor = PROVIDER_MAP[name];
  if (!Ctor) {
    throw new Error(`Unknown provider: "${name}". Available: ${PROVIDER_NAMES.join(', ')}`);
  }
  const opts = buildProviderOpts(name, creds, overrides);
  return new Ctor(opts);
}

/**
 * Get the ordered provider chain: [primary, ...fallbacks].
 * Reads from config: ai_provider, ai_provider_fallback
 */
function getProviderChain(creds) {
  const primary   = getConfig('ai_provider', 'claude-code');
  const fallbacks = getConfig('ai_provider_fallback', '')
    .split(',')
    .map(s => s.trim())
    .filter(s => s && PROVIDER_MAP[s]);

  const chain = [primary, ...fallbacks.filter(f => f !== primary)];
  return chain.map(name => createProvider(name, creds));
}

const MAX_RATE_LIMIT_RETRIES = 2;
const MAX_RATE_LIMIT_WAIT    = 120;
const LOW_BALANCE_STRIKES    = 2;

const _lowBalanceCounts = {};

function sleep(sec) {
  console.log(`\x1b[33m[provider]\x1b[0m Waiting ${sec}s for rate limit to reset...`);
  return new Promise(r => setTimeout(r, sec * 1000));
}

/**
 * Run a prompt through the provider chain with auto-fallback.
 * Tries each provider in order. Falls back if:
 *   - provider.check() says not available
 *   - provider.run() throws with err.isTokenExhausted = true
 *   - provider.run() throws a non-retryable error (optional: fallbackOnError config)
 *
 * Rate-limit handling:
 *   - If a provider returns a retry-after hint, sleeps and retries (up to MAX_RATE_LIMIT_RETRIES)
 *   - If a provider hits low-balance errors LOW_BALANCE_STRIKES times, it is disabled for the session
 *
 * @param {string} prompt
 * @param {number} taskId
 * @param {object} creds       - CredStore instance
 * @param {object} [overrides] - provider option overrides
 * @returns {Promise<{output: string, tokenUsage: object|null, provider: string}>}
 */
async function runWithFallback(prompt, taskId, creds, overrides = {}) {
  const chain = getProviderChain(creds);
  const fallbackOnError = getConfig('ai_fallback_on_error', 'true') === 'true';
  const errors = [];

  for (let i = 0; i < chain.length; i++) {
    const provider = chain[i];
    const isLast   = i === chain.length - 1;

    // Skip providers that have hit low-balance too many times this session
    if ((_lowBalanceCounts[provider.name] || 0) >= LOW_BALANCE_STRIKES) {
      const reason = `${provider.name}: disabled this session (low balance — ${_lowBalanceCounts[provider.name]} strikes)`;
      console.log(`\x1b[33m[provider]\x1b[0m Skipping ${provider.name} — low balance (${_lowBalanceCounts[provider.name]} prior failures)`);
      errors.push(reason);
      if (isLast) break;
      continue;
    }

    // Pre-flight check
    const status = provider.check();
    if (!status.available) {
      const reason = `${provider.name}: ${status.reason}`;
      console.log(`\x1b[33m[provider]\x1b[0m Skipping ${provider.name} — ${status.reason}`);
      errors.push(reason);
      if (isLast) break;
      continue;
    }

    let retries = 0;

    while (retries <= MAX_RATE_LIMIT_RETRIES) {
      try {
        const label = retries > 0 ? ' (retry)' : i > 0 ? ' (fallback)' : '';
        console.log(`\x1b[36m[provider]\x1b[0m Using: ${provider.name}${label}`);
        const result = await provider.run(prompt, taskId);
        return { ...result, provider: provider.name };
      } catch (err) {
        if (err.isTokenExhausted) {
          // Track low-balance strikes
          if (err.isLowBalance) {
            _lowBalanceCounts[provider.name] = (_lowBalanceCounts[provider.name] || 0) + 1;
            console.log(`\x1b[33m[provider]\x1b[0m ${provider.name} low balance (strike ${_lowBalanceCounts[provider.name]}/${LOW_BALANCE_STRIKES})`);
          }

          // Sleep and retry if we have a retry-after hint and haven't exhausted retries
          if (err.retryAfterSec && retries < MAX_RATE_LIMIT_RETRIES && !err.isLowBalance) {
            const waitSec = Math.min(err.retryAfterSec + 1, MAX_RATE_LIMIT_WAIT);
            await sleep(waitSec);
            retries++;
            continue;
          }

          errors.push(`${provider.name}: ${err.message}`);
          console.log(`\x1b[33m[provider]\x1b[0m ${provider.name} token/rate limit hit — falling back...`);
          break;
        }

        errors.push(`${provider.name}: ${err.message}`);

        if (fallbackOnError && !isLast) {
          console.log(`\x1b[33m[provider]\x1b[0m ${provider.name} failed — trying next provider...`);
          break;
        }

        throw err;
      }
    }
  }

  throw new Error(
    `All providers exhausted.\n${errors.map((e, i) => `  ${i + 1}. ${e}`).join('\n')}`
  );
}

/**
 * Get status info for all configured providers (for --status dashboard).
 */
function getProviderStatus(creds) {
  const primary   = getConfig('ai_provider', 'claude-code');
  const fallbacks = getConfig('ai_provider_fallback', '');

  return PROVIDER_NAMES.map(name => {
    const provider = createProvider(name, creds);
    const status   = provider.check();
    const isPrimary  = name === primary;
    const isFallback = fallbacks.includes(name);

    return {
      name,
      available: status.available,
      reason:    status.reason || null,
      role:      isPrimary ? 'primary' : isFallback ? 'fallback' : 'disabled',
    };
  });
}

module.exports = {
  PROVIDER_NAMES,
  createProvider,
  getProviderChain,
  runWithFallback,
  getProviderStatus,
};
