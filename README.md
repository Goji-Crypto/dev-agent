# Dev Agent

Autonomous Jira dev agent powered by Claude Code. Polls assigned tickets, plans execution, runs Claude Code, and manages the full lifecycle from backlog to verified.

## Prerequisites

- Node.js >= 20
- A Claude Pro / Max / Teams / Enterprise account
- Jira Cloud with API token
- GitHub account (for manifest sync)
- (Optional) Slack webhook URL or bot token for notifications

Platform requirements are handled automatically by the bootstrap script.

## Install

### Step 1 — Bootstrap (all platforms)

```bash
# Linux / WSL
python3 scripts/bootstrap.py

# macOS
python3 scripts/bootstrap.py

# Windows (PowerShell as Administrator, then Git Bash for subsequent steps)
python scripts\bootstrap.py
```

The bootstrap installs: system dependencies (including python3-pip), Node.js 20 LTS, Claude Code, and npm dependencies.

### Step 2 — Configure credentials

```bash
# Linux / WSL
bash install.sh

# Windows
python scripts\setup-windows.py
```

The setup script prompts for all credentials (masked), encrypts them with AES-256-GCM, and stores them in SQLite.

### Step 3 — Verify

```bash
python3 scripts/health-check.py
```

### Step 4 — Start

```bash
node agent.js
```

## Usage

```bash
node agent.js                         # Interactive agent loop
node agent.js --once                  # Single cycle then exit
node agent.js --update                # Sync manifest from GitHub
node agent.js --update --force        # Force re-sync even if SHA unchanged
node agent.js --status                # Status dashboard
node agent.js --verify                # Open verification queue
node agent.js --export-context        # Regenerate CLAUDE.md from live state
node agent.js --export-context --output /path/CLAUDE.md
```

Your **master passphrase** is required on every start. It is never stored — it derives the encryption key at runtime. Store it in a password manager.

## Updating credentials and config

Use `--set` and `--get` to manage credentials and configuration without re-running `install.sh`:

```bash
node agent.js --set <key> <value>     # Update a credential or config value
node agent.js --get <key>             # Show current value (credentials masked)
node agent.js --set                   # List all available keys
```

### Credentials (encrypted)

| Key | Description |
|---|---|
| `slack` | Slack webhook URL (`https://hooks.slack.com/...`) or bot token (`xoxb-...`) |
| `jira-url` | Jira base URL (e.g. `https://yourco.atlassian.net`) |
| `jira-email` | Jira account email |
| `jira-token` | Jira API token |
| `gh-token` | GitHub personal access token |

### Config (plain text)

| Key | Description | Default |
|---|---|---|
| `jira-project` | Jira project key (e.g. `TT`) | — |
| `jira-assignee` | Jira assignee (account ID or email) | — |
| `manifest-repo` | Manifest GitHub repo (`owner/repo`) | — |
| `manifest-path` | Manifest file path in repo | `manifest.yaml` |
| `slack-channel` | Slack channel (only for bot token mode) | `#dev-agent` |
| `slack-notify` | Enable Slack notifications | `true` |
| `sound` | Enable sound on task completion | `true` |
| `poll-interval` | Jira poll interval in seconds | `300` |
| `timeout` | Claude Code execution timeout in seconds | `600` |
| `work-dirs` | Comma-separated allowed working directories | `~/projects` |

### Examples

```bash
node agent.js --set slack "https://hooks.slack.com/services/T.../B.../xxx"
node agent.js --set jira-project TT
node agent.js --set manifest-repo GojiCrypto/ai_tools
node agent.js --set slack-notify true
node agent.js --set poll-interval 120
node agent.js --get jira-url
```

## Slack notifications

The agent supports two Slack integration modes, auto-detected from the stored credential:

