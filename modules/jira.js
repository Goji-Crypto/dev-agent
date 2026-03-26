'use strict';

/**
 * modules/jira.js
 * Polls Jira for tickets assigned to the configured identity,
 * sorts by priority, caches in SQLite, then calls Claude Code
 * to generate an execution plan for the best candidate.
 *
 * Uses Jira REST API v3 directly (node-fetch) — the jira-client
 * npm package used the removed v2 search endpoint.
 */

const { getDb, getConfig } = require('../core/db');
const { issueToken, tokenHeaderLine, isEnabled: tokenEnabled } = require('./plantoken');

const PRIORITY_RANK = {
  'Highest':  1,
  'Critical': 1,
  'High':     2,
  'Medium':   3,
  'Low':      4,
  'Lowest':   5,
};

// ----------------------------------------------------------------
// Jira REST API v3 helpers
// ----------------------------------------------------------------

function jiraAuth(creds) {
  const baseUrl = creds.get('JIRA_URL').replace(/\/+$/, '');
  const email   = creds.get('JIRA_EMAIL');
  const token   = creds.get('JIRA_API_TOKEN');
  const auth    = Buffer.from(`${email}:${token}`).toString('base64');
  return { baseUrl, auth };
}

async function jiraFetch(method, path, creds, body = null) {
  const { default: fetch } = await import('node-fetch');
  const { baseUrl, auth }  = jiraAuth(creds);

  const opts = {
    method,
    headers: {
      'Authorization': `Basic ${auth}`,
      'Accept':        'application/json',
      'Content-Type':  'application/json',
    },
  };
  if (body) opts.body = JSON.stringify(body);

  const res = await fetch(`${baseUrl}${path}`, opts);

  if (!res.ok) {
    const text = await res.text();
    throw new Error(text);
  }

  if (res.status === 204) return null;

  const contentType = res.headers.get('content-type') || '';
  if (contentType.includes('application/json')) {
    const text = await res.text();
    return text ? JSON.parse(text) : null;
  }
  return null;
}

// ----------------------------------------------------------------
// Resolve project key — config may store a name ("Trade Tech") or
// a key ("TT"). JQL accepts both but issue creation needs the key.
// ----------------------------------------------------------------

let _resolvedProjectKey = null;

async function getProjectKey(creds) {
  if (_resolvedProjectKey) return _resolvedProjectKey;

  const configured = getConfig('jira_project_key');
  if (!configured) throw new Error('jira_project_key is not configured.');

  if (!/\s/.test(configured)) {
    _resolvedProjectKey = configured;
    return configured;
  }

  const projects = await jiraFetch('GET', '/rest/api/3/project', creds);
  const match = projects.find(p =>
    p.name.toLowerCase() === configured.toLowerCase() || p.key === configured
  );
  if (match) {
    _resolvedProjectKey = match.key;
    console.log(`\x1b[36m[jira]\x1b[0m Resolved project "${configured}" → ${match.key}`);
    return match.key;
  }

  throw new Error(`Could not resolve project: "${configured}"`);
}

// ----------------------------------------------------------------
// Fetch tickets from Jira (v3 POST /rest/api/3/search/jql)
// ----------------------------------------------------------------

async function fetchTickets(creds) {
  const project  = getConfig('jira_project_key');
  const assignee = getConfig('jira_assignee_identity');

  if (!project || !assignee) {
    throw new Error('jira_project_key or jira_assignee_identity not configured.');
  }

  const jql = [
    `project = "${project}"`,
    `assignee = "${assignee}"`,
    `status NOT IN ("Done","Closed","Resolved","ai_completed")`,
    `(labels is EMPTY OR labels NOT IN ("planner_completed"))`,
  ].join(' AND ') + ' ORDER BY priority ASC, updated DESC';

  console.log('\x1b[36m[jira]\x1b[0m Polling tickets...');

  const result = await jiraFetch('POST', '/rest/api/3/search/jql', creds, {
    jql,
    maxResults: 50,
    fields: [
      'summary', 'description', 'priority', 'status',
      'assignee', 'labels', 'issuetype',
      'customfield_10016',
      'updated', 'created',
    ],
  });

  return result.issues || [];
}

// ----------------------------------------------------------------
// Cache tickets in SQLite
// ----------------------------------------------------------------

