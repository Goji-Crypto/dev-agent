# Concept Design — Autonomous Jira Dev Agent

> Version: 1.1
> Date: 2026-03-24
> Status: Implemented

---

## 1. Vision

The Dev Agent is an autonomous software development assistant that operates continuously inside a developer's local environment (WSL/Linux). It connects to Jira to receive work, uses Claude Code to implement it, and manages the full task lifecycle from ticket selection through human verification — without requiring the developer to orchestrate each step manually.

The core idea: **the developer assigns tickets in Jira; the agent handles the rest until human review is needed.**

---

## 2. Problem Statement

Modern AI coding tools (Copilot, Cursor, Claude Code) require the developer to actively drive each session — selecting the task, providing context, reviewing and prompting repeatedly. This context-switching overhead accumulates across many small tasks.

Additionally, AI models frequently suggest improvements, related fixes, and follow-up work during execution. Without a structured capture mechanism, these suggestions are either:
- **Implemented immediately** — scope creep, unplanned work, broken task boundaries
- **Ignored** — lost permanently

The agent solves both problems: autonomous execution within defined boundaries, and a structured backlog silo for capturing discovered work without acting on it.

---

## 3. Key Concepts

### 3.1 Ticket-Driven Execution

Work originates in Jira. The agent polls for tickets assigned to a configured identity (e.g. `ai-agent@gojicrypto.com`), ranks them by priority, and presents them to the developer for selection and plan review. The developer approves the plan (or skips/defers) — the agent executes.

This preserves human authority over scope while automating implementation.

### 3.2 Dry-Run Planning

Before any code is written, Claude generates a structured execution plan: ordered steps, file targets, risk assessment, and definition of done. The developer reviews this plan in the terminal before confirming execution. No code runs without plan approval.

**Rationale:** Claude finishing without errors ≠ task correct. Human review of the plan catches misunderstood requirements before expensive execution.

### 3.3 Execution Status Reporting

When Claude Code finishes a task, it outputs a structured status line as the final thing it writes. The agent parses this line and routes to one of four outcomes:

| Status | Meaning | Agent action |
|---|---|---|
| `DONE` | All steps completed, tests pass | Mark `completed`, transition Jira → Testing, notify Slack |
| `DONE_WITH_CONCERNS` | Work complete but something needs human attention | Mark `completed_with_concerns`, post concern to Jira comment, amber Slack alert |
| `BLOCKED` | Claude cannot proceed without a change it can't make | Mark `blocked`, post blocker to Jira, pause agent with `[r]etry / [s]kip / [q]uit` |
| `NEEDS_CONTEXT` | An ambiguity in requirements needs a human decision | Mark `needs_context`, post question to Jira, pause agent with same prompt |

The status line format is:
```
EXECUTION_STATUS: DONE
EXECUTION_STATUS: DONE_WITH_CONCERNS — <brief description>
EXECUTION_STATUS: BLOCKED — <what is blocking and what human action is needed>
EXECUTION_STATUS: NEEDS_CONTEXT — <specific question>
```

**Rationale:** The previous binary success/fail model silently marked tasks as `completed` even when Claude had encountered concerns, workarounds, or missing information. This masked real problems. Structured status reporting surfaces these signals immediately, with the concern detail in the Jira comment and Slack notification.

The prompt also explicitly instructs Claude: *"Do NOT implement suggestions or improvements outside the plan — add them to DISCOVERED_TASKS instead."* This reinforces the backlog silo at the execution layer.

### 3.4 Backlog Silo

During execution, Claude Code may identify additional work — missing tests, related bugs, architectural improvements. This work is **captured but not acted upon**. It is written to a local SQLite `backlog` table and surfaced to the developer separately.

The developer can then review the backlog and selectively push items to Jira as new tickets. The executing task is never interrupted or expanded.

**Rationale:** Scope creep is the primary failure mode of AI coding assistants. A hard boundary between "what was planned" and "what was discovered" prevents uncontrolled expansion of work.

### 3.5 Two-Phase Polling Loop

Each agent cycle runs two phases:

