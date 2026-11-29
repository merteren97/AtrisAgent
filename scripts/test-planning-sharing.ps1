param(
  [Parameter(Mandatory = $true)] [string] $Hub,
  [Parameter(Mandatory = $true)] [string] $PostgresBin,
  [string] $Browser = 'msedge',
  [string] $Output
)

$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$Hub = (Resolve-Path -LiteralPath $Hub).Path
$PostgresBin = (Resolve-Path -LiteralPath $PostgresBin).Path
$node = (Resolve-Path (Join-Path $repo 'node_modules/node/bin/node.exe')).Path
if (!$Output) { $Output = Join-Path $repo '.codex-api-test-tmp/planning-sync-e2e' }
$Output = [IO.Path]::GetFullPath($Output)
[IO.Directory]::CreateDirectory($Output) | Out-Null
$fixture = Join-Path ([IO.Path]::GetTempPath()) ('atris-planning-e2e-' + [guid]::NewGuid().ToString('N'))
[IO.Directory]::CreateDirectory($fixture) | Out-Null
$data = Join-Path $fixture 'postgres'
$pwPath = Join-Path $fixture 'db-password'
$password = [guid]::NewGuid().ToString('N')
[IO.File]::WriteAllText($pwPath, $password)
$postgresStarted = $false
$children = @()

function Check-Exit($Step) {
  if ($LASTEXITCODE -ne 0) { throw "$Step failed (exit $LASTEXITCODE)." }
}

function Start-ServiceChild($Name, $Path, [string[]] $Arguments) {
  $log = Join-Path $fixture "$Name.log"
  $stderr = Join-Path $fixture "$Name-error.log"
  $child = Start-Process -FilePath $node -ArgumentList $Arguments -WorkingDirectory $Path -PassThru -WindowStyle Hidden -RedirectStandardOutput $log -RedirectStandardError $stderr
  $script:children += $child
  return $child
}

function Wait-Http($Uri, $Child) {
  for ($attempt = 0; $attempt -lt 75; $attempt++) {
    if ($Child.HasExited) { throw "Test process $($Child.Id) exited before $Uri was ready." }
    try {
      $result = Invoke-WebRequest -Uri $Uri -TimeoutSec 2 -SkipHttpErrorCheck
      if ($result.StatusCode -lt 500) { return }
    } catch { }
    Start-Sleep -Seconds 1
  }
  throw "$Uri was not ready."
}

try {
  & (Join-Path $PostgresBin 'initdb.exe') -D $data -U planning -A scram-sha-256 --pwfile=$pwPath --no-locale --encoding=UTF8 --no-sync
  Check-Exit 'Temporary PostgreSQL initialization'
  Remove-Item -LiteralPath $pwPath
  & (Join-Path $PostgresBin 'pg_ctl.exe') -D $data -l (Join-Path $fixture 'postgres.log') -o '-h 127.0.0.1 -p 39120 -c fsync=off' -w start
  Check-Exit 'Temporary PostgreSQL startup'
  $postgresStarted = $true
  $env:PGPASSWORD = $password
  & (Join-Path $PostgresBin 'createdb.exe') -h 127.0.0.1 -p 39120 -U planning planning_e2e
  Check-Exit 'Disposable database creation'
  $env:DATABASE_URL = 'postgresql://planning:' + $password + '@127.0.0.1:39120/planning_e2e'
  $env:JWT_SECRET = [guid]::NewGuid().ToString('N') + [guid]::NewGuid().ToString('N')
  $env:NEXT_TELEMETRY_DISABLED = '1'
  $env:PLANNING_E2E_PASSWORD = [guid]::NewGuid().ToString('N') + 'Aa9!'
  $baseline = Join-Path $fixture 'baseline.prisma'
  Push-Location $Hub
  try {
    git show main:prisma/schema.prisma | Set-Content -LiteralPath $baseline -Encoding utf8
    Check-Exit 'AtrisHub main schema read'
    & $node node_modules/prisma/build/index.js db push --schema $baseline --skip-generate
    Check-Exit 'Baseline schema setup'
    foreach ($migration in @('20261129000000_agent_planning_sharing', '20261129000100_agent_planning_board_media')) {
      & (Join-Path $PostgresBin 'psql.exe') -h 127.0.0.1 -p 39120 -U planning -d planning_e2e -v ON_ERROR_STOP=1 -f "prisma/migrations/$migration/migration.sql"
      Check-Exit $migration
    }
    & $node node_modules/prisma/build/index.js generate
    Check-Exit 'Prisma Client generation'
    $seed = @'
import { PrismaClient } from "@prisma/client";
import bcrypt from "bcryptjs";
const db = new PrismaClient();
try {
  const passwordHash = await bcrypt.hash(process.env.PLANNING_E2E_PASSWORD, 10);
  await db.user.createMany({ data: ["owner", "guest"].map(role => ({
    email: "planning-" + role + "@example.test", username: "planning-" + role, isVerified: true, passwordHash,
  })) });
} finally { await db.$disconnect(); }
'@
    $seed | & $node --input-type=module
    Check-Exit 'Disposable browser account setup'
    $hubChild = Start-ServiceChild 'hub' $Hub @('node_modules/next/dist/bin/next', 'dev', '--hostname', '127.0.0.1', '--port', '39119')
    Wait-Http 'http://127.0.0.1:39119/api/agent/planning' $hubChild
    & $node scripts/test-agent-planning-postgres.mjs
    Check-Exit 'AtrisHub Planning PostgreSQL contract'
  } finally { Pop-Location }
  $env:PORT = '39121'
  $env:ATRIS_AGENT_DATA_DIR = Join-Path $fixture 'gateway-data'
  $env:ATRIS_AUTH_API_URL = 'http://127.0.0.1:39119'
  foreach ($variable in @('ATRIS_RUNTIME_TOKEN', 'ATRIS_RUNTIME_MODE', 'ATRIS_PARENT_PID')) {
    Remove-Item -LiteralPath "Env:$variable" -ErrorAction SilentlyContinue
  }
  $gateway = Start-ServiceChild 'gateway' $repo @('node_modules/tsx/dist/cli.mjs', 'services/api-gateway/src/entry.ts')
  Wait-Http 'http://127.0.0.1:39121/health' $gateway
  $env:VITE_ATRIS_API_URL = 'http://127.0.0.1:39121'
  $desktop = Join-Path $repo 'apps/desktop'
  $front = Start-ServiceChild 'desktop' $desktop @('../../node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', '5173', '--strictPort')
  Wait-Http 'http://127.0.0.1:5173' $front
  $env:PLANNING_E2E_FIXTURE = $fixture
  $env:PLANNING_E2E_OUTPUT = $Output
  $env:PLANNING_E2E_BROWSER = $Browser
  & $node (Join-Path $desktop 'e2e/planning-sharing.mjs')
  Check-Exit 'Playwright Planning sharing'
} catch {
  foreach ($component in @('hub', 'gateway', 'desktop')) {
    $log = Join-Path $fixture "$component-error.log"
    if (Test-Path -LiteralPath $log) { Get-Content -LiteralPath $log -Tail 15 }
  }
  Write-Host "Test logs: $fixture"
  throw
} finally {
  foreach ($process in $children) {
    if (!$process.HasExited) { & taskkill.exe /PID $process.Id /T /F | Out-Null }
  }
  if ($postgresStarted) { & (Join-Path $PostgresBin 'pg_ctl.exe') -D $data -m fast -w stop }
  if (Test-Path -LiteralPath $pwPath) { Remove-Item -LiteralPath $pwPath }
}
