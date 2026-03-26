# Technical Specifications — Autonomous Jira Dev Agent

> Version: 1.1
> Date: 2026-03-24
> Status: Implemented

---

## 1. Database Schema

### Engine
- **Engine:** SQLite via `better-sqlite3`
- **Mode:** WAL (Write-Ahead Logging)
- **Foreign keys:** Enabled
- **Synchronous:** NORMAL
- **File location:** `dev-agent/data/agent.db`

---

### Table: `credentials`

Stores encrypted API keys and secrets.

| Column | Type | Constraints | Description |
|---|---|---|---|
| `id` | INTEGER | PK AUTOINCREMENT | Row ID |
| `key_name` | TEXT | UNIQUE NOT NULL | Logical key (e.g. `JIRA_API_TOKEN`) |
| `encrypted_val` | TEXT | NOT NULL | Base64-encoded AES-256-GCM ciphertext |
| `iv` | TEXT | NOT NULL | Base64-encoded 12-byte IV |
| `tag` | TEXT | NOT NULL | Base64-encoded 16-byte GCM auth tag |
| `last_rotated` | TEXT | | ISO-8601 timestamp of last update |
| `created_at` | TEXT | DEFAULT datetime('now') | |

---

### Table: `installed_packages`

Manifest-tracked tools. Tracks what is installed and what has changed.

| Column | Type | Constraints | Description |
|---|---|---|---|
| `id` | INTEGER | PK AUTOINCREMENT | Row ID |
| `name` | TEXT | NOT NULL | Package name (e.g. `ripgrep`) |
| `type` | TEXT | NOT NULL | `cli`, `npm`, `pip`, `api_integration`, `claude_helper` |
| `version_spec` | TEXT | | Expected version (e.g. `>=14.0`) |
| `status` | TEXT | DEFAULT `installed` | `installed`, `pending_install`, `pending_credential`, `removed_upstream` |
| `installed_at` | TEXT | DEFAULT datetime('now') | |
| `updated_at` | TEXT | | |

**Index:** `idx_packages_type` on `type`

---

### Table: `manifest_syncs`

Sync history for the GitHub manifest.

| Column | Type | Constraints | Description |
|---|---|---|---|
| `id` | INTEGER | PK AUTOINCREMENT | Row ID |
| `sha` | TEXT | | GitHub blob SHA of the manifest |
| `status` | TEXT | | `ok`, `skipped`, `error` |
| `changes` | INTEGER | DEFAULT 0 | Number of package changes detected |
| `triggered_by` | TEXT | | `startup`, `--update` |
| `synced_at` | TEXT | DEFAULT datetime('now') | |

---

### Table: `tickets`

Jira ticket cache.

| Column | Type | Constraints | Description |
|---|---|---|---|
| `id` | INTEGER | PK AUTOINCREMENT | Row ID |
| `jira_key` | TEXT | UNIQUE NOT NULL | Jira issue key (e.g. `TT-6453`) |
| `summary` | TEXT | | Ticket title |
| `description` | TEXT | | Full ticket body |
| `status` | TEXT | | Jira workflow status |
| `priority` | TEXT | | Jira priority name |
| `priority_rank` | INTEGER | | Numeric rank: 1=Highest … 5=Lowest |
| `story_points` | REAL | | Story point estimate |
| `labels` | TEXT | | JSON array of label strings |
| `cached_at` | TEXT | DEFAULT datetime('now') | |

**Index:** `idx_tickets_priority_rank` on `priority_rank`

---

### Table: `tasks`

Full task lifecycle from plan through verification.

