'use strict';

/**
 * modules/plantoken.js
 * Issues and verifies GUID-based plan tokens to prevent prompt injection.
 *
 * Security model:
 *   - At PLAN time: a UUID is issued via API Gateway → Lambda → DynamoDB,
 *     bound to the Jira ticket key and a hash of its current description.
 *   - At EXECUTE time: the agent reads the token from the Jira description,
 *     calls the verify endpoint, and aborts if the token is missing, invalid,
 *     or if the ticket content has changed since planning.
 *
 * This prevents:
 *   1. Tickets that never went through the planning phase from being executed.
 *   2. Modifications to a ticket between plan and execute (prompt injection).
 *
 * Config keys (set via node agent.js --set):
 *   plan-token-endpoint   API Gateway base URL (feature disabled if unset)
 *   plan-token-api-key    x-api-key header value for API Gateway (optional)
 */

const crypto   = require('crypto');
const { getConfig } = require('../core/db');

// ----------------------------------------------------------------
// Config helpers
// ----------------------------------------------------------------

function getEndpoint() {
  return (getConfig('plan_token_endpoint') || '').replace(/\/+$/, '');
}

function getApiKey() {
  return getConfig('plan_token_api_key') || '';
}

/** Returns true when the feature is active (endpoint is configured). */
function isEnabled() {
  return !!getEndpoint();
}

// ----------------------------------------------------------------
// Canonical description hash
//
// Strips the two agent-managed header lines before hashing so that
// routine agent updates (token usage counter, token header itself)
// do not invalidate the hash on the next execution.
// ----------------------------------------------------------------

function canonicalHash(descriptionText) {
  const stable = (descriptionText || '')
    .split('\n')
    .filter(line => {
      const t = line.trim();
      return !t.startsWith('AGENT-PLAN-TOKEN:') && !t.startsWith('AI Token Usage:');
    })
    .join('\n')
    .trim();

  return crypto.createHash('sha256').update(stable).digest('hex');
}

// ----------------------------------------------------------------
// Internal fetch wrapper
// ----------------------------------------------------------------

async function apiFetch(method, path, body, apiKey) {
  const { default: fetch } = await import('node-fetch');
  const endpoint = getEndpoint();

  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers['x-api-key'] = apiKey;

  const opts = { method, headers };
  if (body !== null && body !== undefined) opts.body = JSON.stringify(body);

  const res  = await fetch(`${endpoint}${path}`, opts);
  const text = await res.text();

  if (!res.ok) throw new Error(`Plan token API error (${res.status}): ${text}`);
  return text ? JSON.parse(text) : null;
}

// ----------------------------------------------------------------
// Issue a token (plan time)
// ----------------------------------------------------------------

/**
 * Issues a new plan token for the given ticket and description.
 * Returns the tokenId string, or null if the feature is not configured.
 */
async function issueToken(jiraKey, descriptionText) {
  if (!isEnabled()) return null;

  const data = await apiFetch(
    'POST', '/tokens',
    { jiraKey, descriptionHash: canonicalHash(descriptionText) },
    getApiKey()
  );

  console.log(`\x1b[36m[plantoken]\x1b[0m Token issued for ${jiraKey}: ${data.tokenId}`);
  return data.tokenId;
}

// ----------------------------------------------------------------
// Verify a token (execution time)
// ----------------------------------------------------------------

/**
 * Verifies the plan token against the live DynamoDB record.
 * Returns { valid: true } or { valid: false, reason: string }.
 *
 * If the feature is not configured, returns { valid: true, skipped: true }.
 * If the API call itself fails, throws — callers should treat that as a
 * security failure (fail closed).
 */
async function verifyToken(jiraKey, tokenId, currentDescriptionText) {
  if (!isEnabled()) {
    console.warn('\x1b[33m[plantoken]\x1b[0m plan_token_endpoint not configured — verification skipped.');
    return { valid: true, skipped: true };
  }

  if (!tokenId) {
    return { valid: false, reason: 'No AGENT-PLAN-TOKEN found in ticket description' };
  }

  const descHash = canonicalHash(currentDescriptionText);
  const qs       = `jiraKey=${encodeURIComponent(jiraKey)}&descriptionHash=${encodeURIComponent(descHash)}`;

  const data = await apiFetch(
    'GET', `/tokens/${encodeURIComponent(tokenId)}?${qs}`,
    null, getApiKey()
  );

  return data; // { valid, reason? }
}

// ----------------------------------------------------------------
// Token extraction / header formatting
// ----------------------------------------------------------------

/**
 * Extracts the AGENT-PLAN-TOKEN UUID from plain-text description.
 * Returns the UUID string or null if not present.
 */
function extractToken(descriptionText) {
  const match = (descriptionText || '').match(
    /^AGENT-PLAN-TOKEN:\s*([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\s*$/im
  );
  return match ? match[1] : null;
}

/** Returns the header string to write into the Jira description. */
function tokenHeaderLine(tokenId) {
  return `AGENT-PLAN-TOKEN: ${tokenId}`;
}

module.exports = {
  isEnabled,
  issueToken,
  verifyToken,
  extractToken,
  tokenHeaderLine,
  canonicalHash,
};
