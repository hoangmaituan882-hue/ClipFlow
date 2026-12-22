<#
.SYNOPSIS
  ClipFlow 内存与 CPU 量化画像脚本（参考 Mystic-Stars/echo docs/perf.md）。
.DESCRIPTION
  只读采样当前运行的 ClipFlow / ClipFlow Dev 宿主进程及其全部子进程（含 WebView2 与 OCR 侧车进程），
  输出按角色归类的 Working Set、Private Commit、线程数、句柄数与汇总对比。
  可选 `-SampleMinutes N` 进行连续采样（每分钟一次），计算均值、峰值与归一化平均 CPU%。
.EXAMPLE
  .\scripts\perf-profile.ps1
  .\scripts\perf-profile.ps1 -SampleMinutes 10
#>
param(
  [int]$SampleMinutes = 0
)

$ErrorActionPreference = 'Stop'

function Get-ClipFlowSnapshot {
  $allProcs = @(Get-CimInstance Win32_Process)
  $hosts = @($allProcs | Where-Object { $_.Name -match '^(chenocr|ClipFlow)' })
  if ($hosts.Count -eq 0) {
    return $null
  }

  $hostIds = @($hosts | Select-Object -ExpandProperty ProcessId)
  $allChildren = @()
  $frontier = $hostIds
  for ($depth = 0; $depth -lt 5; $depth++) {
    $next = @($allProcs | Where-Object { $frontier -contains $_.ParentProcessId } | Select-Object -ExpandProperty ProcessId)
    if ($next.Count -eq 0) { break }
    $allChildren += $next
    $frontier = $next
  }

  $hostRows = foreach ($h in $hosts) {
    $p = Get-Process -Id $h.ProcessId -ErrorAction SilentlyContinue
    if (-not $p) { continue }
    [pscustomobject]@{
      PID          = $h.ProcessId
      Name         = $h.Name
      WorkingSetMB = [math]::Round($p.WorkingSet64 / 1MB, 2)
      PrivateMB    = [math]::Round($p.PrivateMemorySize64 / 1MB, 2)
      Threads      = $p.Threads.Count
      Handles      = $p.HandleCount
      CpuSec       = [math]::Round($p.TotalProcessorTime.TotalSeconds, 2)
      Path         = $h.ExecutablePath
    }
  }

  $childProcs = @($allProcs | Where-Object { $allChildren -contains $_.ProcessId })
  $wvProcs = @($childProcs | Where-Object { $_.Name -match 'msedgewebview2' })
  $sidecarProcs = @($childProcs | Where-Object { $_.Name -notmatch 'msedgewebview2' })

  $wvRows = foreach ($w in $wvProcs) {
    $p = Get-Process -Id $w.ProcessId -ErrorAction SilentlyContinue
    if (-not $p) { continue }
    $role = if ($w.CommandLine -match '--type=([a-zA-Z0-9_-]+)') { $Matches[1] } else { 'browser' }
    $sub = if ($w.CommandLine -match '--utility-sub-type=([a-zA-Z0-9_.-]+)') { $Matches[1] } else { '' }
    [pscustomobject]@{
      PID          = $w.ProcessId
      Role         = if ($sub) { "$role($sub)" } else { $role }
      WorkingSetMB = [math]::Round($p.WorkingSet64 / 1MB, 2)
      PrivateMB    = [math]::Round($p.PrivateMemorySize64 / 1MB, 2)
      Threads      = $p.Threads.Count
      CpuSec       = [math]::Round($p.TotalProcessorTime.TotalSeconds, 2)
    }
  }

  $sidecarRows = foreach ($s in $sidecarProcs) {
    $p = Get-Process -Id $s.ProcessId -ErrorAction SilentlyContinue
    if (-not $p) { continue }
    [pscustomobject]@{
      PID          = $s.ProcessId
      Name         = $s.Name
      WorkingSetMB = [math]::Round($p.WorkingSet64 / 1MB, 2)
      PrivateMB    = [math]::Round($p.PrivateMemorySize64 / 1MB, 2)
      Threads      = $p.Threads.Count
      CpuSec       = [math]::Round($p.TotalProcessorTime.TotalSeconds, 2)
    }
  }

  $hostWS = ($hostRows | Measure-Object WorkingSetMB -Sum).Sum
  $hostPriv = ($hostRows | Measure-Object PrivateMB -Sum).Sum
  $wvWS = ($wvRows | Measure-Object WorkingSetMB -Sum).Sum
  $wvPriv = ($wvRows | Measure-Object PrivateMB -Sum).Sum
  $scWS = ($sidecarRows | Measure-Object WorkingSetMB -Sum).Sum
  $scPriv = ($sidecarRows | Measure-Object PrivateMB -Sum).Sum
  if ($null -eq $wvWS) { $wvWS = 0 }
  if ($null -eq $wvPriv) { $wvPriv = 0 }
  if ($null -eq $scWS) { $scWS = 0 }
  if ($null -eq $scPriv) { $scPriv = 0 }
  $totalCpu = (($hostRows | Measure-Object CpuSec -Sum).Sum) + (($wvRows | Measure-Object CpuSec -Sum).Sum) + (($sidecarRows | Measure-Object CpuSec -Sum).Sum)

  [pscustomobject]@{
    Timestamp    = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss')
    HostRows     = @($hostRows)
    WebViewRows  = @($wvRows | Sort-Object PrivateMB -Descending)
    SidecarRows  = @($sidecarRows | Sort-Object PrivateMB -Descending)
    HostWS       = [math]::Round($hostWS, 2)
    HostPriv     = [math]::Round($hostPriv, 2)
    WebViewCount = @($wvRows).Count
    WebViewWS    = [math]::Round($wvWS, 2)
    WebViewPriv  = [math]::Round($wvPriv, 2)
    SidecarCount = @($sidecarRows).Count
    SidecarWS    = [math]::Round($scWS, 2)
    SidecarPriv  = [math]::Round($scPriv, 2)
    TotalWS      = [math]::Round($hostWS + $wvWS + $scWS, 2)
    TotalPriv    = [math]::Round($hostPriv + $wvPriv + $scPriv, 2)
    TotalCpuSec  = [math]::Round($totalCpu, 2)
  }
}

