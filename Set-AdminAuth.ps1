$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$envPath = Join-Path $root '.env.local'

Write-Host '=== Setup Autentikasi Admin EvalRank Pro ===' -ForegroundColor Cyan
$username = (Read-Host 'Masukkan Username Admin (misal: admin)').Trim()
if (-not $username) { throw 'Username tidak boleh kosong.' }

$secPass = Read-Host 'Masukkan Password Admin (disarankan >= 10 karakter)' -AsSecureString
$bstr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($secPass)
try {
    $plainPass = [System.Runtime.InteropServices.Marshal]::PtrToStringAuto($bstr)
} finally {
    [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
}
if ([string]::IsNullOrEmpty($plainPass) -or $plainPass.Length -lt 8) {
    throw 'Password minimal 8 karakter demi keamanan.'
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
Write-Host 'Berhasil disimpan ke .env.local (aman, tidak ikut terupload ke Git/Vercel).' -ForegroundColor Green
Write-Host 'Untuk Vercel (Project Settings -> Environment Variables), masukkan 3 variabel ini:' -ForegroundColor Yellow
Write-Host "ADMIN_USERNAME=$username"
Write-Host "ADMIN_PASSWORD_HASH=$passwordHash"
Write-Host "SESSION_SECRET=$sessionSecret"
Write-Host ''
Write-Host 'Klik dua kali Buka EvalRank.bat untuk menerapkan konfigurasi di server lokal.'
