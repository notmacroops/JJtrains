# JJTrains Local - public link launcher
# Keeps the local server on port 3000 alive and opens a Cloudflare quick tunnel (https).
# Run: powershell -ExecutionPolicy Bypass -File start-public.ps1
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$tools = Join-Path (Split-Path -Parent $root) 'tools'
$exe = Join-Path $tools 'cloudflared.exe'
$log = Join-Path $env:TEMP 'jjtrains-tunnel.log'

function Test-Local {
  try {
    $r = Invoke-WebRequest -Uri 'http://localhost:3000/__health' -TimeoutSec 3 -UseBasicParsing
    return $r.StatusCode -eq 200
  } catch { return $false }
}

if (-not (Test-Local)) {
  Write-Host 'Starting JJTrains server on port 3000...'
  Start-Process node -ArgumentList 'server.mjs' -WorkingDirectory $root -WindowStyle Hidden
  $ok = $false
  for ($i = 0; $i -lt 20; $i++) {
    Start-Sleep -Milliseconds 700
    if (Test-Local) { $ok = $true; break }
  }
  if (-not $ok) { throw 'Server did not come up on http://localhost:3000' }
}

New-Item -ItemType Directory -Path $tools -Force | Out-Null
if (-not (Test-Path $exe)) {
  Write-Host 'Downloading cloudflared...'
  $ProgressPreference = 'SilentlyContinue'
  Invoke-WebRequest -Uri 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe' -OutFile $exe -TimeoutSec 120 -UseBasicParsing
}

$running = Get-Process cloudflared -ErrorAction SilentlyContinue
if ($running) {
  Write-Host "cloudflared already running (PID $($running[0].Id)). If the link is dead, close it first: Stop-Process -Name cloudflared"
} else {
  if (Test-Path $log) { Remove-Item $log -Force }
  Start-Process -FilePath $exe -ArgumentList 'tunnel', '--no-autoupdate', '--url', 'http://localhost:3000' -WindowStyle Hidden -RedirectStandardError $log -RedirectStandardOutput ($log + '.out') | Out-Null
}

$url = $null
for ($i = 0; $i -lt 30; $i++) {
  Start-Sleep -Milliseconds 1200
  if (Test-Path $log) {
    $txt = Get-Content $log -Raw -ErrorAction SilentlyContinue
    if ($txt -match 'https://[a-z0-9\-]+\.trycloudflare\.com') { $url = $Matches[0]; break }
  }
}
if ($url) {
  Write-Host ''
  Write-Host "Public site: $url" -ForegroundColor Green
  Write-Host 'Open it on phone or desktop. The link lives while this PC and cloudflared stay on.'
} else {
  Write-Host "Tunnel starting; check $log for the trycloudflare.com URL."
}
