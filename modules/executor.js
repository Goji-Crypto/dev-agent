'use strict';

/**
 * modules/executor.js
 * Runs AI providers against planned tasks with automatic fallback.
 * - Supports multiple backends: claude-code CLI, Anthropic API, OpenAI API
 * - Falls back to next provider on token exhaustion or errors
 * - Takes a git snapshot before execution (rollback support)
 * - Streams output to console + SQLite log
 * - Captures newly discovered tasks into backlog
 * - Applies labels on success (ai_completed for full tasks, completed+not_verified for sub-tasks)
 */

const { execSync } = require('child_process');
const { getDb, getConfig } = require('../core/db');
const {
  applyLabel, removeLabel, postComment,
  jiraFetch, extractAdfText, updateIssueTokenUsage,
  getProjectKey, transitionIssue,
} = require('./jira');
const { isEnabled: tokenEnabled, verifyToken, extractToken } = require('./plantoken');
const { runWithFallback } = require('../core/providers');

// ----------------------------------------------------------------
// Branch management — create feature branch in repos that require it
// ----------------------------------------------------------------

function getBranchRepos() {
  const raw = getConfig('branch_repos', '');
  return raw
    ? raw.split(',').map(p => p.trim().replace('~', process.env.HOME)).filter(Boolean)
    : [];
}

function ensureBranch(repoPath, branchName) {
  try {
    const current = execSync('git rev-parse --abbrev-ref HEAD', { cwd: repoPath, encoding: 'utf8' }).trim();
    if (current === branchName) {
      console.log(`\x1b[36m[git]\x1b[0m Already on branch ${branchName} in ${repoPath}`);
      return;
    }
    // Check if branch already exists
    const branches = execSync('git branch --list ' + branchName, { cwd: repoPath, encoding: 'utf8' }).trim();
    if (branches) {
      execSync(`git checkout ${branchName}`, { cwd: repoPath, encoding: 'utf8' });
      console.log(`\x1b[36m[git]\x1b[0m Checked out existing branch ${branchName} in ${repoPath}`);
    } else {
      execSync(`git checkout -b ${branchName}`, { cwd: repoPath, encoding: 'utf8' });
      console.log(`\x1b[32m[git]\x1b[0m Created branch ${branchName} in ${repoPath}`);
    }
  } catch (err) {
    console.warn(`\x1b[33m[git]\x1b[0m Could not create branch ${branchName} in ${repoPath}: ${err.message}`);
  }
}

function ensureBranchesForTask(jiraKey) {
  const repos = getBranchRepos();
  for (const repoPath of repos) {
    ensureBranch(repoPath, jiraKey);
  }
}

// ----------------------------------------------------------------
// Git snapshot (rollback reference)
// ----------------------------------------------------------------

function takeSnapshot(taskId, repoPath) {
  const db = getDb();
  let gitSha   = null;
  let diffPatch = null;

  try {
    gitSha    = execSync('git rev-parse HEAD', { cwd: repoPath, encoding: 'utf8' }).trim();
    diffPatch = execSync('git status --short', { cwd: repoPath, encoding: 'utf8' });
  } catch {
    // Not a git repo or no commits — that's OK
  }

  const snap = db.prepare(`
    INSERT INTO snapshots (task_id, repo_path, git_sha, diff_patch)
    VALUES (?, ?, ?, ?)
    RETURNING id
  `).get(taskId, repoPath, gitSha, diffPatch);

  db.prepare(`
    UPDATE tasks SET git_diff_ref = ? WHERE id = ?
  `).run(String(snap.id), taskId);

  return snap.id;
}

// ----------------------------------------------------------------
// Build Claude Code prompt from plan
// ----------------------------------------------------------------

