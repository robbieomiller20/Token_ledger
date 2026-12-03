param(
    [Parameter(Mandatory)] [string] $Source,
    [Parameter(Mandatory)] [string] $Mirror
)

$ErrorActionPreference = 'Stop'

function Invoke-Git {
    & git @args
    if ($LASTEXITCODE -ne 0) {
        throw "Git exited with code $LASTEXITCODE while running: $args"
    }
}

$Source = (Resolve-Path -LiteralPath $Source).ProviderPath
$Mirror = [IO.Path]::GetFullPath($Mirror)
$sourcePrefix = $Source.TrimEnd('\', '/') + [IO.Path]::DirectorySeparatorChar
if ($Mirror -eq $Source -or $Mirror.StartsWith($sourcePrefix, [StringComparison]::OrdinalIgnoreCase)) {
    throw 'Choose a separate mirror directory outside the desktop checkout.'
}

$branch = 'refs/heads/main'
$commit = Invoke-Git -C $Source rev-parse --verify $branch
$lfsEnvironment = Invoke-Git -C $Source lfs env
$mediaEntry = $lfsEnvironment | Where-Object { $_.StartsWith('LocalMediaDir=') } | Select-Object -First 1
if (!$mediaEntry) { throw 'Git LFS did not report its local object folder.' }
$media = $mediaEntry.Substring('LocalMediaDir='.Length)

$objects = foreach ($line in (Invoke-Git -C $Source lfs ls-files --long $commit)) {
    if ($line -match '^([0-9a-f]{64}) [*-] ') { $Matches[1] }
}
$objects = @($objects | Sort-Object -Unique)
$missing = 0
foreach ($oid in $objects) {
    $relativePath = "$($oid.Substring(0, 2))/$($oid.Substring(2, 2))/$oid"
    if (!(Test-Path -LiteralPath (Join-Path $media $relativePath) -PathType Leaf)) { $missing++ }
}
if ($missing) { throw "Desktop main is missing $missing local LFS objects. The mirror was not published." }

if (!(Test-Path -LiteralPath $Mirror)) {
    Invoke-Git init --bare --initial-branch=main $Mirror | Out-Host
}
if ((Invoke-Git -C $Mirror rev-parse --is-bare-repository) -ne 'true') {
    throw 'The destination must be a dedicated bare Git repository.'
}
if ((Invoke-Git -C $Mirror symbolic-ref HEAD) -ne $branch) {
    throw 'The bare repository must have main as its default branch.'
}

$published = & git -C $Mirror for-each-ref --format='%(objectname)' $branch
if ($LASTEXITCODE -ne 0) { throw 'Could not read the published main ref.' }
if ($published) {
    Invoke-Git -C $Source merge-base --is-ancestor $published $commit
}

$mirrorMedia = Join-Path $Mirror 'lfs/objects'
foreach ($oid in $objects) {
    $relativePath = "$($oid.Substring(0, 2))/$($oid.Substring(2, 2))/$oid"
    $destination = Join-Path $mirrorMedia $relativePath
    if (Test-Path -LiteralPath $destination -PathType Leaf) { continue }
    [IO.Directory]::CreateDirectory((Split-Path -Parent $destination)) | Out-Null
    try {
        New-Item -ItemType HardLink -Path $destination -Target (Join-Path $media $relativePath) | Out-Null
    } catch {
        if (!(Test-Path -LiteralPath $destination -PathType Leaf)) { throw }
    }
}

if ($commit -ne $published) {
    Invoke-Git -C $Mirror fetch --no-tags --no-write-fetch-head $Source $commit | Out-Host
    if (!$published) { $published = '0' * $commit.Length }
    Invoke-Git -C $Mirror update-ref $branch $commit $published
}

Write-Output "Published $commit with $($objects.Count) LFS objects to $Mirror"
