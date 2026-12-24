# capture.ps1 — PowerPoint COM capture helper for benchmarks/powerpoint-ref.
#
# Invoked by export.ts with Windows PowerShell 5.1 in STA mode:
#   powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -Sta -File capture.ps1 ...
#
# Modes:
#   -Mode static  Slide.Export(..., "PNG", Width, Height) for all or selected slides.
#   -Mode video   Presentation.CreateVideo(File, true, DefaultSlideDuration, Height, Fps, Quality),
#                 then polls Presentation.CreateVideoStatus until Done (3) or Failed (4).
#
# All COM/interop logic lives here; export.ts handles CLI args, staging, ffmpeg and metadata.
# The deck passed in -Deck should be a staged copy (export.ts copies it into a temp dir first so
# the original is never touched and Mark-of-the-Web / path issues do not affect PowerPoint).

param(
  [string]$Deck = "",
  [string]$ResultPath = "",
  [ValidateSet("static", "video")]
  [string]$Mode = "static",
  [string]$StaticDir = "",
  [int]$Width = 1280,
  [int]$Height = 720,
  [string]$SlidesCsv = "",
  [string]$VideoPath = "",
  [int]$Fps = 30,
  [int]$DefaultSlideDuration = 2,
  [int]$Quality = 85,
  [int]$TimeoutSeconds = 180
)

