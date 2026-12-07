# Deploy the runtime scripts to C:\Homesavers\scripts.
#
# WHY THIS EXISTS
# ---------------
# The scheduled tasks used to execute scripts straight out of the git working
# tree (C:\Scraping\homesavers-scanner\scripts). That makes the nightly jobs
# depend on whichever branch happens to be checked out: the `test` branch was
# missing the B&M / CN sync scripts entirely, and run_sync.bat differed between
# branches, so an ordinary `git checkout test` would silently break the syncs.
#
# The tasks now run from C:\Homesavers\scripts, which is a stable deployed copy
# that no branch switch can touch. Run this after pulling changes that affect
# any of the files below.
#
#   powershell -ExecutionPolicy Bypass -File scripts\deploy-scripts.ps1
#
# Idempotent: copies only what changed and prints what it did.

$ErrorActionPreference = 'Stop'

$src = Split-Path -Parent $MyInvocation.MyCommand.Path
$dst = 'C:\Homesavers\scripts'

if (-not (Test-Path $dst)) { New-Item -ItemType Directory -Path $dst -Force | Out-Null }

# Everything a scheduled task needs at runtime. The B&M and CN-code .ps1 scripts
# used to be edited in place in $dst and left out of this list; the PC rebuild of
# 2026-11 lost that copy, so the repo is now their only source and they deploy
# like everything else (run_sync.bat calls them from $dst by absolute path).
$files = @(
  'run_sync.bat',            # wrapper the Item Master / Prices / B&M tasks call
  'sync-prices.py',
  'sync-alt-barcodes.py',
  'sync-promotions.py',      # 06:30 daily PromotionMaster -> promotions (uses sync-prices.py's helpers)
  'sync-bm-daily.py',        # run_sync.bat "bm-daily" (SFTP CSV, 07:00-12:00)
  'backup-app.py',           # nightly 03:00 app backup to B: (Homesavers App Backup)
  'sync-bm-daily.ps1',       # run_sync.bat "bm-daily-excel" (old Excel route, manual fallback)
  'sync-cn-codes.ps1',       # run_sync.bat "cn-codes"
  'local_upload_server.py',  # run_sync.bat "server" job
  'manifest-generator.py',
  'run-manifest.vbs',
  'aging-report.py',
  'bm-orders.py',                      # B: New Order -> SFTP (Mon/Thu) and SFTP Rejected Orders -> B: (weekdays)
  'dept_check_cycle.py',               # 3-week FMCG / non-FMCG / off cycle, used by both below
  'dept-check-weekly.py',              # Monday 09:00 "who missed Department Check" email
  'dept-check-area-managers.py'        # Thursday 08:00 + Monday 08:00 per-area-manager email
)

# Git-ignored, so it only exists locally — copy it if present, never fail on it.
$optional = @('aging-report.config.json', 'dept-check-weekly.config.json',
              'dept-check-area-managers.config.json')

$copied = 0; $skipped = 0; $missing = @()

foreach ($f in ($files + $optional)) {
  $s = Join-Path $src $f
  $d = Join-Path $dst $f
  if (-not (Test-Path $s)) {
    if ($optional -contains $f) { Write-Host "  (optional, absent) $f" -ForegroundColor DarkGray }
    else { $missing += $f }
    continue
  }
  $same = (Test-Path $d) -and
          ((Get-FileHash $s -Algorithm SHA256).Hash -eq (Get-FileHash $d -Algorithm SHA256).Hash)
  if ($same) { Write-Host "  unchanged  $f" -ForegroundColor DarkGray; $skipped++ }
  else       { Copy-Item $s $d -Force; Write-Host "  DEPLOYED   $f" -ForegroundColor Green; $copied++ }
}

Write-Host ""
Write-Host ("Deployed {0}, unchanged {1}, target {2}" -f $copied, $skipped, $dst)
if ($missing.Count) {
  Write-Host ("MISSING from the repo (wrong branch checked out?): {0}" -f ($missing -join ', ')) -ForegroundColor Red
  exit 1
}
