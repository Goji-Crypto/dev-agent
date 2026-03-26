# Detail Design — Autonomous Jira Dev Agent

> Version: 1.1
> Date: 2026-03-24
> Status: Implemented

---

## 1. Module Dependency Map

```
agent.js
  ├── core/db.js           (SQLite connection + config helpers)
  ├── core/creds.js        (AES-256-GCM credential store)
  ├── modules/manifest.js  (GitHub manifest fetch + install)
  ├── modules/jira.js      (Jira polling + planning + labels)
  ├── modules/console.js   (Terminal UI)
  ├── modules/executor.js  (Claude Code harness + backlog)
  ├── modules/notify.js    (Slack + sound)
  └── modules/context.js   (CLAUDE.md generator)
```

No module imports another module directly except where noted:
- `executor.js` imports `jira.js` (for label/comment/token operations during execution)
- `context.js` imports `db.js` only (generates docs purely from SQLite state)

---

## 2. Startup Sequence

```
agent.js starts
    │
    ├─ 1. Parse CLI args → determine command
    │
    ├─ 2. getDb() → open SQLite, apply pragmas, run schema
    │
    ├─ 3. unlockCredentials(passphrase)
    │       └─ CredStore.constructor() → PBKDF2(passphrase, salt) → AES key in memory
    │
    ├─ 4. syncManifest(creds)
    │       ├─ fetchManifestSha() via GitHub API
    │       ├─ compare with last manifest_syncs.sha
    │       └─ if changed: diff, install new packages, prompt for new API keys
    │
    ├─ 5. exportContext() → regenerate CLAUDE.md
    │
    └─ 6. Enter main loop OR run single command
```

---

## 3. Main Polling Loop

```
loop:
    │
    ├─ Phase 1: Sub-task execution
    │   ├─ Query: tasks WHERE status='planned' AND jira_key LIKE '%-subtask-%'
    │   ├─ For each pending sub-task (oldest first):
    │   │     └─ executeSubTask(task, creds)
    │   └─ If any sub-tasks executed: continue (skip Phase 2)
    │
    ├─ Phase 2: Story planning
    │   ├─ pollJira(creds) → fetch and cache tickets
    │   ├─ console.showTaskList(tickets) → user selects
    │   │
    │   ├─ [action: skip]   → continue loop
    │   ├─ [action: defer]  → mark ticket status='deferred' in DB, continue
    │   ├─ [action: backlog] → showBacklog() → [push|dismiss|quit]
    │   ├─ [action: verify] → showVerifyQueue() → mark tasks verified
    │   ├─ [action: quit]   → exit
    │   │
    │   └─ [action: select ticket N]
    │         ├─ generatePlan(ticket, creds) → Claude API → plan JSON
    │         ├─ console.showPlanConfirm(plan) → user approves?
    │         │     ├─ [no]  → continue loop
    │         │     └─ [yes] → executeTask(task, plan, creds)
    │         │
    │         └─ After execution:
    │               ├─ notifyTaskCompleted(task)
    │               ├─ exportContext()
    │               └─ continue loop
    │
    └─ sleep(poll_interval) → loop
```

---

## 4. Planning Flow (`modules/jira.js`)

```
generatePlan(ticket, creds)
    │
    ├─ buildPlanningPrompt(ticket)
    │     └─ Includes: ticket key, summary, description, ADF-extracted text,
    │                  current git branch, allowed work dirs
    │
    ├─ POST https://api.anthropic.com/v1/messages
    │     model: claude-opus-4-6 (or configured model)
    │     system: "You are a senior software engineer..."
    │     user: planning prompt
    │     response_format: JSON
    │
    ├─ Parse JSON response → plan object
    │
    ├─ INSERT INTO tasks (jira_key, title, execution_plan, status='planned')
    │
    ├─ If plan.discovered_tasks present:
    │     └─ INSERT OR IGNORE INTO backlog for each item
    │
    ├─ If plan token enabled:
    │     ├─ issueToken(jira_key, description) → POST /tokens → tokenId
    │     └─ applyPlanToken(jira_key, tokenId, creds)
    │           └─ Prepend "[PLAN_TOKEN: {tokenId}]" to ticket description
    │
    ├─ applyLabel(jira_key, 'AI_Generated', creds)
    │
    ├─ Create Jira sub-tasks for each plan step:
    │     └─ POST /rest/api/3/issue (issuetype: Sub-task, parent: jira_key)
    │
    └─ Return plan
```

