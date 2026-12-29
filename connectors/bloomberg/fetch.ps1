# Fetches the new files of a service (Bloomberg, ICE) from its SFTP server and copies them, still locked, into the
# folder of a connection of the archive. Nothing is changed on the server. A file is done when it has been copied; if
# something goes wrong, the next run takes it again.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File fetch.ps1 [settings file]
#
# It needs two programs: sftp, which is part of Windows, and the AWS CLI. Settings: fetch.settings.example.txt.
# Put everything into a folder inside your own one, such as %USERPROFILE%\Feeds: in a folder beside it other users of the
# computer could read the SSH key, and sftp refuses such a key.
# Let the Task Scheduler run it every three hours, with this line in a command prompt. It asks for your Windows password,
# so that the program also runs when nobody is signed in:
#   schtasks /Create /TN "Archive feed" /SC HOURLY /MO 3 /RU "%USERNAME%" /RP * /TR "powershell -NoProfile -ExecutionPolicy Bypass -File \"%USERPROFILE%\Feeds\fetch.ps1\""
param([string]$Settings = (Join-Path $PSScriptRoot 'fetch.settings.txt'))
$ErrorActionPreference = 'Stop'

if (-not (Test-Path -LiteralPath $Settings -PathType Leaf)) {
  [Console]::Error.WriteLine("There is no file with the settings: $Settings")
  exit 1
}
$Settings = (Resolve-Path -LiteralPath $Settings).ProviderPath
$set = @{ server = ''; port = ''; user = ''; key = ''; folder = ''; to = ''; profile = ''; work = ''; sftp = ''; copy = '' }
foreach ($line in [IO.File]::ReadAllLines($Settings)) {
  if ($line -match '^\s*(#|$)') { continue }
  $name, $value = $line -split '=', 2
  if ($set.ContainsKey($name.Trim())) { $set[$name.Trim()] = "$value".Trim() }
}
if (-not $set.port) { $set.port = '22' }
if (-not $set.sftp) { $set.sftp = 'sftp' }
if (-not $set.copy) { $set.copy = 'aws' }
if (-not $set.work) { $set.work = [IO.Path]::ChangeExtension($Settings, $null).TrimEnd('.') + '.work' }
$work = [IO.Directory]::CreateDirectory($set.work).FullName
$in = [IO.Directory]::CreateDirectory((Join-Path $work 'in')).FullName
$done = Join-Path $work 'done.txt'

function Write-Note([string]$Text) {
  $line = '{0:yyyy-MM-dd HH:mm:ss} {1}' -f (Get-Date), $Text
  [Console]::Out.WriteLine($line)
  [IO.File]::AppendAllText((Join-Path $work 'log.txt'), "$line`r`n")
}
function Stop-Here([string]$Text) {
  Write-Note $Text
  exit 1
}

