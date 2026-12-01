$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$envPath = Join-Path $root '.env.local'

Write-Host '=== Admin Authentication Setup — Preliminary Assessment ===' -ForegroundColor Cyan
$username = (Read-Host 'Enter Admin Username (e.g., admin)').Trim()
if (-not $username) { throw 'Username cannot be empty.' }

$secPass = Read-Host 'Enter Admin Password (recommended >= 10 characters)' -AsSecureString
$bstr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($secPass)
try {
    $plainPass = [System.Runtime.InteropServices.Marshal]::PtrToStringAuto($bstr)
} finally {
    [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
}
if ([string]::IsNullOrEmpty($plainPass) -or $plainPass.Length -lt 8) {
    throw 'Password must be at least 8 characters long for security.'
}

$rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
try {
    $salt = New-Object byte[] 16
    $rng.GetBytes($salt)
    $secretBytes = New-Object byte[] 32
    $rng.GetBytes($secretBytes)
} finally {
    $rng.Dispose()
}

$iterations = 100000
$kdf = [System.Security.Cryptography.Rfc2898DeriveBytes]::new($plainPass, $salt, $iterations, [System.Security.Cryptography.HashAlgorithmName]::SHA256)
try {
    $hashBytes = $kdf.GetBytes(32)
} finally {
    $kdf.Dispose()
}

$passwordHash = "pbkdf2_sha256`$$iterations`$$([Convert]::ToBase64String($salt))`$$([Convert]::ToBase64String($hashBytes))"
$sessionSecret = -join ($secretBytes | ForEach-Object { $_.ToString('x2') })

$content = @(
    "ADMIN_USERNAME=$username"
    "ADMIN_PASSWORD_HASH=$passwordHash"
    "SESSION_SECRET=$sessionSecret"
) -join "`r`n"

[System.IO.File]::WriteAllText($envPath, $content + "`r`n", [System.Text.Encoding]::UTF8)

Write-Host ''
Write-Host 'Saved successfully to .env.local (ignored by Git and Vercel).' -ForegroundColor Green
Write-Host 'For Vercel (Project Settings -> Environment Variables), add these 3 variables:' -ForegroundColor Yellow
Write-Host "ADMIN_USERNAME=$username"
Write-Host "ADMIN_PASSWORD_HASH=$passwordHash"
Write-Host "SESSION_SECRET=$sessionSecret"
Write-Host ''
Write-Host 'Double-click Buka EvalRank.bat to apply this configuration on your local server.'