| Column | Type | Constraints | Description |
|---|---|---|---|
| `id` | INTEGER | PK AUTOINCREMENT | Row ID |
| `jira_key` | TEXT | FK → tickets.jira_key | Parent Jira ticket |
| `title` | TEXT | | Task title (copied from ticket summary) |
| `execution_plan` | TEXT | | Serialised JSON of the Claude-generated plan |
| `status` | TEXT | DEFAULT `planned` | `planned`, `selected`, `executing`, `completed`, `completed_with_concerns`, `blocked`, `needs_context`, `verified`, `failed`, `deferred`, `backlog` |
| `execution_detail` | TEXT | | Detail text from `EXECUTION_STATUS:` — concern description, blocking reason, or context question |
| `started_at` | TEXT | | ISO-8601 execution start |
| `completed_at` | TEXT | | ISO-8601 execution end |
| `execution_log` | TEXT | | Captured Claude Code output |
| `input_tokens` | INTEGER | | Token usage — input |
| `output_tokens` | INTEGER | | Token usage — output |
| `total_cost_usd` | REAL | | Execution cost in USD |
| `created_at` | TEXT | DEFAULT datetime('now') | |
| `updated_at` | TEXT | DEFAULT datetime('now') | |

**Indexes:** `idx_tasks_status` on `status`, `idx_tasks_jira_key` on `jira_key`

---

### Table: `task_labels`

Audit trail for labels applied to Jira tickets by the agent.

| Column | Type | Constraints | Description |
|---|---|---|---|
| `id` | INTEGER | PK AUTOINCREMENT | Row ID |
| `task_id` | INTEGER | FK → tasks.id | Parent task |
| `jira_key` | TEXT | | Jira issue key |
| `label` | TEXT | | Label value (`AI_Generated`, `ai_completed`, `verified`) |
| `applied_at` | TEXT | DEFAULT datetime('now') | |

---

### Table: `backlog`

Discovered tasks queue. Items are captured during planning or execution and held for human review.

| Column | Type | Constraints | Description |
|---|---|---|---|
| `id` | INTEGER | PK AUTOINCREMENT | Row ID |
| `title` | TEXT | UNIQUE (200 chars max) | Short task title |
| `description` | TEXT | | Full description |
| `discovered_from` | TEXT | | Jira key of the parent task that discovered this |
| `suggested_type` | TEXT | DEFAULT `chore` | `bug`, `feature`, `chore`, `docs` |
| `priority_hint` | TEXT | DEFAULT `Medium` | `High`, `Medium`, `Low` |
| `jira_key` | TEXT | | Set when pushed to Jira |
| `status` | TEXT | DEFAULT `pending` | `pending`, `pushed_to_jira`, `dismissed` |
| `created_at` | TEXT | DEFAULT datetime('now') | |

**Index:** `idx_backlog_status` on `status`
**Unique constraint:** `title` (prevents duplicate insertions, INSERT OR IGNORE)

---

### Table: `snapshots`

Git state captured before each execution for rollback reference.

| Column | Type | Constraints | Description |
|---|---|---|---|
| `id` | INTEGER | PK AUTOINCREMENT | Row ID |
| `task_id` | INTEGER | FK → tasks.id | Parent task |
| `git_sha` | TEXT | | Current HEAD commit SHA |
| `branch` | TEXT | | Current branch name |
| `work_dir` | TEXT | | Absolute path of the snapshot |
| `created_at` | TEXT | DEFAULT datetime('now') | |

---

### Table: `notifications`

Audit log for all sent notifications.

| Column | Type | Constraints | Description |
|---|---|---|---|
| `id` | INTEGER | PK AUTOINCREMENT | Row ID |
| `task_id` | INTEGER | FK → tasks.id (nullable) | Associated task (if any) |
| `channel` | TEXT | | `slack`, `sound`, `both` |
| `event_type` | TEXT | | `task_started`, `task_completed`, `task_failed`, `manifest_update` |
| `message` | TEXT | | Message text |
| `status` | TEXT | | `sent`, `failed` |
| `sent_at` | TEXT | DEFAULT datetime('now') | |

---

### Table: `agent_config`

Runtime settings. Values are plain text (non-sensitive).

| Column | Type | Constraints | Description |
|---|---|---|---|
| `id` | INTEGER | PK AUTOINCREMENT | Row ID |
| `key` | TEXT | UNIQUE NOT NULL | Config key |
| `value` | TEXT | | Config value |
| `updated_at` | TEXT | DEFAULT datetime('now') | |

**Default rows (from schema.sql):**

