$ErrorActionPreference = 'Stop'

if ($env:OS -ne 'Windows_NT') {
    throw 'This installer is for Windows.'
}

if ($PSVersionTable.PSVersion.Major -lt 7) {
    throw 'outfitting-manager requires PowerShell 7. Install it (winget install Microsoft.PowerShell), then run this installer from pwsh.'
}

if ([System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture -ne [System.Runtime.InteropServices.Architecture]::X64) {
    throw 'The outfitting-manager CLI installer supports Windows x64.'
}

$repository = 'jfalava/outfitting-manager'
$archiveName = 'outfitting-manager-windows-x64.zip'
# Checks release signatures; cli/src/upgrade/signature.ts and install.sh hold the same key.
$publicKey = @'
-----BEGIN PUBLIC KEY-----
MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEyn2aWSefn20Msv5MNKRJlIy1C7qi
DIOv/FdQXlbjm89pzudKalwjFPuUpBXaKLQBZDmbr5dKiSafzu8+ShwyLA==
-----END PUBLIC KEY-----
'@
$headers = @{
    Accept = 'application/vnd.github+json'
    'User-Agent' = 'outfitting-manager-installer'
    'X-GitHub-Api-Version' = '2022-11-28'
}
# Invoke-RestMethod returns the list as one object, so @() around it would hide the releases from the pipeline.
$releases = Invoke-RestMethod -Uri "https://api.github.com/repos/$repository/releases?per_page=30" -Headers $headers
$matchingReleases = @(
    $releases | Where-Object {
        $_.draft -eq $false -and
        $_.prerelease -eq $false -and
        $_.tag_name -match '^(cli-)?v[0-9]+\.[0-9]+\.[0-9]+$'
    }
)
$release = $matchingReleases |
    Sort-Object -Property { [version]($_.tag_name -replace '^(cli-)?v', '') }, { $_.tag_name.StartsWith('v') } -Descending |
    Select-Object -First 1

if ($null -eq $release) {
    throw 'No stable CLI release was found.'
}

$assetNames = @($release.assets | ForEach-Object { $_.name })
foreach ($requiredAsset in @($archiveName, 'SHA256SUMS', 'SHA256SUMS.sig')) {
    if ($assetNames -notcontains $requiredAsset) {
        throw "Release $($release.tag_name) is missing $requiredAsset."
    }
}

$archiveAsset = $release.assets | Where-Object { $_.name -eq $archiveName } | Select-Object -First 1
$checksumsAsset = $release.assets | Where-Object { $_.name -eq 'SHA256SUMS' } | Select-Object -First 1
$signatureAsset = $release.assets | Where-Object { $_.name -eq 'SHA256SUMS.sig' } | Select-Object -First 1
$temporaryDirectory = Join-Path ([System.IO.Path]::GetTempPath()) "outfitting-manager-install-$([guid]::NewGuid().ToString('N'))"
New-Item -ItemType Directory -Path $temporaryDirectory | Out-Null
$stagedBinary = $null

try {
    $archivePath = Join-Path $temporaryDirectory $archiveName
    $checksumsPath = Join-Path $temporaryDirectory 'SHA256SUMS'
    $signaturePath = "$checksumsPath.sig"
    Invoke-WebRequest -Uri $checksumsAsset.browser_download_url -OutFile $checksumsPath -Headers $headers
    Invoke-WebRequest -Uri $signatureAsset.browser_download_url -OutFile $signaturePath -Headers $headers
    Invoke-WebRequest -Uri $archiveAsset.browser_download_url -OutFile $archivePath -Headers $headers

    $verifier = [System.Security.Cryptography.ECDsa]::Create()
    $verifier.ImportFromPem($publicKey)
    $signed = $verifier.VerifyData(
        [System.IO.File]::ReadAllBytes($checksumsPath),
        [System.IO.File]::ReadAllBytes($signaturePath),
        [System.Security.Cryptography.HashAlgorithmName]::SHA256,
        [System.Security.Cryptography.DSASignatureFormat]::Rfc3279DerSequence
    )
    if (-not $signed) {
        throw "The signature of release $($release.tag_name) is not valid."
    }
    # The file starts with its tag, so an older signed release cannot pass for a newer one.
    $signedTag, $checksumLines = Get-Content -LiteralPath $checksumsPath
    if ($signedTag -cne $release.tag_name) {
        throw "Release $($release.tag_name) carries the signed checksums of $signedTag."
    }
    $expectedHash = $checksumLines |
        Where-Object { ($_ -split '\s+', 2)[1] -ceq $archiveName } |
        ForEach-Object { ($_ -split '\s+', 2)[0] } |
        Select-Object -First 1
    if (-not $expectedHash) {
        throw "The signed checksums of release $($release.tag_name) do not list $archiveName."
    }
    $actualHash = (Get-FileHash -LiteralPath $archivePath -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($actualHash -ne $expectedHash) {
        throw "SHA-256 verification failed for $archiveName."
    }

    $extractDirectory = Join-Path $temporaryDirectory 'extracted'
    Expand-Archive -LiteralPath $archivePath -DestinationPath $extractDirectory
    $sourceBinary = Join-Path $extractDirectory 'outfitting-manager.exe'
    if (-not (Test-Path -LiteralPath $sourceBinary -PathType Leaf)) {
        throw 'The release archive does not contain outfitting-manager.exe.'
    }

    $installDirectory = Join-Path $env:LOCALAPPDATA 'Programs\OutfittingManager'
    New-Item -ItemType Directory -Path $installDirectory -Force | Out-Null
    $binaryPath = Join-Path $installDirectory 'outfitting-manager.exe'
    $stagedBinary = Join-Path $installDirectory ".outfitting-manager-$PID.exe"
    Copy-Item -LiteralPath $sourceBinary -Destination $stagedBinary -Force
    Move-Item -LiteralPath $stagedBinary -Destination $binaryPath -Force

    $normalizedInstallDirectory = [System.IO.Path]::GetFullPath($installDirectory).TrimEnd('\')
    $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
    $userPathEntries = @($userPath -split ';' | ForEach-Object { $_.Trim().TrimEnd('\') } | Where-Object { $_ })
    $pathAlreadySet = $userPathEntries | Where-Object {
        [string]::Equals($_, $normalizedInstallDirectory, [System.StringComparison]::OrdinalIgnoreCase)
    } | Select-Object -First 1
    if (-not $pathAlreadySet) {
        # [Environment] would write Path back as plain text with its %VARIABLES% expanded, so edit the raw value.
        $environmentKey = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)
        try {
            $rawUserPath = $environmentKey.GetValue('Path', '', 'DoNotExpandEnvironmentNames')
            $updatedUserPath = if ([string]::IsNullOrWhiteSpace($rawUserPath)) {
                $installDirectory
            } else {
                "$rawUserPath;$installDirectory"
            }
            $pathKind = if ($environmentKey.GetValueNames() -contains 'Path') { $environmentKey.GetValueKind('Path') } else { 'ExpandString' }
            $environmentKey.SetValue('Path', $updatedUserPath, $pathKind)
        }
        finally {
            $environmentKey.Dispose()
        }
        # Deleting a variable that does not exist changes nothing, but tells running programs to reload the environment.
        [Environment]::SetEnvironmentVariable('OUTFITTING_PATH_CHANGED', [NullString]::Value, 'User')
    }

    $currentPathEntries = @($env:Path -split ';' | ForEach-Object { $_.Trim().TrimEnd('\') })
    $currentPathHasInstallDirectory = $currentPathEntries | Where-Object {
        [string]::Equals($_, $normalizedInstallDirectory, [System.StringComparison]::OrdinalIgnoreCase)
    } | Select-Object -First 1
    if (-not $currentPathHasInstallDirectory) {
        $env:Path = "$installDirectory;$env:Path"
    }

    Write-Host "Installed outfitting-manager $($release.tag_name -replace '^(cli-)?v', '') to $binaryPath"
    Write-Host 'Added the install folder to your user PATH.'
}
finally {
    if ($stagedBinary) {
        Remove-Item -LiteralPath $stagedBinary -Force -ErrorAction SilentlyContinue
    }
    Remove-Item -LiteralPath $temporaryDirectory -Recurse -Force -ErrorAction SilentlyContinue
}
