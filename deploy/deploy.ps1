param(
  [Parameter(Mandatory = $true)]
  [ValidatePattern('^[A-Za-z0-9._-]+$')]
  [string]$Version
)

$previousImage = $env:APP_IMAGE
if ([string]::IsNullOrWhiteSpace($previousImage)) {
  $previousContainer = docker compose ps -q app | Select-Object -First 1
  if (-not [string]::IsNullOrWhiteSpace($previousContainer)) {
    $previousImage = docker inspect --format '{{.Config.Image}}' $previousContainer
  }
}
$env:APP_IMAGE = "finsight-app:$Version"

docker compose build app worker
if ($LASTEXITCODE -ne 0) { throw "The new application image could not be built." }

docker compose up -d --no-deps app worker
if ($LASTEXITCODE -ne 0) { throw "The new application containers could not be started." }

$healthy = $false
for ($attempt = 0; $attempt -lt 30; $attempt++) {
  try {
    $response = Invoke-RestMethod -Uri "http://127.0.0.1:8000/api/health" -TimeoutSec 3
    if ($response.status -eq "ok") {
      $healthy = $true
      break
    }
  } catch {
    Start-Sleep -Seconds 2
  }
}

if ($healthy) {
  Write-Output "Deployment $Version passed its health check."
  exit 0
}

if ([string]::IsNullOrWhiteSpace($previousImage)) {
  throw "Deployment $Version failed its health check and no previous APP_IMAGE is configured for rollback."
}

$env:APP_IMAGE = $previousImage
docker compose up -d --no-build --no-deps app worker
if ($LASTEXITCODE -ne 0) { throw "Deployment $Version failed and automatic rollback also failed." }
throw "Deployment $Version failed its health check. Restored $previousImage."