| Key | Default | Description |
|---|---|---|
| `jira_project` | `TT` | Jira project key |
| `jira_assignee` | _(empty)_ | Assignee email or account ID |
| `manifest_repo` | `GojiCrypto/ai_tools` | GitHub repo for manifest |
| `manifest_path` | `manifest.yaml` | Path within repo |
| `slack_notify` | `true` | Enable Slack notifications |
| `slack_channel` | _(empty)_ | Channel for bot token mode |
| `sound` | `true` | Enable sound alerts |
| `poll_interval` | `300` | Seconds between Jira polls |
| `execution_timeout_sec` | `600` | Claude Code execution timeout |
| `allowed_work_dirs` | `~/projects` | Comma-separated list of allowed directories |

---

## 2. Encryption Specification

### Algorithm

| Property | Value |
|---|---|
| Cipher | AES-256-GCM |
| Key size | 256 bits |
| IV size | 96 bits (12 bytes), randomly generated per credential |
| Auth tag | 128 bits (16 bytes) |
| Key derivation | PBKDF2-SHA256 |
| KDF iterations | 200,000 |
| Salt | 32 bytes, randomly generated once per installation |
| Salt location | `dev-agent/config/.salt` |

### Credential Storage Format

```
encrypted_val: base64(ciphertext)
iv:            base64(12-byte random IV)
tag:           base64(16-byte GCM auth tag)
```

### Key Derivation

```
key = PBKDF2(passphrase, salt, iterations=200000, keylen=32, digest='sha256')
```

---

## 3. Execution Plan JSON Schema

Plans are generated by Claude and stored in `tasks.execution_plan`.

```json
{
  "summary": "string — one-line description of what will be done",
  "steps": [
    {
      "order": 1,
      "type": "read | write | test | git | shell | verify",
      "description": "string — what this step does",
      "target": "string | null — file path or command",
      "notes": "string | null — caveats or context"
    }
  ],
  "risks": ["string"],
  "definition_of_done": "string — measurable completion criteria",
  "estimated_minutes": 15,
  "discovered_tasks": [
    {
      "title": "string (max 200 chars)",
      "description": "string",
      "suggested_type": "bug | feature | chore | docs",
      "priority_hint": "High | Medium | Low"
    }
  ]
}
```

---

## 4. Claude Code Execution Interface

The executor spawns `claude` as a subprocess:

```bash
claude \
  --print \
  --output-format stream-json \
  --dangerously-skip-permissions \
  --verbose \
  "<execution prompt>"
```

### Stream JSON Message Types

| `type` | Content used |
|---|---|
| `assistant` | `message.content[]` — text blocks streamed to terminal and captured in `output` |
| `result` | `usage.input_tokens`, `usage.output_tokens`, `total_cost_usd` |
| All others | Ignored |

### Execution Prompt Template

```
You are executing a development task from Jira ticket {jira_key}.

Task: {title}

Execution plan:
{steps — ordered, with type, description, target, notes}

Definition of done: {definition_of_done}

Constraints:
- Only work within: {allowed_work_dirs}
- Run tests after any code changes
- Commit changes with message: "[{jira_key}] {title}"
- If you discover additional work needed, list it at the end under "DISCOVERED_TASKS:"
- Stop and report clearly if you hit an unrecoverable error

Begin execution now.
```

### DISCOVERED_TASKS Parsing

After execution, the agent scans the full output string for the marker `DISCOVERED_TASKS:`. Each subsequent line starting with `-` is extracted as a task title.

**Noise filter (excluded patterns):**
```
/^(none|n\/a|no\s+tasks?|no\s+new\s+tasks?|nothing)[\s.,!]/i
```

Items passing the filter are inserted into the `backlog` table with:
- `suggested_type` = `chore`
- `priority_hint` = `Medium`
- `discovered_from` = current `jira_key`

---

### EXECUTION_STATUS Parsing

After `DISCOVERED_TASKS` is parsed, the agent scans for an `EXECUTION_STATUS:` marker. The **last** occurrence in the output is used (Claude may reference the format earlier in its explanation).

**Marker format:**
```
EXECUTION_STATUS: DONE
EXECUTION_STATUS: DONE_WITH_CONCERNS — <detail>
EXECUTION_STATUS: BLOCKED — <detail>
EXECUTION_STATUS: NEEDS_CONTEXT — <detail>
```

