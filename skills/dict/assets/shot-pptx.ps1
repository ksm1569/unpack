# shot-pptx.ps1 - export PowerPoint slides as PNG and draw red boxes around screen names.
# shot.mjs runs: powershell.exe -NoProfile -ExecutionPolicy Bypass -File shot-pptx.ps1 -Job <job.json> -Out <result.json>
#   job.json    (UTF-8) { "outDir": "...", "jobs": [ { "id", "file", "page", "texts": [ ... ] } ] }
#   result.json (UTF-8) { "running": bool, "results": [ { "id", "ok", "found", "exact", "full", "crop", "note", "hits" } ] }
#   result.json is written again after every job, so the slides already shot survive when shot.mjs stops this script on its time limit.
# pidFiles: when this script starts PowerPoint itself, it writes { "pids", "owner", "work" } to each file. If the script is stopped,
#   shot.mjs reads it, ends that PowerPoint (only when it has no visible window) and removes the deck copies in "work".
# Keep this file ASCII only: Windows PowerShell 5.1 reads a BOM-less file as ANSI. Korean text comes only through the JSON files,
# and shot.mjs turns the note codes (no-powerpoint, page-out-of-range:N, open-failed: ..., failed: ...) into Korean.
# PowerShell variable names ignore case ($H is $h), so every name below differs even ignoring case.
param([string]$Job, [string]$Out)
$ErrorActionPreference = 'Stop'
$utf8 = New-Object System.Text.UTF8Encoding($false)
$spec = [IO.File]::ReadAllText($Job, $utf8) | ConvertFrom-Json
$workDir = Split-Path -Parent $Job
$outDir = [string]$spec.outDir
$results = New-Object System.Collections.ArrayList
$script:found = New-Object System.Collections.ArrayList
$script:wasRunning = $false

# write to a temp file and move it, so a stop in the middle never leaves half a file
function Save-Results {
  $json = ConvertTo-Json -InputObject @{ running = $script:wasRunning; results = $results } -Depth 5
  $tmpOut = $Out + '.tmp'
  [IO.File]::WriteAllText($tmpOut, $json, $utf8)
  if ([IO.File]::Exists($Out)) { [IO.File]::Delete($Out) }
  [IO.File]::Move($tmpOut, $Out)
}

function Add-Result($jobItem, [hashtable]$extra) {
  $entry = @{ id = [string]$jobItem.id; ok = $false; found = $false; exact = $false; full = ''; crop = ''; note = ''; hits = 0 }
  foreach ($key in $extra.Keys) { $entry[$key] = $extra[$key] }
  [void]$results.Add($entry)
  Save-Results
}

# exact match: the cell or shape text without spaces, '*' and ':' equals the wanted text.
# partial match: that text contains the wanted text (also when Find misses it because of spaces or line breaks)
function Get-Norm([string]$text) { return ($text -replace '[\s\*:]', '') }

# walk shapes (into groups); a table cell box is the table Left/Top plus the widths/heights before it,
# because text bounds inside a cell are relative to the cell
function Find-Text($shapes, [string]$want) {
  $wantNorm = Get-Norm $want
  if ($wantNorm.Length -eq 0) { return }
  foreach ($sp in $shapes) {
    try {
      if ($sp.Type -eq 6) { Find-Text $sp.GroupItems $want; continue }
      if ($sp.HasTable -eq -1) {
        $tbl = $sp.Table
        $rowCount = $tbl.Rows.Count
        $colCount = $tbl.Columns.Count
        for ($ri = 1; $ri -le $rowCount; $ri++) {
          for ($ci = 1; $ci -le $colCount; $ci++) {
            $cellRange = $tbl.Cell($ri, $ci).Shape.TextFrame.TextRange
            $cellNorm = Get-Norm ([string]$cellRange.Text)
            if ($cellNorm.Length -eq 0) { continue }
            if (($null -eq $cellRange.Find($want)) -and (-not $cellNorm.Contains($wantNorm))) { continue }
            $cellX = [double]$sp.Left
            for ($j = 1; $j -lt $ci; $j++) { $cellX += $tbl.Columns.Item($j).Width }
            $cellY = [double]$sp.Top
            for ($j = 1; $j -lt $ri; $j++) { $cellY += $tbl.Rows.Item($j).Height }
            [void]$script:found.Add(@{ x = $cellX; y = $cellY; w = [double]$tbl.Columns.Item($ci).Width; h = [double]$tbl.Rows.Item($ri).Height; exact = ($cellNorm -eq $wantNorm) })
          }
        }
        continue
      }
      if ($sp.HasTextFrame -eq -1) {
        $range = $sp.TextFrame.TextRange
        $textNorm = Get-Norm ([string]$range.Text)
        if ($textNorm.Length -eq 0) { continue }
        $hitRange = $range.Find($want)
        if ($null -eq $hitRange) {
          if (-not $textNorm.Contains($wantNorm)) { continue }
          $hitRange = $range
        }
        [void]$script:found.Add(@{ x = [double]$hitRange.BoundLeft; y = [double]$hitRange.BoundTop; w = [double]$hitRange.BoundWidth; h = [double]$hitRange.BoundHeight; exact = ($textNorm -eq $wantNorm) })
      }
    } catch { }
  }
}

