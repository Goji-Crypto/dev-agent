#!/usr/bin/env python3
"""
bootstrap.py
Cross-platform bootstrap for the dev agent.
Covers: Linux/WSL, macOS, and Windows (Git Bash or PowerShell).

Usage:
    python3 scripts/bootstrap.py          # auto-detect platform
    python3 scripts/bootstrap.py --dry-run

What it does:
    1. Detects platform (Linux/WSL, macOS, Windows)
    2. Installs system package manager if missing (Homebrew / Chocolatey)
    3. Installs system dependencies (git, curl, tmux, jq, build tools)
    4. Installs Node.js 20 LTS
    5. Installs Claude Code via npm
    6. Installs project npm dependencies (npm install)
    7. Prints next steps

Exit codes:
    0 — success
    1 — fatal error
"""

import os
import sys
import subprocess
import platform
import shutil
import argparse
from pathlib import Path

# ── Constants ─────────────────────────────────────────────────────
NODE_REQUIRED = 20
AGENT_DIR     = Path(__file__).resolve().parent.parent

# ── Colours ───────────────────────────────────────────────────────
CYAN   = '\033[0;36m'
GREEN  = '\033[0;32m'
YELLOW = '\033[1;33m'
RED    = '\033[0;31m'
BOLD   = '\033[1m'
RESET  = '\033[0m'

# Windows cmd.exe doesn't support ANSI — disable if not a real terminal
if platform.system() == "Windows" and not os.environ.get("WT_SESSION") and not os.environ.get("TERM"):
    CYAN = GREEN = YELLOW = RED = BOLD = RESET = ""

def info(msg):    print(f"{CYAN}[info]{RESET}  {msg}")
def success(msg): print(f"{GREEN}[ok]{RESET}    {msg}")
def warn(msg):    print(f"{YELLOW}[warn]{RESET}  {msg}")
def banner(msg):  print(f"\n{BOLD}{CYAN}=== {msg} ==={RESET}\n")
def fatal(msg):   print(f"\n{RED}[fatal]{RESET} {msg}\n", file=sys.stderr); sys.exit(1)


# ── Helpers ───────────────────────────────────────────────────────

def run(cmd, *, check=False, capture=False, env=None, cwd=None):
    """Run a command. Returns CompletedProcess."""
    kwargs = dict(
        env=env or os.environ,
        cwd=cwd or str(AGENT_DIR),
    )
    if capture:
        kwargs["capture_output"] = True
        kwargs["text"] = True
    else:
        kwargs["stdout"] = None
        kwargs["stderr"] = None
    try:
        return subprocess.run(cmd, **kwargs, check=check)
    except FileNotFoundError:
        result = subprocess.CompletedProcess(cmd, returncode=127)
        result.stdout = ""
        result.stderr = f"command not found: {cmd[0]}"
        return result


def which(cmd):
    return shutil.which(cmd) is not None


def node_major_version():
    """Return installed Node.js major version, or 0 if not found."""
    r = run(["node", "-e", "process.stdout.write(process.versions.node.split('.')[0])"],
            capture=True)
    try:
        return int(r.stdout.strip())
    except (ValueError, AttributeError):
        return 0


def is_wsl():
    try:
        return "microsoft" in Path("/proc/version").read_text().lower()
    except (OSError, FileNotFoundError):
        return False


# ── Platform detection ────────────────────────────────────────────

def detect_platform():
    """Returns one of: 'wsl', 'linux', 'macos', 'windows'."""
    s = platform.system()
    if s == "Darwin":
        return "macos"
    if s == "Windows":
        return "windows"
    if s == "Linux":
        return "wsl" if is_wsl() else "linux"
    fatal(f"Unsupported platform: {s}")


# ── Linux / WSL ───────────────────────────────────────────────────

def _apt_install(*pkgs):
    missing = [p for p in pkgs if not which(p.split("-")[0])]
    if missing:
        info(f"apt-get install: {' '.join(missing)}")
        run(["sudo", "apt-get", "install", "-y", "-qq", *missing], check=True)


