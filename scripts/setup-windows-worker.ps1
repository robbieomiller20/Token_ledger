param(
    [string] $Desktop = 'MSI',
    [string] $Device = 'rob-laptop',
    [ValidatePattern('^[A-Za-z]$')] [string] $Drive = 'R',
    [string] $GamePath = (Join-Path $env:USERPROFILE 'Coding_Local\3D Stairs X Tires'),
    [switch] $InstallCodex
)

$ErrorActionPreference = 'Stop'
$readShare = "\\$Desktop\DesktopRepos"
$usageOutput = "\\$Desktop\TokenLedgerLaptop\usage.json"
if (!(Test-Path -LiteralPath $readShare)) {
    throw "Open $readShare in File Explorer and sign in with your desktop's Windows account first."
}

function Install-Tool([string] $Command, [string] $Package) {
    if (Get-Command $Command -ErrorAction SilentlyContinue) { return }
    & winget install --id $Package --exact --accept-package-agreements --accept-source-agreements
    if ($LASTEXITCODE -ne 0) { throw "Could not install $Package." }
    $env:Path += ';' + [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
    if (!(Get-Command $Command -ErrorAction SilentlyContinue)) { throw "Open a new terminal and run this setup again so it can find $Command." }
}

function Run-Git {
    & git @args
    if ($LASTEXITCODE -ne 0) { throw "Git exited with code $LASTEXITCODE while running: $args" }
}

Install-Tool 'node.exe' 'OpenJS.NodeJS.LTS'
Install-Tool 'git.exe' 'Git.Git'
Run-Git lfs version

$collector = Join-Path $env:LOCALAPPDATA 'TokenLedger\collector'
Expand-Archive -LiteralPath (Join-Path $readShare 'token-ledger-collector.zip') -DestinationPath $collector -Force
Push-Location -LiteralPath $collector
try {
    & npm.cmd ci --omit=dev --no-audit --no-fund
    if ($LASTEXITCODE -ne 0) { throw 'Could not install the usage exporter dependencies.' }
} finally {
    Pop-Location
}

$node = (Get-Command node.exe).Source
$exporter = Join-Path $collector 'scripts\export-usage.js'
$collectorArgs = @('--device', $Device, '--timezone', 'America/Indiana/Indianapolis', '--output', $usageOutput)
& $node $exporter @collectorArgs
if ($LASTEXITCODE -ne 0) { throw 'Could not export usage to the desktop.' }

$startup = [Environment]::GetFolderPath('Startup')
$launcher = Join-Path $startup 'TokenLedgerUsage.vbs'
if (!(Test-Path -LiteralPath $launcher)) {
    $collectorCommand = ((@($node, $exporter) + $collectorArgs + @('--watch')) | ForEach-Object { '"' + $_ + '"' }) -join ' '
    $vbsCommand = 'CreateObject("WScript.Shell").Run "' + $collectorCommand.Replace('"', '""') + '", 0, False'
    $vbsCommand | Set-Content -LiteralPath $launcher -Encoding Unicode
    Start-Process -FilePath 'wscript.exe' -ArgumentList ('"' + $launcher + '"') -WindowStyle Hidden
}

if ($InstallCodex -and !(Get-Command codex -ErrorAction SilentlyContinue)) {
    & npm.cmd install --global --no-audit --no-fund '@openai/codex@0.172.0'
    if ($LASTEXITCODE -ne 0) {
        Write-Warning 'Codex CLI installation failed. The game setup will continue.'
    } else {
        Write-Output 'Codex CLI installed. Reopen T3 Code after setup to discover the CLI.'
    }
}

$mapping = Get-SmbMapping -LocalPath ("$($Drive):") -ErrorAction SilentlyContinue
if ($mapping -and $mapping.RemotePath -ne $readShare) { throw "Drive $Drive is mapped to a different share." }
if (!$mapping) {
    New-PSDrive -Name $Drive -PSProvider FileSystem -Root $readShare -Persist -Scope Global | Out-Null
}
$mirror = "file:///$($Drive):/3d-stairs-x-tires.git"
$mirrorDirectory = "$($Drive):/3d-stairs-x-tires.git"
$trustedMirrors = & git config --global --get-all safe.directory
if ($trustedMirrors -notcontains $mirrorDirectory) {
    Run-Git config --global --add safe.directory $mirrorDirectory
}
if (!(Test-Path -LiteralPath $GamePath)) {
    New-Item -ItemType Directory -Path (Split-Path -Parent $GamePath) -Force | Out-Null
    Run-Git clone --no-local --no-checkout --single-branch --branch main $mirror $GamePath
}
if ((Run-Git -C $GamePath config --local --get remote.origin.url) -ne $mirror) {
    throw 'The game folder belongs to a different checkout. Select a fresh directory with -GamePath.'
}
Run-Git -C $GamePath lfs install --local --skip-smudge
Run-Git -C $GamePath config --local lfs.url $mirror
if (!(Test-Path -LiteralPath (Join-Path $GamePath 'GameV2\GameV2.uproject'))) {
    Run-Git -C $GamePath checkout HEAD -- .
}
& (Join-Path $PSScriptRoot 'hydrate-lan-lfs.ps1') `
    -GamePath $GamePath `
    -Mirror "$($Drive):\3d-stairs-x-tires.git" `
    -ReceiptPath (Join-Path "\\$Desktop\TokenLedgerLaptop" 'game-assets.json')
Write-Output "Game checkout is ready in $GamePath. Open GameV2\GameV2.uproject with the project's Unreal Engine version."

$t3 = Join-Path $env:USERPROFILE '.t3\bin\t3.cmd'
if (Test-Path -LiteralPath $t3) {
    & $t3 project add $GamePath --title '3D Stairs X Tires'
    if ($LASTEXITCODE -ne 0) {
        Write-Warning 'T3 did not register the game folder. It can be opened as a project in the T3 Code app.'
    }
}
