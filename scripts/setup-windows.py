#!/usr/bin/env python3
"""
setup-windows.py
Credential collection and database initialisation for Windows native.

Run after bootstrap-windows.ps1:
    python scripts\setup-windows.py

Requires: Node.js 20+ and npm dependencies installed (run from the dev-agent dir).
"""

import os
import sys
import subprocess
import getpass
import json
from pathlib import Path

# ── Colours (Windows 10+ supports ANSI in terminal) ───────────────
CYAN   = '\033[0;36m'
GREEN  = '\033[0;32m'
YELLOW = '\033[1;33m'
RED    = '\033[0;31m'
BOLD   = '\033[1m'
RESET  = '\033[0m'

def info(msg):    print(f"{CYAN}[info]{RESET}  {msg}")
def success(msg): print(f"{GREEN}[ok]{RESET}    {msg}")
def warn(msg):    print(f"{YELLOW}[warn]{RESET}  {msg}")
def error(msg):   print(f"{RED}[error]{RESET} {msg}", file=sys.stderr); sys.exit(1)
def banner(msg):  print(f"\n{BOLD}{CYAN}=== {msg} ==={RESET}\n")


def prompt_secret(label: str, min_len: int = 0) -> str:
    """Masked input (uses getpass)."""
    while True:
        val = getpass.getpass(f"{CYAN}{label}:{RESET} ")
        if not val:
            warn("Value cannot be empty. Try again.")
            continue
        if len(val) < min_len:
            warn(f"Must be at least {min_len} characters.")
            continue
        return val


def prompt_plain(label: str, default: str = "") -> str:
    """Plain visible input with optional default."""
    if default:
        val = input(f"{CYAN}{label} [{default}]:{RESET} ").strip()
        return val or default
    while True:
        val = input(f"{CYAN}{label}:{RESET} ").strip()
        if val:
            return val
        warn("Value cannot be empty. Try again.")


def prompt_yn(label: str, default: str = "y") -> bool:
    val = input(f"{CYAN}{label} [{default}]:{RESET} ").strip().lower() or default
    return val == "y"


# ── Verify we're in the right directory ───────────────────────────
AGENT_DIR = Path(__file__).resolve().parent.parent
os.chdir(AGENT_DIR)

if not (AGENT_DIR / "agent.js").exists():
    error(f"agent.js not found in {AGENT_DIR}. Run this script from the dev-agent directory.")


# ── 1. Collect credentials ────────────────────────────────────────
banner("1 / 2  Collect credentials")

print(f"{YELLOW}All values are masked and will be encrypted with AES-256-GCM.{RESET}")
print(f"{YELLOW}You will set a master passphrase that is never stored.{RESET}\n")

# Master passphrase
while True:
    master_key = prompt_secret("Set master passphrase (min 12 chars)", min_len=12)
    confirm    = prompt_secret("Confirm master passphrase")
    if master_key == confirm:
        success("Master passphrase set")
        break
    warn("Passphrases do not match. Try again.")

print()
info("Now collecting service credentials...")
print()

jira_url      = prompt_plain("Jira base URL (e.g. https://yourco.atlassian.net)")
jira_email    = prompt_plain("Jira email address")
jira_token    = prompt_secret("Jira API token")
jira_project  = prompt_plain("Jira project key (e.g. PROJ)")
jira_assignee = prompt_plain("Jira assignee identity (account ID or email)")

print()
gh_token      = prompt_secret("GitHub token (repo scope, for private manifest repo)")
manifest_repo = prompt_plain("Manifest repo (owner/repo)")
manifest_path = prompt_plain("Manifest file path in repo", default="manifest.yaml")

print()
setup_slack = prompt_yn("Configure Slack notifications?")
slack_token   = ""
slack_channel = ""
if setup_slack:
    slack_token   = prompt_secret("Slack bot token (xoxb-...)")
    slack_channel = prompt_plain("Slack channel (e.g. #dev-agent)", default="#dev-agent")

print()
sound_on = prompt_yn("Enable sound on task completion?")


# ── 2. Write to SQLite via Node ───────────────────────────────────
banner("2 / 2  Initialising database")

setup_script = r"""
const { getDb, setConfig } = require('./core/db');
const { CredStore }         = require('./core/creds');

const db    = getDb();
const creds = new CredStore(db, process.env._MASTER_KEY);

creds.set('JIRA_URL',       process.env._JIRA_URL,      'Jira base URL');
creds.set('JIRA_EMAIL',     process.env._JIRA_EMAIL,    'Jira account email');
creds.set('JIRA_API_TOKEN', process.env._JIRA_TOKEN,    'Jira API token');
creds.set('GH_TOKEN',       process.env._GH_TOKEN,      'GitHub token (manifest repo)');

if (process.env._SLACK_TOKEN) {
  creds.set('SLACK_BOT_TOKEN', process.env._SLACK_TOKEN, 'Slack bot token');
  setConfig('slack_channel',   process.env._SLACK_CHANNEL || '#dev-agent');
}

setConfig('jira_project_key',       process.env._JIRA_PROJECT);
setConfig('jira_assignee_identity', process.env._JIRA_ASSIGNEE);
setConfig('manifest_repo',          process.env._MANIFEST_REPO);
setConfig('manifest_path',          process.env._MANIFEST_PATH);
setConfig('slack_notify',           process.env._SETUP_SLACK === 'true' ? 'true' : 'false');
setConfig('sound_on_complete',      process.env._SOUND_ON   === 'true' ? 'true' : 'false');

console.log('Credentials and config saved.');
"""

env = {
    **os.environ,
    "_MASTER_KEY":    master_key,
    "_JIRA_URL":      jira_url,
    "_JIRA_EMAIL":    jira_email,
    "_JIRA_TOKEN":    jira_token,
    "_JIRA_PROJECT":  jira_project,
    "_JIRA_ASSIGNEE": jira_assignee,
    "_GH_TOKEN":      gh_token,
    "_MANIFEST_REPO": manifest_repo,
    "_MANIFEST_PATH": manifest_path,
    "_SLACK_TOKEN":   slack_token,
    "_SLACK_CHANNEL": slack_channel,
    "_SETUP_SLACK":   "true" if setup_slack else "false",
    "_SOUND_ON":      "true" if sound_on else "false",
}

result = subprocess.run(
    ["node", "-e", setup_script],
    cwd=str(AGENT_DIR),
    env=env,
    capture_output=False,
)

# Clear secrets from memory
master_key = jira_token = gh_token = slack_token = ""

if result.returncode != 0:
    error("Database initialisation failed. Check Node.js is installed and npm deps are present (run: npm install).")

success("Database initialised")

# ── Done ──────────────────────────────────────────────────────────
print()
print(f"{BOLD}{GREEN}╔══════════════════════════════════════════╗{RESET}")
print(f"{BOLD}{GREEN}║   Agent configured successfully           ║{RESET}")
print(f"{BOLD}{GREEN}╚══════════════════════════════════════════╝{RESET}")
print()
print(f"  {CYAN}Start agent:{RESET}  node agent.js")
print(f"  {CYAN}Sync tools:{RESET}   node agent.js --update")
print(f"  {CYAN}Status:{RESET}       node agent.js --status")
print()
print(f"{YELLOW}Note: Your master passphrase is required each time the agent starts.{RESET}")
print(f"{YELLOW}Store it in a password manager — it cannot be recovered.{RESET}")