function buildExecutionPrompt(task, plan) {
  const allowedDirs = getConfig('allowed_work_dirs', '~/projects');

  const steps = (plan.steps || [])
    .map(s => `${s.order}. [${s.type}] ${s.description}${s.target ? `\n   target: ${s.target}` : ''}${s.notes ? `\n   note: ${s.notes}` : ''}`)
    .join('\n');

  return `You are executing a development task from Jira ticket ${task.jira_key}.

Task: ${task.title}

Execution plan:
${steps}

Definition of done: ${plan.definition_of_done || 'All steps completed without errors.'}

Constraints:
- Only work within: ${allowedDirs}
- Run tests after any code changes
- Commit changes with message: "[${task.jira_key}] ${task.title}"
- If you discover additional work needed, list it at the end under "DISCOVERED_TASKS:"
- Do NOT implement suggestions or improvements outside the plan — add them to DISCOVERED_TASKS instead

When you finish, output one of these status lines as the very last thing you write:

  EXECUTION_STATUS: DONE
  EXECUTION_STATUS: DONE_WITH_CONCERNS — <brief description of the concern>
  EXECUTION_STATUS: BLOCKED — <what is blocking you and what human action is needed>
  EXECUTION_STATUS: NEEDS_CONTEXT — <specific question that needs answering before you can proceed>

Use DONE if all steps completed and tests pass.
Use DONE_WITH_CONCERNS if done but something notable needs human attention (e.g. a test is skipped, a workaround was used, a dependency is outdated).
Use BLOCKED if you cannot proceed without a change you cannot make yourself (missing credential, infra access, conflicting requirement).
Use NEEDS_CONTEXT if you hit an ambiguity in the requirements that needs a decision before you can continue.

Begin execution now.`;
}

// ----------------------------------------------------------------
// Run AI provider with fallback support
// ----------------------------------------------------------------

async function runProvider(prompt, taskId, creds) {
  const db = getDb();
  const { output, tokenUsage, provider } = await runWithFallback(prompt, taskId, creds);

  db.prepare(`
    UPDATE tasks
    SET execution_log = ?,
        token_cost = COALESCE(token_cost, 0) + ?,
        updated_at = datetime('now')
    WHERE id = ?
  `).run(output, tokenUsage ? tokenUsage.input_tokens + tokenUsage.output_tokens : 0, taskId);

  return { output, tokenUsage, provider };
}

// ----------------------------------------------------------------
// Parse discovered tasks from Claude output
// ----------------------------------------------------------------

function parseDiscoveredTasks(output, parentJiraKey) {
  const db      = getDb();
  const marker  = output.indexOf('DISCOVERED_TASKS:');
  if (marker === -1) return 0;

  const section = output.slice(marker + 'DISCOVERED_TASKS:'.length);
  const lines   = section.split('\n').filter(l => l.trim().startsWith('-'));

  const insert = db.prepare(`
    INSERT OR IGNORE INTO backlog
      (title, description, discovered_from, suggested_type, priority_hint)
    VALUES (@title, @description, @discovered_from, @suggested_type, @priority_hint)
  `);

  const NOISE = /^(none|n\/a|no\s+tasks?|no\s+new\s+tasks?|nothing)[\s.,!]/i;

  let count = 0;
  for (const line of lines) {
    const text = line.replace(/^-\s*/, '').trim();
    if (text && !NOISE.test(text)) {
      insert.run({
        title:          text.slice(0, 200),
        description:    text,
        discovered_from: parentJiraKey,
        suggested_type: 'chore',
        priority_hint:  'Medium',
      });
      count++;
    }
  }

  if (count) {
    console.log(`\x1b[33m[backlog]\x1b[0m ${count} tasks discovered during execution → queued.`);
  }

  return count;
}

// ----------------------------------------------------------------
// Parse EXECUTION_STATUS marker from Claude output
// ----------------------------------------------------------------

function parseExecutionStatus(output) {
  // Match the last occurrence — Claude might use the format mid-output when explaining
  const matches = [...output.matchAll(
    /EXECUTION_STATUS:\s*(DONE_WITH_CONCERNS|BLOCKED|NEEDS_CONTEXT|DONE)(?:\s*[-—]\s*(.+))?/gi
  )];

  if (!matches.length) return { status: 'done', detail: null };

  const last  = matches[matches.length - 1];
  const raw   = last[1].toUpperCase();
  const detail = last[2]?.trim() || null;

  const status =
    raw === 'DONE_WITH_CONCERNS' ? 'done_with_concerns' :
    raw === 'BLOCKED'            ? 'blocked'            :
    raw === 'NEEDS_CONTEXT'      ? 'needs_context'      :
    'done';

  return { status, detail };
}

// ----------------------------------------------------------------
// Main execute function
// ----------------------------------------------------------------