function cacheTickets(issues) {
  const db     = getDb();
  const upsert = db.prepare(`
    INSERT INTO tickets
      (jira_key, summary, description, priority, priority_rank,
       status, assignee, labels, issue_type, story_points, fetched_at, updated_at)
    VALUES
      (@jira_key, @summary, @description, @priority, @priority_rank,
       @status, @assignee, @labels, @issue_type, @story_points, datetime('now'), datetime('now'))
    ON CONFLICT(jira_key) DO UPDATE SET
      summary      = excluded.summary,
      description  = excluded.description,
      priority     = excluded.priority,
      priority_rank= excluded.priority_rank,
      status       = excluded.status,
      labels       = excluded.labels,
      story_points = excluded.story_points,
      fetched_at   = datetime('now'),
      updated_at   = datetime('now')
  `);

  const doUpsert = db.transaction((issues) => {
    for (const issue of issues) {
      const f     = issue.fields;
      const pName = f.priority?.name || 'Medium';

      // v3 description is ADF object — extract plain text
      let descText = '';
      if (typeof f.description === 'string') {
        descText = f.description;
      } else if (f.description?.content) {
        descText = extractAdfText(f.description);
      }

      upsert.run({
        jira_key:      issue.key,
        summary:       f.summary,
        description:   descText,
        priority:      pName,
        priority_rank: PRIORITY_RANK[pName] || 3,
        status:        f.status?.name || '',
        assignee:      f.assignee?.emailAddress || f.assignee?.displayName || '',
        labels:        JSON.stringify(f.labels || []),
        issue_type:    f.issuetype?.name || '',
        story_points:  f.customfield_10016 || null,
      });
    }
  });

  doUpsert(issues);
  console.log(`\x1b[36m[jira]\x1b[0m Cached ${issues.length} tickets.`);
}

// ----------------------------------------------------------------
// ADF (Atlassian Document Format) → plain text
// ----------------------------------------------------------------

function extractAdfText(node) {
  if (!node) return '';
  if (node.type === 'text') return node.text || '';
  if (!node.content) return '';
  return node.content.map(extractAdfText).join(
    node.type === 'paragraph' || node.type === 'heading' ? '\n' : ''
  );
}

function textToAdf(text) {
  return {
    type: 'doc',
    version: 1,
    content: text.split('\n').filter(Boolean).map(line => ({
      type: 'paragraph',
      content: [{ type: 'text', text: line }],
    })),
  };
}

// ----------------------------------------------------------------
// Select best candidate (priority → story points → age)
// ----------------------------------------------------------------

function selectBestCandidate() {
  const db = getDb();

  const ticket = db.prepare(`
    SELECT t.*
    FROM tickets t
    LEFT JOIN tasks tk ON tk.jira_key = t.jira_key
      AND tk.status IN ('planned','selected','executing','completed')
    WHERE tk.id IS NULL
    ORDER BY t.priority_rank ASC,
             COALESCE(t.story_points, 99) ASC,
             t.updated_at DESC
    LIMIT 1
  `).get();

  return ticket || null;
}

// ----------------------------------------------------------------
// Get full sorted list for console display
// ----------------------------------------------------------------

function getSortedTickets(limit = 20) {
  return getDb().prepare(`
    SELECT t.jira_key, t.summary, t.priority, t.story_points,
           t.status as jira_status,
           (SELECT tk.status FROM tasks tk
            WHERE tk.jira_key = t.jira_key
              AND tk.status IN ('planned','selected','executing','completed')
            ORDER BY tk.updated_at DESC LIMIT 1
           ) as agent_status
    FROM tickets t
    ORDER BY t.priority_rank ASC,
             COALESCE(t.story_points, 99) ASC,
             t.updated_at DESC
    LIMIT ?
  `).all(limit);
}

// ----------------------------------------------------------------
// Write AGENT-PLAN-TOKEN header into the Jira ticket description (ADF)
// ----------------------------------------------------------------

async function applyPlanToken(jiraKey, tokenId, creds) {
  let desc;
  try {
    const issue = await jiraFetch('GET', `/rest/api/3/issue/${jiraKey}?fields=description`, creds);
    desc = issue.fields.description;
  } catch { return; }

  if (!desc || desc.type !== 'doc') {
    desc = { type: 'doc', version: 1, content: [] };
  }
  if (!desc.content) desc.content = [];

  const TOKEN_PREFIX = 'AGENT-PLAN-TOKEN:';
  const headerNode = {
    type:    'paragraph',
    content: [{ type: 'text', text: tokenHeaderLine(tokenId), marks: [{ type: 'code' }] }],
  };

  const existingIdx = desc.content.findIndex(p =>
    p.content?.[0]?.text?.startsWith(TOKEN_PREFIX)
  );

  if (existingIdx >= 0) {
    desc.content[existingIdx] = headerNode;
  } else {
    desc.content.unshift(headerNode);
  }

  await jiraFetch('PUT', `/rest/api/3/issue/${jiraKey}`, creds, {
    fields: { description: desc },
  });

  console.log(`\x1b[36m[plantoken]\x1b[0m Token header written to ${jiraKey}.`);
}