foreach ($name in 'server', 'user', 'key', 'to') { if (-not $set[$name]) { Stop-Here "`"$name`" is empty in $Settings." } }
if (-not (Test-Path -LiteralPath $set.key -PathType Leaf)) { Stop-Here "The SSH key is not there: $($set.key)" }
if ($set.to -notmatch '^s3://.+/$') { Stop-Here '"to" has to begin with s3:// and to end with a slash.' }
if ($set.folder -match '["\\]') { Stop-Here '"folder" may not hold quotes or backslashes.' }
if ("$($set.user)$($set.server)" -match '["\s]') { Stop-Here '"user" and "server" may not hold quotes or blanks.' }
if (-not (Get-Command $set.sftp -CommandType Application -ErrorAction SilentlyContinue)) { Stop-Here "sftp was not found: $($set.sftp). In Windows it is the optional feature `"OpenSSH Client`". If it is there, write the whole path to it behind `"sftp=`" in $Settings." }
if (-not (Get-Command $set.copy -CommandType Application -ErrorAction SilentlyContinue)) { Stop-Here "The AWS CLI was not found: $($set.copy). Install it. If it is there, write the whole path to it behind `"copy=`" in $Settings." }

# sftp takes only a key that nobody else can read: the user who runs this, the administrators and Windows itself.
$allowed = @('S-1-5-18', 'S-1-5-32-544', [Security.Principal.WindowsIdentity]::GetCurrent().User.Value)
$others = @([IO.File]::GetAccessControl($set.key).GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) | Where-Object { $_.AccessControlType -eq 'Allow' -and $allowed -notcontains $_.IdentityReference.Value })
if ($others.Count) {
  $path = $set.key -replace '/', '\'
  $line = "icacls `"$path`" /inheritance:r /grant:r `"%USERNAME%:R`""
  # What was given to somebody by name has to go first.
  if (@($others | Where-Object { -not $_.IsInherited }).Count) { $line = "icacls `"$path`" /reset & $line" }
  Stop-Here "Other users of this computer can read the SSH key, so sftp would refuse it. Type this line into a command prompt, and start the program again: $line"
}

# Only one run at a time. The lock is gone as soon as the run is over, however it ends.
try { $lock = [IO.File]::Open((Join-Path $work 'lock'), 'OpenOrCreate', 'ReadWrite', 'None') }
catch { Write-Note 'Another run is still at work.'; exit 0 }

# The key of the server is remembered on the first visit. If it shows another one later, sftp refuses to go on.
$known = Join-Path $work 'known_hosts'
$config = Join-Path $work 'ssh.config'
[IO.File]::WriteAllText($config, @"
Port $($set.port)
IdentityFile "$($set.key -replace '\\', '/')"
IdentitiesOnly yes
BatchMode yes
ConnectTimeout 30
ServerAliveInterval 30
StrictHostKeyChecking accept-new
UserKnownHostsFile "$($work -replace '\\', '/')/known_hosts"
"@)
# Gives what sftp lists. What it says besides, about the way to the server, goes into the log.
$script:code = 0
function Invoke-Sftp([string[]]$Commands) {
  $batch = Join-Path $work 'sftp.batch'
  if ($set.folder) { $Commands = @("cd `"$($set.folder)`"") + $Commands }
  [IO.File]::WriteAllText($batch, ($Commands -join "`n") + "`n")
  $start = New-Object Diagnostics.ProcessStartInfo $set.sftp, "-F `"$config`" -b `"$batch`" $($set.user)@$($set.server)"
  $start.UseShellExecute = $false
  $start.RedirectStandardInput = $true
  $start.RedirectStandardOutput = $true
  $start.RedirectStandardError = $true
  $p = [Diagnostics.Process]::Start($start)
  $p.StandardInput.Close()
  $says = $p.StandardError.ReadToEndAsync()
  $lists = $p.StandardOutput.ReadToEnd()
  $p.WaitForExit()
  $script:code = $p.ExitCode
  foreach ($l in $says.Result -split '\r?\n') { if ($l.Trim() -and $l -notmatch '^Connected to ') { [IO.File]::AppendAllText((Join-Path $work 'log.txt'), "    sftp: $($l.Trim())`r`n") } }
  if ($says.Result -match 'HOST IDENTIFICATION HAS CHANGED') {
    Stop-Here "The server shows another key than on the first visit. Ask the service whether it changed its key. Only if it did, delete this file and start the program again: $known"
  }
  $lists -split '\r?\n'
}

# What the AWS CLI says goes into the log.
function Invoke-Copy([string[]]$Words) {
  $ErrorActionPreference = 'Continue'
  & $set.copy @Words 2>&1 | ForEach-Object { if ("$_".Trim()) { [IO.File]::AppendAllText((Join-Path $work 'log.txt'), "    aws: $("$_".Trim())`r`n") } }
}

try {
  if (-not (Test-Path -LiteralPath $done)) { [IO.File]::WriteAllText($done, '') }
  Get-ChildItem -LiteralPath $in -File | Remove-Item -Force
  $list = @(Invoke-Sftp 'ls -n')
  if ($script:code -ne 0) { Stop-Here "The list of files could not be fetched. Check the server, the user name, the key, and that the service knows the internet address of this computer. What sftp says stands in $(Join-Path $work 'log.txt')." }

  # A line of the list: rights, links, owner, group, size, three words for the time, name.
  $before = New-Object 'System.Collections.Generic.HashSet[string]' (, [string[]][IO.File]::ReadAllLines($done))
  $new = @()
  $odd = @()
  foreach ($line in $list) {
    if ("$line" -notmatch '^-\S+\s+\S+\s+\S+\s+\S+\s+(\d+)\s+(\S+)\s+(\S+)\s+(\S+)\s(.+?)\s*$') { continue }
    # With the time: a corrected file may have the same name and the same size.
    $size = $Matches[1]
    $mark = "$size $($Matches[2]) $($Matches[3]) $($Matches[4])"
    $name = $Matches[5].Trim()
    if ($name -cnotmatch '^[A-Za-z0-9_][A-Za-z0-9._-]*$') { $odd += $name; continue }
    if (-not $before.Contains("$mark $name")) { $new += [pscustomobject]@{ Size = [long]$size; Name = $name; Key = "$mark $name" } }
  }
  if ($odd.Count) { Write-Note "Not fetched, because the name holds blanks or special signs: $(($odd | Select-Object -First 5) -join ', ')$(if ($odd.Count -gt 5) { " and $($odd.Count - 5) more" }). Fetch these by hand, and put them in on the Upload page." }
  if (-not $new.Count) {
    Write-Note 'Nothing new.'
    exit $(if ($odd.Count) { 1 } else { 0 })
  }

  $fetched = 0
  $failed = 0
  # One file after the other, so that a long first run never fills the disk.
  foreach ($f in $new) {
    $local = Join-Path $in $f.Name
    Invoke-Sftp "get `"$($f.Name)`" `"$($local -replace '\\', '/')`"" | Out-Null
    if ($script:code -eq 0 -and (Test-Path -LiteralPath $local) -and (Get-Item -LiteralPath $local).Length -eq $f.Size) {
      $more = @()
      if ($set.profile) { $more = @('--profile', $set.profile) }
      Invoke-Copy (@('s3', 'cp', $local, "$($set.to)$($f.Name)", '--only-show-errors') + $more)
      if ($LASTEXITCODE -eq 0) {
        [IO.File]::AppendAllText($done, "$($f.Key)`n")
        $fetched += 1
      } else {
        Write-Note "$($f.Name) could not be copied into the archive. The next run tries it again. What the AWS CLI says stands in $(Join-Path $work 'log.txt')."
        $failed += 1
      }
    } else {
      Write-Note "$($f.Name) could not be fetched whole. The next run tries it again."
      $failed += 1
    }
    if (Test-Path -LiteralPath $local) { Remove-Item -LiteralPath $local -Force }
  }
  Write-Note "$fetched files copied into the archive."
  if ($failed -or $odd.Count) { exit 1 }
} catch {
  Stop-Here "Something went wrong: $($_.Exception.Message)"
} finally {
  $lock.Dispose()
}