async function executeTask(task, plan, creds) {
  const db          = getDb();
  const workDir     = (getConfig('allowed_work_dirs', '~/projects') || '~/projects')
    .split(',')[0].trim().replace('~', process.env.HOME);

  // ── Plan token verification (prompt injection prevention) ──────
  if (tokenEnabled()) {
    try {
      const freshIssue = await jiraFetch('GET', `/rest/api/3/issue/${task.jira_key}?fields=description`, creds);
      const freshDesc  = freshIssue.fields.description;
      const descText   = freshDesc?.content ? extractAdfText(freshDesc) : (typeof freshDesc === 'string' ? freshDesc : '');
      const tokenId    = extractToken(descText);
      const result     = await verifyToken(task.jira_key, tokenId, descText);

      if (!result.valid) {
        const msg = `Plan token verification FAILED for ${task.jira_key}: ${result.reason || 'unknown reason'}`;
        console.error(`\n\x1b[31m[plantoken]\x1b[0m ⛔ ${msg}`);

        db.prepare(`
          UPDATE tasks
          SET status = 'failed', execution_log = ?, updated_at = datetime('now')
          WHERE id = ?
        `).run(`[SECURITY] ${msg}`, task.id);

        try {
          await postComment(
            task.jira_key,
            `⛔ AI agent BLOCKED at ${new Date().toISOString()}\n${msg}\n\nExecution was not started.`,
            creds
          );
        } catch { /* non-fatal */ }

        return { success: false, errorMsg: msg };
      }

      console.log(`\x1b[32m[plantoken]\x1b[0m Token verified for ${task.jira_key}.`);
    } catch (tokenErr) {
      const msg = `Plan token verification error for ${task.jira_key}: ${tokenErr.message}`;
      console.error(`\n\x1b[31m[plantoken]\x1b[0m ⛔ ${msg}`);

      db.prepare(`
        UPDATE tasks
        SET status = 'failed', execution_log = ?, updated_at = datetime('now')
        WHERE id = ?
      `).run(`[SECURITY] ${msg}`, task.id);

      return { success: false, errorMsg: msg };
    }
  }
  // ────────────────────────────────────────────────────────────────

  // Mark as executing
  db.prepare(`
    UPDATE tasks
    SET status = 'executing', started_at = datetime('now'), updated_at = datetime('now')
    WHERE id = ?
  `).run(task.id);

  // Create feature branch in any configured repos before touching anything
  ensureBranchesForTask(task.jira_key);

  // Snapshot before touching anything
  takeSnapshot(task.id, workDir);

  try { await transitionIssue(task.jira_key, 'In Progress', creds); } catch { /* non-fatal */ }

  // Post comment to Jira
  try {
    await postComment(
      task.jira_key,
      `AI agent started execution at ${new Date().toISOString()}\nPlan: ${plan.summary}`,
      creds
    );
  } catch { /* non-fatal */ }

  let success          = false;
  let executionStatus  = 'done';
  let detail           = null;
  let errorMsg         = null;

  try {
    const prompt = buildExecutionPrompt(task, plan);
    const { output, tokenUsage } = await runProvider(prompt, task.id, creds);

    // Parse discovered tasks and execution status
    parseDiscoveredTasks(output, task.jira_key);
    ({ status: executionStatus, detail } = parseExecutionStatus(output));

    // Map execution status → DB task status
    const dbStatus =
      executionStatus === 'done'                ? 'completed'                :
      executionStatus === 'done_with_concerns'  ? 'completed_with_concerns'  :
      executionStatus === 'blocked'             ? 'blocked'                  :
      executionStatus === 'needs_context'       ? 'needs_context'            :
      'completed';

    db.prepare(`
      UPDATE tasks
      SET status = ?, execution_detail = ?, completed_at = datetime('now'), updated_at = datetime('now')
      WHERE id = ?
    `).run(dbStatus, detail, task.id);

    // Console feedback
    if (executionStatus === 'done') {
      console.log(`\n\x1b[32m[executor]\x1b[0m Task ${task.jira_key} completed.`);
    } else if (executionStatus === 'done_with_concerns') {
      console.log(`\n\x1b[33m[executor]\x1b[0m Task ${task.jira_key} completed with concerns: ${detail}`);
    } else if (executionStatus === 'blocked') {
      console.log(`\n\x1b[31m[executor]\x1b[0m Task ${task.jira_key} BLOCKED: ${detail}`);
    } else if (executionStatus === 'needs_context') {
      console.log(`\n\x1b[35m[executor]\x1b[0m Task ${task.jira_key} NEEDS CONTEXT: ${detail}`);
    }

    // Jira label + comment — behaviour differs by status
    const isTerminal = executionStatus === 'done' || executionStatus === 'done_with_concerns';

    if (isTerminal) {
      try {
        await applyLabel(task.jira_key, 'ai_completed', creds, task.id);
      } catch (err) {
        console.warn(`\x1b[33m[jira]\x1b[0m Could not apply label: ${err.message.slice(0, 100)}`);
      }
    } else {
      try {
        await applyLabel(task.jira_key, `ai_${executionStatus}`, creds, task.id);
      } catch (err) {
        console.warn(`\x1b[33m[jira]\x1b[0m Could not apply label: ${err.message.slice(0, 100)}`);
      }
    }

    const commentLines = [`AI agent execution finished at ${new Date().toISOString()}`];
    if (executionStatus === 'done') {
      commentLines.push(`Status: ✅ DONE\n\nDefinition of done: ${plan.definition_of_done || 'N/A'}\n\nAwaiting human verification.`);
    } else if (executionStatus === 'done_with_concerns') {
      commentLines.push(`Status: ⚠️ DONE WITH CONCERNS\n\n${detail}\n\nDefinition of done: ${plan.definition_of_done || 'N/A'}\n\nAwaiting human verification.`);
    } else if (executionStatus === 'blocked') {
      commentLines.push(`Status: 🚫 BLOCKED\n\n${detail}\n\nHuman intervention required before execution can continue.`);
    } else if (executionStatus === 'needs_context') {
      commentLines.push(`Status: ❓ NEEDS CONTEXT\n\n${detail}\n\nPlease answer this question in a comment and re-run the task.`);
    }

    try {
      await postComment(task.jira_key, commentLines.join('\n'), creds);
    } catch (err) {
      console.warn(`\x1b[33m[jira]\x1b[0m Could not post comment: ${err.message.slice(0, 100)}`);
    }

    if (tokenUsage) {
      try { await updateIssueTokenUsage(task.jira_key, tokenUsage, creds); } catch (err) {
        console.warn(`\x1b[33m[tokens]\x1b[0m Could not update token usage: ${err.message.slice(0, 100)}`);
      }
    }

    // Only transition to Testing for terminal statuses
    if (isTerminal) {
      try { await transitionIssue(task.jira_key, 'Testing', creds); } catch { /* non-fatal */ }
    }

    success = isTerminal;

  } catch (err) {
    executionStatus = 'failed';
    errorMsg = err.message;
    console.error(`\n\x1b[31m[executor]\x1b[0m Execution failed: ${err.message}`);

    db.prepare(`
      UPDATE tasks
      SET status = 'failed',
          execution_log = execution_log || '\n[FATAL] ' || ?,
          updated_at = datetime('now')
      WHERE id = ?
    `).run(err.message, task.id);

    try {
      await postComment(
        task.jira_key,
        `AI agent execution FAILED at ${new Date().toISOString()}\nError: ${err.message}`,
        creds
      );
    } catch { /* non-fatal */ }
  }

  return { success, executionStatus, detail, errorMsg };
}

