'use strict';

/**
 * modules/console.js
 * All user-facing console interaction:
 *   - Display prioritised task list
 *   - User selects a task (or defers / quits)
 *   - Show dry-run plan and ask for confirmation
 *   - Show verification queue
 *   - Show status dashboard
 */

const readline = require('readline');
const { getDb, getConfig } = require('../core/db');
const { getSortedTickets, transitionIssue } = require('./jira');

// Chalk is ESM in v5+, so we lazy-import it
let chalk;
async function getChalk() {
  if (!chalk) chalk = (await import('chalk')).default;
  return chalk;
}

// ----------------------------------------------------------------
// Helpers
// ----------------------------------------------------------------

function hr(char = '─', len = 60) {
  return char.repeat(len);
}

function priorityColour(c, priority) {
  switch (priority) {
    case 'Critical':
    case 'Highest': return c.red(priority);
    case 'High':    return c.yellow(priority);
    case 'Medium':  return c.cyan(priority);
    default:        return c.gray(priority || 'Low');
  }
}

function statusBadge(c, status) {
  switch (status) {
    case 'executing': return c.bgYellow.black(' RUNNING ');
    case 'completed': return c.bgGreen.black(' DONE ');
    case 'failed':    return c.bgRed.white(' FAILED ');
    case 'planned':   return c.bgCyan.black(' PLANNED ');
    default:          return c.gray(status || '');
  }
}

function rl() {
  return readline.createInterface({
    input:  process.stdin,
    output: process.stdout,
  });
}

function ask(question) {
  return new Promise((resolve) => {
    const iface = rl();
    iface.question(question, (answer) => {
      iface.close();
      resolve(answer.trim());
    });
  });
}

// ----------------------------------------------------------------
// Task list display
// ----------------------------------------------------------------

async function showTaskList(tickets) {
  const c = await getChalk();
  const db = getDb();

  console.log('\n' + hr('═'));
  console.log(c.bold.cyan('  Jira Tickets — Sorted by Priority'));
  console.log(hr('═'));
  console.log(
    c.bold(
      `  ${'#'.padEnd(3)}  ${'Key'.padEnd(12)}  ${'Priority'.padEnd(10)}  ${'SP'.padEnd(4)}  ${'Agent'.padEnd(10)}  Summary`
    )
  );
  console.log(hr());

  for (let i = 0; i < tickets.length; i++) {
    const t     = tickets[i];
    const num   = String(i + 1).padEnd(3);
    const key   = t.jira_key.padEnd(12);
    const pri   = priorityColour(c, t.priority).padEnd(10);
    const sp    = String(t.story_points || '?').padEnd(4);
    const agent = t.agent_status ? statusBadge(c, t.agent_status) : c.gray('—').padEnd(10);
    const summ  = t.summary.length > 55 ? t.summary.slice(0, 52) + '...' : t.summary;

    console.log(`  ${num}  ${key}  ${pri}  ${sp}  ${agent}  ${summ}`);
  }

  console.log(hr());
  console.log(c.gray('  [s]elect  [e]xecute pending  [b]acklog  [v]erify queue  [u]pdate tools  [q]uit'));
  console.log(hr('═') + '\n');
}

// ----------------------------------------------------------------
// User task selection
// ----------------------------------------------------------------

async function promptTaskSelection(tickets) {
  const c = await getChalk();

  while (true) {
    const input = await ask(c.cyan('Enter choice (number, or s/e/b/v/u/q): '));

    if (input === 'q') return { action: 'quit' };
    if (input === 'e') return { action: 'execute_pending' };
    if (input === 'b') return { action: 'backlog' };
    if (input === 'v') return { action: 'verify' };
    if (input === 'u') return { action: 'update' };
    if (input === 's' || input === '') {
      // Auto-select top candidate
      return { action: 'select', ticket: tickets[0] };
    }

    const idx = parseInt(input, 10) - 1;
    if (!isNaN(idx) && idx >= 0 && idx < tickets.length) {
      return { action: 'select', ticket: tickets[idx] };
    }

    console.log(c.yellow('  Invalid choice. Try again.'));
  }
}

// ----------------------------------------------------------------
// Dry-run plan display + confirmation
// ----------------------------------------------------------------

