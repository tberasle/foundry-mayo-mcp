<#
.SYNOPSIS
  Batch celestial-body connected-component snapper for space/orbit teleport ellipses (--snap-regions).
  Zero-dependency Windows PowerShell 5.1 script using System.Drawing + LockBits.

.PARAMETER RequestJsonPath
  JSON file containing an array of scene requests:
  [{ "key": "...", "imagePath": "...",
     "regions": [{ "id": "...", "x": 0.62, "y": 0.50, "radiusX": 0.16, "radiusY": 0.16 }] }]
#>
param(
  [Parameter(Mandatory = $true)]
  [string]$RequestJsonPath
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

if (-not (Test-Path -LiteralPath $RequestJsonPath)) {
  throw "RequestJsonPath not found: $RequestJsonPath"
}

Add-Type -AssemblyName System.Drawing

$raw = [System.IO.File]::ReadAllText((Resolve-Path -LiteralPath $RequestJsonPath).Path, [System.Text.Encoding]::UTF8)
if ($raw.Length -gt 0 -and $raw[0] -eq [char]0xFEFF) { $raw = $raw.Substring(1) }
$parsed = ConvertFrom-Json -InputObject $raw
$requests = @(if ($parsed -is [System.Array]) { $parsed } elseif ($null -ne $parsed) { $parsed })

$sceneResults = [ordered]@{}

function Get-EllipseCoverage([byte[]]$mask, [int]$w, [int]$h, [double]$cx, [double]$cy, [double]$rx, [double]$ry) {
  if ($rx -le 0.001 -or $ry -le 0.001) { return 0.0 }
  $x0 = [Math]::Max(0, [int][Math]::Floor(($cx - $rx) * $w))
  $x1 = [Math]::Min($w - 1, [int][Math]::Ceiling(($cx + $rx) * $w))
  $y0 = [Math]::Max(0, [int][Math]::Floor(($cy - $ry) * $h))
  $y1 = [Math]::Min($h - 1, [int][Math]::Ceiling(($cy + $ry) * $h))
  $inside = 0
  $fg = 0
  for ($y = $y0; $y -le $y1; $y++) {
    $ny = (($y + 0.5) / [double]$h - $cy) / $ry
    $ny2 = $ny * $ny
    if ($ny2 -gt 1.0) { continue }
    $rowOff = $y * $w
    for ($x = $x0; $x -le $x1; $x++) {
      $nx = (($x + 0.5) / [double]$w - $cx) / $rx
      if (($nx * $nx + $ny2) -le 1.0) {
        $inside++
        if ($mask[$rowOff + $x] -ne 0) { $fg++ }
      }
    }
  }
  if ($inside -eq 0) { return 0.0 }
  return $fg / [double]$inside
}

foreach ($req in $requests) {
  $sceneKey = [string]$req.key
  $imgPath = [string]$req.imagePath
  $regions = @(if ($null -ne $req.PSObject.Properties["regions"] -and $null -ne $req.regions) { $req.regions })

  if (-not (Test-Path -LiteralPath $imgPath) -or $regions.Count -eq 0) {
    $sceneResults[$sceneKey] = @()
    continue
  }

  $absImgPath = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($imgPath)
  $imgBytes = [System.IO.File]::ReadAllBytes($absImgPath)
  $imgMs = New-Object System.IO.MemoryStream(,$imgBytes)
  try {
    $tmpImg = [System.Drawing.Image]::FromStream($imgMs)
    try {
      $src = New-Object System.Drawing.Bitmap($tmpImg)
    } finally {
      $tmpImg.Dispose()
    }
  } finally {
    $imgMs.Dispose()
  }
  try {
    $maxEdge = 320.0
    $longEdge = [Math]::Max($src.Width, $src.Height)
    $scale = if ($longEdge -gt $maxEdge) { $maxEdge / [double]$longEdge } else { 1.0 }
    $w = [Math]::Max(32, [int][Math]::Round($src.Width * $scale))
    $h = [Math]::Max(32, [int][Math]::Round($src.Height * $scale))

    $work = New-Object System.Drawing.Bitmap($w, $h, [System.Drawing.Imaging.PixelFormat]::Format24bppRgb)
    $g = [System.Drawing.Graphics]::FromImage($work)
    try {
      $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBilinear
      $g.DrawImage($src, 0, 0, $w, $h)
    } finally {
      $g.Dispose()
    }

    try {
      $rect = New-Object System.Drawing.Rectangle(0, 0, $w, $h)
      $bd = $work.LockBits($rect, [System.Drawing.Imaging.ImageLockMode]::ReadOnly, [System.Drawing.Imaging.PixelFormat]::Format24bppRgb)
      try {
        $stride = $bd.Stride
        $bytes = New-Object byte[] ($stride * $h)
        [System.Runtime.InteropServices.Marshal]::Copy($bd.Scan0, $bytes, 0, $bytes.Length)
      } finally {
        $work.UnlockBits($bd)
      }

      $totalPx = $w * $h
      $lums = New-Object double[] $totalPx
      $chromas = New-Object double[] $totalPx

      for ($y = 0; $y -lt $h; $y++) {
        $rowByte = $y * $stride
        $rowPx = $y * $w
        for ($x = 0; $x -lt $w; $x++) {
          $p = $rowByte + ($x * 3)
          $b = [double]$bytes[$p]
          $gr = [double]$bytes[$p + 1]
          $r = [double]$bytes[$p + 2]
          $lums[$rowPx + $x] = 0.114 * $b + 0.587 * $gr + 0.299 * $r
          $mx = $r; if ($gr -gt $mx) { $mx = $gr }; if ($b -gt $mx) { $mx = $b }
          $mn = $r; if ($gr -lt $mn) { $mn = $gr }; if ($b -lt $mn) { $mn = $b }
          $chromas[$rowPx + $x] = $mx - $mn
        }
      }

      # Estimate deep-space background luminance as 30th percentile
      $sortedLums = [double[]]$lums.Clone()
      [Array]::Sort($sortedLums)
      $bgLum = $sortedLums[[int][Math]::Floor(($totalPx - 1) * 0.30)]

      $lumThresh = [Math]::Max(48.0, $bgLum + 28.0)
      $chromaLumThresh = $bgLum + 18.0

      $fgMask = New-Object byte[] $totalPx
      for ($i = 0; $i -lt $totalPx; $i++) {
        if ($lums[$i] -ge $lumThresh -or ($chromas[$i] -ge 35.0 -and $lums[$i] -ge $chromaLumThresh)) {
          $fgMask[$i] = 1
        }
      }

      # 4-neighbor BFS connected components using typed int arrays
      $compId = New-Object int[] $totalPx
      $queue = New-Object int[] $totalPx
      $components = New-Object System.Collections.ArrayList
      $perimTotal = 2 * ($w + $h) - 4
      $nextCid = 0

      for ($start = 0; $start -lt $totalPx; $start++) {
        if ($fgMask[$start] -eq 0 -or $compId[$start] -ne 0) { continue }
        $nextCid++
        $head = 0
        $tail = 0
        $queue[$tail] = $start; $tail++
        $compId[$start] = $nextCid

        $touchTop = $false
        $touchBot = $false
        $touchLeft = $false
        $touchRight = $false
        $perimHits = 0

        while ($head -lt $tail) {
          $cur = $queue[$head]; $head++
          $cx = $cur % $w
          $cy = [int][Math]::Floor($cur / [double]$w)

          $onBorder = $false
          if ($cy -eq 0) { $touchTop = $true; $onBorder = $true }
          if ($cy -eq ($h - 1)) { $touchBot = $true; $onBorder = $true }
          if ($cx -eq 0) { $touchLeft = $true; $onBorder = $true }
          if ($cx -eq ($w - 1)) { $touchRight = $true; $onBorder = $true }
          if ($onBorder) { $perimHits++ }

          if ($cx -gt 0) {
            $nb = $cur - 1
            if ($fgMask[$nb] -ne 0 -and $compId[$nb] -eq 0) { $compId[$nb] = $nextCid; $queue[$tail] = $nb; $tail++ }
          }
          if ($cx -lt ($w - 1)) {
            $nb = $cur + 1
            if ($fgMask[$nb] -ne 0 -and $compId[$nb] -eq 0) { $compId[$nb] = $nextCid; $queue[$tail] = $nb; $tail++ }
          }
          if ($cy -gt 0) {
            $nb = $cur - $w
            if ($fgMask[$nb] -ne 0 -and $compId[$nb] -eq 0) { $compId[$nb] = $nextCid; $queue[$tail] = $nb; $tail++ }
          }
          if ($cy -lt ($h - 1)) {
            $nb = $cur + $w
            if ($fgMask[$nb] -ne 0 -and $compId[$nb] -eq 0) { $compId[$nb] = $nextCid; $queue[$tail] = $nb; $tail++ }
          }
        }

        $area = $tail
        $areaFrac = $area / [double]$totalPx
        if ($areaFrac -lt 0.0018 -or $areaFrac -gt 0.22) { continue }

        $borderCount = 0
        if ($touchTop) { $borderCount++ }
        if ($touchBot) { $borderCount++ }
        if ($touchLeft) { $borderCount++ }
        if ($touchRight) { $borderCount++ }
        # Exclude viewport bezels/frames
        if ($borderCount -ge 2 -or ($perimHits / [double]$perimTotal) -gt 0.30) { continue }

        # Compute 2nd-98th percentile X/Y bounds from component pixels
        $xs = New-Object int[] $area
        $ys = New-Object int[] $area
        for ($i = 0; $i -lt $area; $i++) {
          $idx = $queue[$i]
          $xs[$i] = $idx % $w
          $ys[$i] = [int][Math]::Floor($idx / [double]$w)
        }
        [Array]::Sort($xs)
        [Array]::Sort($ys)
        $i02 = [int][Math]::Floor(($area - 1) * 0.02)
        $i98 = [int][Math]::Floor(($area - 1) * 0.98)

        $x02 = $xs[$i02] / [double]$w
        $x98 = ($xs[$i98] + 1) / [double]$w
        $y02 = $ys[$i02] / [double]$h
        $y98 = ($ys[$i98] + 1) / [double]$h

        $ccx = 0.5 * ($x02 + $x98)
        $ccy = 0.5 * ($y02 + $y98)
        $rrx = [Math]::Max(0.015, 0.5 * ($x98 - $x02) * 1.04)
        $rry = [Math]::Max(0.015, 0.5 * ($y98 - $y02) * 1.04)
        $fill = $areaFrac / ([Math]::PI * $rrx * $rry)

        [void]$components.Add(@{
          cid  = $nextCid
          area = $area
          cx   = $ccx
          cy   = $ccy
          rx   = $rrx
          ry   = $rry
          compR = [Math]::Sqrt($rrx * $rry)
          fill = $fill
        })
      }

      # Match each requested ellipse to its best celestial-body component
      $regOut = New-Object System.Collections.ArrayList
      foreach ($rg in $regions) {
        $qx = [double]$rg.x
        $qy = [double]$rg.y
        $qrx = [double]$rg.radiusX
        $qry = [double]$rg.radiusY
        $reqR = [Math]::Sqrt([Math]::Max(0.0001, $qrx * $qry))

        $origCov = Get-EllipseCoverage $fgMask $w $h $qx $qy $qrx $qry

        # Count overlap pixels per component inside requested ellipse
        $ovCounts = @{}
        $ex0 = [Math]::Max(0, [int][Math]::Floor(($qx - $qrx) * $w))
        $ex1 = [Math]::Min($w - 1, [int][Math]::Ceiling(($qx + $qrx) * $w))
        $ey0 = [Math]::Max(0, [int][Math]::Floor(($qy - $qry) * $h))
        $ey1 = [Math]::Min($h - 1, [int][Math]::Ceiling(($qy + $qry) * $h))
        $ellipsePx = 0
        for ($y = $ey0; $y -le $ey1; $y++) {
          $ny = (($y + 0.5) / [double]$h - $qy) / [Math]::Max(0.001, $qry)
          $ny2 = $ny * $ny
          if ($ny2 -gt 1.0) { continue }
          $rowOff = $y * $w
          for ($x = $ex0; $x -le $ex1; $x++) {
            $nx = (($x + 0.5) / [double]$w - $qx) / [Math]::Max(0.001, $qrx)
            if (($nx * $nx + $ny2) -le 1.0) {
              $ellipsePx++
              $cid = $compId[$rowOff + $x]
              if ($cid -ne 0) {
                if ($ovCounts.ContainsKey($cid)) { $ovCounts[$cid]++ } else { $ovCounts[$cid] = 1 }
              }
            }
          }
        }

        $bestComp = $null
        $bestScore = -1.0

        foreach ($comp in $components) {
          $ovPx = if ($ovCounts.ContainsKey($comp.cid)) { [double]$ovCounts[$comp.cid] } else { 0.0 }
          $ovEllipse = if ($ellipsePx -gt 0) { $ovPx / [double]$ellipsePx } else { 0.0 }
          $ovComp = if ($comp.area -gt 0) { $ovPx / [double]$comp.area } else { 0.0 }
          $overlap = [Math]::Max($ovEllipse, $ovComp)
          $dist = [Math]::Sqrt([Math]::Pow($comp.cx - $qx, 2) + [Math]::Pow($comp.cy - $qy, 2))
          $maxDist = [Math]::Max(0.20, [Math]::Max($comp.rx, $comp.ry) * 1.5)

          if ($ovPx -le 0 -and $dist -gt $maxDist) { continue }

          $sizeRatio = $comp.compR / [Math]::Max(0.005, $reqR)
          # Unconditional size-ratio guard so small planets never balloon onto giant star nebulae
          if ($sizeRatio -lt 0.48 -or $sizeRatio -gt 1.85) { continue }

          # Reject skinny sliver components when matching a nearly-round ellipse
          $qMinR = [Math]::Max(0.005, [Math]::Min($qrx, $qry))
          $qAspect = [Math]::Max($qrx, $qry) / $qMinR
          $cMinR = [Math]::Max(0.005, [Math]::Min($comp.rx, $comp.ry))
          $cAspect = [Math]::Max($comp.rx, $comp.ry) / $cMinR
          if ($qAspect -le 1.4 -and $cAspect -gt 2.2) { continue }

          $proxScore = [Math]::Max(0.0, 1.0 - ($dist / $maxDist))
          $logRatio = [Math]::Abs([Math]::Log([Math]::Max(0.05, $sizeRatio)))
          $sizeScore = [Math]::Max(0.0, 1.0 - ($logRatio / 1.5))

          $score = ($overlap * 2.2) + ($proxScore * 1.6) + ($sizeScore * 0.7)
          if ($score -gt $bestScore) {
            $bestScore = $score
            $bestComp = $comp
          }
        }

        $accepted = $false
        $newX = $qx
        $newY = $qy
        $newRx = $qrx
        $newRy = $qry
        $resized = $false
        $snappedCov = $origCov

        if ($null -ne $bestComp) {
          $shiftDist = [Math]::Sqrt([Math]::Pow($bestComp.cx - $qx, 2) + [Math]::Pow($bestComp.cy - $qy, 2))
          if ($shiftDist -ge 0.006) {
            $accepted = $true
            $newX = [Math]::Max(0.02, [Math]::Min(0.98, $bestComp.cx))
            $newY = [Math]::Max(0.02, [Math]::Min(0.98, $bestComp.cy))
            if ($bestComp.fill -ge 0.42) {
              $newRx = [Math]::Max([Math]::Max(0.03, $qrx * 0.75), [Math]::Min([Math]::Min(0.35, $qrx * 1.55), $bestComp.rx))
              $newRy = [Math]::Max([Math]::Max(0.03, $qry * 0.75), [Math]::Min([Math]::Min(0.35, $qry * 1.55), $bestComp.ry))
              $resized = $true
            }
            $snappedCov = Get-EllipseCoverage $fgMask $w $h $newX $newY $newRx $newRy
          }
        }

        $entry = [ordered]@{
          id              = [string]$rg.id
          accepted        = [bool]$accepted
          newX            = [Math]::Round($newX, 4)
          newY            = [Math]::Round($newY, 4)
          resized         = [bool]$resized
          origCoverage    = [Math]::Round($origCov, 3)
          snappedCoverage = [Math]::Round($snappedCov, 3)
        }
        if ($resized) {
          $entry.newRadiusX = [Math]::Round($newRx, 4)
          $entry.newRadiusY = [Math]::Round($newRy, 4)
        }
        [void]$regOut.Add($entry)
      }

      $sceneResults[$sceneKey] = @($regOut)
    } finally {
      $work.Dispose()
    }
  } finally {
    $src.Dispose()
  }
}

[ordered]@{
  ok     = $true
  scenes = $sceneResults
} | ConvertTo-Json -Depth 5 -Compress
