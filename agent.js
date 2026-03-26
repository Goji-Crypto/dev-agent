#!/usr/bin/env node
'use strict';

/**
 * agent.js  —  Main entry point
 *
 * Usage:
 *   node agent.js                          # Interactive loop
 *   node agent.js --update                 # Manifest sync only
 *   node agent.js --status                 # Status dashboard
 *   node agent.js --verify                 # Open verification queue
 *   node agent.js --once                   # Run one cycle then exit
 *   node agent.js --execute                # Execute pending sub-tasks only
 *   node agent.js --providers              # Show AI provider status + config
 *   node agent.js --set <key> <value>      # Update a credential or config value
 *   node agent.js --get <key>              # Show current value (credentials masked)
 *   node agent.js --set                    # List all settable keys
 *   node agent.js --logout                 # Clear cached passphrase
 *   node agent.js --export-context         # Write CLAUDE.md from current state
 *   node agent.js --export-context --output /path/to/CLAUDE.md
 */

const readline = require('readline');
const { getDb, getConfig }   = require('./core/db');
const { CredStore }           = require('./core/creds');
const { syncManifest }        = require('./modules/manifest');
const {
  fetchTickets, cacheTickets,
  selectBestCandidate, getSortedTickets, generatePlan,
  applyLabel, createPlanSubTasks, fetchPendingSubTasks,
  transitionIssue,
} = require('./modules/jira');
const {
  showTaskList, promptTaskSelection,
  showPlanAndConfirm, showVerifyQueue,
  showBacklog, showStatus, promptPostTask,
  showPendingSubTasks,
} = require('./modules/console');
const { executeTask, executeSubTask, pushBacklogToJira } = require('./modules/executor');
const {
  notifyTaskStarted, notifyTaskCompleted, notifyTaskFailed,
  notifyTaskCompletedWithConcerns, notifyTaskBlocked, notifyTaskNeedsContext,
  notifyManifestUpdate,
} = require('./modules/notify');
const { exportContext } = require('./modules/context');
const { setConfig } = require('./core/db');
const fs   = require('fs');
const path = require('path');
const os   = require('os');

// ----------------------------------------------------------------
// Session cache — avoids re-entering passphrase until logout/reboot
// ----------------------------------------------------------------

const SESSION_DIR  = process.env.XDG_RUNTIME_DIR || `/tmp/.dev-agent-${os.userInfo().uid}`;
const SESSION_FILE = path.join(SESSION_DIR, 'session');

function loadSession() {
  try {
    return fs.readFileSync(SESSION_FILE, 'utf8');
  } catch { return null; }
}

