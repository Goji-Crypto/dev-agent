# Technical Requirements — Autonomous Jira Dev Agent

> Version: 1.1
> Date: 2026-03-24
> Status: Implemented

---

## 1. Functional Requirements

### 1.1 Credential Management

| ID | Requirement |
|---|---|
| FR-CR-01 | The system MUST encrypt all API credentials at rest using AES-256-GCM |
| FR-CR-02 | The master passphrase MUST NOT be stored on disk in any form |
| FR-CR-03 | The master passphrase MUST be entered once per session and held in memory only |
| FR-CR-04 | Credentials MUST be passed to subprocesses via environment variables, never via CLI arguments |
| FR-CR-05 | The system MUST support credential rotation via `--set <key> <value>` |
| FR-CR-06 | The system MUST support masking credential values in `--get` output |
| FR-CR-07 | The salt file (`config/.salt`) MUST never be committed to version control |
| FR-CR-08 | The database file (`data/agent.db`) MUST never be committed to version control |

### 1.2 Jira Integration

| ID | Requirement |
|---|---|
| FR-JR-01 | The agent MUST poll Jira for tickets assigned to the configured identity using JQL |
| FR-JR-02 | The agent MUST rank tickets by Jira priority (Highest → High → Medium → Low → Lowest) |
| FR-JR-03 | The agent MUST cache ticket data in SQLite to reduce API calls |
| FR-JR-04 | The agent MUST apply label `AI_Generated` when a plan is created |
| FR-JR-05 | The agent MUST apply label `ai_completed` when Claude Code finishes with status `DONE` or `DONE_WITH_CONCERNS` |
| FR-JR-05a | The agent MUST apply label `ai_blocked` when Claude Code finishes with status `BLOCKED` |
| FR-JR-05b | The agent MUST apply label `ai_needs_context` when Claude Code finishes with status `NEEDS_CONTEXT` |
| FR-JR-06 | The agent MUST apply label `verified` when a human marks a task verified |
| FR-JR-07 | The agent MUST post a comment to the Jira ticket at execution start and completion |
| FR-JR-08 | The agent MUST transition Jira issue status to "In Progress" on execution start |
| FR-JR-09 | The agent MUST transition Jira issue status to "Testing" only for `DONE` and `DONE_WITH_CONCERNS` outcomes |
| FR-JR-09a | The agent MUST NOT transition Jira status for `BLOCKED` or `NEEDS_CONTEXT` outcomes (ticket stays "In Progress") |
| FR-JR-10 | The agent MUST create Jira sub-tasks for each step in the execution plan |
| FR-JR-11 | Backlog items pushed to Jira MUST use issue type "Bug" for `suggested_type=bug`, "Task" otherwise |
| FR-JR-12 | Token usage (input/output tokens, cost) MUST be written to the Jira ticket description on completion |

### 1.3 Planning

| ID | Requirement |
|---|---|
| FR-PL-01 | The agent MUST generate an execution plan via Claude API before any code is written |
| FR-PL-02 | The plan MUST include: summary, ordered steps, risk assessment, and definition of done |
| FR-PL-03 | Each plan step MUST include: order, type, description, optional target, optional notes |
| FR-PL-04 | The plan MUST be presented to the developer for approval before execution begins |
| FR-PL-05 | The developer MUST be able to skip, defer, or reject the plan without any code being written |
| FR-PL-06 | The plan MAY include a `discovered_tasks` array; these MUST be written to the backlog table |
| FR-PL-07 | The plan MUST be stored in the `tasks` table as serialised JSON |

### 1.4 Execution