$ErrorActionPreference = "Stop"
try {
  [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
} catch { }

$failed = $false
$failureMessage = ""
$app = $null
$pres = $null
$slide = $null
$startedByTool = $false
$preexisting = $false
$beforePids = @()
$newPids = @()
$prevAlerts = $null
$prevSecurity = $null
$pptVersion = ""
$pptBuild = ""

try {
  # ---- Validate inputs (before touching PowerPoint) -------------------------------------
  if (-not $Deck) { throw "Deck path is required." }
  if (-not (Test-Path -LiteralPath $Deck -PathType Leaf)) { throw ("Deck not found: {0}" -f $Deck) }
  if (-not $ResultPath) { throw "ResultPath is required." }

  if ($Mode -eq "static") {
    if (-not $StaticDir) { throw "StaticDir is required in static mode." }
    if ($Width -lt 1 -or $Height -lt 1) { throw "Width and Height must be positive." }
  } else {
    if (-not $VideoPath) { throw "VideoPath is required in video mode." }
    if ($Fps -lt 1 -or $Fps -gt 120) { throw "Fps must be between 1 and 120." }
    if ($DefaultSlideDuration -lt 1) { throw "DefaultSlideDuration must be at least 1 second." }
    if ($Quality -lt 1 -or $Quality -gt 100) { throw "Quality must be between 1 and 100." }
    if ($TimeoutSeconds -lt 0) { throw "TimeoutSeconds must be zero or greater." }
  }

  $apartment = [Threading.Thread]::CurrentThread.GetApartmentState().ToString()
  if ($apartment -ne "STA") {
    throw ("PowerPoint COM capture requires an STA thread (got {0}); use powershell.exe -Sta." -f $apartment)
  }

  # ---- Start PowerPoint and remember whether we created a new process --------------------
  $beforePids = @(Get-Process -Name POWERPNT -ErrorAction SilentlyContinue | ForEach-Object { $_.Id })
  $preexisting = $beforePids.Count -gt 0
  Write-Output ("[ppt] starting PowerPoint COM (preexisting POWERPNT processes: {0})" -f $beforePids.Count)

  $app = New-Object -ComObject PowerPoint.Application
  $afterPids = @(Get-Process -Name POWERPNT -ErrorAction SilentlyContinue | ForEach-Object { $_.Id })
  $newPids = @($afterPids | Where-Object { $beforePids -notcontains $_ })
  $startedByTool = $newPids.Count -gt 0
  $pptVersion = [string]$app.Version
  $pptBuild = [string]$app.Build
  Write-Output ("[ppt] PowerPoint {0} (build {1}), startedByTool={2}" -f $pptVersion, $pptBuild, $startedByTool)

  # Remember previous settings so a pre-existing (user) instance is left as we found it.
  $prevAlerts = $app.DisplayAlerts
  $app.DisplayAlerts = 1   # ppAlertsNone — suppress any modal dialogs we can control
  try {
    $prevSecurity = $app.AutomationSecurity
    $app.AutomationSecurity = 3   # msoAutomationSecurityForceDisable — never run macros
  } catch {
    $prevSecurity = $null
  }

  # ReadOnly = true (-1), Untitled = false (0), WithWindow = false (0)
  $pres = $app.Presentations.Open($Deck, -1, 0, 0)
  $slideCount = [int]$pres.Slides.Count
  $slideWidth = [double]$pres.PageSetup.SlideWidth
  $slideHeight = [double]$pres.PageSetup.SlideHeight
  Write-Output ("[ppt] opened deck: {0} slide(s), {1}x{2} pt" -f $slideCount, $slideWidth, $slideHeight)
  if ($slideCount -lt 1) { throw "Deck contains no slides." }

  $modeResult = [ordered]@{}

  if ($Mode -eq "static") {
    # ---- Static slide PNGs via Slide.Export ----------------------------------------------
    if ($SlidesCsv -and $SlidesCsv.Trim()) {
      $seen = @{}
      $targets = @()
      foreach ($token in ($SlidesCsv -split "[,\s]+")) {
        $t = $token.Trim()
        if (-not $t) { continue }
        $n = 0
        if (-not [int]::TryParse($t, [ref]$n)) { throw ("Invalid slide number '{0}'." -f $t) }
        if ($n -lt 1 -or $n -gt $slideCount) { throw ("Slide {0} is out of range (deck has {1} slide(s))." -f $n, $slideCount) }
        if (-not $seen.ContainsKey($n)) { $seen[$n] = $true; $targets += $n }
      }
      if ($targets.Count -eq 0) { throw "No slide numbers were provided." }
      $targets = @($targets | Sort-Object)
    } else {
      $targets = @(1..$slideCount)
    }

    if (-not (Test-Path -LiteralPath $StaticDir -PathType Container)) {
      [void](New-Item -ItemType Directory -Force -Path $StaticDir)
    }

    $frames = @()
    $index = 0
    foreach ($n in $targets) {
      $index++
      $fileName = "slide-{0:D3}.png" -f [int]$n
      $outFile = Join-Path $StaticDir $fileName
      Write-Output ("[ppt] slide {0}: exporting {1} at {2}x{3} ({4}/{5})" -f $n, $fileName, $Width, $Height, $index, $targets.Count)
      $slide = $pres.Slides.Item([int]$n)
      try {
        $slide.Export($outFile, "PNG", [int]$Width, [int]$Height)
      } finally {
        if ($slide) {
          try { [void][Runtime.InteropServices.Marshal]::ReleaseComObject($slide) } catch { }
          $slide = $null
        }
      }
      if (-not (Test-Path -LiteralPath $outFile -PathType Leaf)) {
        throw ("Slide.Export did not create {0}" -f $outFile)
      }
      $length = [long](Get-Item -LiteralPath $outFile).Length
      if ($length -le 0) { throw ("Slide.Export created an empty file: {0}" -f $outFile) }
      $frames += [ordered]@{ slide = [int]$n; file = $fileName; bytes = $length }
      Write-Output ("[ppt] slide {0}: wrote {1} ({2} bytes)" -f $n, $fileName, $length)
    }
    $modeResult["frames"] = @($frames)
  } else {
    # ---- Reference video via Presentation.CreateVideo (async) ----------------------------
    # Signature: CreateVideo(FileName, UseTimingsAndNarrations, DefaultSlideDuration,
    #                        VertResolution, FramesPerSecond, Quality)
    Write-Output ("[ppt] CreateVideo -> {0} (vertResolution={1}, fps={2}, defaultSlideDuration={3}s, quality={4}, useTimingsAndNarrations=true, timeout={5}s)" -f $VideoPath, $Height, $Fps, $DefaultSlideDuration, $Quality, $TimeoutSeconds)
    $sw = [Diagnostics.Stopwatch]::StartNew()
    $pres.CreateVideo($VideoPath, $true, [int]$DefaultSlideDuration, [int]$Height, [int]$Fps, [int]$Quality)
    $status = [int]$pres.CreateVideoStatus
    Write-Output ("[ppt] CreateVideo returned after {0} ms (CreateVideoStatus={1})" -f $sw.ElapsedMilliseconds, $status)

    # PpMediaTaskStatus: 0 = None, 1 = Queued, 2 = InProgress, 3 = Done, 4 = Failed.
    # Observed on PowerPoint 16.0: status may move 2 -> 1 -> 3, so never rely on monotonic order;
    # only treat 3 as success and 4 as failure, and enforce our own timeout.
    $lastLogged = -1
    $lastLogAt = [long]-10000
    while ($true) {
      $status = [int]$pres.CreateVideoStatus
      $now = [long]$sw.ElapsedMilliseconds
      if ($status -ne $lastLogged) {
        Write-Output ("[ppt] CreateVideoStatus={0} at {1} ms" -f $status, $now)
        $lastLogged = $status
        $lastLogAt = $now
      } elseif (($now - $lastLogAt) -ge 10000) {
        Write-Output ("[ppt] waiting for video: CreateVideoStatus={0} at {1} ms" -f $status, $now)
        $lastLogAt = $now
      }
      if ($status -eq 3) { break }   # ppMediaTaskStatusDone
      if ($status -eq 4) { throw ("PowerPoint CreateVideo failed (CreateVideoStatus=4) after {0} ms." -f $now) }
      if ($now -ge ([long]$TimeoutSeconds * 1000)) {
        throw ("PowerPoint CreateVideo timed out after {0} s (last CreateVideoStatus={1})." -f $TimeoutSeconds, $status)
      }
      Start-Sleep -Milliseconds 250
    }

    # Status Done can precede the final flush by a moment: wait until the file exists, is
    # non-empty and its size is stable for two consecutive checks (~500 ms).
    $bytes = [long]0
    $lastSize = [long]-1
    $stable = 0
    for ($attempt = 0; $attempt -lt 60; $attempt++) {
      if (Test-Path -LiteralPath $VideoPath -PathType Leaf) {
        try {
          $bytes = [long](Get-Item -LiteralPath $VideoPath).Length
          if ($bytes -gt 0 -and $bytes -eq $lastSize) {
            $stable++
            if ($stable -ge 2) { break }
          } else {
            $lastSize = $bytes
            $stable = 0
          }
        } catch {
          $stable = 0
        }
      }
      Start-Sleep -Milliseconds 250
    }
    $elapsedMs = [int]$sw.ElapsedMilliseconds
    if (-not (Test-Path -LiteralPath $VideoPath -PathType Leaf)) {
      throw ("PowerPoint reported CreateVideoStatus=Done but did not create {0}." -f $VideoPath)
    }
    $bytes = [long](Get-Item -LiteralPath $VideoPath).Length
    if ($bytes -le 0) { throw ("PowerPoint created an empty video file: {0}" -f $VideoPath) }
    Write-Output ("[ppt] video ready: {0} bytes after {1} ms" -f $bytes, $elapsedMs)

    $modeResult["video"] = [ordered]@{
      bytes = $bytes
      createVideoStatus = $status
      elapsedMs = $elapsedMs
      fps = [int]$Fps
      vertResolution = [int]$Height
      defaultSlideDurationSec = [int]$DefaultSlideDuration
      quality = [int]$Quality
      useTimingsAndNarrations = $true
      timeoutSec = [int]$TimeoutSeconds
    }
  }

  # ---- Write the machine-readable result BEFORE cleanup (stdout is only for logs) --------
  $payload = [ordered]@{
    ok = $true
    mode = $Mode
    powerpointVersion = $pptVersion
    powerpointBuild = $pptBuild
    powerpointStartedByTool = $startedByTool
    powerpointPreexisting = $preexisting
    slideCount = $slideCount
    slideWidthPt = $slideWidth
    slideHeightPt = $slideHeight
  }
  foreach ($key in $modeResult.Keys) { $payload[$key] = $modeResult[$key] }
  $json = $payload | ConvertTo-Json -Depth 8
  [System.IO.File]::WriteAllText($ResultPath, $json, (New-Object System.Text.UTF8Encoding($false)))
  Write-Output ("[ppt] done ({0})" -f $Mode)
} catch {
  $failed = $true
  $failureMessage = $_.Exception.Message
  Write-Output ("[ppt][error] {0}" -f $failureMessage)
  if ($_.ScriptStackTrace) { Write-Output ("[ppt][error] {0}" -f $_.ScriptStackTrace) }
} finally {
  # ---- ALWAYS clean up COM objects -------------------------------------------------------
  if ($slide) {
    try { [void][Runtime.InteropServices.Marshal]::ReleaseComObject($slide) } catch { }
    $slide = $null
  }
  if ($pres) {
    # Always close OUR presentation, whether or not we started PowerPoint.
    try { [void]$pres.Close() } catch { Write-Output ("[ppt][warn] Presentation.Close failed: {0}" -f $_.Exception.Message) }
    try { [void][Runtime.InteropServices.Marshal]::ReleaseComObject($pres) } catch { }
    $pres = $null
  }
  if ($app) {
    if ($startedByTool) {
      # We launched this PowerPoint instance: quit it.
      try { [void]$app.Quit() } catch { Write-Output ("[ppt][warn] Application.Quit failed: {0}" -f $_.Exception.Message) }
    } else {
      # A pre-existing (user) instance: restore settings and leave it running.
      if ($null -ne $prevAlerts) { try { $app.DisplayAlerts = $prevAlerts } catch { } }
      if ($null -ne $prevSecurity) { try { $app.AutomationSecurity = $prevSecurity } catch { } }
    }
    try { [void][Runtime.InteropServices.Marshal]::ReleaseComObject($app) } catch { }
    $app = $null
  }
  [GC]::Collect()
  [GC]::WaitForPendingFinalizers()
  [GC]::Collect()

  if ($startedByTool -and $newPids.Count -gt 0) {
    # Wait for our PowerPoint process(es) to exit after Quit; force-stop only PIDs we created.
    $still = @()
    for ($i = 0; $i -lt 25; $i++) {
      $still = @(Get-Process -Name POWERPNT -ErrorAction SilentlyContinue | Where-Object { $newPids -contains $_.Id })
      if ($still.Count -eq 0) { break }
      Start-Sleep -Milliseconds 200
    }
    if ($still.Count -gt 0) {
      Write-Output ("[ppt][warn] PowerPoint process(es) still running after Quit; stopping tool-started PID(s): {0}" -f (($still | ForEach-Object { $_.Id }) -join ","))
      foreach ($p in $still) {
        try { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue } catch { }
      }
      Start-Sleep -Milliseconds 300
    }
    $remaining = @(Get-Process -Name POWERPNT -ErrorAction SilentlyContinue | Where-Object { $newPids -contains $_.Id })
    if ($remaining.Count -gt 0) {
      Write-Output ("[ppt][warn] unable to stop tool-started PowerPoint PID(s): {0}" -f (($remaining | ForEach-Object { $_.Id }) -join ","))
    }
  }
}

if ($failed) { exit 1 }
exit 0