function saveSession(passphrase) {
  fs.mkdirSync(SESSION_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(SESSION_FILE, passphrase, { mode: 0o600 });
}

function clearSession() {
  try { fs.unlinkSync(SESSION_FILE); } catch { /* already gone */ }
}

// ----------------------------------------------------------------
// Settable keys — maps friendly CLI names to storage targets
// ----------------------------------------------------------------

const SETTABLE_KEYS = {
  // Credentials (encrypted in SQLite via CredStore)
  'slack':          { type: 'cred', key: 'SLACK_BOT_TOKEN',   desc: 'Slack webhook URL or bot token (xoxb-...)' },
  'jira-url':       { type: 'cred', key: 'JIRA_URL',          desc: 'Jira base URL (e.g. https://yourco.atlassian.net)' },
  'jira-email':     { type: 'cred', key: 'JIRA_EMAIL',        desc: 'Jira account email' },
  'jira-token':     { type: 'cred', key: 'JIRA_API_TOKEN',    desc: 'Jira API token' },
  'gh-token':       { type: 'cred', key: 'GH_TOKEN',          desc: 'GitHub personal access token' },

  // Config (plain text in agent_config table)
  'jira-project':   { type: 'config', key: 'jira_project_key',       desc: 'Jira project key (e.g. GOJI)' },
  'jira-assignee':  { type: 'config', key: 'jira_assignee_identity', desc: 'Jira assignee (account ID or email)' },
  'manifest-repo':  { type: 'config', key: 'manifest_repo',          desc: 'Manifest GitHub repo (owner/repo)' },
  'manifest-path':  { type: 'config', key: 'manifest_path',          desc: 'Manifest file path in repo' },
  'slack-channel':  { type: 'config', key: 'slack_channel',          desc: 'Slack channel (for bot token mode)' },
  'slack-notify':   { type: 'config', key: 'slack_notify',           desc: 'Enable Slack notifications (true/false)' },
  'sound':          { type: 'config', key: 'sound_on_complete',      desc: 'Enable sound on task completion (true/false)' },
  'poll-interval':  { type: 'config', key: 'poll_interval_seconds',  desc: 'Jira poll interval in seconds' },
  'timeout':        { type: 'config', key: 'execution_timeout_sec',  desc: 'Claude Code execution timeout in seconds' },
  'work-dirs':      { type: 'config', key: 'allowed_work_dirs',      desc: 'Comma-separated allowed working directories' },
  'plan-token-endpoint': { type: 'config', key: 'plan_token_endpoint', desc: 'API Gateway base URL for plan token verification (prompt injection prevention)' },
  'plan-token-api-key':  { type: 'config', key: 'plan_token_api_key',  desc: 'x-api-key for plan token API Gateway endpoint' },
  'branch-repos':        { type: 'config', key: 'branch_repos',        desc: 'Comma-separated repo paths that require a feature branch per task (e.g. ~/Development/goji/app)' },

  // AI provider credentials (encrypted)
  'anthropic-key':  { type: 'cred', key: 'ANTHROPIC_API_KEY',  desc: 'Anthropic API key (for direct API provider)' },
  'openai-key':     { type: 'cred', key: 'OPENAI_API_KEY',     desc: 'OpenAI API key (for OpenAI provider)' },

  // AI provider config
  'ai-provider':          { type: 'config', key: 'ai_provider',          desc: 'Primary AI provider: claude-code | anthropic | openai' },
  'ai-fallback':          { type: 'config', key: 'ai_provider_fallback', desc: 'Comma-separated fallback providers (e.g. anthropic,openai)' },
  'ai-fallback-on-error': { type: 'config', key: 'ai_fallback_on_error', desc: 'Fall back on any error, not just token limits (true/false)' },
  'anthropic-model':      { type: 'config', key: 'anthropic_model',      desc: 'Anthropic model override (default: claude-sonnet-4-20250514)' },
  'openai-model':         { type: 'config', key: 'openai_model',         desc: 'OpenAI model override (default: gpt-4o)' },
  'openai-api-base':      { type: 'config', key: 'openai_api_base',      desc: 'OpenAI-compatible API base URL (for Azure, local LLMs, etc.)' },
};

function printSettableKeys() {
  console.log('\n\x1b[1m\x1b[36m  Settable keys\x1b[0m\n');
  console.log('  \x1b[1mCredentials (encrypted):\x1b[0m');
  for (const [name, entry] of Object.entries(SETTABLE_KEYS)) {
    if (entry.type === 'cred') {
      console.log(`    \x1b[36m${name.padEnd(18)}\x1b[0m ${entry.desc}`);
    }
  }
  console.log('\n  \x1b[1mConfig (plain):\x1b[0m');
  for (const [name, entry] of Object.entries(SETTABLE_KEYS)) {
    if (entry.type === 'config') {
      console.log(`    \x1b[36m${name.padEnd(18)}\x1b[0m ${entry.desc}`);
    }
  }
  console.log('\n  \x1b[1mUsage:\x1b[0m');
  console.log('    node agent.js --set slack "https://hooks.slack.com/services/..."');
    console.log('    node agent.js --set jira-project GOJI');
  console.log('    node agent.js --get jira-url');
  console.log('');
}

// ----------------------------------------------------------------
// Master key prompt (masked)
// ----------------------------------------------------------------

function promptMasterKey() {
  return new Promise((resolve) => {
    if (process.env.AGENT_MASTER_KEY) {
      resolve(process.env.AGENT_MASTER_KEY);
      return;
    }

    const cached = loadSession();
    if (cached) {
      console.log('\x1b[36m[session]\x1b[0m Using cached passphrase. Run --logout to clear.');
      resolve(cached);
      return;
    }

    process.stdout.write('\x1b[36mMaster passphrase:\x1b[0m ');
    let val = '';
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding('utf8');

    process.stdin.on('data', function handler(ch) {
      if (ch === '\u0003') {
        process.stdin.setRawMode(false);
        process.stdin.pause();
        process.stdin.removeListener('data', handler);
        process.stdout.write('\n');
        process.exit(0);
      } else if (ch === '\n' || ch === '\r') {
        process.stdin.setRawMode(false);
        process.stdin.pause();
        process.stdin.removeListener('data', handler);
        process.stdout.write('\n');
        resolve(val);
      } else if (ch === '\u007f') {
        val = val.slice(0, -1);
      } else {
        val += ch;
        process.stdout.write('*');
      }
    });
  });
}

// ----------------------------------------------------------------
// One poll cycle
// ----------------------------------------------------------------

async function runCycle(creds) {
  // Fetch + cache tickets
  let issues;
  try {
    issues = await fetchTickets(creds);
  } catch (err) {
    console.error(`\x1b[31m[jira]\x1b[0m Fetch failed: ${err.message}`);
    return 'error';
  }

  if (!issues.length) {
    console.log('\x1b[36m[jira]\x1b[0m No open tickets found.');
    return 'empty';
  }

  cacheTickets(issues);

  // Show sorted list
  const tickets = getSortedTickets(20);
  await showTaskList(tickets);

  // User selection
  const selection = await promptTaskSelection(tickets);

  if (selection.action === 'quit')    return 'quit';
  if (selection.action === 'update')  return 'update';
  if (selection.action === 'execute_pending') {
    return 'execute_pending';
  }
  if (selection.action === 'verify') {
    await showVerifyQueue(creds);
    return 'continue';
  }
  if (selection.action === 'backlog') {
    const result = await showBacklog();
    if (result?.action === 'push_all') {
      await pushBacklogToJira(result.items, creds);
    } else if (result?.action === 'dismiss') {
      getDb().prepare(
        `UPDATE backlog SET status = 'dismissed' WHERE id = ?`
      ).run(result.item.id);
    }
    return 'continue';
  }

  const ticket = selection.ticket;
  if (!ticket) return 'continue';

  // Generate plan
  let task, plan;
  try {
    ({ task, plan } = await generatePlan(ticket, creds));
  } catch (err) {
    console.error(`\x1b[31m[planner]\x1b[0m Planning failed: ${err.message}`);
    return 'continue';
  }

  // Show dry-run + confirm
  const decision = await showPlanAndConfirm(ticket, plan);

  if (decision === 'quit')  return 'quit';
  if (decision === 'defer') {
    getDb().prepare(
      `UPDATE tasks SET status = 'deferred', updated_at = datetime('now') WHERE id = ?`
    ).run(task.id);
    console.log(`\x1b[33m[agent]\x1b[0m Deferred: ${ticket.jira_key}`);
    return 'continue';
  }

  // Create sub-tasks in Jira instead of executing directly
  console.log(`\n\x1b[36m[agent]\x1b[0m Creating sub-tasks for ${ticket.jira_key}...`);

  const subTasks = await createPlanSubTasks(ticket.jira_key, plan, creds);

  if (subTasks.length) {
    try {
      await applyLabel(ticket.jira_key, 'planner_completed', creds, task.id);
    } catch (err) {
      console.warn(`\x1b[33m[jira]\x1b[0m Could not apply planner_completed: ${err.message.slice(0, 100)}`);
    }

    try { await transitionIssue(ticket.jira_key, 'In Progress', creds); } catch { /* non-fatal */ }

    getDb().prepare(
      `UPDATE tasks SET status = 'completed', completed_at = datetime('now'), updated_at = datetime('now') WHERE id = ?`
    ).run(task.id);

    console.log(`\n\x1b[32m[agent]\x1b[0m ${subTasks.length} sub-task(s) created under ${ticket.jira_key}.`);
    console.log('\x1b[36m[agent]\x1b[0m Sub-tasks will be picked up by the execution poller.');
  } else {
    console.error('\x1b[31m[agent]\x1b[0m No sub-tasks could be created. Check Jira permissions.');
  }

  return 'continue';
}

// ----------------------------------------------------------------
// Interactive prompt for blocked / needs_context sub-tasks
// ----------------------------------------------------------------

function promptBlockedTask(subKey, executionStatus, detail) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

    console.log('');
    if (executionStatus === 'blocked') {
      console.log(`\x1b[31m┌─ BLOCKED: ${subKey} ${'─'.repeat(Math.max(0, 50 - subKey.length))}\x1b[0m`);
      console.log(`\x1b[31m│\x1b[0m  ${detail || 'No reason given.'}`);
      console.log(`\x1b[31m└${'─'.repeat(55)}\x1b[0m`);
      console.log('\n  [r] Retry   [s] Skip (leave blocked)   [q] Quit\n');
    } else {
      console.log(`\x1b[35m┌─ NEEDS CONTEXT: ${subKey} ${'─'.repeat(Math.max(0, 44 - subKey.length))}\x1b[0m`);
      console.log(`\x1b[35m│\x1b[0m  ${detail || 'No question given.'}`);
      console.log(`\x1b[35m└${'─'.repeat(55)}\x1b[0m`);
      console.log('\n  [r] Retry   [s] Skip   [q] Quit\n');
    }

    rl.question('  Choice: ', (answer) => {
      rl.close();
      const choice = answer.trim().toLowerCase();
      if (choice === 'r') resolve('retry');
      else if (choice === 'q') resolve('quit');
      else resolve('skip');
    });
  });
}

