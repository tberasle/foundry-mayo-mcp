<#
.SYNOPSIS
  Renders a non-destructive Visual QA overlay JPEG over a battle/space map showing
  walls/doors, light radii, token positions, GM map notes, start area, and teleport regions.

.DESCRIPTION
  Zero-dependency Windows PowerShell 5.1 script using System.Drawing.
  Never modifies the source map image.
#>
param(
  [string]$ImagePath = "",

  [string]$OverlayJsonPath = "",

  [string]$ContactSheetJsonPath = "",

  [Parameter(Mandatory = $true)]
  [string]$OutputPath,

  [int]$MaxEdge = 1600,

  [ValidateRange(60, 100)]
  [int]$JpegQuality = 88,

  [switch]$GridOnly,

  [switch]$ShowGrid,

  [ValidateRange(0.05, 0.5)]
  [double]$GridStep = 0.10,

  [ValidateRange(0.01, 0.25)]
  [double]$MinorStep = 0.05
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

Add-Type -AssemblyName System.Drawing

if (-not [string]::IsNullOrWhiteSpace($ContactSheetJsonPath)) {
  if (-not (Test-Path -LiteralPath $ContactSheetJsonPath)) {
    throw "ContactSheetJsonPath not found: $ContactSheetJsonPath"
  }
  $items = @(Get-Content -LiteralPath $ContactSheetJsonPath -Raw -Encoding UTF8 | ConvertFrom-Json)
  if ($items.Count -eq 0) {
    throw "ContactSheetJsonPath contains no items."
  }
  $cols = if ($items.Count -le 2) { $items.Count } elseif ($items.Count -le 4) { 2 } else { 3 }
  $rows = [int][Math]::Ceiling($items.Count / [double]$cols)
  $tileW = 760
  $tileH = 540
  $pad = 14
  $labelH = 30
  $sheetW = $cols * $tileW + ($cols + 1) * $pad
  $sheetH = $rows * ($tileH + $labelH) + ($rows + 1) * $pad

  $outDir = Split-Path -Parent $OutputPath
  if ($outDir -and -not (Test-Path -LiteralPath $outDir)) {
    New-Item -ItemType Directory -Path $outDir -Force | Out-Null
  }

  $bmp = New-Object System.Drawing.Bitmap($sheetW, $sheetH)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $font = New-Object System.Drawing.Font("Segoe UI", 12, [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
  $bgBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 14, 18, 28))
  $cardBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 22, 28, 42))
  $fgBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::White)
  try {
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $g.FillRectangle($bgBrush, 0, 0, $sheetW, $sheetH)

    for ($idx = 0; $idx -lt $items.Count; $idx++) {
      $it = $items[$idx]
      $c = $idx % $cols
      $r = [int][Math]::Floor($idx / $cols)
      $x0 = $pad + $c * ($tileW + $pad)
      $y0 = $pad + $r * ($tileH + $labelH + $pad)
      $g.FillRectangle($cardBrush, $x0, $y0, $tileW, $tileH + $labelH)
      $lbl = if ($it.label) { [string]$it.label } else { "Tile $($idx + 1)" }
      $g.DrawString($lbl, $font, $fgBrush, [float]($x0 + 8), [float]($y0 + 7))

      $p = [string]$it.path
      if ($p -and (Test-Path -LiteralPath $p)) {
        $tileImg = [System.Drawing.Image]::FromFile($p)
        try {
          $scale = [Math]::Min($tileW / [double]$tileImg.Width, $tileH / [double]$tileImg.Height)
          $dw = [int][Math]::Round($tileImg.Width * $scale)
          $dh = [int][Math]::Round($tileImg.Height * $scale)
          $dx = $x0 + [int][Math]::Floor(($tileW - $dw) / 2)
          $dy = $y0 + $labelH + [int][Math]::Floor(($tileH - $dh) / 2)
          $g.DrawImage($tileImg, $dx, $dy, $dw, $dh)
        } finally {
          $tileImg.Dispose()
        }
      }
    }

    $jpegCodec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() |
      Where-Object { $_.MimeType -eq "image/jpeg" } |
      Select-Object -First 1
    $encParams = New-Object System.Drawing.Imaging.EncoderParameters(1)
    $encParams.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter(
      [System.Drawing.Imaging.Encoder]::Quality,
      [long]$JpegQuality
    )
    try {
      $bmp.Save($OutputPath, $jpegCodec, $encParams)
    } finally {
      $encParams.Dispose()
    }
  } finally {
    $fgBrush.Dispose()
    $cardBrush.Dispose()
    $bgBrush.Dispose()
    $font.Dispose()
    $g.Dispose()
    $bmp.Dispose()
  }

  $outFile = Get-Item -LiteralPath $OutputPath
  [ordered]@{
    status = "ok"
    output = $outFile.FullName
    width  = $sheetW
    height = $sheetH
    tiles  = $items.Count
    sizeKB = [Math]::Round($outFile.Length / 1KB, 1)
  } | ConvertTo-Json -Depth 3 -Compress
  exit 0
}

