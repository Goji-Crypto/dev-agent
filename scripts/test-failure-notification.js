#!/usr/bin/env node
'use strict';

/**
 * scripts/test-failure-notification.js
 *
 * Simulates a task execution failure to verify the error notification path.
 *
 * - Calls notifyTaskFailed() with a synthetic error
 * - Verifies the notification is logged to SQLite with status='sent' or 'failed'
 * - Prints PASS / FAIL with details
 *
 * Usage:
 *   AGENT_MASTER_KEY=<passphrase> node scripts/test-failure-notification.js
 *   -- or --
 *   node scripts/test-failure-notification.js   (uses cached session)
 */

const fs   = require('fs');
const path = require('path');
const os   = require('os');

// ── resolve paths ─────────────────────────────────────────────────────────────
const rootDir = path.resolve(__dirname, '..');
process.chdir(rootDir);

const { getDb, getConfig } = require('../core/db');
const { CredStore }        = require('../core/creds');
const { notifyTaskFailed } = require('../modules/notify');

const SESSION_DIR  = process.env.XDG_RUNTIME_DIR || `/tmp/.dev-agent-${os.userInfo().uid}`;
const SESSION_FILE = path.join(SESSION_DIR, 'session');

function loadPassphrase() {
  if (process.env.AGENT_MASTER_KEY) return process.env.AGENT_MASTER_KEY;
  if (fs.existsSync(SESSION_FILE)) return fs.readFileSync(SESSION_FILE, 'utf8').trim();
  return null;
}

async function run() {
  const passphrase = loadPassphrase();
  if (!passphrase) {
    console.error('[error] No passphrase found. Set AGENT_MASTER_KEY or run agent.js first.');
    process.exit(1);
  }

  const db = getDb();
  let creds;
  try {
    creds = new CredStore(db, passphrase);
    creds.get('JIRA_API_TOKEN');
  } catch {
    console.error('[error] Invalid master passphrase.');
    process.exit(1);
  }

  const TEST_KEY   = 'TT-FAIL-TEST';
  const TEST_SUM   = '[TEST] Simulated failure — nonexistent directory scenario';
  const TEST_ERR   = 'SIMULATED: Claude Code exited with code 1 (nonexistent work dir /tmp/nonexistent-dir-xyz)';

  console.log('\n\x1b[36m[test]\x1b[0m Simulating task failure notification...');
  console.log(`       Ticket:  ${TEST_KEY}`);
  console.log(`       Summary: ${TEST_SUM}`);
  console.log(`       Error:   ${TEST_ERR}\n`);

  // Record row count before
  const before = db.prepare(
    `SELECT COUNT(*) as cnt FROM notifications WHERE payload LIKE ?`
  ).get(`%${TEST_KEY}%`);

  // Fire the failure notification (same path executor uses on failure)
  await notifyTaskFailed(TEST_KEY, TEST_SUM, TEST_ERR, creds);

  // Verify it was logged
  const after = db.prepare(
    `SELECT id, event, channel, payload, status, sent_at
     FROM notifications
     WHERE payload LIKE ?
     ORDER BY id DESC
     LIMIT 1`
  ).get(`%${TEST_KEY}%`);

  console.log('\n\x1b[36m[test]\x1b[0m Checking SQLite notifications table...');

  if (!after) {
    console.error('\x1b[31m[FAIL]\x1b[0m No notification row found for test key.');
    process.exit(1);
  }

  const slackEnabled = getConfig('slack_notify') === 'true';

  console.log(`  Row ID:    ${after.id}`);
  console.log(`  Event:     ${after.event}`);
  console.log(`  Channel:   ${after.channel}`);
  console.log(`  Status:    ${after.status}`);
  console.log(`  Sent at:   ${after.sent_at}`);
  console.log(`  Payload:   ${after.payload.slice(0, 120)}...`);

  if (after.status === 'sent') {
    console.log('\n\x1b[32m[PASS]\x1b[0m Failure notification fired and logged with status=sent.');
  } else if (after.status === 'failed') {
    if (!slackEnabled) {
      console.log('\n\x1b[33m[PASS (slack disabled)]\x1b[0m Notification attempt logged with status=failed — Slack is disabled in config.');
    } else {
      console.log('\n\x1b[33m[WARN]\x1b[0m Notification logged with status=failed — Slack may be misconfigured but the code path fired correctly.');
    }
  } else {
    console.error(`\n\x1b[31m[FAIL]\x1b[0m Unexpected status: ${after.status}`);
    process.exit(1);
  }

  // Confirm new row was actually inserted (not a stale match)
  const newRows = db.prepare(
    `SELECT COUNT(*) as cnt FROM notifications WHERE payload LIKE ?`
  ).get(`%${TEST_KEY}%`);

  if (newRows.cnt > before.cnt) {
    console.log(`\x1b[32m[PASS]\x1b[0m New row confirmed: ${newRows.cnt - before.cnt} notification(s) added.\n`);
  } else {
    console.error('\x1b[31m[FAIL]\x1b[0m Row count did not increase — notification may not have been persisted.\n');
    process.exit(1);
  }

  db.close();
}

run().catch(err => {
  console.error('\x1b[31m[fatal]\x1b[0m', err.message);
  process.exit(1);
});