// ----------------------------------------------------------------
// Execution cycle — poll and execute pending sub-tasks
// ----------------------------------------------------------------

async function runExecutionCycle(creds) {
  let subTasks;
  try {
    subTasks = await fetchPendingSubTasks(creds);
  } catch (err) {
    console.error(`\x1b[31m[jira]\x1b[0m Sub-task poll failed: ${err.message}`);
    return 'error';
  }

  if (!subTasks.length) {
    console.log('\x1b[36m[agent]\x1b[0m No pending sub-tasks.');
    return 'empty';
  }

  await showPendingSubTasks(subTasks);

  for (const subTask of subTasks) {
    const parentKey = subTask.fields.parent?.key || '?';
    console.log(`\n\x1b[36m[agent]\x1b[0m Executing ${subTask.key} (parent: ${parentKey})...`);

    await notifyTaskStarted(subTask.key, subTask.fields.summary, creds);

    let result = await executeSubTask(subTask, creds);

    // Handle non-terminal statuses interactively
    while (result.executionStatus === 'blocked' || result.executionStatus === 'needs_context') {
      if (result.executionStatus === 'blocked') {
        await notifyTaskBlocked(subTask.key, subTask.fields.summary, result.detail, creds, result.tokenUsage);
      } else {
        await notifyTaskNeedsContext(subTask.key, subTask.fields.summary, result.detail, creds, result.tokenUsage);
      }

      const choice = await promptBlockedTask(subTask.key, result.executionStatus, result.detail);

      if (choice === 'quit')  return 'quit';
      if (choice === 'skip')  break;

      // retry
      console.log(`\n\x1b[36m[agent]\x1b[0m Retrying ${subTask.key}...`);
      result = await executeSubTask(subTask, creds);
    }

    // Notify based on final status
    if (result.executionStatus === 'done') {
      await notifyTaskCompleted(subTask.key, subTask.fields.summary, creds, result.tokenUsage);
    } else if (result.executionStatus === 'done_with_concerns') {
      await notifyTaskCompletedWithConcerns(subTask.key, subTask.fields.summary, result.detail, creds, result.tokenUsage);
    } else if (result.executionStatus === 'failed' || !result.success) {
      await notifyTaskFailed(subTask.key, subTask.fields.summary, result.errorMsg, creds, result.tokenUsage);
    }
    // blocked/needs_context after skip — already notified above, no further action
  }

  try { exportContext(); } catch { /* non-fatal */ }
  return 'executed';
}

