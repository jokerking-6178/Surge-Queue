# Surge Queue Demo Script
# Brings up GitHub Codespace, keeps it alive, then stops it

param(
    [int]$MaxHours = 6
)

# Fixed values
$cs = "literate-fishstick-7795rrwj9gpv39pg"
$gh = "C:\Program Files\GitHub CLI\gh.exe"

Write-Host "=== Surge Queue Demo Script ===" -ForegroundColor Cyan
Write-Host "Codespace: $cs"
Write-Host "Max runtime: $MaxHours hours"
Write-Host ""

# Check if gh CLI exists
if (-not (Test-Path $gh)) {
    Write-Host "ERROR: GitHub CLI not found at $gh" -ForegroundColor Red
    exit 1
}

# Bash script for codespace setup (single-quoted here-string, no local expansion)
$bashScript = @'
set -e
cd /workspaces/Surge-Queue
[ -f .env ] || (cp .env.example .env && sed -i "s/^JWT_SECRET=.*/JWT_SECRET=$(openssl rand -hex 32)/" .env)
export JWT_SECRET=$(grep '^JWT_SECRET=' .env | cut -d= -f2 | tr -d '\r')
bash scripts/k3d-up.sh
kubectl rollout restart deployment/backend deployment/queue-engine -n surge-system
kubectl rollout status deployment/backend -n surge-system
kubectl rollout status deployment/queue-engine -n surge-system
git pull --ff-only origin main
docker build -t frontend:local ./frontend
k3d image import frontend:local -c surge-queue
kubectl rollout restart deployment/frontend -n surge-system
kubectl rollout status deployment/frontend -n surge-system
'@

# Convert to LF-only and encode as base64
$lfScript = $bashScript -replace "`r`n", "`n"
$b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($lfScript))

# STEP 1: Setup codespace
Write-Host "[1/5] Setting up codespace..." -ForegroundColor Yellow
& $gh codespace ssh -c $cs -- "echo $b64 | base64 -d > /tmp/demo-setup.sh && bash /tmp/demo-setup.sh"
if ($LASTEXITCODE -ne 0) {
    Write-Host "Setup failed with exit code $LASTEXITCODE" -ForegroundColor Red
    if ([Console]::IsInputRedirected -or $Host.Name -eq "ConsoleHost") {
        Write-Host "Non-interactive mode: continuing anyway" -ForegroundColor Yellow
    } else {
        $response = Read-Host "Retry, continue anyway, or stop codespace? (r/c/s)"
        if ($response -eq "r") {
            Write-Host "Retrying setup..."
            & $gh codespace ssh -c $cs -- "echo $b64 | base64 -d > /tmp/demo-setup.sh && bash /tmp/demo-setup.sh"
            if ($LASTEXITCODE -ne 0) {
                Write-Host "Setup failed again with exit code $LASTEXITCODE" -ForegroundColor Red
                $response = Read-Host "Continue anyway or stop codespace? (c/s)"
                if ($response -eq "s") {
                    Write-Host "Stopping codespace and exiting..."
                    & $gh codespace stop -c $cs
                    exit 1
                }
            }
        } elseif ($response -eq "s") {
            Write-Host "Stopping codespace and exiting..."
            & $gh codespace stop -c $cs
            exit 1
        }
    }
}
Write-Host "Setup completed successfully" -ForegroundColor Green

# STEP 2: Verify app is running on codespace
Write-Host "[2/5] Verifying app on codespace..." -ForegroundColor Yellow
& $gh codespace ssh -c $cs -- "curl -s http://localhost:3000 | grep -c 'Surge Queue'"
if ($LASTEXITCODE -ne 0) {
    Write-Host "ERROR: App not responding on codespace localhost:3000" -ForegroundColor Red
    if ([Console]::IsInputRedirected -or $Host.Name -eq "ConsoleHost") {
        Write-Host "Non-interactive mode: continuing anyway" -ForegroundColor Yellow
    } else {
        $response = Read-Host "Continue anyway or stop codespace? (c/s)"
        if ($response -eq "s") {
            Write-Host "Stopping codespace and exiting..."
            & $gh codespace stop -c $cs
            exit 1
        }
    }
}
Write-Host "App verified on codespace" -ForegroundColor Green

# Make port 3000 public
Write-Host "Making port 3000 public..." -ForegroundColor Yellow
& $gh codespace ports visibility 3000:public -c $cs
if ($LASTEXITCODE -ne 0) {
    Write-Host "ERROR: Failed to make port public" -ForegroundColor Red
    if ([Console]::IsInputRedirected -or $Host.Name -eq "ConsoleHost") {
        Write-Host "Non-interactive mode: continuing anyway" -ForegroundColor Yellow
    } else {
        $response = Read-Host "Continue anyway or stop codespace? (c/s)"
        if ($response -eq "s") {
            Write-Host "Stopping codespace and exiting..."
            & $gh codespace stop -c $cs
            exit 1
        }
    }
}
$publicUrl = "https://${cs}-3000.app.github.dev"
Write-Host "Public URL: $publicUrl"

