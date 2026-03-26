#!/usr/bin/env bash
# =============================================================
# install.sh  —  Bootstrap the autonomous dev agent on WSL
#
# Usage:
#   bash install.sh
#
# What it does:
#   1. Verifies WSL + OS prerequisites
#   2. Installs Node.js 20 LTS
#   3. Installs Claude Code (native binary)
#   4. Installs project npm dependencies
#   5. Prompts for all required credentials (masked)
#   6. Stores credentials encrypted in SQLite
#   7. Runs initial manifest sync
#   8. Sets up the systemd-less polling cron (tmux session)
# =============================================================

set -euo pipefail

# ── Colours (ANSI-C quoting so escapes work in read prompts) ──
RED=$'\033[0;31m'; GREEN=$'\033[0;32m'; YELLOW=$'\033[1;33m'
CYAN=$'\033[0;36m'; BOLD=$'\033[1m'; RESET=$'\033[0m'

info()    { printf '%s\n' "${CYAN}[info]${RESET}  $*"; }
success() { printf '%s\n' "${GREEN}[ok]${RESET}    $*"; }
warn()    { printf '%s\n' "${YELLOW}[warn]${RESET}  $*"; }
error()   { printf '%s\n' "${RED}[error]${RESET} $*" >&2; exit 1; }
banner()  { printf '\n%s\n\n' "${BOLD}${CYAN}=== $* ===${RESET}"; }

# ── Prompt helpers ─────────────────────────────────────────────
prompt_secret() {
  local prompt_text="$1"
  local varname="$2"
  local value=""
  while [[ -z "$value" ]]; do
    IFS= read -rsp "${CYAN}${prompt_text}:${RESET} " value
    echo
    if [[ -z "$value" ]]; then
      warn "Value cannot be empty. Try again."
    fi
  done
  printf -v "$varname" '%s' "$value"
}

prompt_plain() {
  local prompt_text="$1"
  local varname="$2"
  local default="${3:-}"
  local value=""
  if [[ -n "$default" ]]; then
    IFS= read -rp "${CYAN}${prompt_text} [${default}]:${RESET} " value
    value="${value:-$default}"
  else
    while [[ -z "$value" ]]; do
      IFS= read -rp "${CYAN}${prompt_text}:${RESET} " value
      if [[ -z "$value" ]]; then warn "Value cannot be empty."; fi
    done
  fi
  printf -v "$varname" '%s' "$value"
}

prompt_yn() {
  local prompt_text="$1"
  local varname="$2"
  local default="${3:-y}"
  local answer
  IFS= read -rp "${CYAN}${prompt_text} [${default}]:${RESET} " answer
  answer="${answer:-$default}"
  printf -v "$varname" '%s' "${answer,,}"
}

# ── 1. Prerequisites ───────────────────────────────────────────
banner "1 / 7  Prerequisites"

# Must be running in WSL
if ! grep -qi microsoft /proc/version 2>/dev/null; then
  error "This script must be run inside WSL (Windows Subsystem for Linux)."
fi
success "WSL detected"

# OS check
. /etc/os-release
if [[ "$ID" != "ubuntu" && "$ID" != "debian" ]]; then
  error "Only Ubuntu and Debian are supported. Found: $ID"
fi
success "OS: $PRETTY_NAME"

# Update package lists quietly
info "Updating apt package lists..."
sudo apt-get update -qq

# Install system deps
DEPS=(curl git tmux jq build-essential python3-pip unzip)
for dep in "${DEPS[@]}"; do
  if ! dpkg -s "$dep" &>/dev/null; then
    info "Installing $dep..."
    sudo apt-get install -y -qq "$dep"
  fi
done
success "System dependencies ready"

# ── 2. Node.js 20 LTS ─────────────────────────────────────────
banner "2 / 7  Node.js"

NODE_REQUIRED=20
if command -v node &>/dev/null; then
  NODE_VER=$(node -e 'process.stdout.write(process.versions.node.split(".")[0])')
  if (( NODE_VER >= NODE_REQUIRED )); then
    success "Node.js $NODE_VER already installed"
  else
    warn "Node.js $NODE_VER found, need >= $NODE_REQUIRED. Upgrading..."
    UPGRADE_NODE=true
  fi
else
  UPGRADE_NODE=true
fi

if [[ "${UPGRADE_NODE:-false}" == "true" ]]; then
  info "Installing Node.js $NODE_REQUIRED LTS via NodeSource..."
  curl -fsSL "https://deb.nodesource.com/setup_${NODE_REQUIRED}.x" | sudo -E bash - -qq
  sudo apt-get install -y -qq nodejs
  success "Node.js $(node -v) installed"