def bootstrap_linux(dry_run=False):
    banner("System dependencies  (apt)")

    info("Updating apt package lists...")
    if not dry_run:
        run(["sudo", "apt-get", "update", "-qq"], check=True)

    deps = ["curl", "git", "tmux", "jq", "build-essential"]
    info(f"Ensuring: {', '.join(deps)}")
    if not dry_run:
        _apt_install(*deps)
    success("System dependencies ready")

    banner(f"Node.js >= {NODE_REQUIRED}")
    ver = node_major_version()
    if ver >= NODE_REQUIRED:
        success(f"Node.js {ver} already satisfies requirement")
    else:
        if ver:
            warn(f"Node.js {ver} found — upgrading via NodeSource")
        else:
            info("Node.js not found — installing via NodeSource")
        if not dry_run:
            r = run(["curl", "-fsSL",
                     f"https://deb.nodesource.com/setup_{NODE_REQUIRED}.x"],
                    capture=True, check=True)
            # pipe the setup script to bash
            subprocess.run(["sudo", "-E", "bash", "-"],
                           input=r.stdout, text=True, check=True)
            run(["sudo", "apt-get", "install", "-y", "-qq", "nodejs"], check=True)
        success(f"Node.js {NODE_REQUIRED} installed")

    # npm global dir without sudo
    npm_global = Path.home() / ".npm-global"
    if not dry_run:
        npm_global.mkdir(exist_ok=True)
        run(["npm", "config", "set", "prefix", str(npm_global)], check=True)
        bashrc = Path.home() / ".bashrc"
        marker = 'NPM_GLOBAL'
        if marker not in (bashrc.read_text() if bashrc.exists() else ""):
            with bashrc.open("a") as f:
                f.write('\nexport PATH="$HOME/.npm-global/bin:$PATH"\n')
        os.environ["PATH"] = f"{npm_global / 'bin'}:{os.environ['PATH']}"
    success(f"npm global dir: {npm_global}")


# ── macOS ─────────────────────────────────────────────────────────

def _brew_install(*formulae):
    for f in formulae:
        if not which(f):
            info(f"brew install {f}")
            run(["brew", "install", f], check=True)


def bootstrap_macos(dry_run=False):
    banner("Homebrew")

    if which("brew"):
        success(f"Homebrew already installed")
    else:
        info("Installing Homebrew...")
        if not dry_run:
            install_sh = run(
                ["curl", "-fsSL",
                 "https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh"],
                capture=True, check=True
            ).stdout
            subprocess.run(["bash", "-"], input=install_sh, text=True, check=True)

            # Apple Silicon path
            brew_bin = Path("/opt/homebrew/bin/brew")
            if brew_bin.exists():
                r = run([str(brew_bin), "shellenv"], capture=True)
                for line in r.stdout.splitlines():
                    if line.startswith("export "):
                        key, _, val = line[7:].partition("=")
                        os.environ[key] = val.strip('"')

        success("Homebrew installed")

    if not dry_run:
        run(["brew", "update", "--quiet"])

    banner("System dependencies  (brew)")
    deps = ["git", "curl", "jq"]
    info(f"Ensuring: {', '.join(deps)}")
    if not dry_run:
        _brew_install(*deps)
    success("System dependencies ready")

    banner(f"Node.js >= {NODE_REQUIRED}")
    ver = node_major_version()
    if ver >= NODE_REQUIRED:
        success(f"Node.js {ver} already satisfies requirement")
    else:
        formula = f"node@{NODE_REQUIRED}"
        info(f"Installing {formula} via Homebrew...")
        if not dry_run:
            run(["brew", "install", formula], check=True)
            run(["brew", "link", "--overwrite", formula], check=True)
            prefix = run(["brew", "--prefix"], capture=True).stdout.strip()
            node_bin = Path(prefix) / f"opt/{formula}/bin"
            os.environ["PATH"] = f"{node_bin}:{os.environ['PATH']}"
        success(f"Node.js {NODE_REQUIRED} installed")


# ── Windows ───────────────────────────────────────────────────────

def _choco_install(*pkgs):
    for p in pkgs:
        info(f"choco install {p}")
        run(["choco", "install", p, "-y", "--no-progress"], check=True)