- **Webhook URL** (`https://hooks.slack.com/...`) — Simple setup. Create an [Incoming Webhook](https://api.slack.com/messaging/webhooks) in Slack and paste the URL. No channel config needed (the webhook targets a fixed channel).
- **Bot token** (`xoxb-...`) — Create a [Slack App](https://api.slack.com/apps) with `chat:write` scope. Requires `slack-channel` to be set.

```bash
# Webhook mode (recommended for quick setup)
node agent.js --set slack "https://hooks.slack.com/services/T.../B.../xxx"
node agent.js --set slack-notify true

# Bot token mode
node agent.js --set slack "xoxb-your-bot-token"
node agent.js --set slack-channel "#dev-agent"
node agent.js --set slack-notify true
```

## Manifest

The `manifest.yaml` at the repo root defines tools the agent should ensure are installed. The agent fetches and diffs it on startup and on `--update`.

```yaml
manifest_version: "1.0.0"
min_agent_version: "1.0.0"

tools:
  cli:
    - name: ripgrep
      install: "apt-get install -y ripgrep"
  npm:
    - name: "@anthropic-ai/claude-code"
      version: "latest"
  pip:
    - name: "jira>=3.5"

api_integrations:
  - name: "NewService"
    key_name: "NEW_SERVICE_API_KEY"
    required: false
```

Adding a new `api_integration` causes the agent to prompt for the key on next sync.

Manifest sync behaviour:
- Runs on **startup** and on **`--update`** flag
- Skips if SHA unchanged (fast check, near-zero overhead)
- New packages auto-install by type (cli via apt, npm via npm -g, pip via pip3)
- New API integrations prompt for key (masked input → encrypted SQLite)
- Removed items are **flagged, never auto-removed**

## Task lifecycle

```
planned → selected → executing → completed → verified
                        ↓
                 backlog (discovered tasks → pushed to Jira later)
```

Jira labels applied automatically:
- `AI_Generated` — when plan is created
- `ai_completed` — when execution finishes
- `verified` — when human marks it reviewed (in console or via Jira)

## Project structure

```
dev-agent/
├── agent.js              Main entry point + interactive loop + --set/--get
├── install.sh            WSL/Linux credential setup + first manifest sync
├── manifest.yaml         Sample manifest (also at repo root for sync)
├── package.json          npm dependencies
│
├── core/
│   ├── schema.sql        SQLite schema — all 10 tables
│   ├── db.js             Database connection + config helpers
│   └── creds.js          AES-256-GCM credential store (PBKDF2 key derivation)
│
├── modules/
│   ├── jira.js           Jira polling, planning, label management
│   ├── executor.js       Claude Code execution harness + backlog capture
│   ├── console.js        All user-facing terminal UI
│   ├── manifest.js       GitHub fetch + diff + install new tools
│   ├── notify.js         Sound + Slack (webhook & bot) + SQLite log
│   └── context.js        CLAUDE.md generator (reads live SQLite state)
│
├── scripts/
│   ├── bootstrap.py          Cross-platform bootstrap (Linux/WSL/macOS/Windows)
│   ├── bootstrap-macos.sh    macOS-specific bootstrap (Homebrew path)
│   ├── bootstrap-windows.ps1 Windows bootstrap (Chocolatey)
│   ├── setup-windows.py      Windows credential collection + DB init
│   └── health-check.py       Pre-flight check (all platforms)
│
├── config/               Runtime config — .salt lives here (never commit)
└── data/                 SQLite database — agent.db (never commit)
```

## Database

All state is in `data/agent.db` (SQLite, single portable file). Key tables:

| Table | Purpose |
|---|---|
| `credentials` | AES-256-GCM encrypted API keys and secrets |
| `installed_packages` | Manifest-tracked tools with status |
| `manifest_syncs` | Sync history + SHA tracking |
| `tickets` | Jira ticket cache |
| `tasks` | Task lifecycle (planned → verified) |
| `task_labels` | Label audit trail |
| `backlog` | Discovered tasks queue |
| `snapshots` | Git state before each execution (rollback reference) |
| `notifications` | Slack/sound event log |
| `agent_config` | Runtime settings |

## Security

- Master passphrase is **never stored** anywhere
- `config/.salt` is machine-specific (600 permissions) — never commit it
- Credentials are AES-256-GCM encrypted; the auth tag prevents tampering
- Secrets are passed to Node processes via environment variables, never CLI args
- Removed manifest items are **never auto-uninstalled** — flagged for human review
- Execution is scoped to `allowed_work_dirs` in `agent_config`

## Migrating credentials to a central secret store

```bash
AGENT_MASTER_KEY="your-passphrase" node -e "
const { getDb }    = require('./core/db');
const { CredStore } = require('./core/creds');
const creds = new CredStore(getDb(), process.env.AGENT_MASTER_KEY);
console.log(JSON.stringify(creds.exportEncrypted(), null, 2));
" > creds-export.json
```

The export contains `{ name, encrypted_val, iv, tag }` — import into Vault, AWS Secrets Manager, or 1Password as needed.

## Platform support

| Platform | Bootstrap | Setup | Status |
|---|---|---|---|
| WSL (Ubuntu/Debian) | `bootstrap.py` | `install.sh` | Primary |
| Linux native | `bootstrap.py` | `install.sh` | Supported |
| macOS | `bootstrap.py` or `bootstrap-macos.sh` | `install.sh` | Supported |
| Windows native | `bootstrap.py` or `bootstrap-windows.ps1` | `setup-windows.py` | Supported |