if ([string]::IsNullOrWhiteSpace($ImagePath) -or -not (Test-Path -LiteralPath $ImagePath)) {
  throw "ImagePath not found: $ImagePath"
}
if (-not $GridOnly) {
  if ([string]::IsNullOrWhiteSpace($OverlayJsonPath)) {
    throw "OverlayJsonPath is required unless -GridOnly is set."
  }
  if (-not (Test-Path -LiteralPath $OverlayJsonPath)) {
    throw "OverlayJsonPath not found: $OverlayJsonPath"
  }
}

function Parse-HexColor([string]$hex, [int]$alpha = 255) {
  if ([string]::IsNullOrWhiteSpace($hex)) {
    return [System.Drawing.Color]::FromArgb($alpha, 255, 255, 255)
  }
  $clean = $hex.Trim().TrimStart('#')
  if ($clean.Length -eq 3) {
    $clean = "$($clean[0])$($clean[0])$($clean[1])$($clean[1])$($clean[2])$($clean[2])"
  }
  if ($clean.Length -ne 6) {
    return [System.Drawing.Color]::FromArgb($alpha, 255, 255, 255)
  }
  $r = [Convert]::ToInt32($clean.Substring(0, 2), 16)
  $g = [Convert]::ToInt32($clean.Substring(2, 2), 16)
  $b = [Convert]::ToInt32($clean.Substring(4, 2), 16)
  return [System.Drawing.Color]::FromArgb($alpha, $r, $g, $b)
}

function Draw-LabelPill($g, [string]$text, [float]$cx, [float]$cy, $font, $textColor, $bgColor) {
  if ([string]::IsNullOrWhiteSpace($text)) { return }
  $short = if ($text.Length -gt 28) { $text.Substring(0, 27) + [char]0x2026 } else { $text }
  $sz = $g.MeasureString($short, $font)
  $px = [float]($cx - ($sz.Width / 2.0))
  $py = [float]$cy
  $bgBrush = New-Object System.Drawing.SolidBrush($bgColor)
  $fgBrush = New-Object System.Drawing.SolidBrush($textColor)
  try {
    $g.FillRectangle($bgBrush, $px - 3, $py - 1, $sz.Width + 6, $sz.Height + 2)
    $g.DrawString($short, $font, $fgBrush, $px, $py)
  } finally {
    $bgBrush.Dispose()
    $fgBrush.Dispose()
  }
}

function Get-Prop($obj, [string]$name, $default = $null) {
  if ($null -eq $obj) { return $default }
  $prop = $obj.PSObject.Properties[$name]
  if ($null -eq $prop -or $null -eq $prop.Value) { return $default }
  return $prop.Value
}

