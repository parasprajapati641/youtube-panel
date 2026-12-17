$BackendDir = "E:\upwork-project\youtube-panel\youtube-panel(views only)\youtube-panel-unified\backend"
$ExePath    = "$BackendDir\bin\wireproxy.exe"
$ConfigsDir = "$BackendDir\wg-configs"
$WorkDir    = "$BackendDir\.wireproxy-runtime"
$Ports      = @(20000, 20001, 20002)

New-Item -ItemType Directory -Force -Path $WorkDir | Out-Null

$allConfigs = Get-ChildItem -Path $ConfigsDir -Filter "*.conf" | Sort-Object Name
if ($allConfigs.Count -lt 3) {
  Write-Host "wg-configs ma ochha ma ochha 3 .conf files joiaje."
  exit 1
}

Get-Process -Name "wireproxy" -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
Start-Sleep -Seconds 1

$startIdx = 3 % $allConfigs.Count

for ($s = 0; $s -lt 3; $s++) {
  $cfgFile = $allConfigs[($startIdx + $s) % $allConfigs.Count].FullName
  $port    = $Ports[$s]
  $slotCfg = "$WorkDir\slot_$s.conf"

  "WGConfig = $cfgFile`r`n[Socks5]`r`nBindAddress = 127.0.0.1:$port`r`n" | Set-Content -Path $slotCfg -Encoding ASCII

  Start-Process -FilePath $ExePath -WorkingDirectory $BackendDir -ArgumentList "-c", "`"$slot0`"" -WindowStyle Hidden

  Write-Host "Slot $s -> 127.0.0.1:$port using $(Split-Path $cfgFile -Leaf)"
  Start-Sleep -Seconds 1
}

Start-Sleep -Seconds 2
Get-Process -Name "wireproxy" -ErrorAction SilentlyContinue | Format-Table Id, ProcessName, StartTime -AutoSize