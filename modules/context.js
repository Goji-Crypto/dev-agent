'use strict';

/**
 * modules/context.js
 *
 * Generates a CLAUDE.md file from live SQLite state so any new
 * Claude Code session in WSL picks up exactly where things left off.
 *
 * Usage:
 *   node agent.js --export-context
 *   node agent.js --export-context --output ./some/path/CLAUDE.md
 *
 * The file is also auto-regenerated after every task completion
 * so it stays current without manual intervention.
 */

const fs   = require('fs');
const path = require('path');
const { getDb, getConfig } = require('../core/db');

const DEFAULT_OUTPUT = path.join(__dirname, '..', 'CLAUDE.md');

// ----------------------------------------------------------------
// Data collectors
// ----------------------------------------------------------------

function getAgentMeta() {
  return {
    version:      getConfig('agent_version', '1.0.0'),
    project:      getConfig('jira_project_key', ''),
    assignee:     getConfig('jira_assignee_identity', ''),
    pollInterval: getConfig('poll_interval_seconds', '300'),
    workDirs:     getConfig('allowed_work_dirs', '~/projects'),
    manifestRepo: getConfig('manifest_repo', ''),
    slackChannel: getConfig('slack_channel', ''),
    generatedAt:  new Date().toISOString(),
  };
}

function getActiveTask() {
  return getDb().prepare(`
    SELECT t.id, t.jira_key, t.title, t.status,
           t.execution_plan, t.execution_log,
           t.started_at, t.completed_at,
           t.dry_run_output, t.git_diff_ref,
           tk.summary as ticket_summary,
           tk.priority, tk.description as ticket_description
    FROM tasks t
    LEFT JOIN tickets tk ON tk.jira_key = t.jira_key
    WHERE t.status IN ('planned','selected','executing')
    ORDER BY t.updated_at DESC
    LIMIT 1
  `).get();
}

function getRecentTasks(limit = 10) {
  return getDb().prepare(`
    SELECT t.id, t.jira_key, t.title, t.status,
           t.started_at, t.completed_at, t.token_cost,
           t.execution_plan
    FROM tasks t
    WHERE t.status IN ('completed','verified','failed','deferred')
    ORDER BY t.updated_at DESC
    LIMIT ?
  `).all(limit);
}

function getPriorityQueue(limit = 15) {
  return getDb().prepare(`
    SELECT t.jira_key, t.summary, t.priority, t.story_points,
           t.status as jira_status, t.issue_type,
           tk.status as agent_status
    FROM tickets t
    LEFT JOIN tasks tk ON tk.jira_key = t.jira_key
      AND tk.status NOT IN ('deferred','failed')
    WHERE tk.id IS NULL
    ORDER BY t.priority_rank ASC,
             COALESCE(t.story_points, 99) ASC
    LIMIT ?
  `).all(limit);
}

function getBacklog(limit = 20) {
  return getDb().prepare(`
    SELECT id, title, description, discovered_from,
           suggested_type, priority_hint, created_at
    FROM backlog
    WHERE status = 'pending'
    ORDER BY
      CASE priority_hint WHEN 'High' THEN 1 WHEN 'Medium' THEN 2 ELSE 3 END,
      created_at ASC
    LIMIT ?
  `).all(limit);
}

function getVerificationQueue() {
  return getDb().prepare(`
    SELECT t.jira_key, t.title, t.completed_at
    FROM tasks t
    LEFT JOIN task_labels tl ON tl.task_id = t.id AND tl.label = 'verified'
    WHERE t.status = 'completed' AND tl.label IS NULL
    ORDER BY t.completed_at DESC
    LIMIT 20
  `).all();
}

function getInstalledTools() {
  return getDb().prepare(`
    SELECT name, type, version, status, installed_at
    FROM installed_packages
    ORDER BY type, name
  `).all();
}

function getLastManifestSync() {
  return getDb().prepare(`
    SELECT manifest_sha, triggered_by, delta_count, synced_at, status
    FROM manifest_syncs
    ORDER BY id DESC LIMIT 1
  `).get();
}

function getPendingCredentials() {
  return getDb().prepare(`
    SELECT name
    FROM installed_packages
    WHERE status = 'pending_credential'
  `).all();
}

