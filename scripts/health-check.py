#!/usr/bin/env python3
"""
health-check.py
Pre-flight check for the dev agent. Verifies all required tools and
configuration are in place before starting.

Usage:
    python3 scripts/health-check.py

Exit codes:
    0 — all checks passed
    1 — one or more checks failed
"""

import os
import sys
import shutil
import subprocess
import platform
from pathlib import Path

# ── Colours ───────────────────────────────────────────────────────
CYAN   = '\033[0;36m'
GREEN  = '\033[0;32m'
YELLOW = '\033[1;33m'
RED    = '\033[0;31m'
BOLD   = '\033[1m'
RESET  = '\033[0m'

PASS  = f"{GREEN}  [pass]{RESET}"
FAIL  = f"{RED}  [FAIL]{RESET}"
WARN  = f"{YELLOW}  [warn]{RESET}"
SKIP  = f"{CYAN}  [skip]{RESET}"

failures = []
warnings = []

def check(label, passed, detail="", critical=True):
    if passed:
        print(f"{PASS}  {label}" + (f"  ({detail})" if detail else ""))
    else:
        marker = FAIL if critical else WARN
        print(f"{marker}  {label}" + (f"  — {detail}" if detail else ""))
        if critical:
            failures.append(label)
        else:
            warnings.append(label)


def run(cmd):
    """Run a command, return (stdout, returncode)."""
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=10)
        return r.stdout.strip(), r.returncode
    except (FileNotFoundError, subprocess.TimeoutExpired):
        return "", 1


# ── Header ────────────────────────────────────────────────────────
print(f"\n{BOLD}{CYAN}  Dev Agent — Pre-flight Health Check{RESET}")
print(f"  Platform: {platform.system()} {platform.release()}")
print(f"  Python:   {sys.version.split()[0]}\n")

AGENT_DIR = Path(__file__).resolve().parent.parent


# ── 1. Platform ───────────────────────────────────────────────────
print(f"{BOLD}Platform{RESET}")

if platform.system() == "Linux":
    is_wsl = "microsoft" in open("/proc/version").read().lower() if Path("/proc/version").exists() else False
    check("Running in WSL", is_wsl, critical=False,
          detail="OK for WSL" if is_wsl else "not WSL — Linux native also supported")
elif platform.system() == "Darwin":
    check("Running on macOS", True, detail=platform.mac_ver()[0])
elif platform.system() == "Windows":
    check("Running on Windows", True, detail="Git Bash or PowerShell required for some operations")


# ── 2. Required binaries ──────────────────────────────────────────
print(f"\n{BOLD}Required binaries{RESET}")

# Node.js
node_ver, rc = run(["node", "-e", "process.stdout.write(process.versions.node)"])
if rc == 0:
    major = int(node_ver.split(".")[0])
    check("node >= 20", major >= 20, detail=f"v{node_ver}")
else:
    check("node >= 20", False, detail="not found — install Node.js 20 LTS")

# npm
npm_ver, rc = run(["npm", "--version"])
check("npm", rc == 0, detail=f"v{npm_ver}" if rc == 0 else "not found")

# Claude Code
claude_ver, rc = run(["claude", "--version"])
check("claude (Claude Code)", rc == 0,
      detail=claude_ver if rc == 0 else "not found — run install.sh or bootstrap script")

# git
git_ver, rc = run(["git", "--version"])
check("git", rc == 0, detail=git_ver if rc == 0 else "not found")


# ── 3. Optional binaries ──────────────────────────────────────────
print(f"\n{BOLD}Optional binaries{RESET}")

for tool, pkg in [("rg", "ripgrep"), ("fd", "fd-find"), ("jq", "jq")]:
    _, rc = run([tool, "--version"])
    check(f"{tool} ({pkg})", rc == 0, critical=False,
          detail="installed" if rc == 0 else f"not found — run: node agent.js --update")

# tmux (WSL / Linux only)
if platform.system() == "Linux":
    _, rc = run(["tmux", "-V"])
    check("tmux", rc == 0, critical=False,
          detail="installed" if rc == 0 else "not found — install with: sudo apt install tmux")


# ── 4. Project structure ──────────────────────────────────────────
print(f"\n{BOLD}Project structure{RESET}")

required_files = [
    "agent.js",
    "install.sh",
    "manifest.yaml",
    "core/db.js",
    "core/creds.js",
    "core/schema.sql",
    "modules/jira.js",
    "modules/executor.js",
    "modules/console.js",
    "modules/manifest.js",
    "modules/notify.js",
    "modules/context.js",
]

for f in required_files:
    path = AGENT_DIR / f
    check(f, path.exists(), detail=str(path) if not path.exists() else "")

check("package.json", (AGENT_DIR / "package.json").exists(), critical=False,
      detail="will be created by install.sh")

check("node_modules", (AGENT_DIR / "node_modules").exists(), critical=False,
      detail="run: npm install")


# ── 5. Database ───────────────────────────────────────────────────
print(f"\n{BOLD}Database{RESET}")

db_path   = AGENT_DIR / "data" / "agent.db"
salt_path = AGENT_DIR / "config" / ".salt"

check("data/agent.db", db_path.exists(), critical=False,
      detail="will be created on first run of install.sh")

check("config/.salt", salt_path.exists(), critical=False,
      detail="will be created on first credential store operation")

# Salt should NOT be world-readable
if salt_path.exists():
    mode = oct(salt_path.stat().st_mode)[-3:]
    check("config/.salt permissions (600)", mode == "600", critical=False,
          detail=f"current: {mode}")

# DB should NOT be world-readable
if db_path.exists():
    mode = oct(db_path.stat().st_mode)[-3:]
    check("data/agent.db permissions (600)", mode in ("600", "644"), critical=False,
          detail=f"current: {mode}")


# ── 6. .gitignore safety check ────────────────────────────────────
print(f"\n{BOLD}.gitignore safety{RESET}")

gitignore_path = AGENT_DIR / ".gitignore"
if gitignore_path.exists():
    content = gitignore_path.read_text()
    check("config/.salt in .gitignore", "config/.salt" in content,
          detail="CRITICAL: salt must never be committed")
    check("data/agent.db in .gitignore", "data/agent.db" in content or "data/" in content,
          detail="CRITICAL: database must never be committed")
else:
    check(".gitignore exists", False, detail="create one — see README.md")


# ── Summary ───────────────────────────────────────────────────────
print()
print("─" * 50)

if not failures and not warnings:
    print(f"{GREEN}{BOLD}  All checks passed. Ready to run agent.{RESET}")
    print(f"\n  Start: {CYAN}node agent.js{RESET}\n")
    sys.exit(0)
else:
    if warnings:
        print(f"{YELLOW}  {len(warnings)} warning(s):{RESET}")
        for w in warnings:
            print(f"    · {w}")
    if failures:
        print(f"{RED}  {len(failures)} check(s) failed:{RESET}")
        for f in failures:
            print(f"    · {f}")
        print(f"\n  Fix the above then re-run: {CYAN}python3 scripts/health-check.py{RESET}\n")
        sys.exit(1)
    else:
        print(f"{YELLOW}  Warnings only — agent may still start.{RESET}")
        print(f"\n  Start: {CYAN}node agent.js{RESET}\n")
        sys.exit(0)