// ----------------------------------------------------------------
// Claude planning call
// ----------------------------------------------------------------

async function generatePlan(ticket, creds) {
  const db = getDb();
  const { runWithFallback } = require('../core/providers');

  console.log(`\x1b[36m[planner]\x1b[0m Generating execution plan for ${ticket.jira_key}...`);

  const allowedDirs = getConfig('allowed_work_dirs', '~/projects');

  const prompt = `You are a senior engineer reviewing a Jira ticket. 
Generate a detailed, step-by-step execution plan as JSON.

Ticket: ${ticket.jira_key}
Summary: ${ticket.summary}
Priority: ${ticket.priority}
Type: ${ticket.issue_type || 'Task'}
Description:
${ticket.description || '(no description)'}

Respond ONLY with valid JSON in this exact shape:
{
  "summary": "one-line summary of the work",
  "estimated_minutes": 30,
  "steps": [
    {
      "order": 1,
      "type": "read|write|shell|test|git",
      "description": "what this step does",
      "target": "file path or command",
      "notes": "any caveats",
      "depends_on": []
    },
    {
      "order": 2,
      "type": "write",
      "description": "example step that depends on step 1",
      "target": "src/index.js",
      "notes": "",
      "depends_on": [1]
    }
  ],
  "risks": ["list any risks or unknowns"],
  "discovered_tasks": [
    {
      "title": "short title",
      "description": "why this was discovered",
      "suggested_type": "bug|feature|chore|docs",
      "priority_hint": "High|Medium|Low"
    }
  ],
  "definition_of_done": "how to verify this is complete"
}

Scope is limited to: ${allowedDirs}
Be specific and conservative. Flag anything uncertain in risks.`;

  const { output } = await runWithFallback(prompt, 0, creds);

  let plan;
  try {
    let raw = output;
    const jsonBlockMatch = raw.match(/```json\s*([\s\S]*?)```/);
    if (jsonBlockMatch) {
      raw = jsonBlockMatch[1];
    } else {
      const start = raw.indexOf('{');
      const end = raw.lastIndexOf('}');
      if (start !== -1 && end !== -1) raw = raw.slice(start, end + 1);
    }
    plan = JSON.parse(raw.trim());
  } catch {
    throw new Error(`Could not parse AI plan as JSON.\nRaw:\n${output}`);
  }

  const task = db.prepare(`
    INSERT INTO tasks (jira_key, title, execution_plan, status, source, created_at, updated_at)
    VALUES (@jira_key, @title, @execution_plan, 'planned', 'jira', datetime('now'), datetime('now'))
    RETURNING id
  `).get({
    jira_key:       ticket.jira_key,
    title:          ticket.summary,
    execution_plan: JSON.stringify(plan),
  });

  if (plan.discovered_tasks?.length) {
    const insertBacklog = db.prepare(`
      INSERT OR IGNORE INTO backlog
        (title, description, discovered_from, suggested_type, priority_hint, created_at)
      VALUES (@title, @description, @discovered_from, @suggested_type, @priority_hint, datetime('now'))
    `);
    for (const dt of plan.discovered_tasks) {
      insertBacklog.run({
        title:          dt.title,
        description:    dt.description,
        discovered_from: ticket.jira_key,
        suggested_type: dt.suggested_type || 'chore',
        priority_hint:  dt.priority_hint  || 'Medium',
      });
    }
    console.log(`\x1b[33m[backlog]\x1b[0m ${plan.discovered_tasks.length} discovered tasks queued.`);
  }

  // Issue plan token and write it to the ticket (prompt injection prevention)
  if (tokenEnabled()) {
    try {
      const tokenId = await issueToken(ticket.jira_key, ticket.description || '');
      if (tokenId) await applyPlanToken(ticket.jira_key, tokenId, creds);
    } catch (tokenErr) {
      console.warn(`\x1b[33m[plantoken]\x1b[0m Could not issue plan token: ${tokenErr.message}`);
    }
  }

  try {
    await applyLabel(ticket.jira_key, 'AI_Generated', creds, task.id);
  } catch (err) {
    console.warn(`\x1b[33m[warn]\x1b[0m Could not apply Jira label: ${err.message}`);
  }

  return { task, plan };
}

