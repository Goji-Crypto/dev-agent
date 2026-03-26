# bootstrap-windows.ps1
# Bootstraps the dev agent on Windows native (no WSL).
# Run in PowerShell as Administrator:
#   Set-ExecutionPolicy Bypass -Scope Process -Force
#   .\scripts\bootstrap-windows.ps1
#
# Installs: Chocolatey, Git, Node.js 20 LTS, Claude Code

#Requires -RunAsAdministrator
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Write-Step  { param($msg) Write-Host "`n=== $msg ===" -ForegroundColor Cyan }
function Write-Ok    { param($msg) Write-Host "[ok]   $msg" -ForegroundColor Green }
function Write-Warn  { param($msg) Write-Host "[warn] $msg" -ForegroundColor Yellow }
function Write-Fail  { param($msg) Write-Host "[fail] $msg" -ForegroundColor Red; exit 1 }

# ── 1. Chocolatey ─────────────────────────────────────────────────
Write-Step "1 / 4  Chocolatey"

if (Get-Command choco -ErrorAction SilentlyContinue) {
    Write-Ok "Chocolatey already installed: $(choco --version)"
} else {
    Write-Host "  Installing Chocolatey..."
    [System.Net.ServicePointManager]::SecurityProtocol = [System.Net.ServicePointManager]::SecurityProtocol -bor 3072
    Invoke-Expression ((New-Object System.Net.WebClient).DownloadString('https://community.chocolatey.org/install.ps1'))
    $env:PATH += ";$env:ALLUSERSPROFILE\chocolatey\bin"
    Write-Ok "Chocolatey installed"
}

# ── 2. Git ────────────────────────────────────────────────────────
Write-Step "2 / 4  Git"

if (Get-Command git -ErrorAction SilentlyContinue) {
    Write-Ok "Git already installed: $(git --version)"
} else {
    choco install git -y --no-progress
    $env:PATH += ";$env:ProgramFiles\Git\bin"
    Write-Ok "Git installed"
}

# ── 3. Node.js 20 LTS ─────────────────────────────────────────────
Write-Step "3 / 4  Node.js"

$needNode = $true
if (Get-Command node -ErrorAction SilentlyContinue) {
    $ver = [int](node -e 'process.stdout.write(process.versions.node.split(".")[0])')
    if ($ver -ge 20) {
        Write-Ok "Node.js $ver already installed"
        $needNode = $false
    } else {
        Write-Warn "Node.js $ver found, need >= 20. Upgrading..."
    }
}

if ($needNode) {
    choco install nodejs-lts -y --no-progress
    $env:PATH += ";$env:ProgramFiles\nodejs"
    Write-Ok "Node.js $(node --version) installed"
}

# ── 4. Claude Code ────────────────────────────────────────────────
Write-Step "4 / 4  Claude Code"

if (Get-Command claude -ErrorAction SilentlyContinue) {
    Write-Ok "Claude Code already installed: $(claude --version 2>$null)"
} else {
    Write-Host "  Installing Claude Code via npm..."
    npm install -g @anthropic-ai/claude-code
    Write-Ok "Claude Code installed: $(claude --version)"
}

# ── Done ──────────────────────────────────────────────────────────
Write-Host ""
Write-Host "╔══════════════════════════════════════════╗" -ForegroundColor Green
Write-Host "║   Windows bootstrap complete              ║" -ForegroundColor Green
Write-Host "╚══════════════════════════════════════════╝" -ForegroundColor Green
Write-Host ""
Write-Host "  Next step: run setup-windows.py to configure credentials" -ForegroundColor Cyan
Write-Host "    python scripts\setup-windows.py" -ForegroundColor White
Write-Host ""
Write-Host "  Note: Restart your terminal so PATH changes take effect." -ForegroundColor Yellow