---

## 5. Execution Flow (`modules/executor.js`)

```
executeTask(task, plan, creds)
    │
    ├─ [Plan token verification — if enabled]
    │     ├─ GET /rest/api/3/issue/{key}?fields=description
    │     ├─ extractToken(description) → tokenId from [PLAN_TOKEN: ...] header
    │     ├─ GET /tokens/{tokenId} → { valid: bool, reason?: string }
    │     └─ If !valid:
    │           ├─ UPDATE tasks SET status='failed', execution_log='[SECURITY] ...'
    │           ├─ POST comment to Jira: "⛔ AI agent BLOCKED..."
    │           └─ return { success: false }
    │
    ├─ UPDATE tasks SET status='executing', started_at=NOW
    │
    ├─ takeSnapshot(task.id, workDir)
    │     └─ INSERT INTO snapshots (git_sha=`git rev-parse HEAD`, branch=`git branch`)
    │
    ├─ transitionIssue(jira_key, 'In Progress', creds)
    │
    ├─ POST Jira comment: "AI agent started execution..."
    │
    ├─ buildExecutionPrompt(task, plan)
    │
    ├─ runClaudeCode(prompt, task.id, timeoutMs)
    │     ├─ spawn('claude', ['--print', '--output-format', 'stream-json',
    │     │                   '--dangerously-skip-permissions', '--verbose', prompt])
    │     ├─ Stream stdout → parse JSON lines
    │     │     ├─ type='assistant' → accumulate text, write to terminal
    │     │     └─ type='result' → capture tokenUsage
    │     ├─ setTimeout(timeoutMs) → SIGTERM on timeout
    │     └─ resolve({ output, tokenUsage })
    │
    ├─ parseDiscoveredTasks(output, jira_key)
    │     ├─ Find 'DISCOVERED_TASKS:' in output
    │     ├─ Extract lines starting with '-'
    │     ├─ Filter noise: /^(none|n\/a|no tasks?|...)[\s.,!]/i
    │     └─ INSERT OR IGNORE INTO backlog for each valid line
    │
    ├─ parseExecutionStatus(output)
    │     ├─ Find all EXECUTION_STATUS: matches (regex, case-insensitive)
    │     ├─ Take the LAST match (Claude may mention format mid-output)
    │     ├─ Extract status keyword and optional detail after '—'
    │     └─ Return { status: 'done'|'done_with_concerns'|'blocked'|'needs_context', detail }
    │
    ├─ Map status → dbStatus, isTerminal flag
    │     ├─ done               → completed,               isTerminal=true
    │     ├─ done_with_concerns → completed_with_concerns, isTerminal=true
    │     ├─ blocked            → blocked,                 isTerminal=false
    │     └─ needs_context      → needs_context,           isTerminal=false
    │
    ├─ UPDATE tasks SET status=dbStatus, execution_detail=detail, completed_at=NOW
    │
    ├─ applyLabel(jira_key, isTerminal ? 'ai_completed' : 'ai_<status>', creds)
    │
    ├─ POST Jira comment with status emoji + detail
    │     ├─ DONE              → "✅ DONE — Awaiting verification"
    │     ├─ DONE_WITH_CONCERNS → "⚠️ DONE WITH CONCERNS — <detail>"
    │     ├─ BLOCKED           → "🚫 BLOCKED — <detail> — Human intervention required"
    │     └─ NEEDS_CONTEXT     → "❓ NEEDS CONTEXT — <detail> — Please answer in a comment"
    │
    ├─ updateIssueTokenUsage(jira_key, tokenUsage, creds)
    │
    ├─ IF isTerminal: transitionIssue(jira_key, 'Testing', creds)
    │
    └─ return { success: isTerminal, executionStatus, detail }
```