# Verify public URL from laptop (retry up to 6 times)
Write-Host "Verifying public URL..."
$publicVerified = $false
for ($i = 1; $i -le 6; $i++) {
    try {
        $response = Invoke-WebRequest -Uri $publicUrl -UseBasicParsing -TimeoutSec 30
        if ($response.Content -match "Surge Queue") {
            Write-Host "Public URL verified: 'Surge Queue' found in page" -ForegroundColor Green
            $publicVerified = $true
            break
        } else {
            Write-Host "Attempt $i/6: 'Surge Queue' not found (may be GitHub login)" -ForegroundColor Yellow
        }
    } catch {
        Write-Host "Attempt $i/6: Could not verify URL: $_" -ForegroundColor Yellow
    }
    if ($i -lt 6) {
        Write-Host "Retrying in 10 seconds..."
        Start-Sleep 10
    }
}

if (-not $publicVerified) {
    Write-Host "ERROR: Could not verify public URL after 6 attempts" -ForegroundColor Red
    if ([Console]::IsInputRedirected -or $Host.Name -eq "ConsoleHost") {
        Write-Host "Non-interactive mode: continuing anyway" -ForegroundColor Yellow
    } else {
        $response = Read-Host "Continue anyway or stop codespace? (c/s)"
        if ($response -eq "s") {
            Write-Host "Stopping codespace and exiting..."
            & $gh codespace stop -c $cs
            exit 1
        }
    }
}

# STEP 3: Start keep-alive process
Write-Host "[3/5] Starting keep-alive process..." -ForegroundColor Yellow
$keepAliveScript = "while true; do date; sleep 60; done"
$keepAliveJob = Start-Job -ScriptBlock {
    param($gh, $cs, $script)
    while ($true) {
        & $gh codespace ssh -c $cs -- $script
        Write-Host "Keep-alive disconnected, reconnecting in 5 seconds..." -ForegroundColor Yellow
        Start-Sleep 5
    }
} -ArgumentList $gh, $cs, $keepAliveScript

Write-Host "Keep-alive process started (job ID: $($keepAliveJob.Id))"

# Start elapsed time reporter
$startTime = Get-Date
$timerJob = Start-Job -ScriptBlock {
    param($maxHours)
    $start = Get-Date
    $maxSeconds = $maxHours * 3600
    while ($true) {
        Start-Sleep 300
        $elapsed = (Get-Date) - $start
        $hours = [int]$elapsed.TotalHours
        $mins = [int]$elapsed.Minutes
        Write-Host "Elapsed time: $hours hours $mins minutes (max: $maxHours hours)"
        if ($elapsed.TotalSeconds -gt $maxSeconds) {
            Write-Host "Max hours reached, stopping..." -ForegroundColor Yellow
            exit 1
        }
    }
} -ArgumentList $MaxHours

# STEP 4: Wait for user
Write-Host "[4/5] Demo is live. Press Enter to stop the demo (or wait for MaxHours timeout)..." -ForegroundColor Green
Write-Host "Public URL: $publicUrl"
Write-Host ""

if ([Console]::IsInputRedirected -or $Host.Name -eq "ConsoleHost") {
    Write-Host "Non-interactive mode: demo will run until MaxHours timeout or manual stop" -ForegroundColor Yellow
    Write-Host "To stop: press Ctrl+C or run: gh codespace stop -c $cs"
    Write-Host ""
    # Keep the script running - the timer job will handle MaxHours timeout
    while ($true) {
        Start-Sleep 60
        # Check if timer job is still running
        $timerState = Get-Job $timerJob.Id -ErrorAction SilentlyContinue
        if (-not $timerState -or $timerState.State -eq "Failed" -or $timerState.State -eq "Completed") {
            Write-Host "Timer job ended, stopping demo..." -ForegroundColor Yellow
            break
        }
    }
} else {
    Read-Host "Press Enter to stop the demo"
}

# STEP 5: Cleanup
Write-Host "[5/5] Stopping codespace..." -ForegroundColor Yellow

try {
    # Stop keep-alive jobs
    Stop-Job $keepAliveJob -ErrorAction SilentlyContinue
    Remove-Job $keepAliveJob -ErrorAction SilentlyContinue
    Stop-Job $timerJob -ErrorAction SilentlyContinue
    Remove-Job $timerJob -ErrorAction SilentlyContinue

    # Stop codespace
    & $gh codespace stop -c $cs
    if ($LASTEXITCODE -ne 0) {
        Write-Host "WARNING: Failed to stop codespace (exit code $LASTEXITCODE)" -ForegroundColor Yellow
    } else {
        Write-Host "Codespace stop command sent" -ForegroundColor Green
    }

    # Verify shutdown
    Start-Sleep 5
    $status = & $gh codespace list
    Write-Host "Codespace status:"
    Write-Host $status
} finally {
    # Ensure jobs are cleaned up
    Stop-Job $keepAliveJob -ErrorAction SilentlyContinue
    Remove-Job $keepAliveJob -ErrorAction SilentlyContinue
    Stop-Job $timerJob -ErrorAction SilentlyContinue
    Remove-Job $timerJob -ErrorAction SilentlyContinue
}

Write-Host ""
Write-Host "=== Demo Script Complete ===" -ForegroundColor Cyan