// ----------------------------------------------------------------
// Apply a Jira label (v3 PUT /rest/api/3/issue/{key})
// ----------------------------------------------------------------

async function applyLabel(jiraKey, label, creds, taskId = null) {
  const db = getDb();

  const issue  = await jiraFetch('GET', `/rest/api/3/issue/${jiraKey}?fields=labels`, creds);
  const labels = issue.fields.labels || [];
  const labelNames = labels.map(l => typeof l === 'string' ? l : l.name || l);

  if (!labelNames.includes(label)) {
    await jiraFetch('PUT', `/rest/api/3/issue/${jiraKey}`, creds, {
      fields: { labels: [...labelNames, label] },
    });
  }

  if (taskId) {
    db.prepare(`
      INSERT INTO task_labels (task_id, jira_key, label, applied_by)
      VALUES (?, ?, ?, 'agent')
    `).run(taskId, jiraKey, label);
  }

  console.log(`\x1b[36m[jira]\x1b[0m Label "${label}" applied to ${jiraKey}.`);
}

// ----------------------------------------------------------------
// Post a comment to Jira (v3 — ADF format)
// ----------------------------------------------------------------

async function postComment(jiraKey, body, creds) {
  await jiraFetch('POST', `/rest/api/3/issue/${jiraKey}/comment`, creds, {
    body: textToAdf(body),
  });
}

// ----------------------------------------------------------------
// Transition a Jira issue to a target status
// ----------------------------------------------------------------

async function transitionIssue(jiraKey, targetStatusName, creds) {
  const data = await jiraFetch('GET', `/rest/api/3/issue/${jiraKey}/transitions`, creds);
  const transitions = data.transitions || [];
  const target = targetStatusName.toLowerCase();

  const transition = transitions.find(t =>
    t.to?.name?.toLowerCase() === target || t.name?.toLowerCase() === target
  );

  if (!transition) {
    const avail = transitions.map(t => t.to?.name).filter(Boolean).join(', ');
    console.warn(`\x1b[33m[jira]\x1b[0m No transition to "${targetStatusName}" for ${jiraKey}. Available: ${avail}`);
    return false;
  }

  await jiraFetch('POST', `/rest/api/3/issue/${jiraKey}/transitions`, creds, {
    transition: { id: transition.id },
  });

  console.log(`\x1b[36m[jira]\x1b[0m ${jiraKey} → ${transition.to?.name || targetStatusName}`);
  return true;
}

// ----------------------------------------------------------------
// Create an issue link (e.g. "X blocks Y")
// ----------------------------------------------------------------

async function createIssueLink(inwardKey, outwardKey, creds) {
  await jiraFetch('POST', '/rest/api/3/issueLink', creds, {
    type:          { name: 'Blocks' },
    inwardIssue:   { key: inwardKey },
    outwardIssue:  { key: outwardKey },
  });
  console.log(`\x1b[36m[jira]\x1b[0m Link: ${inwardKey} blocks ${outwardKey}`);
}

// ----------------------------------------------------------------
// Remove a label from an issue
// ----------------------------------------------------------------

async function removeLabel(jiraKey, label, creds) {
  const issue  = await jiraFetch('GET', `/rest/api/3/issue/${jiraKey}?fields=labels`, creds);
  const labels = (issue.fields.labels || [])
    .map(l => typeof l === 'string' ? l : l.name || l)
    .filter(l => l !== label);

  await jiraFetch('PUT', `/rest/api/3/issue/${jiraKey}`, creds, {
    fields: { labels },
  });

  console.log(`\x1b[36m[jira]\x1b[0m Label "${label}" removed from ${jiraKey}.`);
}

// ----------------------------------------------------------------
// Sub-task management
// ----------------------------------------------------------------

let _subTaskTypeId = null;