$snap = Get-ClipFlowSnapshot
if (-not $snap) {
  Write-Host '未检测到正在运行的 ClipFlow / chenocr 进程。' -ForegroundColor Yellow
  exit 0
}

Write-Host "=== ClipFlow 内存与线程画像 [$($snap.Timestamp)] ===" -ForegroundColor Cyan
$snap.HostRows | Format-Table -AutoSize
Write-Host "=== WebView2 子进程 ($($snap.WebViewCount)) ===" -ForegroundColor Cyan
$snap.WebViewRows | Format-Table -AutoSize
if ($snap.SidecarCount -gt 0) {
  Write-Host "=== 侧车 / OCR 子进程 ($($snap.SidecarCount)) ===" -ForegroundColor Yellow
  $snap.SidecarRows | Format-Table -AutoSize
}
Write-Host ("汇总 | Host: WS={0:N2} MB, Priv={1:N2} MB | WebView2({2}): WS={3:N2} MB, Priv={4:N2} MB | Sidecars({5}): WS={6:N2} MB, Priv={7:N2} MB | TOTAL: WS={8:N2} MB, Priv={9:N2} MB" -f `
  $snap.HostWS, $snap.HostPriv, $snap.WebViewCount, $snap.WebViewWS, $snap.WebViewPriv, $snap.SidecarCount, $snap.SidecarWS, $snap.SidecarPriv, $snap.TotalWS, $snap.TotalPriv) -ForegroundColor Green

if ($SampleMinutes -gt 0) {
  Write-Host "`n开始连续采样 $SampleMinutes 分钟（每 60 秒记录一次）..." -ForegroundColor Cyan
  $startCpu = $snap.TotalCpuSec
  $timer = [Diagnostics.Stopwatch]::StartNew()
  $wsList = New-Object System.Collections.Generic.List[double]
  $privList = New-Object System.Collections.Generic.List[double]
  for ($i = 1; $i -le $SampleMinutes; $i++) {
    Start-Sleep -Seconds 60
    $cur = Get-ClipFlowSnapshot
    if (-not $cur) { throw "第 $i 分钟时 ClipFlow 进程已退出" }
    $wsList.Add($cur.TotalWS)
    $privList.Add($cur.TotalPriv)
    Write-Host ("  [{0}/{1}] HostPriv={2:N1} MB | WVPriv={3:N1} MB ({4}) | SidecarPriv={5:N1} MB ({6}) | TotalPriv={7:N1} MB | TotalWS={8:N1} MB" -f `
      $i, $SampleMinutes, $cur.HostPriv, $cur.WebViewPriv, $cur.WebViewCount, $cur.SidecarPriv, $cur.SidecarCount, $cur.TotalPriv, $cur.TotalWS)
  }
  $endSnap = Get-ClipFlowSnapshot
  $cpuDelta = [math]::Max(0, $endSnap.TotalCpuSec - $startCpu)
  $elapsed = [math]::Max(1, $timer.Elapsed.TotalSeconds)
  $normCpu = [math]::Round(100.0 * $cpuDelta / $elapsed / [Environment]::ProcessorCount, 4)
  $wsStats = $wsList | Measure-Object -Average -Maximum
  $privStats = $privList | Measure-Object -Average -Maximum
  [pscustomobject]@{
    Samples           = $SampleMinutes
    MeanTotalWS_MB    = [math]::Round($wsStats.Average, 2)
    PeakTotalWS_MB    = [math]::Round($wsStats.Maximum, 2)
    MeanTotalPriv_MB  = [math]::Round($privStats.Average, 2)
    PeakTotalPriv_MB  = [math]::Round($privStats.Maximum, 2)
    AverageCpuPercent = $normCpu
  } | Format-Table -AutoSize
}