// ----------------------------------------------------------------
// Main
// ----------------------------------------------------------------

async function main() {
  const args   = process.argv.slice(2);
  const flags  = new Set(args);

  console.log('\n\x1b[1m\x1b[36m  Dev Agent  v' + getConfig('agent_version', '1.0.0') + '\x1b[0m\n');

  // ── --logout ───────────────────────────────────────────────────
  if (flags.has('--logout')) {
    clearSession();
    console.log('\x1b[32m[session]\x1b[0m Session cleared. You will be prompted for your passphrase on next run.');
    return;
  }

  // Auth
  const masterKey = await promptMasterKey();
  const db        = getDb();
  let creds;
  try {
    creds = new CredStore(db, masterKey);
    creds.get('JIRA_API_TOKEN');
  } catch {
    clearSession();
    console.error('\x1b[31m[auth]\x1b[0m Invalid master passphrase.');
    process.exit(1);
  }
  saveSession(masterKey);
  console.log('\x1b[32m[auth]\x1b[0m Credentials unlocked.\n');

  // ── --set <key> <value> ────────────────────────────────────────
  if (flags.has('--set')) {
    const setIdx = args.indexOf('--set');
    const setKey = args[setIdx + 1];
    const setVal = args[setIdx + 2];

    if (!setKey) {
      printSettableKeys();
      return;
    }

    const entry = SETTABLE_KEYS[setKey];
    if (!entry) {
      console.error(`\x1b[31m[error]\x1b[0m Unknown key: "${setKey}"`);
      printSettableKeys();
      process.exit(1);
    }

    if (!setVal) {
      console.error(`\x1b[31m[error]\x1b[0m Missing value. Usage: node agent.js --set ${setKey} <value>`);
      process.exit(1);
    }

    if (entry.type === 'cred') {
      creds.set(entry.key, setVal, entry.desc);
      console.log(`\x1b[32m[ok]\x1b[0m Credential \x1b[36m${setKey}\x1b[0m updated.`);
    } else {
      setConfig(entry.key, setVal);
      console.log(`\x1b[32m[ok]\x1b[0m Config \x1b[36m${setKey}\x1b[0m set to: ${setVal}`);
    }
    return;
  }

  // ── --get <key> ────────────────────────────────────────────────
  if (flags.has('--get')) {
    const getIdx = args.indexOf('--get');
    const getKey = args[getIdx + 1];

    if (!getKey) {
      printSettableKeys();
      return;
    }

    const entry = SETTABLE_KEYS[getKey];
    if (!entry) {
      console.error(`\x1b[31m[error]\x1b[0m Unknown key: "${getKey}"`);
      printSettableKeys();
      process.exit(1);
    }

    if (entry.type === 'cred') {
      const val = creds.get(entry.key);
      if (!val) {
        console.log(`\x1b[36m${getKey}\x1b[0m: \x1b[33m(not set)\x1b[0m`);
      } else {
        const masked = val.length > 8
          ? val.slice(0, 4) + '***' + val.slice(-4)
          : '****';
        console.log(`\x1b[36m${getKey}\x1b[0m: ${masked}`);
      }
    } else {
      const val = getConfig(entry.key);
      console.log(`\x1b[36m${getKey}\x1b[0m: ${val || '\x1b[33m(not set)\x1b[0m'}`);
    }
    return;
  }

  // ── --export-context ──────────────────────────────────────────
  if (flags.has('--export-context')) {
    const outputIdx = args.indexOf('--output');
    const outputArg = outputIdx !== -1 ? args[outputIdx + 1] : undefined;
    const dest = exportContext(outputArg);
    console.log(`\n  Open in browser session or paste into claude.ai to resume context.`);
    console.log(`  Path: ${dest}\n`);
    return;
  }

  // ── --update  ──────────────────────────────────────────────────
  if (flags.has('--update')) {
    const result = await syncManifest({ creds, trigger: 'manual', force: flags.has('--force') });
    await notifyManifestUpdate(result.installed, result.flagged, creds);
    return;
  }

  // ── --providers ────────────────────────────────────────────────
  if (flags.has('--providers')) {
    const { getProviderStatus, PROVIDER_NAMES } = require('./core/providers');
    const providers = getProviderStatus(creds);
    console.log('\x1b[1m\x1b[36m  AI Providers\x1b[0m\n');
    for (const p of providers) {
      const icon   = p.available ? '\x1b[32m●\x1b[0m' : '\x1b[31m○\x1b[0m';
      const role   = p.role === 'primary'  ? '\x1b[36m primary \x1b[0m'  :
                     p.role === 'fallback' ? '\x1b[33m fallback\x1b[0m' :
                     '\x1b[90m disabled\x1b[0m';
      const reason = !p.available && p.reason ? `  \x1b[90m(${p.reason})\x1b[0m` : '';
      console.log(`  ${icon} ${p.name.padEnd(14)} ${role}${reason}`);
    }
    console.log('\n  \x1b[90mConfigure:\x1b[0m');
    console.log('    node agent.js --set ai-provider <name>');
    console.log('    node agent.js --set ai-fallback anthropic,openai');
    console.log('    node agent.js --set anthropic-key <key>');
    console.log('    node agent.js --set openai-key <key>\n');
    return;
  }

  // ── --status  ──────────────────────────────────────────────────
  if (flags.has('--status')) {
    await showStatus(creds);
    return;
  }

  // ── --verify  ──────────────────────────────────────────────────
  if (flags.has('--verify')) {
    await showVerifyQueue(creds);
    return;
  }

  // ── Startup manifest sync ──────────────────────────────────────
  try {
    const result = await syncManifest({ creds, trigger: 'startup' });
    if (result.changed) {
      await notifyManifestUpdate(result.installed, result.flagged, creds);
    }
  } catch (err) {
    console.warn(`\x1b[33m[manifest]\x1b[0m Sync warning: ${err.message}`);
  }

  // Export fresh context on every startup
  try { exportContext(); } catch { /* non-fatal */ }

  // ── --execute (run pending sub-tasks only) ───────────────────
  if (flags.has('--execute')) {
    await runExecutionCycle(creds);
    return;
  }

  // ── --once (single cycle, no loop) ────────────────────────────
  if (flags.has('--once')) {
    // Execute pending sub-tasks first, then plan if none found
    const execResult = await runExecutionCycle(creds);
    if (execResult === 'empty') {
      await runCycle(creds);
    }
    return;
  }

  // ── Main loop ─────────────────────────────────────────────────
  const pollSec    = parseInt(getConfig('poll_interval_seconds', '300'), 10);
  let   loopActive = true;

  while (loopActive) {
    // Phase 1: Execute any pending sub-tasks
    const execResult = await runExecutionCycle(creds);
    if (execResult === 'executed') {
      await new Promise(r => setTimeout(r, 3000));
      continue;
    }

    // Phase 2: Plan new stories
    const result = await runCycle(creds);

    if (result === 'quit') {
      console.log('\n\x1b[36m[agent]\x1b[0m Goodbye.\n');
      loopActive = false;
      break;
    }

    if (result === 'pause') {
      console.log('\n\x1b[33m[agent]\x1b[0m Paused. Run node agent.js to resume.\n');
      loopActive = false;
      break;
    }

    if (result === 'update') {
      const r = await syncManifest({ creds, trigger: 'manual' });
      await notifyManifestUpdate(r.installed, r.flagged, creds);
      continue;
    }

    if (result === 'execute_pending') {
      await runExecutionCycle(creds);
      continue;
    }

    if (result === 'error' || result === 'empty') {
      console.log(`\x1b[36m[agent]\x1b[0m Next poll in ${pollSec}s...`);
      await new Promise(r => setTimeout(r, pollSec * 1000));
      continue;
    }

    // 'continue' — brief pause between tasks
    await new Promise(r => setTimeout(r, 3000));
  }

  db.close();
}

main().catch(err => {
  console.error('\x1b[31m[fatal]\x1b[0m', err.message);
  console.error(err.stack);
  process.exit(1);
});
