'use strict';

/**
 * modules/notify.js
 * Sound alerts, Slack messages, and console banners.
 * All events are logged to the notifications table.
 */

const os = require('os');
const { getDb, getConfig } = require('../core/db');

const HOST_TAG = `_${os.userInfo().username}@${os.hostname()}_`;

// ----------------------------------------------------------------
// Sound
// ----------------------------------------------------------------

async function playSound(event = 'complete') {
  if (getConfig('sound_on_complete') !== 'true') return;

  const sounds = {
    complete: '/usr/share/sounds/freedesktop/stereo/complete.oga',
    error:    '/usr/share/sounds/freedesktop/stereo/dialog-error.oga',
    alert:    '/usr/share/sounds/freedesktop/stereo/message.oga',
  };

  const file = sounds[event] || sounds.complete;

  try {
    // Try paplay (PulseAudio), then aplay, then bell
    const { spawnSync } = require('child_process');
    let played = false;

    for (const [cmd, args] of [
      ['paplay', [file]],
      ['aplay',  [file]],
      ['pw-play', [file]],
    ]) {
      const result = spawnSync(cmd, args, { stdio: 'ignore', timeout: 3000 });
      if (result.status === 0) { played = true; break; }
    }

    if (!played) {
      // Terminal bell as final fallback
      process.stdout.write('\x07');
    }
  } catch { /* sound is non-fatal */ }
}

// ----------------------------------------------------------------
// Slack
// ----------------------------------------------------------------

async function sendSlack(message, creds) {
  if (getConfig('slack_notify') !== 'true') return;

  const token = creds?.get?.('SLACK_BOT_TOKEN');

  if (!token) {
    console.warn('\x1b[33m[notify]\x1b[0m Slack credential not configured — skipping notification.');
    return;
  }

  try {
    const { default: fetch } = await import('node-fetch');
    const isWebhook = token.startsWith('https://hooks.slack.com/');

    if (isWebhook) {
      const res = await fetch(token, {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: message }),
      });
      if (!res.ok) throw new Error(`Webhook returned ${res.status}`);
    } else {
      const channel = getConfig('slack_channel', '#dev-agent');
      const res = await fetch('https://slack.com/api/chat.postMessage', {
        method:  'POST',
        headers: {
          'Content-Type':  'application/json',
          'Authorization': `Bearer ${token}`,
        },
        body: JSON.stringify({ channel, text: message, unfurl_links: false }),
      });
      const data = await res.json();
      if (!data.ok) throw new Error(data.error);
    }

    logNotification('slack', 'task_event', message, 'sent');
  } catch (err) {
    console.error(`\x1b[31m[notify]\x1b[0m Slack failed: ${err.message}`);
    logNotification('slack', 'task_event', message, 'failed');
  }
}

// ----------------------------------------------------------------
// Rich Slack blocks (task completed)
// ----------------------------------------------------------------

async function notifyTaskCompleted(jiraKey, summary, creds, tokenUsage = null) {
  const jiraUrl  = creds?.get?.('JIRA_URL') || '';
  const ticketUrl = `${jiraUrl}/browse/${jiraKey}`;

  const lines = [
    `:white_check_mark: *Task completed by AI agent* · ${HOST_TAG}`,
    `*Ticket:* <${ticketUrl}|${jiraKey}>`,
    `*Summary:* ${summary}`,
  ];

  if (tokenUsage) {
    const fmt   = n => n.toLocaleString('en-US');
    const total = tokenUsage.input_tokens + tokenUsage.output_tokens;
    lines.push(`*Tokens:* ${fmt(tokenUsage.input_tokens)} in + ${fmt(tokenUsage.output_tokens)} out = ${fmt(total)} total · est. $${tokenUsage.total_cost_usd.toFixed(4)}`);
  }

  lines.push(`_Awaiting human verification — add label \`verified\` when reviewed._`);

  await sendSlack(lines.join('\n'), creds);
  await playSound('complete');

  console.log('\x1b[32m[notify]\x1b[0m Task complete notification sent.');
}

async function notifyTaskStarted(jiraKey, summary, creds) {
  const jiraUrl   = creds?.get?.('JIRA_URL') || '';
  const ticketUrl = `${jiraUrl}/browse/${jiraKey}`;

  const message = [
    `:rocket: *AI agent started task* · ${HOST_TAG}`,
    `*Ticket:* <${ticketUrl}|${jiraKey}>`,
    `*Summary:* ${summary}`,
  ].join('\n');

  await sendSlack(message, creds);

  console.log('\x1b[36m[notify]\x1b[0m Task start notification sent.');
}

async function notifyTaskFailed(jiraKey, summary, errorMsg, creds, tokenUsage = null) {
  const jiraUrl   = creds?.get?.('JIRA_URL') || '';
  const ticketUrl = `${jiraUrl}/browse/${jiraKey}`;

  const lines = [
    `:x: *AI agent execution FAILED* · ${HOST_TAG}`,
    `*Ticket:* <${ticketUrl}|${jiraKey}>`,
    `*Summary:* ${summary}`,
    `*Error:* ${errorMsg}`,
  ];

  if (tokenUsage) {
    const fmt   = n => n.toLocaleString('en-US');
    const total = tokenUsage.input_tokens + tokenUsage.output_tokens;
    lines.push(`*Tokens used before failure:* ${fmt(tokenUsage.input_tokens)} in + ${fmt(tokenUsage.output_tokens)} out = ${fmt(total)} total · est. $${tokenUsage.total_cost_usd.toFixed(4)}`);
  }

  await sendSlack(lines.join('\n'), creds);
  await playSound('error');

  console.error('\x1b[31m[notify]\x1b[0m Failure notification sent.');
}

