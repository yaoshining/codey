param([Parameter(Mandatory=$true, Position=0)][ValidatePattern('^\d+\.\d+\.\d+$')][string]$Version)
$ErrorActionPreference = 'Stop'
if ((& node.exe -p 'process.platform+"-"+process.arch') -ne 'win32-x64') { throw 'Native Windows x64 Node.js is required.' }
$asset = "codey-$Version-win32-x64.tar.gz"
$base = "https://github.com/yaoshining/codey/releases/download/codey-v$Version"
$tmp = Join-Path ([IO.Path]::GetTempPath()) ('codey-release-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmp | Out-Null
try {
    Invoke-WebRequest "$base/SHA256SUMS" -OutFile (Join-Path $tmp 'SHA256SUMS')
    Invoke-WebRequest "$base/$asset" -OutFile (Join-Path $tmp $asset)
    $lines = @(Get-Content -LiteralPath (Join-Path $tmp 'SHA256SUMS') | Where-Object { $_ -match ('^[a-f0-9]{64}\s+' + [Regex]::Escape($asset) + '$') })
    if ($lines.Count -ne 1) { throw 'Missing or duplicate release checksum.' }
    $expected = ($lines[0] -split '\s+')[0]
    $actual = (Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $tmp $asset)).Hash.ToLowerInvariant()
    if ($actual -cne $expected) { throw 'Release archive checksum mismatch.' }
    $payload = Join-Path $tmp 'payload'
    New-Item -ItemType Directory -Path $payload | Out-Null
    & (Join-Path $env:SystemRoot "System32/tar.exe") -xzf (Join-Path $tmp $asset) -C $payload
    if ($LASTEXITCODE) { throw 'Cannot extract Codey release archive.' }
    # The installer restores relocatable junctions only after copying the payload.
    $release = Get-Content -Raw -LiteralPath (Join-Path $payload '.codey-release.json') | ConvertFrom-Json
    & (Join-Path $payload 'codey/install.ps1') -Revision $release.revision -ReleaseDirectory $payload -ReleaseVersion $Version
} finally { Remove-Item -LiteralPath $tmp -Recurse -Force }