async function getSubTaskIssueTypeId(creds) {
  if (_subTaskTypeId) return _subTaskTypeId;
  const projectKey = await getProjectKey(creds);

  // Use project-specific endpoint — the global list may return
  // sub-task types scoped to other projects
  try {
    const meta = await jiraFetch(
      'GET', `/rest/api/3/issue/createmeta/${projectKey}/issuetypes`, creds
    );
    const types = meta.issueTypes || meta.values || [];
    const subType = types.find(t => t.subtask === true);
    if (subType) {
      _subTaskTypeId = subType.id;
      return _subTaskTypeId;
    }
  } catch { /* fall through to global lookup */ }

  // Fallback: global list filtered to global scope
  const allTypes = await jiraFetch('GET', '/rest/api/3/issuetype', creds);
  const subType = allTypes.find(t =>
    t.subtask === true && (!t.scope || t.scope === 'global' || !t.scope.project)
  );
  if (!subType) {
    throw new Error('No sub-task issue type found for project ' + projectKey);
  }
  _subTaskTypeId = subType.id;
  return _subTaskTypeId;
}

async function createPlanSubTasks(parentKey, plan, creds) {
  const project   = await getProjectKey(creds);
  const subTypeId = await getSubTaskIssueTypeId(creds);
  const results   = [];

  for (const step of plan.steps || []) {
    const summary = `[Step ${step.order}] ${step.description}`.slice(0, 255);
    const descLines = [
      `Type: ${step.type}`,
      step.target ? `Target: ${step.target}` : null,
      step.notes  ? `Notes: ${step.notes}`   : null,
      '',
      `Parent plan: ${plan.summary}`,
      `Definition of done: ${plan.definition_of_done || 'N/A'}`,
    ].filter(l => l !== null);

    try {
      const created = await jiraFetch('POST', '/rest/api/3/issue', creds, {
        fields: {
          project:   { key: project },
          parent:    { key: parentKey },
          summary,
          description: textToAdf(descLines.join('\n')),
          issuetype: { id: subTypeId },
          labels:    ['ai_pending'],
        },
      });
      console.log(`\x1b[32m[jira]\x1b[0m Created: ${created.key} — ${summary.slice(0, 60)}`);
      results.push({ key: created.key, step });
    } catch (err) {
      console.error(`\x1b[31m[jira]\x1b[0m Failed step ${step.order}: ${err.message.slice(0, 150)}`);
    }
  }

  // Wire up dependency links (depends_on → Jira "Blocks" links)
  const orderToKey = {};
  for (const { key, step } of results) orderToKey[step.order] = key;

  for (const { key, step } of results) {
    for (const depOrder of (step.depends_on || [])) {
      const blockerKey = orderToKey[depOrder];
      if (blockerKey) {
        try {
          await createIssueLink(blockerKey, key, creds);
        } catch (err) {
          console.warn(`\x1b[33m[jira]\x1b[0m Could not create link ${blockerKey}→${key}: ${err.message.slice(0, 80)}`);
        }
      }
    }
  }

  // Hold sub-tasks until the parent is explicitly released.
  // Remove the 'next_stage' label from the parent in Jira to allow execution.
  try {
    await applyLabel(parentKey, 'next_stage', creds);
    console.log(`\x1b[36m[jira]\x1b[0m ${parentKey} marked next_stage — sub-tasks will not execute until label is removed.`);
  } catch (err) {
    console.warn(`\x1b[33m[warn]\x1b[0m Could not apply next_stage to ${parentKey}: ${err.message}`);
  }

  return results;
}

