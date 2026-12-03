<#
.SYNOPSIS
  CNTMS Bot: ดึงข้อมูล V_ShipInvoice_Summary (sql01) แล้วส่งไปอัปเดตแผนเข้ารับใน CNTMS อัตโนมัติ
.EXAMPLE
  .\sync-sql01-pickup.ps1
  .\sync-sql01-pickup.ps1 -DryRun
#>
param(
  [string]$ConfigPath = (Join-Path $PSScriptRoot 'config.json'),
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$logDir = Join-Path $PSScriptRoot 'logs'
if (-not (Test-Path $logDir)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }
$logFile = Join-Path $logDir ("sync-" + (Get-Date -Format 'yyyy-MM') + ".log")

function Write-Log([string]$Message) {
  $line = "[{0}] {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Message
  Add-Content -Path $logFile -Value $line -Encoding UTF8
  Write-Host $line
}

function Read-RowsFromTable($DataTable) {
  $list = New-Object System.Collections.Generic.List[object]
  foreach ($r in $DataTable.Rows) {
    $remark = [string]$r['REMARK_TP']
    if ([string]::IsNullOrWhiteSpace($remark) -or ($remark -notmatch 'ส่งสินค้า')) { continue }
    $list.Add([pscustomobject]@{
      SHIP_TO   = [string]$r['SHIP_TO']
      PROVINCE  = [string]$r['PROVINCE']
      DISTRICT  = [string]$r['DISTRICT']
      REMARK_TP = $remark
    })
  }
  return ,$list.ToArray()
}

try {
  if (-not (Test-Path $ConfigPath)) {
    throw "ไม่พบไฟล์ตั้งค่า: $ConfigPath (กรุณาคัดลอกจาก config.example.json แล้วใส่ค่าให้ครบ)"
  }

  $cfg = Get-Content -Path $ConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json
  if ([string]::IsNullOrWhiteSpace($cfg.apiUrl)) { throw "กรุณาระบุ apiUrl ใน config.json" }
  if ([string]::IsNullOrWhiteSpace($cfg.botKey)) { throw "กรุณาระบุ botKey ใน config.json" }

  $sourceType = ([string]$cfg.sourceType).ToLowerInvariant()
  $query = if ($cfg.query) { [string]$cfg.query } else { "SELECT SHIP_TO, PROVINCE, DISTRICT, REMARK_TP FROM V_ShipInvoice_Summary WHERE REMARK_TP IS NOT NULL" }

  Write-Log "เริ่มดึงข้อมูล sql01 (sourceType=$sourceType, dryRun=$DryRun)"
  $rows = @()

  switch ($sourceType) {
    'access' {
      $connStr = if ($cfg.connectionString) {
        [string]$cfg.connectionString
      } else {
        if (-not (Test-Path $cfg.accessFilePath)) { throw "ไม่พบไฟล์ Access: $($cfg.accessFilePath)" }
        "Provider=Microsoft.ACE.OLEDB.12.0;Data Source=$($cfg.accessFilePath);Persist Security Info=False;"
      }
      $conn = New-Object System.Data.OleDb.OleDbConnection($connStr)
      $cmd = $conn.CreateCommand()
      $cmd.CommandText = $query
      $da = New-Object System.Data.OleDb.OleDbDataAdapter($cmd)
      $dt = New-Object System.Data.DataTable
      try {
        $conn.Open()
        [void]$da.Fill($dt)
        $rows = Read-RowsFromTable $dt
      } finally {
        $conn.Close()
      }
    }
    'odbc' {
      if ([string]::IsNullOrWhiteSpace($cfg.connectionString)) { throw "กรุณาระบุ connectionString สำหรับ odbc" }
      $conn = New-Object System.Data.Odbc.OdbcConnection([string]$cfg.connectionString)
      $cmd = $conn.CreateCommand()
      $cmd.CommandText = $query
      $da = New-Object System.Data.Odbc.OdbcDataAdapter($cmd)
      $dt = New-Object System.Data.DataTable
      try {
        $conn.Open()
        [void]$da.Fill($dt)
        $rows = Read-RowsFromTable $dt
      } finally {
        $conn.Close()
      }
    }
    'sqlserver' {
      if ([string]::IsNullOrWhiteSpace($cfg.connectionString)) { throw "กรุณาระบุ connectionString สำหรับ sqlserver" }
      $conn = New-Object System.Data.SqlClient.SqlConnection([string]$cfg.connectionString)
      $cmd = $conn.CreateCommand()
      $cmd.CommandText = $query
      $da = New-Object System.Data.SqlClient.SqlDataAdapter($cmd)
      $dt = New-Object System.Data.DataTable
      try {
        $conn.Open()
        [void]$da.Fill($dt)
        $rows = Read-RowsFromTable $dt
      } finally {
        $conn.Close()
      }
    }
    'csv' {
      if (-not (Test-Path $cfg.csvFilePath)) { throw "ไม่พบไฟล์ CSV: $($cfg.csvFilePath)" }
      $csvRows = Import-Csv -Path $cfg.csvFilePath -Encoding UTF8
      $list = New-Object System.Collections.Generic.List[object]
      foreach ($r in $csvRows) {
        $remark = [string]$r.REMARK_TP
        if ([string]::IsNullOrWhiteSpace($remark) -or ($remark -notmatch 'ส่งสินค้า')) { continue }
        $list.Add([pscustomobject]@{
          SHIP_TO   = [string]$r.SHIP_TO
          PROVINCE  = [string]$r.PROVINCE
          DISTRICT  = [string]$r.DISTRICT
          REMARK_TP = $remark
        })
      }
      $rows = ,$list.ToArray()
    }
    default {
      throw "ไม่รองรับ sourceType='$sourceType' (รองรับ: access, odbc, sqlserver, csv)"
    }
  }

  Write-Log "ดึงข้อมูลสำเร็จ พบรายการที่มีวันส่งสินค้า $($rows.Count) แถว — กำลังส่งเข้า CNTMS..."

  $payloadObj = @{
    rows   = @($rows)
    dryRun = [bool]$DryRun
  }
  $jsonBody = $payloadObj | ConvertTo-Json -Depth 5 -Compress
  $utf8Bytes = [System.Text.Encoding]::UTF8.GetBytes($jsonBody)

  $headers = @{
    'X-Bot-Key'    = [string]$cfg.botKey
    'Content-Type' = 'application/json; charset=utf-8'
  }

  $resp = Invoke-RestMethod -Uri ([string]$cfg.apiUrl) -Method Post -Headers $headers -Body $utf8Bytes -TimeoutSec 120

  Write-Log ("เสร็จสิ้น: pending={0}, updated={1} (ShipTo={2}, จังหวัด+อำเภอ={3}, unmatched={4})" -f `
    $resp.pendingOrders, $resp.updated, $resp.matchedByShipTo, $resp.matchedByDistrict, $resp.unmatched)
  if ($resp.matchedItems -and $resp.matchedItems.Count -gt 0) {
    foreach ($item in $resp.matchedItems) {
      $srcLabel = if ($item.plan_pickup_source -eq 'sql01_ship_to') { 'ShipTo' } else { 'จังหวัด+อำเภอ' }
      Write-Log ("  - RG {0} | ShipTo={1} | {2}/{3} -> แผนเข้ารับ {4} ({5})" -f `
        $item.rg_no, $item.sold_to, $item.province, $item.district, $item.plan_pickup_date, $srcLabel)
    }
  }
  if ($resp.warning) {
    Write-Log "คำเตือนจากเซิร์ฟเวอร์: $($resp.warning)"
  }
} catch {
  Write-Log "ERROR: $($_.Exception.Message)"
  exit 1
}