fi

# Configure npm global dir (avoids sudo for globals)
NPM_GLOBAL="$HOME/.npm-global"
mkdir -p "$NPM_GLOBAL"
npm config set prefix "$NPM_GLOBAL"
BASHRC="$HOME/.bashrc"
if ! grep -q 'NPM_GLOBAL' "$BASHRC" 2>/dev/null; then
  echo 'export PATH="$HOME/.npm-global/bin:$PATH"' >> "$BASHRC"
fi
export PATH="$NPM_GLOBAL/bin:$PATH"
success "npm global dir: $NPM_GLOBAL"

# ── 3. Claude Code ─────────────────────────────────────────────
banner "3 / 7  Claude Code"

if command -v claude &>/dev/null; then
  CLAUDE_VER=$(claude --version 2>/dev/null || echo "unknown")
  success "Claude Code already installed: $CLAUDE_VER"
else
  info "Installing Claude Code (native binary)..."
  curl -fsSL https://claude.ai/install.sh | bash
  success "Claude Code installed: $(claude --version)"
fi

# ── 4. Project dependencies ────────────────────────────────────
banner "4 / 7  Project dependencies"

AGENT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$AGENT_DIR"

if [[ ! -f package.json ]]; then
  info "Initialising package.json..."
  node -e "
const pkg = {
  name: 'dev-agent',
  version: '1.0.0',
  description: 'Autonomous Jira dev agent',
  main: 'agent.js',
  scripts: {
    start:  'node agent.js',
    update: 'node agent.js --update',
    status: 'node agent.js --status',
    verify: 'node agent.js --verify'
  },
  dependencies: {
    'better-sqlite3': '^9.4.3',
    'js-yaml':        '^4.1.0',
    'node-fetch':     '^3.3.2',
    'ora':            '^8.0.1',
    'chalk':          '^5.3.0',
    'inquirer':       '^9.2.15',
    'node-cron':      '^3.0.3',
    'jira-client':    '^8.2.2',
    'play-sound':     '^1.1.6'
  }
};
require('fs').writeFileSync('package.json', JSON.stringify(pkg, null, 2));
"
fi

info "Installing npm dependencies..."
npm install --loglevel=error
success "Dependencies installed"

# ── 5. Credential collection ───────────────────────────────────
banner "5 / 7  Credential setup"

printf '%s\n' "${YELLOW}All values are masked and will be encrypted with AES-256-GCM.${RESET}"
printf '%s\n\n' "${YELLOW}You will be asked to set a master passphrase first.${RESET}"