// ----------------------------------------------------------------
// Push backlog items to Jira
// ----------------------------------------------------------------

async function pushBacklogToJira(items, creds) {
  const db      = getDb();
  const project = await getProjectKey(creds);

  for (const item of items) {
    try {
      console.log(`  Pushing to Jira: ${item.title}`);

      const created = await jiraFetch('POST', '/rest/api/3/issue', creds, {
        fields: {
          project:   { key: project },
          summary:   item.title.slice(0, 255),
          issuetype: { name: item.suggested_type === 'bug' ? 'Bug' : 'Task' },
          description: {
            type: 'doc', version: 1,
            content: [{ type: 'paragraph', content: [{ type: 'text', text: item.description || item.title }] }],
          },
        },
      });

      const jiraKey = created?.key || 'pending';
      db.prepare(`
        UPDATE backlog SET status = 'pushed_to_jira', jira_key = ? WHERE id = ?
      `).run(jiraKey, item.id);

      console.log(`  \x1b[32m[ok]\x1b[0m Created: ${jiraKey} — ${item.title}`);
    } catch (err) {
      console.error(`  \x1b[31m[error]\x1b[0m Failed to push "${item.title}": ${err.message}`);
    }
  }
}

// ----------------------------------------------------------------
// Execute a single Jira sub-task (from the pending poller)
// ----------------------------------------------------------------