async function showPlanAndConfirm(ticket, plan) {
  const c = await getChalk();

  console.log('\n' + hr('═'));
  console.log(c.bold.cyan(`  Execution Plan — ${ticket.jira_key}`));
  console.log(hr('═'));
  console.log(c.bold(`  ${plan.summary}`));
  console.log(c.gray(`  Estimated: ~${plan.estimated_minutes || '?'} min`));

  if (plan.risks?.length) {
    console.log('\n' + c.yellow('  Risks:'));
    for (const r of plan.risks) console.log(c.yellow(`    · ${r}`));
  }

  console.log('\n' + c.bold('  Steps:'));
  for (const step of plan.steps || []) {
    const type = c.cyan(`[${step.type}]`);
    console.log(`    ${String(step.order).padStart(2)}. ${type} ${step.description}`);
    if (step.target) console.log(c.gray(`        → ${step.target}`));
    if (step.notes)  console.log(c.gray(`        ℹ ${step.notes}`));
  }

  if (plan.discovered_tasks?.length) {
    console.log('\n' + c.yellow(`  Discovered tasks (→ backlog): ${plan.discovered_tasks.length}`));
    for (const dt of plan.discovered_tasks) {
      console.log(c.yellow(`    · [${dt.suggested_type}] ${dt.title}`));
    }
  }

  if (plan.definition_of_done) {
    console.log('\n' + c.bold('  Done when:'));
    console.log(c.green(`    ${plan.definition_of_done}`));
  }

  console.log('\n' + hr('═'));
  console.log(c.gray('  [c]reate tasks  [d]efer  [q]uit'));
  console.log(hr('═') + '\n');

  while (true) {
    const input = await ask(c.cyan('Proceed? (c/d/q): '));
    if (input === 'c') return 'create';
    if (input === 'd') return 'defer';
    if (input === 'q') return 'quit';
    console.log(c.yellow('  Please enter c, d, or q.'));
  }
}

// ----------------------------------------------------------------
// Verification queue
// ----------------------------------------------------------------

async function showVerifyQueue(creds) {
  const c  = await getChalk();
  const db = getDb();

  const tasks = db.prepare(`
    SELECT t.id, t.jira_key, t.title, t.completed_at,
           tl.label as has_verified
    FROM tasks t
    LEFT JOIN task_labels tl ON tl.task_id = t.id AND tl.label = 'verified'
    WHERE t.status = 'completed' AND tl.label IS NULL
    ORDER BY t.completed_at DESC
    LIMIT 30
  `).all();

  console.log('\n' + hr('═'));
  console.log(c.bold.cyan('  Verification Queue — Completed but unverified'));
  console.log(hr('═'));

  if (!tasks.length) {
    console.log(c.green('  All completed tasks have been verified.'));
    console.log(hr('═') + '\n');
    return;
  }

  for (let i = 0; i < tasks.length; i++) {
    const t   = tasks[i];
    const idx = String(i + 1).padEnd(3);
    const ts  = (t.completed_at || '').slice(0, 16);
    console.log(`  ${idx}  ${t.jira_key.padEnd(12)}  ${ts.padEnd(17)}  ${t.title.slice(0, 45)}`);
  }

  console.log('\n' + c.gray('  Enter number to mark verified, or [q] to go back.'));
  console.log(hr('═') + '\n');

  while (true) {
    const input = await ask(c.cyan('Mark verified (number or q): '));
    if (input === 'q') return;

    const idx = parseInt(input, 10) - 1;
    if (!isNaN(idx) && idx >= 0 && idx < tasks.length) {
      const task = tasks[idx];
      db.prepare(`UPDATE tasks SET status = 'verified', updated_at = datetime('now') WHERE id = ?`).run(task.id);
      db.prepare(`
        INSERT INTO task_labels (task_id, jira_key, label, applied_by)
        VALUES (?, ?, 'verified', 'human')
      `).run(task.id, task.jira_key);

      if (creds) {
        try { await transitionIssue(task.jira_key, 'Done', creds); } catch { /* non-fatal */ }
      }

      console.log(c.green(`  Marked verified: ${task.jira_key}`));

      // Remove from local list
      tasks.splice(idx, 1);
      if (!tasks.length) {
        console.log(c.green('  Queue is now empty.'));
        return;
      }
    } else {
      console.log(c.yellow('  Invalid input.'));
    }
  }
}

// ----------------------------------------------------------------
// Backlog display
// ----------------------------------------------------------------

async function showBacklog() {
  const c  = await getChalk();
  const db = getDb();

  const items = db.prepare(`
    SELECT id, title, discovered_from, suggested_type, priority_hint,
           status, created_at
    FROM backlog
    WHERE status = 'pending'
    ORDER BY
      CASE priority_hint WHEN 'High' THEN 1 WHEN 'Medium' THEN 2 ELSE 3 END,
      created_at ASC
    LIMIT 50
  `).all();

  console.log('\n' + hr('═'));
  console.log(c.bold.cyan('  Backlog — Discovered Tasks'));
  console.log(hr('═'));

  if (!items.length) {
    console.log(c.gray('  Backlog is empty.'));
  } else {
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      const idx  = String(i + 1).padEnd(3);
      const type = c.cyan(`[${item.suggested_type}]`);
      const pri  = priorityColour(c, item.priority_hint);
      const from = c.gray(`← ${item.discovered_from}`);
      console.log(`  ${idx}  ${type} ${pri.padEnd(8)}  ${item.title.slice(0, 50)}  ${from}`);
    }
  }

  console.log('\n' + c.gray('  [p]ush all to Jira  [d]ismiss one (number)  [q]uit'));
  console.log(hr('═') + '\n');

  const input = await ask(c.cyan('Choice: '));
  if (input === 'q') return { action: 'back' };
  if (input === 'p') return { action: 'push_all', items };

  const idx = parseInt(input, 10) - 1;
  if (!isNaN(idx) && idx >= 0 && idx < items.length) {
    return { action: 'dismiss', item: items[idx] };
  }

  return { action: 'back' };
}