function Shoot-Slide($presObj, $jobItem) {
  $pageNo = [int]$jobItem.page
  if ($pageNo -lt 1 -or $pageNo -gt $slideCount) { Add-Result $jobItem @{ note = 'page-out-of-range:' + $slideCount }; return }
  $slide = $presObj.Slides.Item($pageNo)
  $rawPng = Join-Path $workDir ([string]$jobItem.id + '-raw.png')
  $slide.Export($rawPng, 'PNG', $exportW, $exportH)
  $script:found = New-Object System.Collections.ArrayList
  foreach ($want in @($jobItem.texts)) { if ([string]$want) { Find-Text $slide.Shapes ([string]$want) } }
  # exact hits only when there are any, otherwise up to 3 partial hits
  $exactList = @($script:found | Where-Object { $_.exact })
  if ($exactList.Count -gt 0) { $useList = $exactList } else { $useList = @($script:found | Select-Object -First 3) }
  $srcImg = [System.Drawing.Image]::FromFile($rawPng)
  $bmp = New-Object System.Drawing.Bitmap($srcImg)
  $srcImg.Dispose()
  $fullPng = Join-Path $outDir ([string]$jobItem.id + '-full.png')
  $cropPng = ''
  try {
    $scaleX = $bmp.Width / $slideW
    $scaleY = $bmp.Height / $slideH
    if ($useList.Count -gt 0) {
      # red box: 6px pen, 4px margin
      $gfx = [System.Drawing.Graphics]::FromImage($bmp)
      $pen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(235, 220, 38, 38), 6)
      $uLeft = [double]::MaxValue; $uTop = [double]::MaxValue; $uRight = 0.0; $uBottom = 0.0
      foreach ($hb in $useList) {
        $bx = $hb.x * $scaleX - 4; $by = $hb.y * $scaleY - 4
        $bw = $hb.w * $scaleX + 8; $bh = $hb.h * $scaleY + 8
        $gfx.DrawRectangle($pen, [float]$bx, [float]$by, [float]$bw, [float]$bh)
        $uLeft = [math]::Min($uLeft, $bx); $uTop = [math]::Min($uTop, $by)
        $uRight = [math]::Max($uRight, $bx + $bw); $uBottom = [math]::Max($uBottom, $by + $bh)
      }
      $pen.Dispose()
      $gfx.Dispose()
      # crop: the union of the boxes in the middle, at least 40% of the width and 30% of the height
      $cropW = [math]::Floor([math]::Min($bmp.Width, [math]::Max(($uRight - $uLeft) + 48, $bmp.Width * 0.4)))
      $cropH = [math]::Floor([math]::Min($bmp.Height, [math]::Max(($uBottom - $uTop) + 48, $bmp.Height * 0.3)))
      $cropX = [math]::Floor([math]::Max(0, [math]::Min(($uLeft + $uRight) / 2 - $cropW / 2, $bmp.Width - $cropW)))
      $cropY = [math]::Floor([math]::Max(0, [math]::Min(($uTop + $uBottom) / 2 - $cropH / 2, $bmp.Height - $cropH)))
      $rect = New-Object System.Drawing.Rectangle([int]$cropX, [int]$cropY, [int]$cropW, [int]$cropH)
      $cropBmp = $bmp.Clone($rect, $bmp.PixelFormat)
      $cropPng = Join-Path $outDir ([string]$jobItem.id + '-crop.png')
      $cropBmp.Save($cropPng, [System.Drawing.Imaging.ImageFormat]::Png)
      $cropBmp.Dispose()
    }
    # the whole slide at most 1200px wide (the crop above keeps the export size)
    if ($bmp.Width -gt 1200) {
      $smallW = 1200
      $smallH = [int][math]::Round($bmp.Height * 1200 / $bmp.Width)
      $smallBmp = New-Object System.Drawing.Bitmap($smallW, $smallH)
      $smallGfx = [System.Drawing.Graphics]::FromImage($smallBmp)
      $smallGfx.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
      $smallGfx.DrawImage($bmp, 0, 0, $smallW, $smallH)
      $smallGfx.Dispose()
      $smallBmp.Save($fullPng, [System.Drawing.Imaging.ImageFormat]::Png)
      $smallBmp.Dispose()
    } else { $bmp.Save($fullPng, [System.Drawing.Imaging.ImageFormat]::Png) }
  } finally { $bmp.Dispose() }
  Remove-Item -LiteralPath $rawPng -Force -ErrorAction SilentlyContinue
  Add-Result $jobItem @{ ok = $true; found = ($useList.Count -gt 0); exact = ($exactList.Count -gt 0); full = $fullPng; crop = $cropPng; hits = $useList.Count }
}

