<#
Orchestra Board's own terminal. Orca binds the board's Run to it, so agents the board starts report here
instead of to a coordinator session. The board follows those agents by their task status and answers
their questions itself; this window only takes the wake-up lines Orca types, so they do nothing.

The board keeps one such tab per checkout and finds it again by its title after Orca restarts.
#>
$Host.UI.RawUI.WindowTitle = 'Orchestra Board'
Write-Host 'Orchestra Board: agents it starts report here; the board answers them, nothing to do in this tab.' -ForegroundColor Cyan
while ($true) {
  $line = [Console]::ReadLine()
  if ($null -eq $line) { Start-Sleep -Seconds 1 }
}
