#!/usr/bin/env bash
# bootstrap-macos.sh
# Bootstraps the dev agent on macOS.
#
# Usage:
#   bash scripts/bootstrap-macos.sh
#
# Installs: Xcode Command Line Tools, Homebrew, Node.js 20 LTS, Claude Code

set -euo pipefail

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'
CYAN='\033[0;36m'; BOLD='\033[1m'; RESET='\033[0m'

info()    { echo -e "${CYAN}[info]${RESET}  $*"; }
success() { echo -e "${GREEN}[ok]${RESET}    $*"; }
warn()    { echo -e "${YELLOW}[warn]${RESET}  $*"; }
error()   { echo -e "${RED}[error]${RESET} $*" >&2; exit 1; }
banner()  { echo -e "\n${BOLD}${CYAN}=== $* ===${RESET}\n"; }

# ── 1. Xcode Command Line Tools ────────────────────────────────────
banner "1 / 4  Xcode Command Line Tools"

if xcode-select -p &>/dev/null; then
    success "Xcode CLT already installed: $(xcode-select -p)"
else
    info "Installing Xcode Command Line Tools..."
    xcode-select --install
    # Wait for installation to complete
    until xcode-select -p &>/dev/null; do sleep 5; done
    success "Xcode CLT installed"
fi

# ── 2. Homebrew ────────────────────────────────────────────────────
banner "2 / 4  Homebrew"

if command -v brew &>/dev/null; then
    success "Homebrew already installed: $(brew --version | head -1)"
else
    info "Installing Homebrew..."
    /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"

    # Add Homebrew to PATH for Apple Silicon
    if [[ -f /opt/homebrew/bin/brew ]]; then
        eval "$(/opt/homebrew/bin/brew shellenv)"
        grep -q 'brew shellenv' "$HOME/.zprofile" 2>/dev/null || \
            echo 'eval "$(/opt/homebrew/bin/brew shellenv)"' >> "$HOME/.zprofile"
    fi

    success "Homebrew installed"
fi

brew update --quiet

# ── 3. Node.js 20 LTS ─────────────────────────────────────────────
banner "3 / 4  Node.js"

NODE_REQUIRED=20

if command -v node &>/dev/null; then
    NODE_VER=$(node -e 'process.stdout.write(process.versions.node.split(".")[0])')
    if (( NODE_VER >= NODE_REQUIRED )); then
        success "Node.js $NODE_VER already installed"
    else
        warn "Node.js $NODE_VER found, need >= $NODE_REQUIRED. Installing via Homebrew..."
        brew install node@${NODE_REQUIRED}
        brew link --overwrite node@${NODE_REQUIRED}
        success "Node.js $(node -v) installed"
    fi
else
    info "Installing Node.js $NODE_REQUIRED LTS..."
    brew install node@${NODE_REQUIRED}
    brew link node@${NODE_REQUIRED}
    export PATH="$(brew --prefix)/opt/node@${NODE_REQUIRED}/bin:$PATH"
    success "Node.js $(node -v) installed"
fi

# ── 4. Claude Code ─────────────────────────────────────────────────
banner "4 / 4  Claude Code"

if command -v claude &>/dev/null; then
    success "Claude Code already installed: $(claude --version 2>/dev/null || echo 'unknown')"
else
    info "Installing Claude Code..."
    npm install -g @anthropic-ai/claude-code
    success "Claude Code installed: $(claude --version)"
fi

# ── Done ───────────────────────────────────────────────────────────
echo ""
echo -e "${BOLD}${GREEN}╔══════════════════════════════════════════╗${RESET}"
echo -e "${BOLD}${GREEN}║   macOS bootstrap complete                ║${RESET}"
echo -e "${BOLD}${GREEN}╚══════════════════════════════════════════╝${RESET}"
echo ""
echo -e "  ${CYAN}Next step:${RESET} run the install script to configure credentials"
echo -e "    ${RESET}bash install.sh"
echo ""
echo -e "${YELLOW}Note: Open a new terminal tab so PATH updates take effect.${RESET}"
