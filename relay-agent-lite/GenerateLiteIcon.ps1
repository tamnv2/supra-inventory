param([Parameter(Mandatory=$true)][string]$OutputPath)
Add-Type -AssemblyName System.Drawing
$src = [System.Drawing.Image]::FromFile((Join-Path $PSScriptRoot '../relay-agent/app-icon.png'))
$bmp = New-Object System.Drawing.Bitmap 64,64
$g = [System.Drawing.Graphics]::FromImage($bmp)
$font = New-Object System.Drawing.Font('Segoe UI', 11, [System.Drawing.FontStyle]::Bold)
$badge = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(34,211,238))
$ink = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(13,38,80))
try {
  $g.InterpolationMode=[System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $g.DrawImage($src,0,0,64,64)
  $g.FillRectangle($badge,25,45,39,19)
  $g.DrawString('LITE',$font,$ink,25,45)
  $ico=[System.Drawing.Icon]::FromHandle($bmp.GetHicon())
  $stream=[System.IO.File]::Create($OutputPath)
  try {$ico.Save($stream)} finally {$stream.Dispose();$ico.Dispose()}
} finally {$g.Dispose();$bmp.Dispose();$src.Dispose();$font.Dispose();$badge.Dispose();$ink.Dispose()}