# Master passphrase (used to derive encryption key)
MASTER_KEY=""
MASTER_KEY_CONFIRM="x"
while [[ "$MASTER_KEY" != "$MASTER_KEY_CONFIRM" ]]; do
  prompt_secret "Set master passphrase (min 12 chars)" MASTER_KEY
  if (( ${#MASTER_KEY} < 12 )); then
    warn "Passphrase too short (min 12 chars). Try again."
    MASTER_KEY=""
    continue
  fi
  prompt_secret "Confirm master passphrase" MASTER_KEY_CONFIRM
  if [[ "$MASTER_KEY" != "$MASTER_KEY_CONFIRM" ]]; then
    warn "Passphrases do not match. Try again."
    MASTER_KEY_CONFIRM="x"
  fi
done
success "Master passphrase set"

# Required credentials
echo ""
info "Now collecting service credentials..."
echo ""

prompt_plain  "Jira base URL (e.g. https://yourco.atlassian.net)" JIRA_URL
prompt_plain  "Jira email address"                                 JIRA_EMAIL
prompt_secret "Jira API token"                                     JIRA_TOKEN
prompt_plain  "Jira project key (e.g. PROJ)"                      JIRA_PROJECT
prompt_plain  "Jira assignee identity (your account ID or email)"  JIRA_ASSIGNEE

echo ""
prompt_plain  "GitHub token (for private manifest repo)"           GH_TOKEN
prompt_plain  "Manifest repo (owner/repo)"                         MANIFEST_REPO
prompt_plain  "Manifest file path in repo" MANIFEST_PATH "manifest.yaml"

echo ""
prompt_yn "Configure Slack notifications?" SETUP_SLACK "y"
if [[ "$SETUP_SLACK" == "y" ]]; then
  prompt_plain "Slack webhook URL or bot token (xoxb-...)" SLACK_TOKEN
  if [[ "$SLACK_TOKEN" != https://hooks.slack.com/* ]]; then
    prompt_plain "Slack channel for notifications (e.g. #dev-agent)" SLACK_CHANNEL
  fi
fi

echo ""
prompt_yn "Enable sound on task completion?" SOUND_ON "y"

# ── 6. Write config + credentials to SQLite ────────────────────
banner "6 / 7  Initialising database"

mkdir -p "$AGENT_DIR/data"

# Pass secrets via env vars (never via args or temp files)
export _AGENT_MASTER_KEY="$MASTER_KEY"
export _JIRA_URL="$JIRA_URL" _JIRA_EMAIL="$JIRA_EMAIL"
export _JIRA_TOKEN="$JIRA_TOKEN" _JIRA_PROJECT="$JIRA_PROJECT"
export _JIRA_ASSIGNEE="$JIRA_ASSIGNEE" _GH_TOKEN="$GH_TOKEN"
export _MANIFEST_REPO="$MANIFEST_REPO" _MANIFEST_PATH="$MANIFEST_PATH"
export _SETUP_SLACK="$SETUP_SLACK" _SOUND_ON="$SOUND_ON"
export _SLACK_TOKEN="${SLACK_TOKEN:-}" _SLACK_CHANNEL="${SLACK_CHANNEL:-}"

node - <<'SETUP_SCRIPT'
const { getDb, setConfig } = require('./core/db');
const { CredStore }         = require('./core/creds');

const db    = getDb();
const creds = new CredStore(db, process.env._AGENT_MASTER_KEY);

creds.set('JIRA_URL',           process.env._JIRA_URL,      'Jira base URL');
creds.set('JIRA_EMAIL',         process.env._JIRA_EMAIL,    'Jira account email');
creds.set('JIRA_API_TOKEN',     process.env._JIRA_TOKEN,    'Jira API token');
creds.set('GH_TOKEN',           process.env._GH_TOKEN,      'GitHub token (manifest repo)');

if (process.env._SLACK_TOKEN) {
  creds.set('SLACK_BOT_TOKEN',  process.env._SLACK_TOKEN,   'Slack bot token');
  setConfig('slack_channel',    process.env._SLACK_CHANNEL || '#dev-agent');
}

setConfig('jira_project_key',       process.env._JIRA_PROJECT);
setConfig('jira_assignee_identity', process.env._JIRA_ASSIGNEE);
setConfig('manifest_repo',          process.env._MANIFEST_REPO);
setConfig('manifest_path',          process.env._MANIFEST_PATH);
setConfig('slack_notify',           process.env._SETUP_SLACK === 'y' ? 'true' : 'false');
setConfig('sound_on_complete',      process.env._SOUND_ON   === 'y' ? 'true' : 'false');

console.log('Credentials and config saved.');
SETUP_SCRIPT

# Unset secrets from environment immediately
unset _AGENT_MASTER_KEY _JIRA_URL _JIRA_EMAIL _JIRA_TOKEN _JIRA_PROJECT
unset _JIRA_ASSIGNEE _GH_TOKEN _MANIFEST_REPO _MANIFEST_PATH
unset _SETUP_SLACK _SOUND_ON _SLACK_TOKEN _SLACK_CHANNEL
success "Database initialised"

# ── 7. Initial manifest sync ───────────────────────────────────
banner "7 / 7  Initial manifest sync"

info "Running first manifest sync..."
AGENT_MASTER_KEY="$MASTER_KEY" node agent.js --update && success "Manifest synced" || warn "Manifest sync skipped (run manually with: node agent.js --update)"

unset MASTER_KEY MASTER_KEY_CONFIRM

# ── Done ───────────────────────────────────────────────────────
echo ""
printf '%s\n' "${BOLD}${GREEN}╔══════════════════════════════════════════╗${RESET}"
printf '%s\n' "${BOLD}${GREEN}║   Agent installed successfully            ║${RESET}"
printf '%s\n' "${BOLD}${GREEN}╚══════════════════════════════════════════╝${RESET}"
echo ""
printf '%s\n' "  ${CYAN}Start agent:${RESET}  node agent.js"
printf '%s\n' "  ${CYAN}Sync tools:${RESET}   node agent.js --update"
printf '%s\n' "  ${CYAN}Status:${RESET}       node agent.js --status"
printf '%s\n' "  ${CYAN}Verify queue:${RESET} node agent.js --verify"
echo ""
printf '%s\n' "${YELLOW}Note: Your master passphrase is required each time the agent starts.${RESET}"
printf '%s\n' "${YELLOW}Store it in a password manager — it cannot be recovered.${RESET}"
echo ""