# PowerPoint has one process: if it already runs (the user may be working in it), open our copy inside it without a window
# and never Quit it. A PowerPoint started here is closed at the end, but only when no presentation and no window is left
# (the user may have started working in the same PowerPoint meanwhile).
$script:wasRunning = @(Get-Process POWERPNT -ErrorAction SilentlyContinue).Count -gt 0
# load System.Drawing before PowerPoint starts, so a failure here never leaves a PowerPoint behind
try { Add-Type -AssemblyName System.Drawing } catch {
  foreach ($jobItem in @($spec.jobs)) { Add-Result $jobItem @{ note = 'failed: ' + $_.Exception.Message } }
  exit 0
}
$app = $null
try { $app = New-Object -ComObject PowerPoint.Application } catch { $app = $null }
if ($null -eq $app) {
  foreach ($jobItem in @($spec.jobs)) { Add-Result $jobItem @{ note = 'no-powerpoint' } }
  exit 0
}
$markFiles = New-Object System.Collections.ArrayList
$oldAlerts = $null
$copies = New-Object System.Collections.ArrayList
$deckNo = 0
try {
  if (-not $script:wasRunning) {
    $pptPids = @(Get-Process POWERPNT -ErrorAction SilentlyContinue | ForEach-Object { $_.Id })
    $markJson = ConvertTo-Json -InputObject @{ pids = $pptPids; owner = $PID; work = $workDir } -Compress
    foreach ($markPath in @($spec.pidFiles)) {
      if ([string]$markPath) { try { [IO.File]::WriteAllText([string]$markPath, $markJson, $utf8); [void]$markFiles.Add([string]$markPath) } catch { } }
    }
  }
  # no hidden dialog may stop the run: ppAlertsNone (1), set back at the end
  try { $oldAlerts = $app.DisplayAlerts; $app.DisplayAlerts = 1 } catch { }
  foreach ($group in @($spec.jobs | Group-Object -Property file)) {
    $deckNo++
    # open a copy in the work folder so the original file is never locked: ReadOnly, not Untitled, no window
    $copy = Join-Path $workDir ('deck' + $deckNo + [IO.Path]::GetExtension([string]$group.Name))
    $pres = $null
    try {
      Copy-Item -LiteralPath ([string]$group.Name) -Destination $copy -Force
      [void]$copies.Add($copy)
      try { Unblock-File -LiteralPath $copy } catch { }
      $pres = $app.Presentations.Open($copy, -1, 0, 0)
    } catch {
      foreach ($jobItem in @($group.Group)) { Add-Result $jobItem @{ note = 'open-failed: ' + $_.Exception.Message } }
      continue
    }
    try {
      $slideW = [double]$pres.PageSetup.SlideWidth
      $slideH = [double]$pres.PageSetup.SlideHeight
      $exportW = 2000
      $exportH = [int][math]::Round($exportW * $slideH / $slideW)
      $slideCount = $pres.Slides.Count
      foreach ($jobItem in @($group.Group)) {
        try { Shoot-Slide $pres $jobItem } catch { Add-Result $jobItem @{ note = 'failed: ' + $_.Exception.Message } }
      }
    } finally {
      $pres.Close()
      [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($pres)
    }
  }
} finally {
  if ($null -ne $oldAlerts) { try { $app.DisplayAlerts = $oldAlerts } catch { } }
  if (-not $script:wasRunning) {
    try { if ($app.Presentations.Count -eq 0 -and $app.Windows.Count -eq 0 -and $app.Visible -ne -1) { $app.Quit() } } catch { }
  }
  [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($app)
  [GC]::Collect()
  [GC]::WaitForPendingFinalizers()
  foreach ($copyPath in $copies) {
    for ($attempt = 0; $attempt -lt 10; $attempt++) {
      try { Remove-Item -LiteralPath $copyPath -Force; break } catch { Start-Sleep -Milliseconds 300 }
    }
  }
  foreach ($markPath in $markFiles) { try { [IO.File]::Delete($markPath) } catch { } }
  Save-Results
}