function Draw-CoordinateGrid($g, [int]$outW, [int]$outH, [double]$majorStep, [double]$minorStep, $font) {
  $minorPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(95, 255, 255, 255), 1.0)
  $minorPen.DashStyle = [System.Drawing.Drawing2D.DashStyle]::Dash
  $haloPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(115, 0, 0, 0), 3.0)
  $majorPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(185, 56, 189, 248), 1.5)
  $axisBg = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(215, 10, 14, 24))
  $axisFg = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 125, 211, 252))
  $stampBg = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(150, 10, 14, 24))
  $stampFg = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(225, 186, 230, 253))
  $legendFg = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::White)
  try {
    # Minor lines (skipping multiples of majorStep)
    if ($minorStep -gt 0 -and $minorStep -lt $majorStep) {
      for ($k = 1; ; $k++) {
        $t = [Math]::Round($k * $minorStep, 4)
        if ($t -ge 0.9999) { break }
        $rem = $t - ([Math]::Round($t / $majorStep) * $majorStep)
        if ([Math]::Abs($rem) -lt 0.0005) { continue }
        $x = [float]($t * $outW)
        $y = [float]($t * $outH)
        $g.DrawLine($minorPen, $x, 0, $x, $outH)
        $g.DrawLine($minorPen, 0, $y, $outW, $y)
      }
    }

    # Major lines
    for ($k = 1; ; $k++) {
      $t = [Math]::Round($k * $majorStep, 4)
      if ($t -ge 0.9999) { break }
      $x = [float]($t * $outW)
      $y = [float]($t * $outH)
      $g.DrawLine($haloPen, $x, 0, $x, $outH)
      $g.DrawLine($majorPen, $x, 0, $x, $outH)
      $g.DrawLine($haloPen, 0, $y, $outW, $y)
      $g.DrawLine($majorPen, 0, $y, $outW, $y)
    }

    # Edge axis labels on all 4 edges
    $drawAxisPill = {
      param([string]$text, [float]$cx, [float]$cy)
      $sz = $g.MeasureString($text, $font)
      $px = [float]($cx - ($sz.Width / 2.0))
      $py = [float]($cy - ($sz.Height / 2.0))
      $maxX = [float][Math]::Max(2.0, $outW - $sz.Width - 6.0)
      $maxY = [float][Math]::Max(2.0, $outH - $sz.Height - 4.0)
      if ($px -lt 2.0) { $px = 2.0 } elseif ($px -gt $maxX) { $px = $maxX }
      if ($py -lt 2.0) { $py = 2.0 } elseif ($py -gt $maxY) { $py = $maxY }
      $g.FillRectangle($axisBg, $px - 2, $py - 1, $sz.Width + 4, $sz.Height + 2)
      $g.DrawString($text, $font, $axisFg, $px, $py)
    }

    for ($k = 1; ; $k++) {
      $t = [Math]::Round($k * $majorStep, 4)
      if ($t -ge 0.9999) { break }
      $lbl = $t.ToString("0.0", [System.Globalization.CultureInfo]::InvariantCulture)
      $x = [float]($t * $outW)
      $y = [float]($t * $outH)
      & $drawAxisPill $lbl $x 12.0
      & $drawAxisPill $lbl $x ([float]($outH - 12.0))
      & $drawAxisPill $lbl 18.0 $y
      & $drawAxisPill $lbl ([float]($outW - 18.0)) $y
    }

    # Subtle interior intersection stamps every 0.20 (0.2, 0.4, 0.6, 0.8)
    $stamps = @(0.2, 0.4, 0.6, 0.8)
    foreach ($sx in $stamps) {
      foreach ($sy in $stamps) {
        $lbl = ($sx.ToString(".0", [System.Globalization.CultureInfo]::InvariantCulture)) + "," + ($sy.ToString(".0", [System.Globalization.CultureInfo]::InvariantCulture))
        $sz = $g.MeasureString($lbl, $font)
        $px = [float](($sx * $outW) + 3.0)
        $py = [float](($sy * $outH) + 3.0)
        $g.FillRectangle($stampBg, $px - 2, $py - 1, $sz.Width + 4, $sz.Height + 2)
        $g.DrawString($lbl, $font, $stampFg, $px, $py)
      }
    }

    # Compact top-left legend pill
    $legendText = "COORD GRID (0.0-1.0) | X -> | Y v | Major $($majorStep.ToString('0.00', [System.Globalization.CultureInfo]::InvariantCulture)) / Minor $($minorStep.ToString('0.00', [System.Globalization.CultureInfo]::InvariantCulture))"
    $lSz = $g.MeasureString($legendText, $font)
    $g.FillRectangle($axisBg, 6, 26, [float]($lSz.Width + 10), [float]($lSz.Height + 4))
    $g.DrawString($legendText, $font, $legendFg, 11, 28)
  } finally {
    $minorPen.Dispose()
    $haloPen.Dispose()
    $majorPen.Dispose()
    $axisBg.Dispose()
    $axisFg.Dispose()
    $stampBg.Dispose()
    $stampFg.Dispose()
    $legendFg.Dispose()
  }
}

