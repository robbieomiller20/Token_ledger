param(
    [Parameter(Mandatory)] [string] $GamePath,
    [Parameter(Mandatory)] [string] $Mirror,
    [string] $ReceiptPath
)

$ErrorActionPreference = 'Stop'
$GamePath = (Resolve-Path -LiteralPath $GamePath).ProviderPath
$Mirror = (Resolve-Path -LiteralPath $Mirror).ProviderPath

function Invoke-GameGit {
    & git -C $GamePath @args
    if ($LASTEXITCODE -ne 0) { throw "Git exited with code $LASTEXITCODE while running: $args" }
}

$root = [IO.Path]::GetFullPath((Invoke-GameGit rev-parse --show-toplevel))
if ($root -ne $GamePath) { throw 'Select the root of the existing game checkout.' }
$head = Invoke-GameGit rev-parse HEAD
$mirrorHead = & git -c "safe.directory=$($Mirror.Replace('\', '/'))" "--git-dir=$Mirror" rev-parse --verify refs/heads/main
if ($LASTEXITCODE -ne 0 -or $mirrorHead -ne $head) { throw 'The checkout HEAD must match the desktop mirror main before copying assets.' }

$store = Invoke-GameGit lfs env | Where-Object { $_.StartsWith('LocalMediaDir=') } | Select-Object -First 1
if (!$store) { throw 'Git LFS did not report a local object folder.' }
$cache = $store.Substring('LocalMediaDir='.Length)
$objects = Join-Path $Mirror 'lfs\objects'
if (!(Test-Path -LiteralPath $objects -PathType Container)) { throw 'The desktop mirror has no readable LFS object folder.' }

[IO.Directory]::CreateDirectory($cache) | Out-Null
$lockPath = Join-Path (Split-Path -Parent $cache) 'lan-hydrate.lock'
try {
    $lock = [IO.File]::Open($lockPath, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::Write, [IO.FileShare]::None)
} catch [IO.IOException] {
    throw 'Could not lock the LFS cache. Check whether asset setup is already running.'
}
try {
    Write-Host 'Copying LFS objects from the desktop mirror into the laptop cache.'
    & robocopy.exe $objects $cache /E /Z /MT:16 /COPY:DAT /DCOPY:DAT /R:2 /W:1 /NFL /NDL /NP
    if ($LASTEXITCODE -ge 8) { throw "LAN object copy failed with Robocopy exit code $LASTEXITCODE." }

    & git -C $GamePath lfs checkout
    $checkoutExit = $LASTEXITCODE
} finally {
    $lock.Dispose()
}
$files = @(Invoke-GameGit lfs ls-files --long)
$unresolved = @($files | Where-Object { $_ -match '^[0-9a-f]{64} - ' }).Count
if ($unresolved) { throw "$unresolved LFS pointers remain after checkout. Git LFS exit code: $checkoutExit." }

$sample = $files | Where-Object { $_ -match '^[0-9a-f]{64} \* .+\.uasset$' } | Select-Object -First 1
if (!$sample) { throw 'No materialized Unreal asset was available for verification.' }
$oid = $sample.Substring(0, 64)
$asset = $sample.Substring(67)
$sha256 = (Get-FileHash -LiteralPath (Join-Path $GamePath $asset) -Algorithm SHA256).Hash.ToLowerInvariant()
if ($sha256 -ne $oid) { throw "The local asset did not match its LFS object: $asset" }

$status = @(Invoke-GameGit status --porcelain)
if ($checkoutExit -ne 0) { Write-Warning "Git LFS reported exit code $checkoutExit. All assets materialized and the sampled hash matched." }
$receipt = [ordered]@{
    machine = $env:COMPUTERNAME
    completedAt = [DateTime]::UtcNow.ToString('o')
    commit = $head
    materialized = $files.Count
    unresolved = $unresolved
    sample = $asset
    sha256 = $sha256
    clean = ($status.Count -eq 0)
    checkoutExit = $checkoutExit
}
$json = $receipt | ConvertTo-Json
if ($ReceiptPath) { $json | Set-Content -LiteralPath $ReceiptPath -Encoding UTF8 }
Write-Output $json
