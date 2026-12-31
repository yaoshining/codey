# Install a reviewed Codey commit on native Windows, without touching Pi.
param(
    [Parameter(Mandatory = $true, Position = 0)]
    [ValidatePattern('^[0-9a-f]{40}$')]
    [string] $Revision,
    [switch] $NoPathUpdate,
    [string] $ReleaseDirectory,
    [string] $ReleaseVersion,
    [string] $ExpectedCheckout
)

$ErrorActionPreference = 'Stop'

function Invoke-Checked([string] $Program, [string[]] $Arguments) {
    & $Program @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Program exited with status $LASTEXITCODE." }
}

if ($env:OS -ne 'Windows_NT' -or
    [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString() -ne 'X64') {
    throw 'This Codey installer requires native Windows x64.'
}
$requiredTools = if ($ReleaseDirectory) { @('node.exe') } else { @('git.exe', 'node.exe', 'npm.cmd', 'tar.exe') }
foreach ($tool in $requiredTools) {
    if (-not (Get-Command $tool -CommandType Application -ErrorAction SilentlyContinue)) { throw "$tool is required." }
}
$nodeArch = & node.exe -p process.arch
if ($LASTEXITCODE -ne 0 -or $nodeArch -ne 'x64') { throw 'Node.js x64 is required.' }
$nodeVersion = & node.exe --version
if ($LASTEXITCODE -ne 0 -or $nodeVersion -notmatch '^v([0-9]+\.[0-9]+\.[0-9]+)' -or
    [Version]$Matches[1] -lt [Version]'22.19.0') { throw 'Node.js 22.19 or newer is required.' }

$root = $env:CODEY_INSTALL_DIR
if (-not $root) { $root = Join-Path $env:LOCALAPPDATA 'Codey' }
$bin = $env:CODEY_BIN_DIR
if (-not $bin) { $bin = Join-Path $root 'bin' }
foreach ($dir in @($root, $bin)) {
    if ($dir -notmatch '^[A-Za-z]:[\\/]') { throw 'Installation directories must be absolute local drive paths.' }
    New-Item -ItemType Directory -Path $dir -Force | Out-Null
}
$root = (Get-Item -LiteralPath $root).FullName
$bin = (Get-Item -LiteralPath $bin).FullName
# Keep an existing source checkout at the same revision intact.
$checkout = if ($ReleaseDirectory) { Join-Path $root ('release-' + $Revision) } else { Join-Path $root $Revision }
if ($ReleaseDirectory -and -not $ReleaseVersion) { throw 'Release version required.' }
$stage = Join-Path $root ('.install-' + [guid]::NewGuid().ToString('N'))
$utf8 = New-Object System.Text.UTF8Encoding($false)

function Get-Launcher([string] $AliasFlag) {
    return (@('@echo off', 'rem Codey Windows installer managed entry', 'setlocal DisableDelayedExpansion',
        ('node "%~dp0codey-bootstrap.mjs"{0} %*' -f $AliasFlag), 'exit /b %errorlevel%', '') -join "`r`n")
}

function Write-Atomic([string] $Path, [string] $Content) {
    $pending = Join-Path $bin ('.codey-entry-' + [guid]::NewGuid().ToString('N'))
    $backup = $pending + '.backup'
    try {
        [IO.File]::WriteAllText($pending, $Content, $utf8)
        if ([IO.File]::Exists($Path)) { [IO.File]::Replace($pending, $Path, $backup) }
        else { [IO.File]::Move($pending, $Path) }
    } finally {
        foreach ($file in @($pending, $backup)) { if ([IO.File]::Exists($file)) { [IO.File]::Delete($file) } }
    }
}

$entries = @(
    @{ Name = 'codey.cmd'; Flag = '' },
    @{ Name = 'codey-t3.cmd'; Flag = ' --codey-t3-entry' }
)
$lockPath = Join-Path $root '.codey-install.lock'
try { $lock = [IO.File]::Open($lockPath, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None) }
catch { throw "Cannot acquire $lockPath. Another Codey installation may be running. $($_.Exception.Message)" }
try {
    $checkoutItem = Get-Item -LiteralPath $checkout -Force -ErrorAction SilentlyContinue
    if ($checkoutItem -and (-not $checkoutItem.PSIsContainer -or ($checkoutItem.Attributes -band [IO.FileAttributes]::ReparsePoint))) {
        throw "Refusing to use an unrelated checkout at $checkout."
    }
    foreach ($name in @('codey.cmd', 'codey-t3.cmd', 'codey-bootstrap.mjs', '.codey-current.json')) {
        $path = Join-Path $bin $name
        $item = Get-Item -LiteralPath $path -ErrorAction SilentlyContinue
        if ($item -and ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint))) {
            throw "Refusing to replace $path."
        }
        if ($ExpectedCheckout -and -not $item) { throw "Missing managed launcher file: $path." }
    }
    foreach ($entry in $entries) {
        $path = Join-Path $bin $entry.Name
        if ([IO.File]::Exists($path) -and [IO.File]::ReadAllText($path) -cne (Get-Launcher $entry.Flag)) {
            throw "Refusing to replace an unrelated command at $path."
        }
    }
    $bootstrap = Join-Path $bin 'codey-bootstrap.mjs'
    if ([IO.File]::Exists($bootstrap) -and
        -not [IO.File]::ReadAllText($bootstrap).StartsWith('// Codey Windows installer managed bootstrap.')) {
        throw "Refusing to replace an unrelated file at $bootstrap."
    }
    $pointer = Join-Path $bin '.codey-current.json'
    if ([IO.File]::Exists($pointer)) {
        $previous = [IO.File]::ReadAllText($pointer) | ConvertFrom-Json
        $rootPattern = '^' + [Regex]::Escape($root.TrimEnd([IO.Path]::DirectorySeparatorChar)) +
            '[\\/](release-)?[0-9a-f]{40}$'
        if ($previous.format -ne 'codey-install-v1' -or $previous.checkout -notmatch $rootPattern) {
            throw "Refusing to replace an unrelated installation pointer at $pointer."
        }
        if ($ExpectedCheckout -and (-not $ReleaseDirectory -or $previous.checkout -ne $ExpectedCheckout)) {
            throw 'The active Codey checkout changed. Run codey update again from the active release.'
        }
    }
    if (-not (Test-Path -LiteralPath $checkout)) {
        New-Item -ItemType Directory -Path $stage | Out-Null
        if ($ReleaseDirectory) {
            Get-ChildItem -LiteralPath $ReleaseDirectory -Force | Copy-Item -Destination $stage -Recurse -Force
            Invoke-Checked node.exe @((Join-Path $stage 'codey/release-bundle.mjs'), 'verify', $stage, $ReleaseVersion, $Revision)
            Invoke-Checked node.exe @((Join-Path $stage 'codey/smoke.mjs'), $ReleaseVersion)
        } else {
            Invoke-Checked git.exe @('init', '-q', $stage)
            Invoke-Checked git.exe @('-C', $stage, 'fetch', '--quiet', '--depth', '1', 'https://github.com/yaoshining/codey.git', $Revision)
            Invoke-Checked git.exe @('-C', $stage, '-c', 'core.longpaths=true', 'checkout', '--quiet', '--detach', 'FETCH_HEAD')
            $actual = & git.exe -C $stage rev-parse HEAD
            if ($LASTEXITCODE -ne 0 -or $actual -cne $Revision) { throw 'Fetched commit does not match the requested revision.' }
            Push-Location -LiteralPath $stage
            try {
                Invoke-Checked npm.cmd @('ci', '--ignore-scripts', '--no-audit', '--no-fund')
                Invoke-Checked node.exe @('codey/hydrate-model-data.mjs')
                Invoke-Checked node.exe @('codey/smoke.mjs')
            } finally { Pop-Location }
        }
        # Windows junctions bind absolute paths: restore them after relocation.
        if ($ReleaseDirectory) {
            $release = Get-Content -Raw -LiteralPath (Join-Path $stage '.codey-release.json') | ConvertFrom-Json
            foreach ($link in $release.windowsLinks) {
                $junction = Join-Path $stage $link.path
                [IO.Directory]::Delete($junction)
            }
        }
        [IO.Directory]::Move($stage, $checkout)
        if ($ReleaseDirectory) {
            try {
                Invoke-Checked node.exe @((Join-Path $checkout 'codey/release-bundle.mjs'), 'verify', $checkout, $ReleaseVersion, $Revision)
                Invoke-Checked node.exe @((Join-Path $checkout 'codey/smoke.mjs'), $ReleaseVersion)
            } catch {
                # Remove only this newly created, unselected checkout. Unlink junctions first.
                foreach ($link in $release.windowsLinks) {
                    $junction = Join-Path $checkout $link.path
                    $item = Get-Item -LiteralPath $junction -Force -ErrorAction SilentlyContinue
                    if ($item -and ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
                        [IO.Directory]::Delete($junction)
                    }
                }
                Remove-Item -LiteralPath $checkout -Recurse -Force
                throw
            }
        }
    } else {
        $sourceMarker = Join-Path $checkout '.codey-source-revision'
        if ($ReleaseDirectory) {
            Invoke-Checked node.exe @((Join-Path $ReleaseDirectory 'codey/release-bundle.mjs'), 'verify', $checkout, $ReleaseVersion, $Revision)
        } elseif ((Test-Path -LiteralPath $sourceMarker -PathType Leaf) -and -not (Test-Path -LiteralPath (Join-Path $checkout '.git'))) {
            if ((Get-Content -Raw -LiteralPath $sourceMarker).Trim() -cne $Revision) { throw "Unexpected revision at $checkout." }
        } else {
            $actual = & git.exe -C $checkout rev-parse HEAD
            if ($LASTEXITCODE -ne 0 -or $actual -cne $Revision) { throw "Unexpected revision at $checkout." }
        }
        $smokeArgs = @((Join-Path $checkout 'codey\smoke.mjs'))
        if ($ReleaseDirectory) { $smokeArgs += $ReleaseVersion }
        Invoke-Checked node.exe $smokeArgs
    }
    # Self-update keeps the installed launchers and commits by swapping only the pointer.
    if ($ExpectedCheckout) {
        $selected = [IO.File]::ReadAllText($pointer) | ConvertFrom-Json
        if ($selected.format -ne 'codey-install-v1' -or $selected.checkout -ne $ExpectedCheckout) {
            throw 'The active Codey checkout changed. Run codey update again from the active release.'
        }
    } else {
        $bootstrapSource = Join-Path $checkout 'codey\windows-bootstrap.mjs'
        Write-Atomic $bootstrap ([IO.File]::ReadAllText($bootstrapSource))
        foreach ($entry in $entries) {
            $path = Join-Path $bin $entry.Name
            if (-not [IO.File]::Exists($path)) { Write-Atomic $path (Get-Launcher $entry.Flag) }
        }
    }
    Write-Atomic $pointer (@{ format = 'codey-install-v1'; checkout = $checkout } | ConvertTo-Json -Compress)
} finally {
    try {
        if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Recurse -Force }
    } finally {
        $lock.Dispose()
        [IO.File]::Delete($lockPath)
    }
}
if ($ExpectedCheckout) { return }
if (-not $NoPathUpdate) {
    $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
    if ($bin -notin ($userPath -split ';')) {
        $newPath = if ($userPath) { $userPath.TrimEnd(';') + ';' + $bin } else { $bin }
        [Environment]::SetEnvironmentVariable('Path', $newPath, 'User')
    }
    Write-Host 'Open a new terminal to use Codey, or add its bin directory to PATH in this terminal.'
}
if ($bin -notin ($env:Path -split ';')) { $env:Path = $bin + ';' + $env:Path }
Write-Host "Installed Codey $Revision at $(Join-Path $bin 'codey.cmd')"