$overlay = $null
if (-not $GridOnly) {
  $rawJson = [System.IO.File]::ReadAllText((Resolve-Path -LiteralPath $OverlayJsonPath).Path, [System.Text.Encoding]::UTF8)
  if ($rawJson.Length -gt 0 -and $rawJson[0] -eq [char]0xFEFF) {
    $rawJson = $rawJson.Substring(1)
  }
  $overlay = $rawJson | ConvertFrom-Json
}

$outDir = Split-Path -Parent $OutputPath
if ($outDir -and -not (Test-Path -LiteralPath $outDir)) {
  New-Item -ItemType Directory -Force -Path $outDir | Out-Null
}

$wallColors = @{
  "wall"           = "#ffffff"
  "door"           = "#f59e0b"
  "locked-door"    = "#ef4444"
  "secret-door"    = "#a855f7"
  "window"         = "#22d3ee"
  "terrain-canopy" = "#22c55e"
  "terrain-cliff"  = "#b45309"
}

$noteColors = @{
  "start"     = "#22c55e"
  "area"      = "#38bdf8"
  "loot"      = "#facc15"
  "hazard"    = "#fb923c"
  "encounter" = "#ef4444"
  "secret"    = "#c084fc"
}

$OutputPath = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutputPath)
$inFull = (Resolve-Path -LiteralPath $ImagePath).Path
$inBytes = [System.IO.File]::ReadAllBytes($inFull)
$inMs = New-Object System.IO.MemoryStream(,$inBytes)
try {
  $tmpImg = [System.Drawing.Image]::FromStream($inMs)
  try {
    $src = New-Object System.Drawing.Bitmap($tmpImg)
  } finally {
    $tmpImg.Dispose()
  }
} finally {
  $inMs.Dispose()
}
$bmp = $null
$g = $null
$labelFont = $null
$legendFont = $null