function getFlaggedRemovals() {
  return getDb().prepare(`
    SELECT name, type, updated_at
    FROM installed_packages
    WHERE status = 'removed_upstream'
  `).all();
}

function getRecentExecutionLog(taskId) {
  if (!taskId) return null;
  const row = getDb().prepare(
    'SELECT execution_log FROM tasks WHERE id = ?'
  ).get(taskId);
  if (!row?.execution_log) return null;
  // Return last 3000 chars to keep CLAUDE.md manageable
  const log = row.execution_log;
  return log.length > 3000
    ? '...(truncated)\n' + log.slice(-3000)
    : log;
}

// ----------------------------------------------------------------
// Markdown builders
// ----------------------------------------------------------------

function fmtDate(iso) {
  if (!iso) return 'N/A';
  return iso.replace('T', ' ').slice(0, 16) + ' UTC';
}

function priorityEmoji(p) {
  switch (p) {
    case 'Critical':
    case 'Highest': return '🔴';
    case 'High':    return '🟠';
    case 'Medium':  return '🟡';
    default:        return '🟢';
  }
}

function statusEmoji(s) {
  switch (s) {
    case 'executing':  return '⚡';
    case 'completed':  return '✅';
    case 'verified':   return '✔️';
    case 'failed':     return '❌';
    case 'planned':    return '📋';
    case 'selected':   return '🎯';
    case 'deferred':   return '⏸';
    default:           return '○';
  }
}

// ----------------------------------------------------------------
// Main generator
// ----------------------------------------------------------------