// ----------------------------------------------------------------
// Status dashboard
// ----------------------------------------------------------------

async function showStatus(creds) {
  const c  = await getChalk();
  const db = getDb();

  const stats = db.prepare(`
    SELECT status, COUNT(*) as cnt FROM tasks GROUP BY status
  `).all();

  const ticketCount = db.prepare(`SELECT COUNT(*) as cnt FROM tickets`).get();
  const backlogCount = db.prepare(`SELECT COUNT(*) as cnt FROM backlog WHERE status='pending'`).get();
  const pendingCreds = db.prepare(`SELECT COUNT(*) as cnt FROM installed_packages WHERE status='pending_credential'`).get();

  console.log('\n' + hr('═'));
  console.log(c.bold.cyan('  Agent Status'));
  console.log(hr('═'));
  console.log(`  Tickets cached:        ${ticketCount.cnt}`);
  console.log(`  Backlog pending:       ${backlogCount.cnt}`);
  console.log(`  Pending credentials:   ${pendingCreds.cnt}`);
  console.log('\n  Task breakdown:');
  for (const row of stats) {
    console.log(`    ${row.status.padEnd(15)} ${row.cnt}`);
  }

  const lastSync = db.prepare(`
    SELECT synced_at, delta_count FROM manifest_syncs ORDER BY id DESC LIMIT 1
  `).get();
  if (lastSync) {
    console.log(`\n  Last manifest sync:    ${lastSync.synced_at}  (${lastSync.delta_count} changes)`);
  }

  // AI Provider status
  try {
    const { getProviderStatus } = require('../core/providers');
    const providers = getProviderStatus(creds);
    console.log('\n  ' + c.bold('AI Providers:'));
    for (const p of providers) {
      const icon  = p.available ? c.green('●') : c.red('○');
      const role  = p.role === 'primary'  ? c.cyan(' (primary)')  :
                    p.role === 'fallback' ? c.yellow(' (fallback)') :
                    c.gray(' (disabled)');
      const extra = !p.available && p.reason ? c.gray(` — ${p.reason}`) : '';
      console.log(`    ${icon} ${p.name.padEnd(14)}${role}${extra}`);
    }
  } catch { /* providers module not yet available */ }

  console.log(hr('═') + '\n');
}

// ----------------------------------------------------------------
// After-task notification prompt
// ----------------------------------------------------------------

async function promptPostTask(jiraKey, planSummary) {
  const c = await getChalk();

  console.log('\n' + hr('═'));
  console.log(c.bold.green(`  Task completed: ${jiraKey}`));
  console.log(c.gray(`  ${planSummary}`));
  console.log(hr());
  console.log(c.gray('  [c]ontinue to next  [p]ause (exit loop)  [q]uit agent'));
  console.log(hr('═') + '\n');

  while (true) {
    const input = await ask(c.cyan('Next action (c/p/q): '));
    if (input === 'c') return 'continue';
    if (input === 'p') return 'pause';
    if (input === 'q') return 'quit';
    console.log(c.yellow('  Enter c, p, or q.'));
  }
}

// ----------------------------------------------------------------
// Pending sub-tasks display
// ----------------------------------------------------------------

async function showPendingSubTasks(subTasks) {
  const c = await getChalk();

  console.log('\n' + hr('═'));
  console.log(c.bold.cyan('  Pending Sub-tasks — Ready for Execution'));
  console.log(hr('═'));

  if (!subTasks.length) {
    console.log(c.gray('  No pending sub-tasks.'));
    console.log(hr('═') + '\n');
    return;
  }

  console.log(
    c.bold(`  ${'#'.padEnd(3)}  ${'Key'.padEnd(12)}  ${'Parent'.padEnd(12)}  Summary`)
  );
  console.log(hr());

  for (let i = 0; i < subTasks.length; i++) {
    const st     = subTasks[i];
    const num    = String(i + 1).padEnd(3);
    const key    = st.key.padEnd(12);
    const parent = (st.fields.parent?.key || '—').padEnd(12);
    const summ   = (st.fields.summary || '').slice(0, 55);
    console.log(`  ${num}  ${key}  ${parent}  ${summ}`);
  }

  console.log(hr());
  console.log(c.gray(`  ${subTasks.length} sub-task(s) will be executed sequentially.`));
  console.log(hr('═') + '\n');
}

module.exports = {
  showTaskList,
  promptTaskSelection,
  showPlanAndConfirm,
  showVerifyQueue,
  showBacklog,
  showStatus,
  promptPostTask,
  showPendingSubTasks,
};
