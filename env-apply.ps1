param(
  [Parameter(Mandatory = $true)][string]$Action,
  [string]$Value = ''
)

# Helper for Nodebeacon "Environment check".
# Runs as a separate process, self-elevates only when the user clicked Apply.
# The Node service itself never runs as admin.
# Messages are intentionally ASCII-only so they survive every Windows code page.

$ErrorActionPreference = 'Stop'
$log = Join-Path $PSScriptRoot 'env-apply.log'
$backup = Join-Path $PSScriptRoot 'env-apply-backup.json'

function Write-Log([string]$msg) {
  $line = (Get-Date).ToString('s') + ' ' + $msg
  try { Add-Content -Path $log -Value $line -Encoding UTF8 } catch { }
}

$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  $argList = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ('"' + $PSCommandPath + '"'), '-Action', $Action)
  if ($Value) { $argList += @('-Value', $Value) }
  try {
    Start-Process -FilePath 'powershell.exe' -ArgumentList $argList -Verb RunAs -WindowStyle Hidden
    Write-Log 'elevation requested'
  } catch {
    Write-Log ('elevation failed: ' + $_.Exception.Message)
  }
  exit 0
}

$IANA = @{
  'UTC'                    = 'UTC'
  'Asia/Shanghai'          = 'China Standard Time'
  'Asia/Hong_Kong'         = 'Hong Kong Standard Time'
  'Asia/Taipei'            = 'Taipei Standard Time'
  'Asia/Tokyo'             = 'Tokyo Standard Time'
  'Asia/Seoul'             = 'Korea Standard Time'
  'Asia/Singapore'         = 'Singapore Standard Time'
  'Asia/Bangkok'           = 'Indochina Standard Time'
  'Asia/Dubai'             = 'Arabian Standard Time'
  'Asia/Kolkata'           = 'India Standard Time'
  'America/New_York'       = 'Eastern Standard Time'
  'America/Chicago'        = 'Central Standard Time'
  'America/Denver'         = 'Mountain Standard Time'
  'America/Los_Angeles'    = 'Pacific Standard Time'
  'America/Toronto'        = 'Eastern Standard Time'
  'America/Vancouver'      = 'Pacific Standard Time'
  'Europe/London'          = 'GMT Standard Time'
  'Europe/Paris'           = 'Romance Standard Time'
  'Europe/Berlin'          = 'W. Europe Standard Time'
  'Europe/Amsterdam'       = 'W. Europe Standard Time'
  'Europe/Moscow'          = 'Russian Standard Time'
  'Australia/Sydney'       = 'AUS Eastern Standard Time'
  'Pacific/Auckland'       = 'New Zealand Standard Time'
}

function Get-WindowsTz([string]$iana) {
  if ($IANA.ContainsKey($iana)) { return $IANA[$iana] }
  try {
    $tail = ($iana -split '/')[-1]
    $hit = Get-TimeZone -ListAvailable | Where-Object { $_.Id -like ('*' + $tail + '*') } | Select-Object -First 1
    if ($hit) { return $hit.Id }
  } catch { }
  return $null
}

function Save-Backup([string]$key, $val) {
  $o = @{}
  if (Test-Path $backup) {
    try {
      $old = Get-Content -Path $backup -Raw -Encoding UTF8 | ConvertFrom-Json
      $old.PSObject.Properties | ForEach-Object { $o[$_.Name] = $_.Value }
    } catch { }
  }
  $o[$key] = $val
  $o | ConvertTo-Json -Depth 3 | Set-Content -Path $backup -Encoding UTF8
}

try {
  if ($Action -eq 'tz') {
    $win = Get-WindowsTz $Value
    if (-not $win) { throw 'no windows timezone mapped for: ' + $Value }
    $old = (Get-TimeZone).Id
    Save-Backup 'tz' $old
    & tzutil.exe /s $win
    Write-Log ('timezone ' + $old + ' -> ' + $win)
  }
  elseif ($Action -eq 'lang') {
    $oldCulture = (Get-Culture).Name
    $oldUi = ''
    try { $oldUi = (Get-WinUILanguageOverride).Name } catch { }
    Save-Backup 'culture' $oldCulture
    Save-Backup 'uiLang' $oldUi
    try {
      Set-WinUILanguageOverride -Language $Value
      Write-Log ('ui language -> ' + $Value)
    } catch { Write-Log ('ui language failed: ' + $_.Exception.Message) }
    try {
      Set-Culture $Value
      Write-Log ('culture -> ' + $Value)
    } catch { Write-Log ('culture failed: ' + $_.Exception.Message) }
  }
  elseif ($Action -eq 'revert') {
    if (-not (Test-Path $backup)) { throw 'no backup found' }
    $b = Get-Content -Path $backup -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($b.tz) { & tzutil.exe /s $b.tz; Write-Log ('timezone reverted -> ' + $b.tz) }
    if ($b.uiLang) { try { Set-WinUILanguageOverride -Language $b.uiLang; Write-Log ('ui language reverted -> ' + $b.uiLang) } catch { } }
    if ($b.culture) { try { Set-Culture $b.culture; Write-Log ('culture reverted -> ' + $b.culture) } catch { } }
    Remove-Item -Path $backup -Force -ErrorAction SilentlyContinue
  }
  else {
    throw 'unknown action: ' + $Action
  }
}
catch {
  Write-Log ('ERROR: ' + $_.Exception.Message)
}