function generateContextDoc() {
  const meta        = getAgentMeta();
  const activeTask  = getActiveTask();
  const recentTasks = getRecentTasks(10);
  const queue       = getPriorityQueue(15);
  const backlog     = getBacklog(20);
  const verifyQueue = getVerificationQueue();
  const tools       = getInstalledTools();
  const lastSync    = getLastManifestSync();
  const pendingCreds = getPendingCredentials();
  const flagged     = getFlaggedRemovals();

  const lines = [];

  // ── Header ──────────────────────────────────────────────────
  lines.push(`# Dev Agent — Claude Code Context`);
  lines.push(`> Auto-generated by \`node agent.js --export-context\`  `);
  lines.push(`> Last updated: **${fmtDate(meta.generatedAt)}**`);
  lines.push(`> Agent version: \`${meta.version}\`  |  Project: \`${meta.project}\``);
  lines.push('');
  lines.push('---');
  lines.push('');

  // ── Project config ───────────────────────────────────────────
  lines.push('## Project configuration');
  lines.push('');
  lines.push(`| Setting | Value |`);
  lines.push(`|---|---|`);
  lines.push(`| Jira project | \`${meta.project}\` |`);
  lines.push(`| Assignee identity | \`${meta.assignee}\` |`);
  lines.push(`| Allowed work dirs | \`${meta.workDirs}\` |`);
  lines.push(`| Poll interval | ${meta.pollInterval}s |`);
  lines.push(`| Manifest repo | \`${meta.manifestRepo}\` |`);
  lines.push(`| Slack channel | \`${meta.slackChannel || 'not set'}\` |`);
  lines.push('');

  // ── Active task ──────────────────────────────────────────────
  lines.push('## Active task');
  lines.push('');

  if (activeTask) {
    let plan = null;
    try { plan = JSON.parse(activeTask.execution_plan); } catch {}

    lines.push(`**${activeTask.jira_key}** ${statusEmoji(activeTask.status)} \`${activeTask.status}\``);
    lines.push(`> ${activeTask.title}`);
    lines.push('');

    if (activeTask.ticket_description) {
      lines.push('**Ticket description:**');
      lines.push('');
      lines.push(activeTask.ticket_description.slice(0, 800));
      lines.push('');
    }

    if (plan) {
      lines.push(`**Plan summary:** ${plan.summary || 'N/A'}`);
      lines.push(`**Estimated:** ~${plan.estimated_minutes || '?'} min`);
      lines.push('');

      if (plan.risks?.length) {
        lines.push('**Risks:**');
        for (const r of plan.risks) lines.push(`- ${r}`);
        lines.push('');
      }

      if (plan.steps?.length) {
        lines.push('**Execution steps:**');
        lines.push('');
        for (const s of plan.steps) {
          lines.push(`${s.order}. \`[${s.type}]\` ${s.description}`);
          if (s.target) lines.push(`   - target: \`${s.target}\``);
          if (s.notes)  lines.push(`   - note: ${s.notes}`);
        }
        lines.push('');
      }

      if (plan.definition_of_done) {
        lines.push(`**Done when:** ${plan.definition_of_done}`);
        lines.push('');
      }
    }

    if (activeTask.started_at) {
      lines.push(`Started: ${fmtDate(activeTask.started_at)}`);
      lines.push('');
    }

    const log = getRecentExecutionLog(activeTask.id);
    if (log) {
      lines.push('<details>');
      lines.push('<summary>Recent execution log (last 3000 chars)</summary>');
      lines.push('');
      lines.push('```');
      lines.push(log);
      lines.push('```');
      lines.push('</details>');
      lines.push('');
    }
  } else {
    lines.push('_No active task. Agent is idle or between cycles._');
    lines.push('');
  }

  // ── Priority queue ───────────────────────────────────────────
  lines.push('## Ticket queue (by priority)');
  lines.push('');

  if (queue.length) {
    lines.push('| # | Key | Priority | SP | Summary |');
    lines.push('|---|---|---|---|---|');
    queue.forEach((t, i) => {
      const sp   = t.story_points || '?';
      const pri  = `${priorityEmoji(t.priority)} ${t.priority}`;
      const summ = (t.summary || '').slice(0, 60);
      lines.push(`| ${i+1} | \`${t.jira_key}\` | ${pri} | ${sp} | ${summ} |`);
    });
  } else {
    lines.push('_Queue is empty._');
  }
  lines.push('');

  // ── Verification queue ───────────────────────────────────────
  if (verifyQueue.length) {
    lines.push('## Verification queue');
    lines.push('');
    lines.push('These tasks are `ai_completed` but not yet verified by a human.');
    lines.push('Run `node agent.js --verify` or add label `verified` in Jira.');
    lines.push('');
    lines.push('| Key | Title | Completed |');
    lines.push('|---|---|---|');
    for (const t of verifyQueue) {
      lines.push(`| \`${t.jira_key}\` | ${(t.title || '').slice(0, 60)} | ${fmtDate(t.completed_at)} |`);
    }
    lines.push('');
  }

  // ── Recent history ───────────────────────────────────────────
  lines.push('## Recent task history');
  lines.push('');

  if (recentTasks.length) {
    lines.push('| Key | Title | Status | Completed | Tokens |');
    lines.push('|---|---|---|---|---|');
    for (const t of recentTasks) {
      let plan = null;
      try { plan = JSON.parse(t.execution_plan); } catch {}
      const title   = (plan?.summary || t.title || '').slice(0, 55);
      const status  = `${statusEmoji(t.status)} ${t.status}`;
      const done    = fmtDate(t.completed_at);
      const tokens  = t.token_cost || '—';
      lines.push(`| \`${t.jira_key}\` | ${title} | ${status} | ${done} | ${tokens} |`);
    }
  } else {
    lines.push('_No completed tasks yet._');
  }
  lines.push('');

  // ── Backlog ──────────────────────────────────────────────────
  if (backlog.length) {
    lines.push('## Backlog (discovered tasks)');
    lines.push('');
    lines.push('These were found during execution and queued for later.');
    lines.push('Run `node agent.js` and choose **[b]acklog** to push them to Jira.');
    lines.push('');
    lines.push('| Priority | Type | Title | Discovered from |');
    lines.push('|---|---|---|---|');
    for (const b of backlog) {
      const pri  = priorityEmoji(b.priority_hint) + ' ' + (b.priority_hint || 'Medium');
      const type = b.suggested_type || 'chore';
      const title = (b.title || '').slice(0, 60);
      const from = b.discovered_from || '—';
      lines.push(`| ${pri} | \`${type}\` | ${title} | \`${from}\` |`);
    }
    lines.push('');
  }

  // ── Installed tools ──────────────────────────────────────────
  lines.push('## Installed tools (from manifest)');
  lines.push('');

  if (tools.length) {
    const byType = {};
    for (const t of tools) {
      if (!byType[t.type]) byType[t.type] = [];
      byType[t.type].push(t);
    }
    for (const [type, items] of Object.entries(byType)) {
      lines.push(`**${type}**`);
      for (const item of items) {
        const ver    = item.version ? ` @ ${item.version}` : '';
        const status = item.status !== 'installed' ? ` ⚠ ${item.status}` : '';
        lines.push(`- \`${item.name}\`${ver}${status}`);
      }
      lines.push('');
    }
  } else {
    lines.push('_No packages recorded yet. Run `node agent.js --update`._');
    lines.push('');
  }

  // ── Manifest sync status ─────────────────────────────────────
  lines.push('## Manifest sync');
  lines.push('');
  if (lastSync) {
    lines.push(`- Last sync: **${fmtDate(lastSync.synced_at)}**`);
    lines.push(`- Triggered by: \`${lastSync.triggered_by}\``);
    lines.push(`- Status: \`${lastSync.status}\``);
    lines.push(`- SHA: \`${(lastSync.manifest_sha || '').slice(0, 12)}...\``);
    lines.push(`- Changes: ${lastSync.delta_count}`);
  } else {
    lines.push('_No manifest sync recorded yet._');
  }
  lines.push('');

  // ── Warnings ─────────────────────────────────────────────────
  const hasWarnings = pendingCreds.length || flagged.length;
  if (hasWarnings) {
    lines.push('## ⚠ Warnings');
    lines.push('');

    if (pendingCreds.length) {
      lines.push('**Missing credentials** (integrations will not work until resolved):');
      for (const c of pendingCreds) {
        lines.push(`- \`${c.name}\` — ${c.description || 'no description'}`);
      }
      lines.push('');
      lines.push('Run `node agent.js --update` and enter the missing keys when prompted.');
      lines.push('');
    }

    if (flagged.length) {
      lines.push('**Packages removed from manifest** (flagged for human review — NOT auto-removed):');
      for (const f of flagged) {
        lines.push(`- \`${f.name}\` (${f.type}) — removed upstream on ${fmtDate(f.updated_at)}`);
      }
      lines.push('');
    }
  }

  // ── Instructions for Claude Code ────────────────────────────
  lines.push('---');
  lines.push('');
  lines.push('## Instructions for Claude Code');
  lines.push('');
  lines.push('You are the autonomous dev agent operating in WSL. This file is your state.');
  lines.push('');
  lines.push('**Always:**');
  lines.push('- Stay within allowed work dirs: `' + meta.workDirs + '`');
  lines.push('- After any execution, run tests before committing');
  lines.push('- Commit with format: `[JIRA-KEY] Short description`');
  lines.push('- If you discover new work, append to `DISCOVERED.md` in the project root');
  lines.push('- When a task is done, run: `node agent.js --export-context` to refresh this file');
  lines.push('');
  lines.push('**Never:**');
  lines.push('- Work outside allowed dirs');
  lines.push('- Delete or uninstall packages flagged as `removed_upstream` — flag for human review');
  lines.push('- Skip tests');
  lines.push('- Commit credentials or secrets');
  lines.push('');
  lines.push('**To resume the active task**, read the plan steps above and continue from');
  lines.push('where execution stopped. Check `git status` first.');
  lines.push('');
  lines.push('**To start the next task**, run: `node agent.js --once`');
  lines.push('');
  lines.push('_This file is auto-regenerated. Do not edit manually._');

  return lines.join('\n');
}

// ----------------------------------------------------------------
// Write to disk
// ----------------------------------------------------------------

function exportContext(outputPath) {
  const dest    = outputPath || DEFAULT_OUTPUT;
  const content = generateContextDoc();

  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, content, 'utf8');

  const lines = content.split('\n').length;
  const kb    = (Buffer.byteLength(content) / 1024).toFixed(1);
  console.log(`\x1b[32m[context]\x1b[0m CLAUDE.md written → ${dest}  (${lines} lines, ${kb} KB)`);

  return dest;
}

module.exports = { exportContext, generateContextDoc };