async function fetchPendingSubTasks(creds) {
  const project = getConfig('jira_project_key');

  const jql = [
    `project = "${project}"`,
    `labels = "ai_pending"`,
    `status NOT IN ("Done","Closed","Resolved")`,
  ].join(' AND ') + ' ORDER BY created ASC';

  console.log('\x1b[36m[jira]\x1b[0m Polling for pending sub-tasks...');

  const result = await jiraFetch('POST', '/rest/api/3/search/jql', creds, {
    jql,
    maxResults: 50,
    fields: [
      'summary', 'description', 'priority', 'status',
      'labels', 'issuetype', 'parent', 'issuelinks',
    ],
  });

  const issues = result.issues || [];

  // Filter out tasks that are blocked by other still-pending tasks.
  // If a blocker's key is in the pending set, this task must wait.
  const pendingKeys = new Set(issues.map(i => i.key));

  let ready = issues.filter(issue => {
    const links    = issue.fields.issuelinks || [];
    const blockers = links
      .filter(l => l.inwardIssue && (
        l.type?.inward?.toLowerCase().includes('blocked') ||
        l.type?.name === 'Blocks'
      ))
      .map(l => l.inwardIssue.key)
      .filter(k => pendingKeys.has(k));

    if (blockers.length) {
      console.log(`\x1b[33m[jira]\x1b[0m ${issue.key} waiting on: ${blockers.join(', ')} — deferred.`);
      return false;
    }
    return true;
  });

  if (issues.length !== ready.length) {
    console.log(`\x1b[36m[jira]\x1b[0m ${ready.length}/${issues.length} sub-tasks ready (${issues.length - ready.length} blocked).`);
  }

  // Filter out sub-tasks whose parent has the 'next_stage' label.
  // Remove 'next_stage' from the parent in Jira to allow execution to begin.
  const parentKeys = [...new Set(ready.map(i => i.fields.parent?.key).filter(Boolean))];
  if (parentKeys.length) {
    try {
      const parentResult = await jiraFetch('POST', '/rest/api/3/search/jql', creds, {
        jql: `key in (${parentKeys.map(k => `"${k}"`).join(',')}) AND labels = "next_stage"`,
        maxResults: parentKeys.length,
        fields: ['labels'],
      });
      const heldParents = new Set((parentResult.issues || []).map(i => i.key));
      if (heldParents.size) {
        const before = ready.length;
        ready = ready.filter(i => !heldParents.has(i.fields.parent?.key));
        console.log(`\x1b[33m[jira]\x1b[0m ${heldParents.size} parent(s) have next_stage — deferred ${before - ready.length} sub-task(s): ${[...heldParents].join(', ')}`);
      }
    } catch (err) {
      console.warn(`\x1b[33m[warn]\x1b[0m Could not check parent next_stage labels: ${err.message}`);
    }
  }

  return ready;
}

// ----------------------------------------------------------------
// Update Jira issue description with accumulated token usage
// ----------------------------------------------------------------

async function updateIssueTokenUsage(jiraKey, newUsage, creds) {
  let desc;
  try {
    const issue = await jiraFetch('GET', `/rest/api/3/issue/${jiraKey}?fields=description`, creds);
    desc = issue.fields.description;
  } catch { return; }

  if (!desc || desc.type !== 'doc') {
    desc = { type: 'doc', version: 1, content: [] };
  }
  if (!desc.content) desc.content = [];

  const TOKEN_PREFIX = 'AI Token Usage:';
  let prevIn = 0, prevOut = 0, prevCost = 0;
  let headerIdx = -1;

  for (let i = 0; i < desc.content.length; i++) {
    const text = desc.content[i]?.content?.[0]?.text || '';
    if (text.startsWith(TOKEN_PREFIX)) {
      headerIdx = i;
      const m = text.match(/(\d[\d,]*)\s*input.*?(\d[\d,]*)\s*output.*?\$([\d.]+)/);
      if (m) {
        prevIn   = parseInt(m[1].replace(/,/g, ''), 10);
        prevOut  = parseInt(m[2].replace(/,/g, ''), 10);
        prevCost = parseFloat(m[3]);
      }
      break;
    }
  }

  const totalIn   = prevIn + (newUsage.input_tokens || 0);
  const totalOut  = prevOut + (newUsage.output_tokens || 0);
  const totalCost = prevCost + (newUsage.total_cost_usd || 0);
  const fmt       = n => n.toLocaleString('en-US');

  const headerNode = {
    type: 'paragraph',
    content: [{
      type: 'text',
      text: `${TOKEN_PREFIX} ${fmt(totalIn)} input + ${fmt(totalOut)} output = ${fmt(totalIn + totalOut)} total | Est. $${totalCost.toFixed(4)}`,
      marks: [{ type: 'strong' }],
    }],
  };

  if (headerIdx >= 0) {
    desc.content[headerIdx] = headerNode;
  } else {
    desc.content.unshift(headerNode);
  }

  await jiraFetch('PUT', `/rest/api/3/issue/${jiraKey}`, creds, {
    fields: { description: desc },
  });

  console.log(`\x1b[36m[tokens]\x1b[0m Updated ${jiraKey}: ${fmt(totalIn + totalOut)} tokens ($${totalCost.toFixed(4)})`);
}

module.exports = {
  jiraFetch,
  fetchTickets,
  cacheTickets,
  selectBestCandidate,
  getSortedTickets,
  generatePlan,
  applyLabel,
  removeLabel,
  postComment,
  createPlanSubTasks,
  fetchPendingSubTasks,
  extractAdfText,
  updateIssueTokenUsage,
  getProjectKey,
  transitionIssue,
  createIssueLink,
};
