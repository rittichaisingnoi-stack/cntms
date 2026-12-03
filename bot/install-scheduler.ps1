<#
.SYNOPSIS
  ติดตั้ง Windows Task Scheduler สำหรับบอทซิงก์แผนเข้ารับ sql01
  รอบเวลา: 07:00, 09:00, 11:00, 13:00, 15:00, 17:00, 19:00 น. ทุกวัน
#>
$ErrorActionPreference = 'Stop'

$taskName = 'CNTMS_Sync_SQL01_Pickup'
$scriptPath = Join-Path $PSScriptRoot 'sync-sql01-pickup.ps1'

if (-not (Test-Path $scriptPath)) {
  throw "ไม่พบไฟล์ $scriptPath"
}

$times = @('07:00', '09:00', '11:00', '13:00', '15:00', '17:00', '19:00')
$triggers = foreach ($t in $times) {
  New-ScheduledTaskTrigger -Daily -At $t
}

$action = New-ScheduledTaskAction `
  -Execute 'powershell.exe' `
  -Argument "-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$scriptPath`"" `
  -WorkingDirectory $PSScriptRoot

$settings = New-ScheduledTaskSettingsSet `
  -StartWhenAvailable `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -MultipleInstances IgnoreNew

Register-ScheduledTask `
  -TaskName $taskName `
  -Action $action `
  -Trigger $triggers `
  -Settings $settings `
  -Description 'ดึงแผนเข้ารับอัตโนมัติจาก V_ShipInvoice_Summary (sql01) เข้าสู่ระบบ CNTMS ทุก 2 ชม. (07:00-19:00)' `
  -Force | Out-Null

Write-Host "ติดตั้งตารางเวลางาน '$taskName' สำเร็จแล้ว!" -ForegroundColor Green
Write-Host "รอบเวลาทำงานทุกวัน: $($times -join ', ') น."
