<#
.SYNOPSIS
  Batch pixel-space ink-centerline luminance sampler for post-trace wall snapping (--snap-walls).
  Zero-dependency Windows PowerShell 5.1 script using System.Drawing + LockBits.

.PARAMETER RequestJsonPath
  JSON file containing an array of scene requests:
  [{ "key": "...", "imagePath": "...", "maxOffset": 0.028,
     "segments": [{ "id": "...", "x1": 0.2, "y1": 0.2, "x2": 0.8, "y2": 0.2, "openings": [{ "t0": 0.4, "t1": 0.5 }] }] }]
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

foreach ($req in $requests) {
  $sceneKey = [string]$req.key
  $imgPath = [string]$req.imagePath
  $maxOffset = if ($null -ne $req.PSObject.Properties["maxOffset"] -and $null -ne $req.maxOffset) { [double]$req.maxOffset } else { 0.028 }
  $segments = @(if ($null -ne $req.PSObject.Properties["segments"] -and $null -ne $req.segments) { $req.segments })

  if (-not (Test-Path -LiteralPath $imgPath) -or $segments.Count -eq 0) {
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
    $w = [Math]::Min(1280, $src.Width)
    $h = [int][Math]::Round($src.Height * ($w / [double]$src.Width))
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

      $geomMean = [Math]::Sqrt([double]$w * [double]$h)
      $maxPx = [Math]::Max(6, [int][Math]::Round($maxOffset * $geomMean))

      function Get-LineLuminanceStats([double]$px1, [double]$py1, [double]$pdx, [double]$pdy, [double]$pnx, [double]$pny, [double]$pxOffset, [double[]]$ts) {
        $vals = New-Object double[] $ts.Length
        $ox = $pnx * $pxOffset
        $oy = $pny * $pxOffset
        for ($i = 0; $i -lt $ts.Length; $i++) {
          $t = $ts[$i]
          $px = [int][Math]::Round($px1 + $pdx * $t + $ox)
          $py = [int][Math]::Round($py1 + $pdy * $t + $oy)
          if ($px -lt 0) { $px = 0 } elseif ($px -ge $w) { $px = $w - 1 }
          if ($py -lt 0) { $py = 0 } elseif ($py -ge $h) { $py = $h - 1 }
          $idx = ($py * $stride) + ($px * 3)
          $vals[$i] = 0.114 * $bytes[$idx] + 0.587 * $bytes[$idx + 1] + 0.299 * $bytes[$idx + 2]
        }
        [Array]::Sort($vals)
        $p40Idx = [int][Math]::Floor(($vals.Length - 1) * 0.40)
        $p55Idx = [int][Math]::Floor(($vals.Length - 1) * 0.55)
        return @($vals[$p40Idx], $vals[$p55Idx])
      }

      $segOut = New-Object System.Collections.ArrayList

      foreach ($seg in $segments) {
        $x1 = [double]$seg.x1
        $y1 = [double]$seg.y1
        $x2 = [double]$seg.x2
        $y2 = [double]$seg.y2

        $px1 = $x1 * ($w - 1)
        $py1 = $y1 * ($h - 1)
        $pdx = ($x2 - $x1) * ($w - 1)
        $pdy = ($y2 - $y1) * ($h - 1)
        $plen = [Math]::Sqrt($pdx * $pdx + $pdy * $pdy)

        if ($plen -lt 24.0) {
          [void]$segOut.Add([ordered]@{
            id          = [string]$seg.id
            bestOffsetX = 0.0
            bestOffsetY = 0.0
            bestOffset  = 0.0
            origLum     = $null
            bestLum     = $null
            skipped     = $true
            accepted    = $false
          })
          continue
        }

        # True pixel-space perpendicular unit normal
        $pnx = -$pdy / $plen
        $pny = $pdx / $plen

        $openings = @(if ($null -ne $seg.PSObject.Properties["openings"] -and $null -ne $seg.openings) { $seg.openings })

        $tList = New-Object System.Collections.ArrayList
        $numSamples = 24
        for ($s = 0; $s -lt $numSamples; $s++) {
          $t = 0.12 + (0.76 * ($s / [double]($numSamples - 1)))
          $inOpen = $false
          foreach ($op in $openings) {
            $t0 = [double]$op.t0 - 0.02
            $t1 = [double]$op.t1 + 0.02
            if ($t -ge $t0 -and $t -le $t1) { $inOpen = $true; break }
          }
          if (-not $inOpen) { [void]$tList.Add($t) }
        }

        if ($tList.Count -lt 5) {
          [void]$segOut.Add([ordered]@{
            id          = [string]$seg.id
            bestOffsetX = 0.0
            bestOffsetY = 0.0
            bestOffset  = 0.0
            origLum     = $null
            bestLum     = $null
            skipped     = $true
            accepted    = $false
          })
          continue
        }

        [double[]]$ts = $tList.ToArray([double])
        $origStats = Get-LineLuminanceStats $px1 $py1 $pdx $pdy $pnx $pny 0.0 $ts
        $origLum = $origStats[0]

        $searchMax = if ($origLum -le 35.0) { [Math]::Min(6, $maxPx) } else { $maxPx }
        $count = ($searchMax * 2) + 1
        $candK = New-Object int[] $count
        $candP40 = New-Object double[] $count
        $candP55 = New-Object double[] $count

        $idxC = 0
        for ($k = -$searchMax; $k -le $searchMax; $k++) {
          $candK[$idxC] = $k
          if ($k -eq 0) {
            $candP40[$idxC] = $origStats[0]
            $candP55[$idxC] = $origStats[1]
          } else {
            $st = Get-LineLuminanceStats $px1 $py1 $pdx $pdy $pnx $pny ([double]$k) $ts
            $candP40[$idxC] = $st[0]
            $candP55[$idxC] = $st[1]
          }
          $idxC++
        }

        # Identify contiguous dark-ink valleys
        $isEligible = New-Object bool[] $count
        $globalMin = [double]::MaxValue
        for ($i = 0; $i -lt $count; $i++) {
          $p40 = $candP40[$i]
          $p55 = $candP55[$i]
          if ($origLum -le 35.0) {
            $ok = ($p40 -lt ($origLum - 4.0) -and $p55 -le 105.0)
          } else {
            $ok = ($p40 -le 75.0 -and $p55 -le 105.0 -and ($origLum - $p40) -ge 12.0)
          }
          $isEligible[$i] = $ok
          if ($ok -and $p40 -lt $globalMin) { $globalMin = $p40 }
        }

        $bestPx = 0.0
        $bestLum = $origLum
        $accepted = $false

        if ($globalMin -lt [double]::MaxValue) {
          $valleys = New-Object System.Collections.ArrayList
          $i = 0
          while ($i -lt $count) {
            if ($isEligible[$i]) {
              $vStart = $i
              $vMin = $candP40[$i]
              while ($i + 1 -lt $count -and $isEligible[$i + 1]) {
                $i++
                if ($candP40[$i] -lt $vMin) { $vMin = $candP40[$i] }
              }
              $vEnd = $i

              # Midpoint of sub-run within +4.0 luminance of valleyMin
              $subTol = $vMin + 4.0
              $subBestMid = 0.0
              $subBestDist = [double]::MaxValue
              $si = $vStart
              while ($si -le $vEnd) {
                if ($candP40[$si] -le $subTol) {
                  $sj = $si
                  while ($sj + 1 -le $vEnd -and $candP40[$sj + 1] -le $subTol) { $sj++ }
                  $mid = 0.5 * ($candK[$si] + $candK[$sj])
                  if ([Math]::Abs($mid) -lt $subBestDist) {
                    $subBestDist = [Math]::Abs($mid)
                    $subBestMid = $mid
                  }
                  $si = $sj + 1
                } else {
                  $si++
                }
              }

              [void]$valleys.Add(@{
                valleyMin = $vMin
                valleyMid = $subBestMid
                absMid    = [Math]::Abs($subBestMid)
              })
            }
            $i++
          }

          # Among valleys with valleyMin <= globalMin + 22.0, pick the one closest to the original line
          $chosen = $null
          foreach ($v in $valleys) {
            if ($v.valleyMin -le ($globalMin + 22.0)) {
              if ($null -eq $chosen -or $v.absMid -lt $chosen.absMid) {
                $chosen = $v
              }
            }
          }

          if ($null -ne $chosen) {
            $bestPx = [double]$chosen.valleyMid
            $bestLum = [double]$chosen.valleyMin
            $absPx = [Math]::Abs($bestPx)
            $accepted = ($absPx -ge 1.5) -or ($absPx -ge 1.0 -and $origLum -gt 60.0 -and $bestLum -le 30.0)
          }
        }

        $offX = if ($accepted) { ($pnx * $bestPx) / [double]$w } else { 0.0 }
        $offY = if ($accepted) { ($pny * $bestPx) / [double]$h } else { 0.0 }
        $offScalar = if ($accepted) { $bestPx / $geomMean } else { 0.0 }

        [void]$segOut.Add([ordered]@{
          id          = [string]$seg.id
          bestOffsetX = [Math]::Round($offX, 4)
          bestOffsetY = [Math]::Round($offY, 4)
          bestOffset  = [Math]::Round($offScalar, 4)
          origLum     = [Math]::Round($origLum, 1)
          bestLum     = [Math]::Round($bestLum, 1)
          accepted    = [bool]$accepted
        })
      }

      $sceneResults[$sceneKey] = @($segOut)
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