async function executeSubTask(subTaskIssue, creds) {
  const db         = getDb();
  const allowedDirs = getConfig('allowed_work_dirs', '~/projects');
  const workDir    = (allowedDirs || '~/projects')
    .split(',')[0].trim().replace('~', process.env.HOME);

  const subKey    = subTaskIssue.key;
  const parentKey = subTaskIssue.fields.parent?.key || subKey;
  const summary   = subTaskIssue.fields.summary || '';

  let descText = '';
  const desc = subTaskIssue.fields.description;
  if (typeof desc === 'string') descText = desc;
  else if (desc?.content)       descText = extractAdfText(desc);

  // Fetch parent story context
  let parentContext = '';
  if (parentKey !== subKey) {
    try {
      const parent = await jiraFetch(
        'GET', `/rest/api/3/issue/${parentKey}?fields=summary,description`, creds
      );
      parentContext = `Parent ticket: ${parentKey}\nParent summary: ${parent.fields.summary}\n`;
      if (parent.fields.description?.content) {
        parentContext += `Parent description:\n${extractAdfText(parent.fields.description)}\n`;
      }
    } catch { /* non-fatal */ }
  }

  // Create local task row
  const task = db.prepare(`
    INSERT INTO tasks (jira_key, title, execution_plan, status, source, created_at, updated_at)
    VALUES (@jira_key, @title, @execution_plan, 'executing', 'jira', datetime('now'), datetime('now'))
    RETURNING id
  `).get({
    jira_key:       subKey,
    title:          summary,
    execution_plan: JSON.stringify({ parent: parentKey, description: descText }),
  });

  db.prepare(`UPDATE tasks SET started_at = datetime('now') WHERE id = ?`).run(task.id);

  // Create feature branch in any configured repos before touching anything
  ensureBranchesForTask(parentKey);

  takeSnapshot(task.id, workDir);

  try { await transitionIssue(subKey, 'In Progress', creds); } catch { /* non-fatal */ }

  try {
    await postComment(
      parentKey,
      `AI agent started sub-task ${subKey} at ${new Date().toISOString()}\nSummary: ${summary}`,
      creds
    );
  } catch { /* non-fatal */ }

  const prompt = `You are executing a sub-task from Jira.

${parentContext}
Your task: ${subKey}
Summary: ${summary}

Description:
${descText || '(no description)'}

Constraints:
- Only work within: ${allowedDirs}
- Run tests after any code changes
- Commit changes with message: "[${parentKey}] ${summary}"
- If you discover additional work needed, list it at the end under "DISCOVERED_TASKS:"
- Do NOT implement suggestions or improvements outside the task — add them to DISCOVERED_TASKS instead

When you finish, output one of these status lines as the very last thing you write:

  EXECUTION_STATUS: DONE
  EXECUTION_STATUS: DONE_WITH_CONCERNS — <brief description of the concern>
  EXECUTION_STATUS: BLOCKED — <what is blocking you and what human action is needed>
  EXECUTION_STATUS: NEEDS_CONTEXT — <specific question that needs answering before you can proceed>

Use DONE if all steps completed and tests pass.
Use DONE_WITH_CONCERNS if done but something notable needs human attention.
Use BLOCKED if you cannot proceed without a change you cannot make yourself.
Use NEEDS_CONTEXT if you need a decision from a human before you can continue.

Begin execution now.`;

  let success         = false;
  let executionStatus = 'done';
  let detail          = null;
  let errorMsg        = null;
  let tokenUsage      = null;

  try {
    const result = await runProvider(prompt, task.id, creds);
    tokenUsage = result.tokenUsage;
    const { output } = result;
    parseDiscoveredTasks(output, parentKey);
    ({ status: executionStatus, detail } = parseExecutionStatus(output));

    const dbStatus =
      executionStatus === 'done'                ? 'completed'                :
      executionStatus === 'done_with_concerns'  ? 'completed_with_concerns'  :
      executionStatus === 'blocked'             ? 'blocked'                  :
      executionStatus === 'needs_context'       ? 'needs_context'            :
      'completed';

    db.prepare(`
      UPDATE tasks
      SET status = ?, execution_detail = ?, completed_at = datetime('now'), updated_at = datetime('now')
      WHERE id = ?
    `).run(dbStatus, detail, task.id);

    // Console feedback
    if (executionStatus === 'done') {
      console.log(`\n\x1b[32m[executor]\x1b[0m Sub-task ${subKey} completed.`);
    } else if (executionStatus === 'done_with_concerns') {
      console.log(`\n\x1b[33m[executor]\x1b[0m Sub-task ${subKey} completed with concerns: ${detail}`);
    } else if (executionStatus === 'blocked') {
      console.log(`\n\x1b[31m[executor]\x1b[0m Sub-task ${subKey} BLOCKED: ${detail}`);
    } else if (executionStatus === 'needs_context') {
      console.log(`\n\x1b[35m[executor]\x1b[0m Sub-task ${subKey} NEEDS CONTEXT: ${detail}`);
    }

    const isTerminal = executionStatus === 'done' || executionStatus === 'done_with_concerns';

    // Label lifecycle
    try { await removeLabel(subKey, 'ai_pending', creds); } catch { /* non-fatal */ }

    if (isTerminal) {
      try { await applyLabel(subKey, 'completed', creds, task.id); } catch (err) {
        console.warn(`\x1b[33m[jira]\x1b[0m Could not apply completed: ${err.message.slice(0, 100)}`);
      }
      try { await applyLabel(subKey, 'not_verified', creds, task.id); } catch (err) {
        console.warn(`\x1b[33m[jira]\x1b[0m Could not apply not_verified: ${err.message.slice(0, 100)}`);
      }
    } else {
      try { await applyLabel(subKey, `ai_${executionStatus}`, creds, task.id); } catch (err) {
        console.warn(`\x1b[33m[jira]\x1b[0m Could not apply label: ${err.message.slice(0, 100)}`);
      }
    }

    if (tokenUsage) {
      try { await updateIssueTokenUsage(subKey, tokenUsage, creds); } catch (err) {
        console.warn(`\x1b[33m[tokens]\x1b[0m Could not update sub-task token usage: ${err.message.slice(0, 100)}`);
      }
      if (parentKey !== subKey) {
        try { await updateIssueTokenUsage(parentKey, tokenUsage, creds); } catch (err) {
          console.warn(`\x1b[33m[tokens]\x1b[0m Could not update story token usage: ${err.message.slice(0, 100)}`);
        }
      }
    }

    if (isTerminal) {
      try { await transitionIssue(subKey, 'Testing', creds); } catch { /* non-fatal */ }
    }

    const commentLines = [`Sub-task ${subKey} finished at ${new Date().toISOString()}`];
    if (executionStatus === 'done') {
      commentLines.push('Status: ✅ DONE\nAwaiting verification.');
    } else if (executionStatus === 'done_with_concerns') {
      commentLines.push(`Status: ⚠️ DONE WITH CONCERNS\n\n${detail}\n\nAwaiting verification.`);
    } else if (executionStatus === 'blocked') {
      commentLines.push(`Status: 🚫 BLOCKED\n\n${detail}\n\nHuman intervention required.`);
    } else if (executionStatus === 'needs_context') {
      commentLines.push(`Status: ❓ NEEDS CONTEXT\n\n${detail}\n\nPlease answer in a comment and re-run.`);
    }

    try {
      await postComment(parentKey, commentLines.join('\n'), creds);
    } catch { /* non-fatal */ }

    success = isTerminal;

  } catch (err) {
    executionStatus = 'failed';
    errorMsg = err.message;
    console.error(`\n\x1b[31m[executor]\x1b[0m Sub-task ${subKey} failed: ${err.message}`);

    db.prepare(`
      UPDATE tasks
      SET status = 'failed',
          execution_log = execution_log || '\n[FATAL] ' || ?,
          updated_at = datetime('now')
      WHERE id = ?
    `).run(err.message, task.id);

    try {
      await postComment(
        parentKey,
        `Sub-task ${subKey} FAILED at ${new Date().toISOString()}\nError: ${err.message}`,
        creds
      );
    } catch { /* non-fatal */ }
  }

  return { success, executionStatus, detail, errorMsg, subKey, parentKey, tokenUsage };
}

module.exports = { executeTask, executeSubTask, pushBacklogToJira };
