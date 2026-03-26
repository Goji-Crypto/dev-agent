#!/usr/bin/env node
'use strict';

/**
 * scripts/reset-to-planned.js
 *
 * Resets a parent ticket and all its sub-tasks back to the state
 * right after the planning phase completed:
 *
 *   Jira (parent):   keeps AI_Generated + planner_completed, re-adds next_stage,
 *                    removes execution labels (ai_completed, verified, etc.)
 *   Jira (sub-tasks): strips execution labels, re-adds ai_pending,
 *                     transitions back to "To Do"
 *   SQLite:          deletes tasks, task_labels, and snapshots rows
 *                    for the parent and all sub-tasks
 *
 * Usage:
 *   node scripts/reset-to-planned.js TT-6515
 *   node scripts/reset-to-planned.js TT-6515 --dry-run
 */

const path = require('path');
const os   = require('os');
const fs   = require('fs');

// Boot from the dev-agent root so require() paths work
process.chdir(path.resolve(__dirname, '..'));

const { getDb }      = require('../core/db');
const { CredStore }  = require('../core/creds');
const {
  jiraFetch, applyLabel, removeLabel, transitionIssue,
} = require('../modules/jira');

const EXECUTION_LABELS = [
  'ai_completed', 'completed', 'not_verified', 'verified',
  'ai_blocked', 'ai_needs_context', 'ai_done_with_concerns',
];

const parentKey = process.argv[2];
const dryRun    = process.argv.includes('--dry-run');

if (!parentKey || parentKey.startsWith('--')) {
  console.error('Usage: node scripts/reset-to-planned.js <PARENT-KEY> [--dry-run]');
  process.exit(1);
}

const SESSION_DIR  = process.env.XDG_RUNTIME_DIR || `/tmp/.dev-agent-${os.userInfo().uid}`;
const SESSION_FILE = path.join(SESSION_DIR, 'session');

function loadSession() {
  try { return fs.readFileSync(SESSION_FILE, 'utf8'); } catch { return null; }
}

async function main() {
  const passphrase = process.env.AGENT_MASTER_KEY || loadSession();
  if (!passphrase) {
    console.error('No passphrase found. Run agent.js first or set AGENT_MASTER_KEY.');
    process.exit(1);
  }

  const creds = new CredStore(passphrase);
  const db    = getDb();

  console.log(`\n  Resetting \x1b[1m${parentKey}\x1b[0m to post-planning state${dryRun ? ' \x1b[33m(dry run)\x1b[0m' : ''}...\n`);

  // ── 1. Find all sub-tasks under the parent ──────────────────────
  const result = await jiraFetch('POST', '/rest/api/3/search/jql', creds, {
    jql: `parent = "${parentKey}" ORDER BY created ASC`,
    maxResults: 100,
    fields: ['summary', 'labels', 'status'],
  });

  const subTasks = result.issues || [];
  console.log(`  Found ${subTasks.length} sub-task(s) under ${parentKey}.\n`);

  // ── 2. Reset each sub-task in Jira ──────────────────────────────
  for (const issue of subTasks) {
    const key    = issue.key;
    const labels = (issue.fields.labels || []).map(l => typeof l === 'string' ? l : l.name);
    const status = issue.fields.status?.name || '';

    console.log(`  \x1b[36m${key}\x1b[0m  "${issue.fields.summary}"  [${status}]`);
    console.log(`    labels: ${labels.join(', ') || '(none)'}`);

    if (dryRun) {
      console.log('    \x1b[33m[dry-run]\x1b[0m would remove execution labels, add ai_pending, transition to To Do\n');
      continue;
    }

    // Remove execution labels
    for (const label of EXECUTION_LABELS) {
      if (labels.includes(label)) {
        try { await removeLabel(key, label, creds); } catch (err) {
          console.warn(`    \x1b[33mwarn:\x1b[0m could not remove "${label}": ${err.message.slice(0, 80)}`);
        }
      }
    }

    // Re-add ai_pending if missing
    if (!labels.includes('ai_pending')) {
      try { await applyLabel(key, 'ai_pending', creds); } catch (err) {
        console.warn(`    \x1b[33mwarn:\x1b[0m could not add "ai_pending": ${err.message.slice(0, 80)}`);
      }
    }

    // Transition back to To Do
    if (status !== 'To Do') {
      try { await transitionIssue(key, 'To Do', creds); } catch (err) {
        console.warn(`    \x1b[33mwarn:\x1b[0m could not transition to To Do: ${err.message.slice(0, 80)}`);
      }
    }

    console.log('');
  }

  // ── 3. Reset parent labels in Jira ──────────────────────────────
  console.log(`  Resetting parent \x1b[1m${parentKey}\x1b[0m labels...`);

  if (!dryRun) {
    for (const label of EXECUTION_LABELS) {
      try { await removeLabel(parentKey, label, creds); } catch { /* may not exist */ }
    }
    try { await applyLabel(parentKey, 'next_stage', creds); } catch (err) {
      console.warn(`    \x1b[33mwarn:\x1b[0m could not add "next_stage": ${err.message.slice(0, 80)}`);
    }
    try { await transitionIssue(parentKey, 'To Do', creds); } catch { /* may already be there */ }
  } else {
    console.log('    \x1b[33m[dry-run]\x1b[0m would remove execution labels, re-add next_stage, transition to To Do');
  }

  // ── 4. Clean up SQLite ──────────────────────────────────────────
  const allKeys = [parentKey, ...subTasks.map(i => i.key)];
  const placeholders = allKeys.map(() => '?').join(',');

  const taskRows = db.prepare(
    `SELECT id, jira_key, status FROM tasks WHERE jira_key IN (${placeholders})`
  ).all(...allKeys);

  console.log(`\n  SQLite: ${taskRows.length} task row(s) to clean up.`);

  if (taskRows.length && !dryRun) {
    const taskIds = taskRows.map(r => r.id);
    const tidPlaceholders = taskIds.map(() => '?').join(',');

    const delLabels = db.prepare(
      `DELETE FROM task_labels WHERE task_id IN (${tidPlaceholders})`
    ).run(...taskIds);
    console.log(`    Deleted ${delLabels.changes} task_labels row(s).`);

    const delSnaps = db.prepare(
      `DELETE FROM snapshots WHERE task_id IN (${tidPlaceholders})`
    ).run(...taskIds);
    console.log(`    Deleted ${delSnaps.changes} snapshots row(s).`);

    const delTasks = db.prepare(
      `DELETE FROM tasks WHERE id IN (${tidPlaceholders})`
    ).run(...taskIds);
    console.log(`    Deleted ${delTasks.changes} tasks row(s).`);
  } else if (dryRun && taskRows.length) {
    for (const r of taskRows) {
      console.log(`    \x1b[33m[dry-run]\x1b[0m would delete task #${r.id} (${r.jira_key}, ${r.status})`);
    }
  }

  // Also clean up cached ticket rows so next poll fetches fresh state
  if (!dryRun) {
    db.prepare(
      `DELETE FROM tickets WHERE jira_key IN (${placeholders})`
    ).run(...allKeys);
    console.log(`    Cleared ticket cache for ${allKeys.length} key(s).`);
  }

  console.log(`\n  \x1b[32mDone.\x1b[0m${dryRun ? ' (dry run — no changes made)' : ''}`);
  console.log(`  To release sub-tasks for execution, remove the \x1b[1mnext_stage\x1b[0m label from ${parentKey} in Jira.\n`);
}

main().catch(err => {
  console.error(`\x1b[31m[error]\x1b[0m ${err.message}`);
  process.exit(1);
});