**Regex (last-match):**
```javascript
/EXECUTION_STATUS:\s*(DONE_WITH_CONCERNS|BLOCKED|NEEDS_CONTEXT|DONE)(?:\s*[-—]\s*(.+))?/gi
```

**Status → DB / Jira mapping:**

| Marker | `tasks.status` | Jira label | Jira transition | Notification |
|---|---|---|---|---|
| `DONE` | `completed` | `ai_completed` | → Testing | `notifyTaskCompleted` |
| `DONE_WITH_CONCERNS` | `completed_with_concerns` | `ai_completed` | → Testing | `notifyTaskCompletedWithConcerns` |
| `BLOCKED` | `blocked` | `ai_blocked` | (none) | `notifyTaskBlocked` |
| `NEEDS_CONTEXT` | `needs_context` | `ai_needs_context` | (none) | `notifyTaskNeedsContext` |
| _(missing)_ | `completed` | `ai_completed` | → Testing | `notifyTaskCompleted` |

The `detail` text (everything after `—`) is stored in `tasks.execution_detail` and included verbatim in the Jira comment and Slack notification.

**Interactive handling for non-terminal outcomes:**

When `BLOCKED` or `NEEDS_CONTEXT` is parsed, the execution loop pauses and presents:
```
┌─ BLOCKED: TT-XXXX ─────────────────────────────────────────┐
│  <detail text>
└────────────────────────────────────────────────────────────┘

  [r] Retry   [s] Skip (leave blocked)   [q] Quit
```
`[r]` re-invokes `executeSubTask` for the same sub-task. `[s]` leaves the task in its blocked/needs_context state and continues to the next sub-task. The loop retries until the outcome is terminal or the user skips.

---

## 5. Jira REST API Calls

All calls use Jira REST API v3. Authentication uses HTTP Basic Auth: `email:api_token` encoded as Base64.

| Operation | Method | Endpoint |
|---|---|---|
| Poll tickets | GET | `/rest/api/3/search?jql=...&fields=summary,description,...` |
| Get single issue | GET | `/rest/api/3/issue/{key}?fields=description` |
| Apply label | PUT | `/rest/api/3/issue/{key}` (updates `labels` field) |
| Post comment | POST | `/rest/api/3/issue/{key}/comment` |
| Transition status | POST | `/rest/api/3/issue/{key}/transitions` |
| Create sub-task | POST | `/rest/api/3/issue` (issuetype: Sub-task, parent: key) |
| Create backlog ticket | POST | `/rest/api/3/issue` (issuetype: Task or Bug) |
| List transitions | GET | `/rest/api/3/issue/{key}/transitions` |

### JQL Query

```jql
assignee = "{jira_assignee}"
  AND status NOT IN (Done, Closed, Cancelled, Verified)
  AND project = "{jira_project}"
ORDER BY priority ASC
```

### Priority Rank Mapping

| Jira Priority | `priority_rank` |
|---|---|
| Highest | 1 |
| High | 2 |
| Medium | 3 |
| Low | 4 |
| Lowest | 5 |
| (unknown) | 99 |

---

## 6. Slack Notification Specification

### Mode Detection (at send time)

```
if credential starts with "https://hooks.slack.com/"
  → Webhook mode: POST { text } to the URL
else if credential starts with "xoxb-"
  → Bot token mode: POST to https://slack.com/api/chat.postMessage
     with Authorization: Bearer {token}
     body: { channel, text }
```

### Notification Events

| Event | Trigger |
|---|---|
| `task_started` | Agent begins Claude Code execution |
| `task_completed` | Claude Code finishes; task marked `completed` |
| `task_failed` | Execution error or timeout |
| `manifest_update` | Manifest sync detects new packages |

### Message Format (task_completed)

```
✅ Task completed: {jira_key} — {title}
Cost: {input_tokens} in / {output_tokens} out / ${total_cost_usd}
```

---

## 7. Configuration Keys Reference

### Credential Keys (encrypted via CredStore)