async function notifyTaskCompletedWithConcerns(jiraKey, summary, detail, creds, tokenUsage = null) {
  const jiraUrl   = creds?.get?.('JIRA_URL') || '';
  const ticketUrl = `${jiraUrl}/browse/${jiraKey}`;

  const lines = [
    `:warning: *Task completed with concerns* · ${HOST_TAG}`,
    `*Ticket:* <${ticketUrl}|${jiraKey}>`,
    `*Summary:* ${summary}`,
    `*Concern:* ${detail || 'See execution log for details.'}`,
  ];

  if (tokenUsage) {
    const fmt   = n => n.toLocaleString('en-US');
    const total = tokenUsage.input_tokens + tokenUsage.output_tokens;
    lines.push(`*Tokens:* ${fmt(tokenUsage.input_tokens)} in + ${fmt(tokenUsage.output_tokens)} out = ${fmt(total)} total · est. $${tokenUsage.total_cost_usd.toFixed(4)}`);
  }

  lines.push(`_Review the concern before verifying._`);

  await sendSlack(lines.join('\n'), creds);
  await playSound('alert');

  console.log('\x1b[33m[notify]\x1b[0m Completed-with-concerns notification sent.');
}

async function notifyTaskBlocked(jiraKey, summary, reason, creds, tokenUsage = null) {
  const jiraUrl   = creds?.get?.('JIRA_URL') || '';
  const ticketUrl = `${jiraUrl}/browse/${jiraKey}`;

  const lines = [
    `:no_entry: *Task BLOCKED — human intervention required* · ${HOST_TAG}`,
    `*Ticket:* <${ticketUrl}|${jiraKey}>`,
    `*Summary:* ${summary}`,
    `*Reason:* ${reason || 'See execution log for details.'}`,
  ];

  if (tokenUsage) {
    const fmt   = n => n.toLocaleString('en-US');
    const total = tokenUsage.input_tokens + tokenUsage.output_tokens;
    lines.push(`*Tokens used:* ${fmt(tokenUsage.input_tokens)} in + ${fmt(tokenUsage.output_tokens)} out = ${fmt(total)} total · est. $${tokenUsage.total_cost_usd.toFixed(4)}`);
  }

  await sendSlack(lines.join('\n'), creds);
  await playSound('error');

  console.error('\x1b[31m[notify]\x1b[0m Blocked notification sent.');
}

async function notifyTaskNeedsContext(jiraKey, summary, question, creds, tokenUsage = null) {
  const jiraUrl   = creds?.get?.('JIRA_URL') || '';
  const ticketUrl = `${jiraUrl}/browse/${jiraKey}`;

  const lines = [
    `:question: *Task paused — context needed* · ${HOST_TAG}`,
    `*Ticket:* <${ticketUrl}|${jiraKey}>`,
    `*Summary:* ${summary}`,
    `*Question:* ${question || 'See execution log for details.'}`,
    `_Answer in a Jira comment and re-run the task._`,
  ];

  if (tokenUsage) {
    const fmt   = n => n.toLocaleString('en-US');
    const total = tokenUsage.input_tokens + tokenUsage.output_tokens;
    lines.push(`*Tokens used:* ${fmt(tokenUsage.input_tokens)} in + ${fmt(tokenUsage.output_tokens)} out = ${fmt(total)} total · est. $${tokenUsage.total_cost_usd.toFixed(4)}`);
  }

  await sendSlack(lines.join('\n'), creds);
  await playSound('alert');

  console.log('\x1b[35m[notify]\x1b[0m Needs-context notification sent.');
}

async function notifyManifestUpdate(installedCount, flaggedCount, creds) {
  if (!installedCount && !flaggedCount) return;

  const message = [
    `:package: *Manifest sync complete* · ${HOST_TAG}`,
    `${installedCount} package(s) installed · ${flaggedCount} flagged for review`,
  ].join('\n');

  await sendSlack(message, creds);
}

// ----------------------------------------------------------------
// SQLite log
// ----------------------------------------------------------------

function logNotification(channel, event, payload, status = 'sent') {
  try {
    getDb().prepare(`
      INSERT INTO notifications (event, channel, payload, status)
      VALUES (?, ?, ?, ?)
    `).run(event, channel, typeof payload === 'string' ? payload : JSON.stringify(payload), status);
  } catch { /* non-fatal */ }
}

// ----------------------------------------------------------------
// Convenience: send a plain-text message, loading creds from session
// ----------------------------------------------------------------

async function send(message) {
  const fs   = require('fs');
  const path = require('path');
  const os   = require('os');
  const { CredStore } = require('../core/creds');
  const { getDb }     = require('../core/db');

  // Resolve passphrase from env or cached session file
  const SESSION_FILE = path.join(
    process.env.XDG_RUNTIME_DIR || `/tmp/.dev-agent-${os.userInfo().uid}`,
    'session'
  );

  const passphrase =
    process.env.AGENT_MASTER_KEY ||
    (fs.existsSync(SESSION_FILE) ? fs.readFileSync(SESSION_FILE, 'utf8').trim() : null);

  if (!passphrase) {
    throw new Error(
      'No master passphrase found. Set AGENT_MASTER_KEY env var or run agent.js first to cache it.'
    );
  }

  const creds = new CredStore(getDb(), passphrase);
  await sendSlack(message, creds);
  return `Notification sent: ${message}`;
}

module.exports = {
  playSound,
  send,
  sendSlack,
  notifyTaskStarted,
  notifyTaskCompleted,
  notifyTaskCompletedWithConcerns,
  notifyTaskBlocked,
  notifyTaskNeedsContext,
  notifyTaskFailed,
  notifyManifestUpdate,
  logNotification,
};