1. **Sub-task execution first** — if there are pending AI sub-tasks in the database (generated in a prior planning cycle), execute those before polling for new stories. This ensures in-flight work is completed before new tickets are picked up.
2. **Story planning** — poll Jira, present ticket list, confirm plan, begin execution.

This prevents the agent from abandoning partially-executed work when it restarts.

### 3.6 Plan Token Security

Every execution plan is signed with a cryptographic token (UUID) that is written to the Jira ticket description. When execution begins, the agent reads the token back from Jira and verifies it against the token database before allowing Claude Code to run.

This prevents **prompt injection attacks** where a malicious actor modifies the Jira ticket description to redirect Claude Code to perform unauthorized actions.

### 3.7 Encrypted Credential Store

All API keys and secrets are encrypted at rest using AES-256-GCM with a master passphrase that is never stored. The passphrase is entered once per session and held in memory. Credentials are never passed as CLI arguments — only via environment variables.

### 3.8 Self-Describing State (CLAUDE.md)

After every task execution, the agent regenerates a `CLAUDE.md` file from live SQLite state. This file contains: active task, ticket queue, backlog, tool inventory, and resumption instructions. If Claude Code crashes mid-task, the next session reads `CLAUDE.md` and knows exactly where to resume.

---

## 4. Architecture Overview

```
┌─────────────────────────────────────────────────────────────────┐
│                        Developer Terminal                        │
│                                                                 │
│   node agent.js                                                 │
│       │                                                         │
│       ├── Interactive menu (console.js)                         │
│       ├── Credential unlock (creds.js)                          │
│       └── Main poll loop                                        │
└───────────────────────┬─────────────────────────────────────────┘
                        │
         ┌──────────────┼──────────────┐
         ▼              ▼              ▼
    ┌─────────┐   ┌──────────┐   ┌──────────┐
    │ Jira    │   │ Claude   │   │ GitHub   │
    │ REST v3 │   │ Code CLI │   │ API      │
    └────┬────┘   └────┬─────┘   └────┬─────┘
         │             │              │
         └──────────────┴──────────────┘
                        │
                ┌───────▼───────┐
                │  SQLite DB    │
                │  agent.db     │
                │               │
                │  credentials  │
                │  tickets      │
                │  tasks        │
                │  backlog      │
                │  snapshots    │
                │  notifications│
                │  agent_config │
                └───────────────┘
```

---

## 5. Actor Model

| Actor | Role |
|---|---|
| **Developer** | Approves plans, reviews backlog, verifies completed tasks |
| **Agent (Node.js)** | Orchestrates the lifecycle: polls, plans, executes, notifies |
| **Claude Code** | Implements the plan — reads files, writes code, runs tests, commits |
| **Jira** | Source of truth for work items; receives labels, comments, status transitions |
| **Slack** | Receives async notifications (optional) |
| **GitHub** | Hosts manifest.yaml for tool inventory sync |

---

## 6. Operational Boundaries

The agent enforces explicit operational constraints:

- **Allowed work dirs**: configured at install time (default `~/projects`). Claude Code is scoped to these directories only.
- **No auto-removal**: packages removed from the manifest are flagged, never auto-uninstalled.
- **No auto-push**: backlog items are never pushed to Jira without developer review.
- **No auto-merge**: Claude Code commits to a branch; the developer reviews and merges.
- **Verification required**: completed tasks stay in `ai_completed` state until a human marks them `verified`.

---

## 7. Design Principles

| Principle | Implementation |
|---|---|
| **Human authority over scope** | Dry-run plan approval before every execution |
| **Fail safe** | Task token verification blocks execution if plan was tampered with |
| **Capture, don't act** | Discovered work goes to backlog, never auto-implemented |
| **Portable state** | Single SQLite file — easy backup, no external service dependency |
| **Transparent execution** | Claude Code output streamed live to terminal |
| **Resumable by design** | CLAUDE.md regenerated after every task; crash recovery is trivial |
| **Minimal blast radius** | Git snapshot before every execution enables rollback |
| **Structured outcome reporting** | Four explicit status outcomes replace the binary success/fail model |