try {
  $srcW = [double]$src.Width
  $srcH = [double]$src.Height
  $longEdge = [Math]::Max($srcW, $srcH)
  $scale = if ($MaxEdge -gt 0 -and $longEdge -gt $MaxEdge) { $MaxEdge / $longEdge } else { 1.0 }
  $outW = [Math]::Max(64, [int][Math]::Round($srcW * $scale))
  $outH = [Math]::Max(64, [int][Math]::Round($srcH * $scale))

  $bmp = New-Object System.Drawing.Bitmap($outW, $outH, [System.Drawing.Imaging.PixelFormat]::Format24bppRgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit
  $g.DrawImage($src, 0, 0, $outW, $outH)

  $fontScale = [Math]::Max(0.75, [Math]::Min(1.25, $outW / 1200.0))
  $labelFont = New-Object System.Drawing.Font("Segoe UI", [float](9.0 * $fontScale), [System.Drawing.FontStyle]::Bold)
  $legendFont = New-Object System.Drawing.Font("Segoe UI", [float](8.5 * $fontScale), [System.Drawing.FontStyle]::Bold)
  $labelBg = [System.Drawing.Color]::FromArgb(190, 10, 14, 24)

  if ($GridOnly -or $ShowGrid) {
    Draw-CoordinateGrid $g $outW $outH $GridStep $MinorStep $legendFont
  }

  if (-not $GridOnly) {
  $sceneW = [double](Get-Prop $overlay "sceneWidth" $srcW)
  $sceneH = [double](Get-Prop $overlay "sceneHeight" $srcH)
  if ($sceneW -le 0) { $sceneW = $srcW }
  if ($sceneH -le 0) { $sceneH = $srcH }
  $gridDist = [double](Get-Prop $overlay "gridDistance" 5)
  $gridSize = [double](Get-Prop $overlay "gridSize" 100)
  if ($gridDist -le 0) { $gridDist = 5 }

  # 1. Lights (dim dashed, bright solid)
  $lights = @(Get-Prop $overlay "lights" @())
  foreach ($l in $lights) {
    if ($null -eq $l) { continue }
    $lx = [double](Get-Prop $l "x" 0.5) * $outW
    $ly = [double](Get-Prop $l "y" 0.5) * $outH
    $brightFt = [double](Get-Prop $l "bright" 14)
    $dimFt = [double](Get-Prop $l "dim" 28)
    $hex = [string](Get-Prop $l "color" "#38bdf8")

    $rxDim = [float]((($dimFt / $gridDist) * $gridSize / $sceneW) * $outW)
    $ryDim = [float]((($dimFt / $gridDist) * $gridSize / $sceneH) * $outH)
    $rxBright = [float]((($brightFt / $gridDist) * $gridSize / $sceneW) * $outW)
    $ryBright = [float]((($brightFt / $gridDist) * $gridSize / $sceneH) * $outH)

    if ($rxDim -gt 2 -and $ryDim -gt 2) {
      $fillColor = Parse-HexColor $hex 28
      $strokeColor = Parse-HexColor $hex 150
      $fillBrush = New-Object System.Drawing.SolidBrush($fillColor)
      $dimPen = New-Object System.Drawing.Pen($strokeColor, 1.5)
      $dimPen.DashStyle = [System.Drawing.Drawing2D.DashStyle]::Dash
      try {
        $g.FillEllipse($fillBrush, [float]($lx - $rxDim), [float]($ly - $ryDim), [float]($rxDim * 2), [float]($ryDim * 2))
        $g.DrawEllipse($dimPen, [float]($lx - $rxDim), [float]($ly - $ryDim), [float]($rxDim * 2), [float]($ryDim * 2))
      } finally {
        $fillBrush.Dispose()
        $dimPen.Dispose()
      }
    }
    if ($rxBright -gt 2 -and $ryBright -gt 2) {
      $brightPen = New-Object System.Drawing.Pen((Parse-HexColor $hex 200), 1.5)
      try {
        $g.DrawEllipse($brightPen, [float]($lx - $rxBright), [float]($ly - $ryBright), [float]($rxBright * 2), [float]($ryBright * 2))
      } finally {
        $brightPen.Dispose()
      }
    }
  }

  # 2. Teleport / Link Regions
  $regions = @(Get-Prop $overlay "regions" @())
  foreach ($r in $regions) {
    if ($null -eq $r) { continue }
    $zone = Get-Prop $r "zone" $null
    if ($null -eq $zone) { continue }
    $zType = [string](Get-Prop $zone "type" "rectangle")
    $rColor = [string](Get-Prop $r "color" "#a855f7")
    $rLabel = [string](Get-Prop $r "label" "")
    $rDashed = [bool](Get-Prop $r "dashed" $false)

    $fillAlpha = if ($rDashed) { 36 } else { 60 }
    $fillBrush = New-Object System.Drawing.SolidBrush((Parse-HexColor $rColor $fillAlpha))
    $borderPen = New-Object System.Drawing.Pen((Parse-HexColor $rColor 235), 2.5)
    if ($rDashed) { $borderPen.DashStyle = [System.Drawing.Drawing2D.DashStyle]::Dash }
    try {
      $cx = 0.0
      $cy = 0.0
      if ($zType -eq "ellipse") {
        $cx = [double](Get-Prop $zone "x" 0.5) * $outW
        $cy = [double](Get-Prop $zone "y" 0.5) * $outH
        $rx = [double](Get-Prop $zone "radiusX" 0.04) * $outW
        $ry = [double](Get-Prop $zone "radiusY" 0.04) * $outH
        $g.FillEllipse($fillBrush, [float]($cx - $rx), [float]($cy - $ry), [float]($rx * 2), [float]($ry * 2))
        $g.DrawEllipse($borderPen, [float]($cx - $rx), [float]($cy - $ry), [float]($rx * 2), [float]($ry * 2))
      } elseif ($zType -eq "polygon") {
        $pts = @(Get-Prop $zone "points" @())
        if ($pts.Count -ge 3) {
          $pf = New-Object System.Drawing.PointF[] $pts.Count
          $sumX = 0.0; $sumY = 0.0
          for ($i = 0; $i -lt $pts.Count; $i++) {
            $px = [float]([double](Get-Prop $pts[$i] "x" 0) * $outW)
            $py = [float]([double](Get-Prop $pts[$i] "y" 0) * $outH)
            $pf[$i] = New-Object System.Drawing.PointF($px, $py)
            $sumX += $px; $sumY += $py
          }
          $g.FillPolygon($fillBrush, $pf)
          $g.DrawPolygon($borderPen, $pf)
          $cx = $sumX / $pts.Count
          $cy = $sumY / $pts.Count
        }
      } else {
        $cx = [double](Get-Prop $zone "x" 0.5) * $outW
        $cy = [double](Get-Prop $zone "y" 0.5) * $outH
        $rw = [double](Get-Prop $zone "width" 0.08) * $outW
        $rh = [double](Get-Prop $zone "height" 0.08) * $outH
        $g.FillRectangle($fillBrush, [float]($cx - $rw / 2), [float]($cy - $rh / 2), [float]$rw, [float]$rh)
        $g.DrawRectangle($borderPen, [float]($cx - $rw / 2), [float]($cy - $rh / 2), [float]$rw, [float]$rh)
      }
      if (-not [string]::IsNullOrWhiteSpace($rLabel)) {
        Draw-LabelPill $g $rLabel ([float]$cx) ([float]($cy - 10)) $labelFont (Parse-HexColor $rColor 255) $labelBg
      }
    } finally {
      $fillBrush.Dispose()
      $borderPen.Dispose()
    }
  }

  # 3. Walls / Polylines
  $wallWidth = [float][Math]::Max(2.5, $outW / 420.0)
  $polylines = @(Get-Prop $overlay "polylines" @())
  foreach ($pl in $polylines) {
    if ($null -eq $pl) { continue }
    $pts = @(Get-Prop $pl "points" @())
    if ($pts.Count -lt 2) { continue }
    $wType = [string](Get-Prop $pl "type" "wall")
    $hex = if ($wallColors.ContainsKey($wType)) { $wallColors[$wType] } else { "#ffffff" }
    $closed = [bool](Get-Prop $pl "closed" $false)
    $outlinePen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(200, 0, 0, 0), [float]($wallWidth + 2.0))
    $linePen = New-Object System.Drawing.Pen((Parse-HexColor $hex 240), $wallWidth)
    try {
      for ($i = 0; $i -lt $pts.Count - 1; $i++) {
        $p1 = $pts[$i]; $p2 = $pts[$i + 1]
        $x1 = [float]([double]$p1[0] * $outW); $y1 = [float]([double]$p1[1] * $outH)
        $x2 = [float]([double]$p2[0] * $outW); $y2 = [float]([double]$p2[1] * $outH)
        $g.DrawLine($outlinePen, $x1, $y1, $x2, $y2)
        $g.DrawLine($linePen, $x1, $y1, $x2, $y2)
      }
      if ($closed -and $pts.Count -ge 3) {
        $p1 = $pts[$pts.Count - 1]; $p2 = $pts[0]
        $x1 = [float]([double]$p1[0] * $outW); $y1 = [float]([double]$p1[1] * $outH)
        $x2 = [float]([double]$p2[0] * $outW); $y2 = [float]([double]$p2[1] * $outH)
        $g.DrawLine($outlinePen, $x1, $y1, $x2, $y2)
        $g.DrawLine($linePen, $x1, $y1, $x2, $y2)
      }
    } finally {
      $outlinePen.Dispose()
      $linePen.Dispose()
    }
  }

  $walls = @(Get-Prop $overlay "walls" @())
  if ($walls.Count -gt 0) {
    $outlinePen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(200, 0, 0, 0), [float]($wallWidth + 2.0))
    $pensByType = @{}
    try {
      foreach ($w in $walls) {
        if ($null -eq $w) { continue }
        $wType = [string](Get-Prop $w "type" "wall")
        if (-not $pensByType.ContainsKey($wType)) {
          $hex = if ($wallColors.ContainsKey($wType)) { $wallColors[$wType] } else { "#ffffff" }
          $pensByType[$wType] = New-Object System.Drawing.Pen((Parse-HexColor $hex 240), $wallWidth)
        }
        $linePen = $pensByType[$wType]
        $x1 = [float]([double](Get-Prop $w "x1" 0) * $outW)
        $y1 = [float]([double](Get-Prop $w "y1" 0) * $outH)
        $x2 = [float]([double](Get-Prop $w "x2" 0) * $outW)
        $y2 = [float]([double](Get-Prop $w "y2" 0) * $outH)
        $g.DrawLine($outlinePen, $x1, $y1, $x2, $y2)
        $g.DrawLine($linePen, $x1, $y1, $x2, $y2)
      }
    } finally {
      $outlinePen.Dispose()
      foreach ($pen in $pensByType.Values) { $pen.Dispose() }
    }
  }

  # 4. Notes & Start Area (diamonds)
  $diaSize = [float][Math]::Max(8.0, $outW / 120.0)
  $drawDiamond = {
    param([double]$nx, [double]$ny, [string]$hex, [string]$lbl)
    $cx = [float]($nx * $outW)
    $cy = [float]($ny * $outH)
    $pts = New-Object System.Drawing.PointF[] 4
    $pts[0] = New-Object System.Drawing.PointF($cx, ($cy - $diaSize))
    $pts[1] = New-Object System.Drawing.PointF(($cx + $diaSize), $cy)
    $pts[2] = New-Object System.Drawing.PointF($cx, ($cy + $diaSize))
    $pts[3] = New-Object System.Drawing.PointF(($cx - $diaSize), $cy)
    $brush = New-Object System.Drawing.SolidBrush((Parse-HexColor $hex 220))
    $pen = New-Object System.Drawing.Pen([System.Drawing.Color]::Black, 1.8)
    try {
      $g.FillPolygon($brush, $pts)
      $g.DrawPolygon($pen, $pts)
    } finally {
      $brush.Dispose()
      $pen.Dispose()
    }
    if (-not [string]::IsNullOrWhiteSpace($lbl)) {
      Draw-LabelPill $g $lbl $cx ($cy + $diaSize + 2) $labelFont (Parse-HexColor $hex 255) $labelBg
    }
  }

  $startArea = Get-Prop $overlay "startArea" $null
  if ($null -ne $startArea) {
    & $drawDiamond ([double](Get-Prop $startArea "x" 0.5)) ([double](Get-Prop $startArea "y" 0.5)) "#22c55e" ([string](Get-Prop $startArea "label" "Start"))
  }

  $notes = @(Get-Prop $overlay "notes" @())
  foreach ($n in $notes) {
    if ($null -eq $n) { continue }
    $preset = [string](Get-Prop $n "preset" "area")
    $tint = [string](Get-Prop $n "iconTint" "")
    if ([string]::IsNullOrWhiteSpace($tint)) {
      $tint = if ($noteColors.ContainsKey($preset)) { $noteColors[$preset] } else { "#38bdf8" }
    }
    & $drawDiamond ([double](Get-Prop $n "x" 0.5)) ([double](Get-Prop $n "y" 0.5)) $tint ([string](Get-Prop $n "label" ""))
  }

  # 5. Tokens (filled circles)
  $tokRad = [float][Math]::Max(8.0, $outW / 115.0)
  $tokens = @(Get-Prop $overlay "tokens" @())
  foreach ($t in $tokens) {
    if ($null -eq $t) { continue }
    $cx = [float]([double](Get-Prop $t "x" 0.5) * $outW)
    $cy = [float]([double](Get-Prop $t "y" 0.5) * $outH)
    $disp = [int](Get-Prop $t "disposition" 0)
    $hidden = [bool](Get-Prop $t "hidden" $false)
    $tName = [string](Get-Prop $t "name" "")
    $hex = if ($disp -ge 1) { "#22c55e" } elseif ($disp -le -1) { "#ef4444" } else { "#f59e0b" }

    $brush = New-Object System.Drawing.SolidBrush((Parse-HexColor $hex 225))
    $pen = New-Object System.Drawing.Pen([System.Drawing.Color]::White, 2.0)
    if ($hidden) {
      $pen.DashStyle = [System.Drawing.Drawing2D.DashStyle]::Dash
    }
    try {
      $g.FillEllipse($brush, [float]($cx - $tokRad), [float]($cy - $tokRad), [float]($tokRad * 2), [float]($tokRad * 2))
      $g.DrawEllipse($pen, [float]($cx - $tokRad), [float]($cy - $tokRad), [float]($tokRad * 2), [float]($tokRad * 2))
    } finally {
      $brush.Dispose()
      $pen.Dispose()
    }
    if (-not [string]::IsNullOrWhiteSpace($tName)) {
      $tag = if ($hidden) { "[H] $tName" } else { $tName }
      Draw-LabelPill $g $tag $cx ($cy - $tokRad - 18) $labelFont ([System.Drawing.Color]::White) $labelBg
    }
  }

  # 6. Legend bar (top-left)
  $legendText = "QA: Walls(W) Door(Amber) Locked(Red) Secret(Violet) Win(Cyan) | Tokens(Circle, dashed=Hidden) | Notes(Diamond) | Lights(Dash=Dim) | Regions(Tint)"
  $lSz = $g.MeasureString($legendText, $legendFont)
  $lBg = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(200, 10, 14, 24))
  $lFg = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::White)
  try {
    $g.FillRectangle($lBg, 8, 8, [float]($lSz.Width + 14), [float]($lSz.Height + 8))
    $g.DrawString($legendText, $legendFont, $lFg, 15, 12)
  } finally {
    $lBg.Dispose()
    $lFg.Dispose()
  }
  } # end if (-not $GridOnly)

  # Save JPEG
  $jpegCodec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() |
    Where-Object { $_.MimeType -eq "image/jpeg" } |
    Select-Object -First 1
  $encParams = New-Object System.Drawing.Imaging.EncoderParameters(1)
  $encParams.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter(
    [System.Drawing.Imaging.Encoder]::Quality,
    [long]$JpegQuality
  )
  try {
    $bmp.Save($OutputPath, $jpegCodec, $encParams)
  } finally {
    $encParams.Dispose()
  }
} finally {
  if ($null -ne $labelFont) { $labelFont.Dispose() }
  if ($null -ne $legendFont) { $legendFont.Dispose() }
  if ($null -ne $g) { $g.Dispose() }
  if ($null -ne $bmp) { $bmp.Dispose() }
  $src.Dispose()
}

$outFile = Get-Item -LiteralPath $OutputPath
[ordered]@{
  status   = "ok"
  output   = $outFile.FullName
  width    = $outW
  height   = $outH
  sizeKB   = [Math]::Round($outFile.Length / 1KB, 1)
  gridOnly = [bool]$GridOnly
} | ConvertTo-Json -Depth 3 -Compress