| ID | Requirement |
|---|---|
| FR-EX-01 | Execution MUST use the `claude` CLI with `--print --output-format stream-json` |
| FR-EX-02 | Claude Code output MUST be streamed live to the terminal during execution |
| FR-EX-03 | Execution MUST be scoped to the configured `allowed_work_dirs` |
| FR-EX-04 | A git snapshot MUST be taken before execution begins |
| FR-EX-05 | The execution MUST time out after the configured `execution_timeout_sec` (default 600s) |
| FR-EX-06 | Claude Code output MUST be scanned for `DISCOVERED_TASKS:` after execution completes |
| FR-EX-07 | Discovered tasks MUST be inserted into the backlog table, not executed immediately |
| FR-EX-08 | Lines matching noise patterns ("None", "N/A", etc.) MUST be excluded from discovered tasks |
| FR-EX-09 | The execution prompt MUST explicitly instruct Claude to list discovered work under `DISCOVERED_TASKS:` |
| FR-EX-10 | The execution harness MUST capture token usage (input, output, cost) from the result message |
| FR-EX-11 | The execution prompt MUST instruct Claude to output `EXECUTION_STATUS:` as the final line |
| FR-EX-12 | The agent MUST scan Claude's output for the last `EXECUTION_STATUS:` line after execution completes |
| FR-EX-13 | The agent MUST map the parsed status to a DB task status: `DONE`→`completed`, `DONE_WITH_CONCERNS`→`completed_with_concerns`, `BLOCKED`→`blocked`, `NEEDS_CONTEXT`→`needs_context` |
| FR-EX-14 | If no `EXECUTION_STATUS:` marker is present, the agent MUST default to `done` (backward-compatible) |
| FR-EX-15 | The execution prompt MUST explicitly instruct Claude NOT to implement suggestions outside the plan — add them to `DISCOVERED_TASKS:` instead |
| FR-EX-16 | For `BLOCKED` and `NEEDS_CONTEXT` outcomes, the agent MUST pause the execution loop and present an interactive `[r]etry / [s]kip / [q]uit` prompt |
| FR-EX-17 | The detail text from `EXECUTION_STATUS:` MUST be stored in `tasks.execution_detail` and included in the Jira comment |

### 1.5 Plan Token Security

| ID | Requirement |
|---|---|
| FR-PT-01 | When plan token mode is enabled, a UUID token MUST be issued before writing the plan to Jira |
| FR-PT-02 | The token MUST be written to the Jira ticket description in a machine-readable header |
| FR-PT-03 | At execution time, the agent MUST read the current ticket description from Jira |
| FR-PT-04 | The agent MUST verify the token read from Jira matches the token issued at plan time |
| FR-PT-05 | If verification fails, execution MUST be blocked and the failure logged to Jira as a comment |
| FR-PT-06 | Token verification MUST contact a remote verification endpoint (not local DB only) |

### 1.6 Backlog Management

| ID | Requirement |
|---|---|
| FR-BL-01 | The agent MUST display pending backlog items sorted by priority (High → Medium → Low) |
| FR-BL-02 | The developer MUST be able to push all pending items to Jira in a single action |
| FR-BL-03 | The developer MUST be able to dismiss individual items without pushing to Jira |
| FR-BL-04 | Pushed items MUST have their status updated to `pushed_to_jira` and store the new Jira key |
| FR-BL-05 | Dismissed items MUST have their status updated to `dismissed` and never be auto-deleted |
| FR-BL-06 | The backlog MUST record which Jira ticket each item was discovered from |
| FR-BL-07 | The backlog MUST support idempotent insertion (duplicate titles from the same source are ignored) |
| FR-BL-08 | Backlog items MUST be surfaced in the exported CLAUDE.md context file |

### 1.7 Manifest Management

| ID | Requirement |
|---|---|
| FR-MF-01 | The manifest MUST be fetched from a configurable GitHub repository on every startup |
| FR-MF-02 | The fetch MUST be skipped if the remote SHA matches the last synced SHA |
| FR-MF-03 | New packages in the manifest MUST be installed automatically |
| FR-MF-04 | Packages removed from the manifest MUST be flagged for human review and MUST NOT be auto-removed |
| FR-MF-05 | New API integrations in the manifest MUST prompt for a credential (masked input) |
| FR-MF-06 | Sync history MUST be recorded in the `manifest_syncs` table |

### 1.8 Notifications

| ID | Requirement |
|---|---|
| FR-NT-01 | The agent MUST support two Slack modes: webhook URL and bot token (`xoxb-...`) |
| FR-NT-02 | Webhook mode MUST POST `{ text }` directly; no channel config required |
| FR-NT-03 | Bot token mode MUST use `chat.postMessage`; requires `slack-channel` config |
| FR-NT-04 | The agent MUST notify on task start, completion, failure, completion-with-concerns, blocked, and needs-context |
| FR-NT-04a | `DONE_WITH_CONCERNS` notifications MUST include the concern detail text and use an amber alert sound |
| FR-NT-04b | `BLOCKED` notifications MUST include the blocking reason and use an error sound |
| FR-NT-04c | `NEEDS_CONTEXT` notifications MUST include the question text and use an alert sound |
| FR-NT-05 | The agent MUST notify when a manifest update is available |
| FR-NT-06 | All notifications MUST be logged to the `notifications` SQLite table |
| FR-NT-07 | Notification failures MUST be non-fatal (agent continues) |
| FR-NT-08 | The agent MUST support sound alerts on task completion (paplay / aplay / terminal bell fallback) |