---

## 6. Execution Status Reporting — Detail Design

### 6.1 Motivation

The original execution model had two outcomes: success (exit code 0) and failure (exception or non-zero exit). This was inadequate:

- Claude completing with a skipped test was indistinguishable from clean completion
- Claude hitting a missing credential was indistinguishable from a crash
- Claude needing a requirement clarification had no structured path

Inspired by the [superpowers framework](https://github.com/obra/superpowers), the agent now uses a four-state outcome model with structured reporting.

### 6.2 Status States

| State | DB value | Jira label | Terminal? | Description |
|---|---|---|---|---|
| Done | `completed` | `ai_completed` | Yes | All steps complete, tests pass |
| Done with concerns | `completed_with_concerns` | `ai_completed` | Yes | Work done, but human should review something |
| Blocked | `blocked` | `ai_blocked` | No | Cannot proceed without human action |
| Needs context | `needs_context` | `ai_needs_context` | No | Ambiguity in requirements needs a decision |

"Terminal" means the task is done and the agent moves on. Non-terminal tasks pause the loop for human input.

Both `DONE` and `DONE_WITH_CONCERNS` are terminal — the work is complete. The distinction is whether the developer needs to pay attention to something during verification.

### 6.3 Parsing Algorithm

```javascript
function parseExecutionStatus(output) {
  // Match ALL occurrences — Claude may reference the format mid-output
  const matches = [...output.matchAll(
    /EXECUTION_STATUS:\s*(DONE_WITH_CONCERNS|BLOCKED|NEEDS_CONTEXT|DONE)(?:\s*[-—]\s*(.+))?/gi
  )];

  if (!matches.length) return { status: 'done', detail: null }; // backward-compat default

  const last   = matches[matches.length - 1]; // last occurrence wins
  const status = last[1].toUpperCase();
  const detail = last[2]?.trim() || null;

  return {
    status: status === 'DONE_WITH_CONCERNS' ? 'done_with_concerns'
          : status === 'BLOCKED'            ? 'blocked'
          : status === 'NEEDS_CONTEXT'      ? 'needs_context'
          : 'done',
    detail,
  };
}
```

**Why last-match wins:** Claude may explain the `EXECUTION_STATUS` format in its reasoning text, then use it correctly at the end. Taking the last occurrence ensures we capture the actual outcome, not an example in prose.

**Why default to `done`:** Tasks executed before this feature was deployed have no `EXECUTION_STATUS:` marker. Defaulting to `done` preserves backward compatibility.

### 6.4 Interactive Blocked Prompt

When a non-terminal status is detected, the execution loop pauses:

```
┌─ BLOCKED: TT-6475 ─────────────────────────────────────────┐
│  AGENT_MASTER_KEY is not set in this execution environment;
│  cannot decrypt Jira credentials to query linked tickets.
└────────────────────────────────────────────────────────────┘

  [r] Retry   [s] Skip (leave blocked)   [q] Quit
```

The loop retries until:
- Claude produces a terminal status (`DONE` or `DONE_WITH_CONCERNS`)
- The user presses `[s]` to skip
- The user presses `[q]` to quit the agent

This means a persistent blocker won't loop forever — the developer always has an escape hatch.

### 6.5 Real-World Outcomes Observed

From the first live run after implementation (2026-03-24):

| Ticket | Status | Detail |
|---|---|---|
| TT-6474 | `DONE_WITH_CONCERNS` | Conflicting base branch references in ticket (`kube-develop` vs `main`) |
| TT-6475 | `BLOCKED` | `AGENT_MASTER_KEY` not in Claude Code's environment — cannot decrypt Jira credentials |

TT-6474 correctly identified the ticket was actionable but surfaced a real ambiguity in the source data. TT-6475 correctly identified the credential gap and provided actionable remediation guidance in the detail text.

---

## 7. Backlog Feature — Detail Design

### 6.1 Capture Paths

There are two entry points for backlog item creation:

**Path A — Planning phase** (`jira.js:generatePlan`)

Claude's JSON plan response includes an optional `discovered_tasks` array. Items are written immediately after plan storage, before the developer sees the plan. This captures architectural concerns or blockers that Claude identifies while reading the ticket context — before any code runs.

```
Plan JSON →
  plan.discovered_tasks[] →
    INSERT OR IGNORE INTO backlog
      (title, description, discovered_from, suggested_type, priority_hint)
```

**Path B — Execution phase** (`executor.js:parseDiscoveredTasks`)

After Claude Code finishes execution, the full text output is scanned. Claude is explicitly instructed to list additional work under the `DISCOVERED_TASKS:` section. This captures work discovered *during* implementation — missing edge cases, related bugs found while reading code, or improvements noticed in passing.

```
Claude output text →
  indexOf('DISCOVERED_TASKS:') →
    lines starting with '-' →
      filter noise →
        INSERT OR IGNORE INTO backlog
```

### 6.2 Noise Filter

Claude sometimes writes `DISCOVERED_TASKS:\n- None.` when no tasks were found. Without filtering, these pollute the backlog with meaningless entries. The filter regex is:

```javascript
/^(none|n\/a|no\s+tasks?|no\s+new\s+tasks?|nothing)[\s.,!]/i
```

This matches the start of a line, so a genuine task whose description happens to start with "None of the existing tests cover..." would still be included (the pattern requires the noise word to be the entire meaningful content of the line, followed by punctuation or whitespace).

### 6.3 Idempotency

`INSERT OR IGNORE` is used with a `UNIQUE` constraint on `title`. If the same discovered task appears in multiple execution runs (e.g. Claude repeatedly notices the same missing test), it is recorded once. The `discovered_from` field will contain the first source only.

### 6.4 Push-to-Jira Flow

```
pushBacklogToJira(items, creds)
    │
    ├─ For each item WHERE status='pending':
    │     ├─ issueType = item.suggested_type === 'bug' ? 'Bug' : 'Task'
    │     ├─ POST /rest/api/3/issue {
    │     │     project: { key: jira_project },
    │     │     summary: item.title (max 255 chars),
    │     │     issuetype: { name: issueType },
    │     │     description: ADF body from item.description
    │     │   }
    │     ├─ On success:
    │     │     └─ UPDATE backlog
    │     │          SET status='pushed_to_jira', jira_key='TT-XXXX'
    │     │          WHERE id=item.id
    │     └─ On failure: log error, continue (non-fatal)
    │
    └─ Return { pushed: N, failed: M }
```

### 6.5 State Transitions

```
pending
  ├─ [p] push all → pushed_to_jira (has jira_key)
  └─ [d N] dismiss → dismissed

pushed_to_jira  (terminal — no further transitions)
dismissed       (terminal — soft delete, row preserved)
```

---

## 8. Credential Store — Detail Design

### Encryption/Decryption

```
set(key, plaintext):
    iv  = crypto.randomBytes(12)
    key = PBKDF2(passphrase, salt, 200000, 32, 'sha256')
    cipher = createCipheriv('aes-256-gcm', key, iv)
    encrypted = cipher.update(plaintext, 'utf8') + cipher.final()
    tag = cipher.getAuthTag()
    INSERT/REPLACE INTO credentials
      (key_name, encrypted_val, iv, tag, last_rotated)

get(key):
    row = SELECT FROM credentials WHERE key_name=key
    decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(row.iv,'base64'))
    decipher.setAuthTag(Buffer.from(row.tag,'base64'))
    return decipher.update(Buffer.from(row.encrypted_val,'base64')) + decipher.final()
    // Throws if auth tag doesn't match — detects tampering
```

### Session Key Caching

The AES key (derived from passphrase + salt) is held in memory as a `Buffer` on the `CredStore` instance. The instance is created once at startup and reused for the session lifetime. The master passphrase is discarded after key derivation.

---

## 9. Context Export — Detail Design (`modules/context.js`)

The export function queries SQLite directly and renders a structured Markdown file. No business logic runs during export — it is a pure read.

**Query sequence (executed in order):**

1. `SELECT value FROM agent_config WHERE key=...` — project settings table
2. `SELECT * FROM tasks WHERE status='executing' LIMIT 1` — active task
3. `SELECT * FROM tickets WHERE ... ORDER BY priority_rank` — ticket queue
4. `SELECT * FROM tasks WHERE status='ai_completed'` — verification queue
5. `SELECT * FROM tasks ORDER BY completed_at DESC LIMIT 10` — recent history
6. `SELECT * FROM backlog WHERE status='pending' ORDER BY ...` — backlog
7. `SELECT * FROM installed_packages ORDER BY type, name` — tool inventory
8. `SELECT * FROM manifest_syncs ORDER BY id DESC LIMIT 1` — last sync
9. `SELECT * FROM installed_packages WHERE status IN ('pending_credential','removed_upstream')` — warnings

Each section is rendered as Markdown tables, code blocks, or bullet lists. The file is written atomically to `dev-agent/CLAUDE.md` (default path, overridable via `--output`).

---

## 11. Error Handling Strategy

| Layer | Strategy |
|---|---|
| **Jira API calls** | Wrap in try/catch; non-critical calls (labels, comments, transitions) log a warning and continue. Critical calls (ticket fetch, plan storage) throw and abort. |
| **Claude Code execution** | Caught in `executeTask`; task status set to `failed`; execution_log records the error. |
| **Execution timeout** | SIGTERM sent to claude process; rejects the promise; treated as execution failure. |
| **Plan token verification** | Failure blocks execution and writes to Jira comment. Treated as security event, not retry-able. |
| **Slack notifications** | Always non-fatal. Errors are console.warn'd and logged to notifications table with status='failed'. |
| **Credential decryption** | GCM auth tag mismatch throws immediately — indicates tampered DB or wrong passphrase. |
| **Manifest sync** | Failures are logged to manifest_syncs with status='error'. Agent continues with cached package state. |

---

## 12. Git Snapshot Design

Before every execution:

```javascript
function takeSnapshot(taskId, workDir) {
  const sha    = execSync('git rev-parse HEAD', { cwd: workDir }).toString().trim();
  const branch = execSync('git branch --show-current', { cwd: workDir }).toString().trim();

  db.prepare(`
    INSERT INTO snapshots (task_id, git_sha, branch, work_dir)
    VALUES (?, ?, ?, ?)
  `).run(taskId, sha, branch, workDir);
}
```

The snapshot is a reference point only — it is not an automatic rollback trigger. If execution fails or produces unexpected results, the developer uses the stored `git_sha` to manually restore:

```bash
git reset --hard <git_sha>
```

The snapshot is displayed in the `--status` dashboard and in CLAUDE.md for visibility.

---

## 13. Two-Phase Execution Detail

The two-phase loop exists to handle a specific state: sub-tasks that were created during planning (as Jira Sub-tasks and as `tasks` rows with `status='planned'`) but not yet executed. This can happen if:

- The agent was interrupted after planning but before executing
- The agent completed the parent story but has pending sub-tasks

**Phase 1 query:**
```sql
SELECT t.* FROM tasks t
JOIN tickets ti ON ti.jira_key = t.jira_key
WHERE t.status = 'planned'
  AND t.jira_key LIKE '%-subtask-%'
ORDER BY t.created_at ASC
LIMIT 1
```

If a sub-task is found, it is executed immediately and the Phase 2 (polling Jira for new stories) is skipped for that cycle. This ensures in-flight work is never abandoned in favour of new tickets.

---

## 14. Manifest Sync — Detail Design

```
syncManifest(creds)
    │
    ├─ GET https://api.github.com/repos/{manifest_repo}/contents/{manifest_path}
    │     Authorization: token {GH_TOKEN}
    │     Returns: { sha, content (base64) }
    │
    ├─ lastSync = SELECT * FROM manifest_syncs ORDER BY id DESC LIMIT 1
    │
    ├─ If lastSync.sha === remoteSha AND NOT --force:
    │     INSERT INTO manifest_syncs (sha, status='skipped', triggered_by, changes=0)
    │     return (fast path — ~100ms)
    │
    ├─ Parse YAML content
    │
    ├─ Diff against installed_packages:
    │     new_cli     = manifest.tools.cli    - installed
    │     new_npm     = manifest.tools.npm    - installed
    │     new_pip     = manifest.tools.pip    - installed
    │     new_api     = manifest.api_integrations - installed
    │     removed     = installed - manifest (all types)
    │
    ├─ Install new packages:
    │     cli  → execSync(`sudo apt-get install -y {name}`)
    │     npm  → execSync(`npm install -g {name}@{version}`)
    │     pip  → execSync(`pip install {name}{version_spec}`)
    │
    ├─ Prompt for new API integration credentials:
    │     masked readline input → credStore.set(name, value)
    │     UPDATE installed_packages SET status='installed'
    │
    ├─ Flag removed packages:
    │     UPDATE installed_packages SET status='removed_upstream'
    │     (never uninstalled automatically)
    │
    └─ INSERT INTO manifest_syncs (sha=remoteSha, status='ok', changes=N)
```

---

## 15. Notification Flow

```
notifyTaskCompleted(task, tokenUsage)
    │
    ├─ Build message: "✅ Task completed: {jira_key} — {title}\nCost: ..."
    │
    ├─ sendSlack(message)
    │     ├─ Check getConfig('slack_notify') === 'true'
    │     ├─ cred = credStore.get('SLACK_BOT_TOKEN')
    │     ├─ if cred starts with 'https://hooks.slack.com/'
    │     │     POST { text: message } to webhook URL
    │     └─ else if cred starts with 'xoxb-'
    │           POST to https://slack.com/api/chat.postMessage
    │               { channel: getConfig('slack_channel'), text: message }
    │               Authorization: Bearer {cred}
    │
    ├─ logNotification(task.id, 'slack', 'task_completed', message, status)
    │     └─ INSERT INTO notifications (task_id, channel, event_type, message, status)
    │
    └─ playSound()
          ├─ try: execSync('paplay /usr/share/sounds/...')
          ├─ try: execSync('aplay ...')
          ├─ try: execSync('pw-play ...')
          └─ fallback: process.stdout.write('\x07')  (terminal bell)
```

---

## 16. ADF (Atlassian Document Format) Handling

Jira REST API v3 uses ADF for rich text. The agent handles two directions:

**Read (ADF → plain text)** — for extracting ticket descriptions before planning:

```javascript
function extractAdfText(adf) {
  // Recursively walk adf.content[]
  // Concatenate all node.text values
  // Insert newlines at paragraph/heading boundaries
}
```

**Write (plain text → ADF)** — for posting comments and backlog ticket descriptions:

```javascript
{
  "version": 1,
  "type": "doc",
  "content": [{
    "type": "paragraph",
    "content": [{ "type": "text", "text": plainText }]
  }]
}
```

Token usage updates append to the ticket description in ADF paragraph format.
