param(
    [ValidateSet("api", "worker", "demo", "test")]
    [string]$Mode = "api"
)

$ErrorActionPreference = "Stop"
$Backend = Join-Path (Split-Path $PSScriptRoot -Parent) "backend"
$Python = Join-Path $Backend ".venv\Scripts\python.exe"
if (-not (Test-Path -LiteralPath $Python)) {
    throw "Backend environment missing. Run: uv sync --directory backend"
}
Push-Location $Backend
try {
    switch ($Mode) {
        "api" { & $Python -m uvicorn clipforge.api:app --host 127.0.0.1 --port 8000 }
        "worker" { & $Python -m clipforge.worker }
        "demo" { & $Python -m clipforge.demo }
        "test" { & $Python -m pytest -q }
    }
    if ($LASTEXITCODE -ne 0) {
        throw "Backend $Mode exited with code $LASTEXITCODE"
    }
}
finally {
    Pop-Location
}