def bootstrap_windows(dry_run=False):
    banner("Chocolatey")

    if which("choco"):
        success("Chocolatey already installed")
    else:
        info("Installing Chocolatey (requires Administrator)...")
        if not dry_run:
            ps_cmd = (
                "Set-ExecutionPolicy Bypass -Scope Process -Force; "
                "[System.Net.ServicePointManager]::SecurityProtocol = "
                "[System.Net.ServicePointManager]::SecurityProtocol -bor 3072; "
                "iex ((New-Object System.Net.WebClient)"
                ".DownloadString('https://community.chocolatey.org/install.ps1'))"
            )
            run(["powershell", "-NoProfile", "-Command", ps_cmd], check=True)
            choco_bin = Path(os.environ.get("ALLUSERSPROFILE", "C:\\ProgramData")) / "chocolatey\\bin"
            os.environ["PATH"] = f"{choco_bin};{os.environ['PATH']}"
        success("Chocolatey installed")

    banner("System dependencies  (choco)")
    deps = ["git", "jq"]
    info(f"Ensuring: {', '.join(deps)}")
    if not dry_run:
        for pkg in deps:
            if not which(pkg):
                _choco_install(pkg)
    success("System dependencies ready")

    banner(f"Node.js >= {NODE_REQUIRED}")
    ver = node_major_version()
    if ver >= NODE_REQUIRED:
        success(f"Node.js {ver} already satisfies requirement")
    else:
        info(f"Installing nodejs-lts via Chocolatey...")
        if not dry_run:
            _choco_install("nodejs-lts")
            node_bin = Path(os.environ.get("ProgramFiles", "C:\\Program Files")) / "nodejs"
            os.environ["PATH"] = f"{node_bin};{os.environ['PATH']}"
        success(f"Node.js {NODE_REQUIRED} installed")


# ── Claude Code (all platforms) ───────────────────────────────────

def install_claude_code(dry_run=False):
    banner("Claude Code")

    if which("claude"):
        r = run(["claude", "--version"], capture=True)
        success(f"Claude Code already installed: {r.stdout.strip()}")
        return

    info("Installing Claude Code via npm...")
    if not dry_run:
        run(["npm", "install", "-g", "@anthropic-ai/claude-code"], check=True)
    success("Claude Code installed")


# ── npm project dependencies ──────────────────────────────────────

def install_npm_deps(dry_run=False):
    banner("Project npm dependencies")

    pkg_json = AGENT_DIR / "package.json"
    if not pkg_json.exists():
        info("package.json not found — will be created by install.sh")
        warn("Skipping npm install. Run install.sh to complete setup.")
        return

    info("Running npm install...")
    if not dry_run:
        run(["npm", "install", "--loglevel=error"], check=True, cwd=str(AGENT_DIR))
    success("npm dependencies installed")


# ── Entry point ───────────────────────────────────────────────────

def main():
    parser = argparse.ArgumentParser(description="Dev agent cross-platform bootstrap")
    parser.add_argument("--dry-run", action="store_true",
                        help="Print what would be done without executing")
    args = parser.parse_args()

    plat = detect_platform()

    print(f"\n{BOLD}{CYAN}  Dev Agent Bootstrap{RESET}")
    print(f"  Platform : {plat}")
    print(f"  Python   : {sys.version.split()[0]}")
    print(f"  Agent dir: {AGENT_DIR}")
    if args.dry_run:
        print(f"  {YELLOW}DRY RUN — no changes will be made{RESET}")

    # Platform-specific system setup + Node.js
    if plat in ("linux", "wsl"):
        bootstrap_linux(dry_run=args.dry_run)
    elif plat == "macos":
        bootstrap_macos(dry_run=args.dry_run)
    elif plat == "windows":
        bootstrap_windows(dry_run=args.dry_run)

    # Claude Code and project deps are platform-agnostic
    install_claude_code(dry_run=args.dry_run)
    install_npm_deps(dry_run=args.dry_run)

    # ── Done ──────────────────────────────────────────────────────
    print()
    print(f"{BOLD}{GREEN}╔══════════════════════════════════════════╗{RESET}")
    print(f"{BOLD}{GREEN}║   Bootstrap complete                      ║{RESET}")
    print(f"{BOLD}{GREEN}╚══════════════════════════════════════════╝{RESET}")
    print()
    print(f"  {CYAN}Next step:{RESET} configure credentials")

    if plat == "windows":
        print(f"    python scripts\\setup-windows.py")
    else:
        print(f"    bash install.sh")

    print()
    print(f"  {CYAN}Then start the agent:{RESET}")
    print(f"    node agent.js")
    print()

    if args.dry_run:
        print(f"  {YELLOW}Dry run complete — no changes were made.{RESET}\n")


if __name__ == "__main__":
    main()
