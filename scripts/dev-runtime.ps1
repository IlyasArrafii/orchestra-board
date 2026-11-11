#Requires -Version 7.0
<#
Runs Orchestra Board in Orca's dev mode from a runtime folder: a detached worktree of the checkout. Orca reloads a
development plugin whenever a file in its folder changes, so with the team folder (.orca-team) inside the dev-loaded
checkout every board write restarts the board mid-action. The runtime holds the code; the team folder stays in the
checkout, and the board finds its scripts from its own folder (pluginRoot in src/worker.ts). README, "Developing the board".

  pwsh scripts/dev-runtime.ps1 setup    create or update the runtime, unload the checkout (and any other loaded worktree
                                        of it), load the runtime, probe
  pwsh scripts/dev-runtime.ps1 update   move the runtime to the ref (run it after each merge): the board reloads once
  pwsh scripts/dev-runtime.ps1 status   the dev-loaded folder, the runtime's commit against the ref, and the probe
  pwsh scripts/dev-runtime.ps1 remove   unload the runtime, load the checkout back (asking first), remove the worktree

-Repo        the checkout (default: the repository this script is in)
-Runtime     the runtime folder (default: <repo>-runtime, next to the checkout)
-Ref         what the runtime checks out (default: the checkout's current branch)
-TeamFolder  the folder the probe writes in (default: <repo>/.orca-team)

It never approves on its own: when Orca answers approval_required, it shows the grants and passes --approve only after
a yes. The probe file is the only thing it writes in the team folder.
#>
param(
  [Parameter(Mandatory, Position = 0)][ValidateSet('setup', 'update', 'status', 'remove')][string]$Action,
  [string]$Repo,
  [string]$Runtime,
  [string]$Ref,
  [string]$TeamFolder,
  # How long Orca gets to notice the probe file before the reload count is read again.
  [ValidateRange(0, 60)][int]$ProbeSeconds = 3
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$PluginId = 'orchestra-board'
$ProbeFile = '.dev-runtime-probe.tmp'

function Invoke-Git {
  param([Parameter(Mandatory)][string[]]$Arguments)
  $ErrorActionPreference = 'Continue'
  $lines = & git @Arguments 2>&1
  $text = ($lines | ForEach-Object { "$_" }) -join "`n"
  if ($LASTEXITCODE -ne 0) { throw "git $($Arguments -join ' ') exited $LASTEXITCODE. $text".Trim() }
  return $text.Trim()
}

# Every answer of the orca CLI as { exit; ok; result; error }: a refusal (exit 1 or 3) is an answer the caller reads.
function Invoke-Orca {
  param([Parameter(Mandatory)][string[]]$Arguments)
  $ErrorActionPreference = 'Continue'
  $lines = & orca @Arguments --json 2>&1
  $exit = $LASTEXITCODE
  $text = ($lines | ForEach-Object { "$_" }) -join "`n"
  $start = $text.IndexOf('{')
  $parsed = $null
  if ($start -ge 0) { try { $parsed = $text.Substring($start) | ConvertFrom-Json } catch { } }
  if (-not $parsed) { throw "orca $($Arguments -join ' ') exited $exit without a JSON answer. $text".Trim() }
  return [pscustomobject]@{ exit = $exit; ok = [bool]$parsed.ok -and $exit -eq 0; result = $parsed.result; error = $parsed.error }
}

function Get-FullPath([string]$Path) {
  return [System.IO.Path]::GetFullPath($Path).TrimEnd('\', '/')
}

function Test-SamePath([string]$A, [string]$B) {
  $comparison = if ($IsWindows) { [StringComparison]::OrdinalIgnoreCase } else { [StringComparison]::Ordinal }
  return [string]::Equals((Get-FullPath $A), (Get-FullPath $B), $comparison)
}

function Test-Inside([string]$Path, [string]$Folder) {
  $comparison = if ($IsWindows) { [StringComparison]::OrdinalIgnoreCase } else { [StringComparison]::Ordinal }
  $root = (Get-FullPath $Folder) + [System.IO.Path]::DirectorySeparatorChar
  return (Get-FullPath $Path).StartsWith($root, $comparison)
}

function Confirm-Step([string]$Question) {
  Write-Host "$Question [y/N] " -NoNewline
  $answer = if ([Console]::IsInputRedirected) { [Console]::In.ReadLine() } else { Read-Host }
  if ([Console]::IsInputRedirected) { Write-Host '' }
  return "$answer".Trim() -match '^(y|yes)$'
}

# Orca has no command that lists development folders; `dev unload` of a folder that is not loaded refuses with
# plugin_not_found and names the loaded ones. The folder asked for is never loaded, so nothing is unloaded.
function Get-LoadedFolders {
  $answer = Invoke-Orca @('plugin', 'dev', 'unload', (Join-Path $Runtime '.dev-runtime-query'))
  if ($answer.ok) { throw 'orca plugin dev unload answered ok for a folder that is never loaded.' }
  if ($answer.error.code -ne 'plugin_not_found') { throw "orca plugin dev unload: $($answer.error.message)" }
  if ($null -eq $answer.error.data -or $null -eq $answer.error.data.loaded) {
    throw 'orca plugin dev unload answered plugin_not_found without data.loaded, the list of loaded folders this script reads. Orca''s answer changed: update Get-LoadedFolders in scripts/dev-runtime.ps1.'
  }
  return @($answer.error.data.loaded | Where-Object { $_ })
}

function Test-Loaded([string]$Folder) {
  return [bool](@(Get-LoadedFolders) | Where-Object { Test-SamePath $_ $Folder })
}

function Remove-DevFolder([string]$Folder) {
  $answer = Invoke-Orca @('plugin', 'dev', 'unload', $Folder)
  if (-not $answer.ok) { throw "orca plugin dev unload $Folder`: $($answer.error.message)" }
  Write-Host "Unloaded $Folder."
}

# Loads a folder; on approval_required the person sees the grants and decides. Returns $false when they decline, after
# telling them what runs now and what to do next ($Declined).
function Add-DevFolder([string]$Folder, [string]$Declined) {
  $answer = Invoke-Orca @('plugin', 'dev', 'load', $Folder)
  if ($answer.ok) {
    Write-Host "Loaded $Folder."
    return $true
  }
  if ($answer.error.code -ne 'approval_required') { throw "orca plugin dev load $Folder`: $($answer.error.message)" }
  $approval = $answer.error.data
  $fingerprint = "$($approval.approvalFingerprint)"
  if (-not $fingerprint) { throw "orca plugin dev load $Folder needs approval but named no fingerprint: $($answer.error.message)" }
  Write-Host "$($approval.name) $($approval.version) needs your approval before Orca runs it. Approving grants:"
  if ($approval.grants.executionDescription) { Write-Host "  - $($approval.grants.executionDescription)" }
  foreach ($capability in @($approval.grants.capabilities)) { if ($capability) { Write-Host "  - $($capability.description)" } }
  foreach ($contribution in @($approval.grants.contributions)) { if ($contribution) { Write-Host "  - $($contribution.kind): $($contribution.name)" } }
  if ($approval.why) { Write-Host $approval.why }
  if (-not (Confirm-Step 'Approve and load?')) {
    Write-Host "Not approved: $Folder stays loaded, but nothing in it runs. $Declined"
    return $false
  }
  $approved = Invoke-Orca @('plugin', 'dev', 'load', $Folder, '--approve', $fingerprint)
  if (-not $approved.ok) { throw "orca plugin dev load $Folder --approve: $($approved.error.message)" }
  Write-Host "Approved and loaded $Folder."
  return $true
}

function Get-DevChangeCount {
  $answer = Invoke-Orca @('plugin', 'list')
  if (-not $answer.ok) { throw "orca plugin list: $($answer.error.message)" }
  $plugin = @($answer.result.plugins) | Where-Object { $_.isDev -and ($_.pluginKey -eq $PluginId -or "$($_.pluginKey)".EndsWith(".$PluginId")) } | Select-Object -First 1
  if (-not $plugin) { return $null }
  return [int]$plugin.devChangeCount
}

# Writes a file in the team folder, as a board write would, gives Orca -ProbeSeconds to notice it, checks that the reload
# count did not move, and only then deletes the file: a file gone before Orca's watcher looks may not count as a change.
function Invoke-Probe {
  if (-not (Test-Path -LiteralPath $TeamFolder -PathType Container)) {
    Write-Host "Probe skipped: $TeamFolder does not exist yet."
    return $true
  }
  $before = Get-DevChangeCount
  if ($null -eq $before) {
    Write-Host 'Probe skipped: Orca has no development Orchestra Board loaded.'
    return $true
  }
  $file = Join-Path $TeamFolder $ProbeFile
  Set-Content -LiteralPath $file -Value 'Written and deleted by scripts/dev-runtime.ps1 to check that team folder writes do not reload the board.' -Encoding utf8
  try {
    Start-Sleep -Seconds $ProbeSeconds
    $after = Get-DevChangeCount
  } finally {
    Remove-Item -LiteralPath $file -Force
  }
  if ($after -eq $before) {
    Write-Host "Probe: wrote and deleted a file in $TeamFolder; the reload count stayed at $before."
    return $true
  }
  Write-Host "Probe: wrote and deleted a file in $TeamFolder; the reload count moved from $before to $after. The team folder is inside the dev-loaded folder: run setup."
  return $false
}

function Get-Worktrees {
  return @((Invoke-Git @('-C', $Repo, 'worktree', 'list', '--porcelain')) -split "`n" | Where-Object { $_ -like 'worktree *' } | ForEach-Object { $_.Substring(9) })
}

function Test-RuntimeWorktree {
  return [bool](@(Get-Worktrees) | Where-Object { Test-SamePath $_ $Runtime })
}

function Assert-Runtime {
  if (-not (Test-RuntimeWorktree)) { throw "$Runtime is not a worktree of $Repo. Run setup first." }
}

function Get-Commit([string]$Folder, [string]$Name) {
  return Invoke-Git @('-C', $Folder, 'rev-parse', '--verify', "$Name^{commit}")
}

function Write-RuntimeCommit {
  $head = Get-Commit $Runtime 'HEAD'
  $target = Get-Commit $Repo $Ref
  $short = $head.Substring(0, 7)
  if ($head -eq $target) {
    Write-Host "Runtime: $short, the commit of $Ref."
    return
  }
  $behind = Invoke-Git @('-C', $Repo, 'rev-list', '--count', "$head..$target")
  Write-Host "Runtime: $short; $Ref is at $($target.Substring(0, 7)), $behind commit(s) ahead. Run update."
}

function Invoke-Setup {
  if (Test-RuntimeWorktree) {
    Invoke-Git @('-C', $Runtime, 'checkout', '--detach', $Ref) | Out-Null
    Write-Host "Runtime $Runtime moved to $Ref."
  } else {
    if (Test-Path -LiteralPath $Runtime) { throw "$Runtime exists and is not a worktree of $Repo. Pass another -Runtime." }
    Invoke-Git @('-C', $Repo, 'worktree', 'add', '--detach', $Runtime, $Ref) | Out-Null
    Write-Host "Runtime $Runtime created at $Ref."
  }
  # Every folder of this board that Orca has dev-loaded, other than the runtime, goes: the checkout, or a runtime set up
  # elsewhere. Left loaded, it would run next to the runtime under the same plugin key and take over again after remove.
  $worktrees = @(Get-Worktrees)
  foreach ($folder in @(Get-LoadedFolders)) {
    if (Test-SamePath $folder $Runtime) { continue }
    if (@($worktrees | Where-Object { Test-SamePath $_ $folder }).Count) { Remove-DevFolder $folder }
  }
  if (-not (Add-DevFolder $Runtime "No board runs now: the checkout is unloaded. Run setup again to approve, or remove to go back to the checkout.")) { exit 3 }
  Write-RuntimeCommit
  if (-not (Invoke-Probe)) { exit 1 }
}

function Invoke-Update {
  Assert-Runtime
  Invoke-Git @('-C', $Runtime, 'checkout', '--detach', $Ref) | Out-Null
  Write-RuntimeCommit
}

function Invoke-Status {
  $loaded = @(Get-LoadedFolders)
  if (-not $loaded.Count) { Write-Host 'Dev-loaded: nothing.' }
  foreach ($folder in $loaded) {
    $label = if (Test-SamePath $folder $Runtime) { 'the runtime' } elseif (Test-SamePath $folder $Repo) { 'the checkout: its team folder writes reload the board; run setup' } else { 'another folder' }
    Write-Host "Dev-loaded: $folder ($label)."
  }
  if (Test-RuntimeWorktree) { Write-RuntimeCommit } else { Write-Host "Runtime: $Runtime does not exist. Run setup." }
  if (-not (Invoke-Probe)) { exit 1 }
}

function Invoke-Remove {
  Assert-Runtime
  if (Test-Loaded $Runtime) { Remove-DevFolder $Runtime }
  if (Confirm-Step "Load the checkout $Repo back into Orca's dev mode?") {
    Add-DevFolder $Repo "Run orca plugin dev load $Repo to approve it." | Out-Null
  }
  Invoke-Git @('-C', $Repo, 'worktree', 'remove', $Runtime) | Out-Null
  Write-Host "Removed $Runtime."
}

$Repo = if ($Repo) { Get-FullPath $Repo } else { Get-FullPath (Invoke-Git @('-C', $PSScriptRoot, 'rev-parse', '--show-toplevel')) }
$Runtime = if ($Runtime) { Get-FullPath $Runtime } else { "$Repo-runtime" }
$TeamFolder = if ($TeamFolder) { Get-FullPath $TeamFolder } else { Join-Path $Repo '.orca-team' }
if (Test-SamePath $Repo $Runtime) { throw "-Runtime must be another folder than the checkout $Repo." }
if (-not $Ref) {
  $Ref = Invoke-Git @('-C', $Repo, 'branch', '--show-current')
  if (-not $Ref) { throw "$Repo is on no branch. Pass -Ref." }
}
if (Test-Inside $TeamFolder $Runtime) { throw "The team folder $TeamFolder is inside the runtime ${Runtime}: every board write would reload the board." }

switch ($Action) {
  'setup' { Invoke-Setup }
  'update' { Invoke-Update }
  'status' { Invoke-Status }
  'remove' { Invoke-Remove }
}