| Key | Description |
|---|---|
| `JIRA_URL` | Jira base URL (e.g. `https://company.atlassian.net`) |
| `JIRA_EMAIL` | Jira account email |
| `JIRA_API_TOKEN` | Jira API token |
| `GH_TOKEN` | GitHub personal access token (repo read scope) |
| `SLACK_BOT_TOKEN` | Slack webhook URL or bot token |

### Config Keys (plain, via agent_config table)

| Key | CLI arg | Default | Description |
|---|---|---|---|
| `jira_project` | `jira-project` | `TT` | Jira project key |
| `jira_assignee` | `jira-assignee` | — | Assignee identity |
| `manifest_repo` | `manifest-repo` | `GojiCrypto/ai_tools` | GitHub repo |
| `manifest_path` | `manifest-path` | `manifest.yaml` | Path in repo |
| `slack_notify` | `slack-notify` | `true` | Enable Slack |
| `slack_channel` | `slack-channel` | — | Channel (bot token mode) |
| `sound` | `sound` | `true` | Enable sound alerts |
| `poll_interval` | `poll-interval` | `300` | Poll interval (seconds) |
| `execution_timeout_sec` | `timeout` | `600` | Execution timeout (seconds) |
| `allowed_work_dirs` | `work-dirs` | `~/projects` | Allowed work directories (comma-separated) |

---

## 8. Plan Token Specification

### Token Issuance

1. Agent calls `POST /tokens` on the plan token API
2. API returns `{ tokenId: "uuid-v4" }`
3. Agent prepends a header block to the Jira ticket description:
   ```
   [PLAN_TOKEN: {tokenId}]
   ```

### Token Verification

At execution time:
1. Agent fetches current ticket description from Jira (`GET /issue/{key}?fields=description`)
2. Extracts `tokenId` from `[PLAN_TOKEN: {uuid}]` header via regex
3. Calls `GET /tokens/{tokenId}` on the plan token API
4. API verifies the token exists, is not expired, and matches the ticket
5. If `{ valid: false }`, execution is blocked; failure is logged to Jira comment and `tasks.execution_log`

### Enabled Condition

Plan token mode is enabled when both `PlanTokenEndpoint` and `PlanTokenApiKey` credentials are present in the credential store.

---

## 9. CLAUDE.md Export Format

Sections exported in order:

1. Header (generated timestamp, agent version, project)
2. Project configuration table
3. Active task (if `status = 'executing'`)
4. Ticket queue (pending tickets ordered by `priority_rank`)
5. Verification queue (tasks in `ai_completed` state, not yet `verified`)
6. Recent task history (last 10 completed/verified tasks)
7. Backlog (all `pending` backlog items, sorted High → Medium → Low)
8. Installed tools (grouped by type from `installed_packages`)
9. Manifest sync status (last sync from `manifest_syncs`)
10. Warnings (missing credentials, removed packages)
11. Instructions for Claude Code resumption

---

## 10. CLI Interface

### Entry Point

```
node agent.js [command] [args...]
```

### Commands

| Command | Description |
|---|---|
| _(no args)_ | Start interactive polling loop |
| `--once` | Single poll cycle then exit |
| `--update` | Sync manifest from GitHub |
| `--update --force` | Force sync even if SHA unchanged |
| `--status` | Print status dashboard and exit |
| `--verify` | Open verification queue |
| `--export-context` | Regenerate CLAUDE.md |
| `--export-context --output <path>` | Write CLAUDE.md to custom path |
| `--set <key> <value>` | Update a credential or config value |
| `--get <key>` | Show current value (credentials masked) |
| `--set` _(no args)_ | List all settable keys |
| `--logout` | Clear cached passphrase from session |
| `--execute <jira-key>` | Execute a specific ticket directly |

### Interactive Menu Shortcuts

| Key | Action |
|---|---|
| `1`–`N` | Select ticket by number |
| `s` | Skip to next ticket |
| `d` | Defer current ticket |
| `b` | Open backlog menu |
| `v` | Open verification queue |
| `q` | Quit |

### Backlog Menu Shortcuts

| Key | Action |
|---|---|
| `p` | Push all pending items to Jira |
| `d <N>` | Dismiss item by list number |
| `q` | Return to main menu |