### 1.9 Context Export

| ID | Requirement |
|---|---|
| FR-CE-01 | The agent MUST regenerate `CLAUDE.md` after every task execution |
| FR-CE-02 | `CLAUDE.md` MUST include: active task, ticket queue, recent history, backlog, tools, config |
| FR-CE-03 | `CLAUDE.md` MUST include instructions for Claude Code to resume if the agent crashes |
| FR-CE-04 | `CLAUDE.md` MUST be regenerated on every agent startup |

### 1.10 Interactive CLI

| ID | Requirement |
|---|---|
| FR-CL-01 | The agent MUST present a numbered task list for selection |
| FR-CL-02 | The agent MUST support keyboard shortcuts: `[s]kip`, `[d]efer`, `[b]acklog`, `[v]erify`, `[q]uit` |
| FR-CL-03 | The agent MUST support `--set <key> <value>` and `--get <key>` for credential/config updates |
| FR-CL-04 | The agent MUST support `--status` to display a dashboard without entering the main loop |
| FR-CL-05 | The agent MUST support `--once` for a single-cycle non-interactive run |
| FR-CL-06 | The agent MUST support `--verify` to open the verification queue |

---

## 2. Non-Functional Requirements

### 2.1 Security

| ID | Requirement |
|---|---|
| NFR-SC-01 | Key derivation MUST use PBKDF2 with a minimum of 200,000 iterations |
| NFR-SC-02 | Encryption MUST use AES-256-GCM (authenticated encryption) |
| NFR-SC-03 | Each credential MUST have its own random IV (initialisation vector) |
| NFR-SC-04 | The GCM auth tag MUST be verified on every credential read |
| NFR-SC-05 | The salt MUST be randomly generated and stored in a file excluded from version control |
| NFR-SC-06 | Claude Code MUST run with `--dangerously-skip-permissions` only within the allowed work dirs |
| NFR-SC-07 | Plan token verification MUST use a remote endpoint to prevent local tamper |

### 2.2 Reliability

| ID | Requirement |
|---|---|
| NFR-RL-01 | The SQLite database MUST run in WAL (Write-Ahead Logging) mode |
| NFR-RL-02 | Foreign key enforcement MUST be enabled |
| NFR-RL-03 | All schema creation MUST be idempotent (`CREATE TABLE IF NOT EXISTS`) |
| NFR-RL-04 | Jira API failures during non-critical operations (labels, comments) MUST NOT fail the task |
| NFR-RL-05 | The agent MUST be resumable after a crash without data loss |
| NFR-RL-06 | A git snapshot MUST be taken before every execution to enable rollback |

### 2.3 Performance

| ID | Requirement |
|---|---|
| NFR-PF-01 | Manifest sync MUST be skipped if the remote SHA is unchanged (near-zero overhead) |
| NFR-PF-02 | Jira polling MUST use a configurable interval (default 300s) |
| NFR-PF-03 | SQLite queries on `status`, `priority`, `jira_key`, and `type` MUST be indexed |

### 2.4 Portability

| ID | Requirement |
|---|---|
| NFR-PT-01 | The agent MUST support WSL (Ubuntu/Debian), Linux native, macOS, and Windows native |
| NFR-PT-02 | All state MUST be contained in a single SQLite file for easy backup and migration |
| NFR-PT-03 | Node.js version MUST be >= 20.0.0 |

### 2.5 Observability

| ID | Requirement |
|---|---|
| NFR-OB-01 | Claude Code execution output MUST be streamed live to the terminal |
| NFR-OB-02 | Token usage MUST be reported at task completion (input tokens, output tokens, cost USD) |
| NFR-OB-03 | All Slack notifications MUST be logged to SQLite with timestamp and delivery status |
| NFR-OB-04 | Task execution logs MUST be stored in the `tasks` table |

---

## 3. Constraints

| ID | Constraint |
|---|---|
| CON-01 | The agent depends on the `claude` CLI binary being installed and authenticated |
| CON-02 | The Jira project key must match the project used in ticket IDs (e.g. `TT`) |
| CON-03 | Jira API requires a token with permission to read issues, add labels, post comments, and create sub-tasks |
| CON-04 | GitHub API requires a token with `repo` read scope to fetch the manifest |
| CON-05 | Plan token feature requires a deployed external verification endpoint |
| CON-06 | Slack bot token mode requires the `chat:write` scope and a configured channel |
| CON-07 | Git must be installed and the work directory must be a git repository |
