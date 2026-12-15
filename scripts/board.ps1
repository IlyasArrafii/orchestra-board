<#
The Orchestra Board columns: Backlog, In Progress, Under Review, Done.
Built from the specs in <team folder>/tasks and the Orca tasks. Read-only: it calls run-list, task-list, and for a Run
with a blocked task gate-list and worker-list, and never `check`, because `check` marks messages as read. It never writes a spec: the plugin's worker does, for New task
and for the tasks agents write to <team folder>/inbox (src/task-actions.ts, src/inbox.ts).

  pwsh scripts/board.ps1 -TeamFolder <path>        every column; Done shows the newest only
  pwsh scripts/board.ps1 -TeamFolder <path> -All   every Done card
  pwsh scripts/board.ps1 -TeamFolder <path> -Json  every item with its details, as JSON (what the plugin reads)

Column rules: README, "How cards move".
#>
param([switch]$All, [switch]$Json, [Parameter(Mandatory)][string]$TeamFolder)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$TeamFolder = (Resolve-Path -LiteralPath $TeamFolder).Path
$TasksDir = Join-Path $TeamFolder 'tasks'
$TeamFile = Join-Path $TeamFolder 'team.json'
$DoneShown = 5
# Agents come from team.json (edited in Orchestra Board → Settings); without it, from the agents/*.md file names.
$AgentIds = @(Get-ChildItem -Path (Join-Path $TeamFolder 'agents') -Filter '*.md' -File -ErrorAction SilentlyContinue | ForEach-Object { $_.BaseName.ToLower() })
$AgentNames = @{}
# team.json `renamed`: an agent's old ID -> the ID it has now (src/team-store.ts keeps it).
$RenamedIds = @{}
if (Test-Path $TeamFile) {
  try {
    $team = Get-Content -Raw -Encoding utf8 $TeamFile | ConvertFrom-Json
    $teamAgents = @($team.agents)
    $AgentIds = @($teamAgents | ForEach-Object { "$($_.id)".ToLower() } | Where-Object { $_ })
    foreach ($agent in $teamAgents) { $AgentNames["$($agent.id)".ToLower()] = "$($agent.name)" }
    if ($team.renamed) {
      foreach ($entry in @($team.renamed.PSObject.Properties)) {
        $to = "$($entry.Value)".ToLower()
        if ($AgentIds -contains $to -and $AgentIds -notcontains $entry.Name.ToLower()) { $RenamedIds[$entry.Name.ToLower()] = $to }
      }
    }
  } catch { }
}
# One English label per state; `state` is the stable code the plugin styles by.
$StateLabels = @{
  'not-started'       = 'Not started'
  'queued-deps'       = 'Queued: waiting on dependencies'
  'queued-ready'      = 'Queued: ready to start'
  'working'           = 'Working'
  'blocked'           = 'Blocked by decision gate'
  'blocked-no-gate'   = 'Blocked'
  'cancelled'         = 'Cancelled'
  'failed'            = 'Failed: needs a look'
  'reviewing'         = 'In review'
  'reviewed'          = 'Reviewed'
  'review-done'       = 'Review delivered'
  'consult-done'      = 'Consult delivered'
  'triage-done'       = 'Triage delivered'
  'failed-resolved'   = 'Failed, resolved'
  'inline-done'       = 'Inline: reviewed in parent spec'
  'approved'          = 'Approved'
  'merged'            = 'Merged'
  'closed'            = 'Closed'
  'changes-requested' = 'Changes requested'
  'interim'           = 'Interim review'
  'not-reviewed'      = 'Not reviewed'
  'waiting'           = 'Waiting for another task'
}
# Cards removed from the board (src/task-actions.ts writes state/removed-tasks.json). Orca cannot delete a task, so the
# removed cards' Orca tasks are left out of everything below; a **Depends on:** line naming one waits for a removed task.
$RemovedFile = Join-Path $TeamFolder 'state/removed-tasks.json'
$RemovedTaskIds = [System.Collections.Generic.HashSet[string]]::new()
$RemovedCards = @()
if (Test-Path -LiteralPath $RemovedFile) {
  try {
    $RemovedCards = @((Get-Content -Raw -Encoding utf8 -LiteralPath $RemovedFile | ConvertFrom-Json).cards | Where-Object { $_ })
  } catch {
    # A file that cannot be read would bring the removed cards back: the board says so instead.
    throw "state/removed-tasks.json could not be read, so the board cannot leave out the cards removed from it: $($_.Exception.Message)"
  }
  foreach ($card in $RemovedCards) { foreach ($id in @($card.taskIds)) { if ("$id") { [void]$RemovedTaskIds.Add("$id") } } }
}
$BriefLimit = 30000
$PriorityRank = @{ P1 = 1; P2 = 2; P3 = 3 }
$DoneVerdicts = 'Approved', 'Merged', 'Closed'
$Columns = 'Backlog', 'In Progress', 'Under Review', 'Done'
$NameWidth = 44
# A worker report can be long; the board only needs enough of it to trace the work.
$ReportBodyLimit = 20000

function Invoke-Orca {
  param([Parameter(Mandatory)][string[]]$Arguments)
  # The exit code decides failure; stderr lines must not stop the script on their own.
  $ErrorActionPreference = 'Continue'
  $lines = & orca @Arguments --json 2>&1
  $stdout = ($lines | Where-Object { $_ -isnot [System.Management.Automation.ErrorRecord] }) -join "`n"
  $stderr = ($lines | Where-Object { $_ -is [System.Management.Automation.ErrorRecord] }) -join "`n"
  if ($LASTEXITCODE -ne 0) { throw "orca $($Arguments -join ' ') exited $LASTEXITCODE. $stderr $stdout".Trim() }
  $parsed = $stdout | ConvertFrom-Json
  if (-not $parsed.ok) { throw "orca $($Arguments -join ' ') did not answer ok: $stdout" }
  $parsed.result
}

# Every row under $Property of a list Orca answers in pages (`nextCursor`).
function Get-OrcaPages([string[]]$Arguments, [string]$Property) {
  $rows = [System.Collections.Generic.List[object]]::new()
  $cursor = $null
  do {
    $arguments = $Arguments
    if ($cursor) { $arguments += '--cursor', $cursor }
    $page = Invoke-Orca $arguments
    foreach ($row in @($page.$Property | Where-Object { $_ })) { $rows.Add($row) }
    $previous = $cursor
    $cursor = $page.nextCursor
  } while ($cursor -and $cursor -ne $previous)
  , $rows
}

# What a Run says about its blocked tasks: the task IDs with a pending decision gate, and each task's latest dispatch
# (worker-list is newest first). Either is $null when Orca could not list it; a blocked task then keeps
# "Blocked by decision gate", so a failed call never moves a card.
function Get-RunBlockers([string]$RunId) {
  $gated = [System.Collections.Generic.HashSet[string]]::new()
  try {
    foreach ($gate in (Get-OrcaPages @('orchestration', 'gate-list', '--run', $RunId, '--status', 'pending') 'gates')) {
      $taskId = "$($gate.taskId ?? $gate.task_id)"
      if ($taskId) { [void]$gated.Add($taskId) }
    }
  } catch { $gated = $null }
  $latest = @{}
  try {
    foreach ($worker in (Get-OrcaPages @('orchestration', 'worker-list', '--run', $RunId) 'workers')) {
      $taskId = "$($worker.taskId)"
      if ($taskId -and -not $latest.ContainsKey($taskId)) { $latest[$taskId] = $worker }
    }
  } catch { $latest = $null }
  [pscustomobject]@{ Gated = $gated; Latest = $latest }
}

# Worker states after which a worker can no longer report (Orca retries from them: `worker-start --retry-of`).
$EndedWorkerStates = 'stopped', 'failed', 'abandoned'

# Why an Orca task is `blocked`: 'gate' (a pending decision gate), 'ended' (no gate, and its latest dispatch stopped,
# failed or exited: Orca leaves a task blocked after worker-stop and worker-abandon), 'live' (no gate, and a dispatch
# still on it or none), or $null when gate-list or worker-list could not be read.
function Get-BlockedCause($Task, $Blockers) {
  if (-not $Blockers -or $null -eq $Blockers.Gated) { return $null }
  if ($Blockers.Gated.Contains("$($Task.id)")) { return 'gate' }
  if ($null -eq $Blockers.Latest) { return $null }
  $worker = $Blockers.Latest["$($Task.id)"]
  if ($worker -and ("$($worker.state)" -in $EndedWorkerStates -or "$($worker.liveness)" -eq 'exited')) { return 'ended' }
  'live'
}

function Get-BlockedCauseOf($Task) {
  if ($Task -and $Task.PSObject.Properties['blockedCause']) { $Task.blockedCause } else { $null }
}

# A task the board treats as failed although Orca says `blocked`: its worker ended and no gate is pending.
function Test-WorkerEnded($Task) {
  [bool]($Task -and $Task.status -eq 'blocked' -and (Get-BlockedCauseOf $Task) -eq 'ended')
}

# Each task comes back with the objective of its Run, and a blocked one with why it is blocked (Get-BlockedCause).
function Get-OrcaTasks {
  $tasks = [System.Collections.Generic.List[object]]::new()
  $cursor = $null
  do {
    $arguments = @('orchestration', 'run-list', '--full')
    if ($cursor) { $arguments += '--cursor', $cursor }
    $page = Invoke-Orca $arguments
    foreach ($run in @($page.runs | Where-Object { $_ -and -not $_.legacy })) {
      $runTasks = @((Invoke-Orca 'orchestration', 'task-list', '--run', $run.id, '--full').tasks | Where-Object { $_ -and -not $RemovedTaskIds.Contains("$($_.id)") })
      # Only a Run with a blocked task is asked why.
      $blockers = if (@($runTasks | Where-Object { $_.status -eq 'blocked' }).Count) { Get-RunBlockers $run.id } else { $null }
      foreach ($task in $runTasks) {
        if ($task.status -eq 'blocked') { $task | Add-Member -NotePropertyName blockedCause -NotePropertyValue (Get-BlockedCause $task $blockers) -Force }
        $tasks.Add([pscustomobject]@{ Task = $task; RunObjective = "$($run.objective)" })
      }
    }
    $previous = $cursor
    $cursor = $page.nextCursor
  } while ($cursor -and $cursor -ne $previous)
  $tasks
}

# Orca mixes "2026-11-07 16:41:23" (UTC, no zone) and ISO strings that ConvertFrom-Json may already turn into DateTime.
function Get-UtcKey($Value) {
  if ($null -eq $Value -or "$Value" -eq '') { return '' }
  $styles = [Globalization.DateTimeStyles]'AssumeUniversal, AdjustToUniversal'
  $date = if ($Value -is [datetime]) { $Value.ToUniversalTime() } else { [datetime]::Parse("$Value", [Globalization.CultureInfo]::InvariantCulture, $styles) }
  $date.ToString('yyyy-MM-ddTHH:mm:ss')
}

function Get-UtcIso($Value) {
  $key = Get-UtcKey $Value
  if ($key) { "${key}Z" } else { $null }
}

function Get-ReviewText([string]$Text) {
  $heading = [regex]::Match($Text, '(?m)^## Review\s*$')
  if ($heading.Success) { $Text.Substring($heading.Index + $heading.Length) } else { $null }
}

# The last verdict line under "## Review" decides; lines such as "Agent B — …", "Follow-up — …" or "Steer — …" (an update
# sent to the running worker) are notes, not verdicts, and a Steer line opens no round.
function Get-Verdict([string]$Text) {
  $review = Get-ReviewText $Text
  if ($null -eq $review) { return $null }
  $verdict = $null
  foreach ($line in $review.Split("`n")) {
    if ($line -cmatch '^(Approved|Merged|Closed|Changes requested|Interim|Rework)\b') { $verdict = $Matches[1] }
  }
  # "Rework" (written by Orchestra Board when the agent restarts after "Changes requested") opens a new round.
  if ($verdict -eq 'Rework') { return $null }
  $verdict
}

# The card and round a review spec (or Orca's copy of one) reviews, from its `**Reviews:**` line; no round is round 1.
function Get-ReviewsRound([string]$Text) {
  if ($Text -notmatch '(?m)^\*\*Reviews:\*\*\s*(tasks/[^\s]+\.md)(?:\s*\(round\s*(\d+)\))?') { return $null }
  [pscustomobject]@{ Reviews = $Matches[1]; Round = if ($Matches[2]) { [int]$Matches[2] } else { 1 } }
}

# The card and round a consult spec answers, from its `**Consults:** tasks/x.md (n)` line (src/task-actions.ts).
function Get-ConsultsRound([string]$Text) {
  if ($Text -notmatch '(?m)^\*\*Consults:\*\*\s*(tasks/[^\s]+\.md)(?:\s*\((?:round\s*)?(\d+)\))?') { return $null }
  [pscustomobject]@{ Consults = $Matches[1]; Round = if ($Matches[2]) { [int]$Matches[2] } else { 1 } }
}

# The card and round a lead's triage spec triages, from its `**Triages:** tasks/x.md (round n)` line (src/task-actions.ts).
function Get-TriagesRound([string]$Text) {
  if ($Text -notmatch '(?m)^\*\*Triages:\*\*\s*(tasks/[^\s]+\.md)(?:\s*\((?:round\s*)?(\d+)\))?') { return $null }
  [pscustomobject]@{ Triages = $Matches[1]; Round = if ($Matches[2]) { [int]$Matches[2] } else { 1 } }
}

function Read-Spec([System.IO.FileInfo]$File) {
  $text = (Get-Content -Raw -Encoding utf8 $File.FullName) -replace "`r`n", "`n"
  # The owner is the longest agent ID the file name starts with, since IDs may hold dashes ("dewi-lestari").
  # tasks/unassigned-<name>.md (or any prefix that is not an agent) is a spec with no assignee yet.
  $base = $File.BaseName
  $owner = @($AgentIds | Where-Object { $base.StartsWith("$_-", [StringComparison]::OrdinalIgnoreCase) } | Sort-Object Length -Descending | Select-Object -First 1)
  if ($owner) {
    $persona = $owner[0]
    $name = $base.Substring($persona.Length + 1)
  } else {
    $persona = '-'
    $name = ($base -split '-', 2)[-1]
  }
  $review = Get-ReviewText $text
  $beforeReview = if ($null -ne $review) { $text.Substring(0, $text.Length - $review.Length) } else { $text }
  # A review spec written by Orchestra Board names the card it reviews and the round.
  $reviews = $null
  $reviewRound = $null
  $reviewed = Get-ReviewsRound $beforeReview
  if ($reviewed) {
    $reviews = $reviewed.Reviews
    $reviewRound = $reviewed.Round
  }
  # A consult spec names the card whose worker asked, and the round it asked in; it is linked like a review.
  $consults = $null
  $consultRound = $null
  $consulted = if ($reviewed) { $null } else { Get-ConsultsRound $beforeReview }
  if ($consulted) {
    $consults = $consulted.Consults
    $consultRound = $consulted.Round
  }
  # A triage spec names the card whose leftovers the lead triages, and the round; it is linked like a review.
  $triages = $null
  $triageRound = $null
  $triaged = if ($reviewed -or $consulted) { $null } else { Get-TriagesRound $beforeReview }
  if ($triaged) {
    $triages = $triaged.Triages
    $triageRound = $triaged.Round
  }
  # Assigned outside `if`: an `if` expression unrolls a one-element array into a plain string. A line keeps its
  # indent: an indented line continues the note of the line above, and Get-Verdict never reads it as a verdict.
  $reviewLines = @()
  if ($null -ne $review) { $reviewLines = @($review.Split("`n") | ForEach-Object { $_.TrimEnd() } | Where-Object { $_.Trim() }) }
  # Lines in the brief (below the first `---`, so never from a prompt): who should do and review it, what it
  # waits for, and where it runs. Several `**Depends on:**` lines, or one with `;` between tasks, add up.
  $separator = [regex]::Match($beforeReview, '(?m)^---\s*$')
  $briefPart = if ($separator.Success) { $beforeReview.Substring($separator.Index + $separator.Length) } else { $beforeReview }
  $dependsOn = @([regex]::Matches($briefPart, '(?mi)^\*\*Depends on:\*\*\s*(.+?)\s*$') | ForEach-Object { $_.Groups[1].Value -split '\s*;\s*' } | Where-Object { $_ -and $_ -notmatch '^(none|tidak ada|-)$' })
  [pscustomobject]@{
    File        = $File
    Persona     = $persona
    Name        = if ($name) { $name } else { $File.BaseName }
    Priority    = if ($text -match '(?m)^\*\*Priority:\*\*\s*(P[1-3])\b') { $Matches[1].ToUpper() } else { '-' }
    Heading     = if ($text -match '(?m)^# Task:.*$') { $Matches[0].TrimEnd() } else { $null }
    Text        = $text
    Verdict     = Get-Verdict $text
    ReviewLines = $reviewLines
    Reviews     = $reviews
    ReviewRound = $reviewRound
    Consults    = $consults
    ConsultRound = $consultRound
    Triages     = $triages
    TriageRound = $triageRound
    FollowUpOf  = Get-SpecField $briefPart 'Follow-up of'
    From        = Get-SpecField $briefPart 'From'
    StartManual = (Get-SpecField $briefPart 'Start') -match '^manual\b'
    Assignee    = Get-SpecField $briefPart 'Assignee'
    Reviewer    = Get-SpecField $briefPart 'Reviewer'
    Branch      = Get-SpecField $briefPart 'Branch'
    DependsOn   = $dependsOn
    Modified    = $File.LastWriteTimeUtc
  }
}

# A spec file under the ID its agent has now: tasks/<old-id>-<rest>.md -> tasks/<new-id>-<rest>.md, by the longest old
# ID in $RenamedIds the name starts with; $null when it starts with none. A rename moves the agent's specs but leaves
# the specs in Orca as they are (Orca links a task to its card only while its copy is the start of the file), so a
# `**Reviews:**` or `**Depends on:**` line there may still name the old file.
function Get-RenamedSpecFile([string]$File) {
  if ($File -notmatch '^tasks/(.+)\.md$') { return $null }
  $base = $Matches[1]
  $old = @($RenamedIds.Keys | Where-Object { $base.StartsWith("$_-", [StringComparison]::OrdinalIgnoreCase) } | Sort-Object Length -Descending | Select-Object -First 1)
  if (-not $old) { return $null }
  "tasks/$($RenamedIds[$old[0]])-$($base.Substring($old[0].Length + 1)).md"
}

# The item whose spec file is $File, else (its agent renamed) the item under the new ID; $null when neither is there.
function Find-SpecItem([string]$File, [string]$ExceptKey) {
  foreach ($candidate in @($File, (Get-RenamedSpecFile $File))) {
    if (-not $candidate) { continue }
    $found = $items | Where-Object { $_.key -ne $ExceptKey -and $_.specFile -eq $candidate } | Select-Object -First 1
    if ($found) { return $found }
  }
  $null
}

function Get-SpecField([string]$Text, [string]$Name) {
  if ($Text -match "(?mi)^\*\*$([regex]::Escape($Name)):\*\*\s*(.+?)\s*$") { $Matches[1] } else { $null }
}

function Get-TaskResult($Task) {
  $raw = "$($Task.result)".Trim()
  if (-not $raw.StartsWith('{')) { return $null }
  try { $raw | ConvertFrom-Json } catch { $null }
}

function Get-Report($Result) {
  if (-not $Result) { return $null }
  $body = "$($Result.body)"
  if ($body.Length -gt $ReportBodyLimit) { $body = $body.Substring(0, $ReportBodyLimit) + "`n…" }
  [pscustomobject]@{
    outcome       = $Result.outcome
    subject       = $Result.subject
    body          = $body
    filesModified = @($Result.filesModified | Where-Object { $_ })
    # The agent's full report file: the plugin copies its text into the card's history when the agent reports.
    reportPath    = if ("$($Result.reportPath)".Trim()) { "$($Result.reportPath)".Trim() } else { $null }
  }
}

# One Orca task of a card with its own report: round 1 is the first start, and each rework adds one.
function New-Round($Task, [int]$Number) {
  [pscustomobject]@{
    round       = $Number
    taskId      = $Task.id
    title       = "$($Task.task_title)"
    status      = $Task.status
    createdAt   = Get-UtcIso $Task.created_at
    completedAt = Get-UtcIso $Task.completed_at
    workerEnded = Test-WorkerEnded $Task
    report      = Get-Report (Get-TaskResult $Task)
  }
}

function Test-Cancelled($Task) {
  $result = "$($Task.result)".Trim()
  -not $result.StartsWith('{') -and $result -match 'cancel'
}

# Returns column and state code.
function Get-Placement($Task, $Spec) {
  if (-not $Task) {
    if ($Spec.Verdict -in $DoneVerdicts) { return 'Done', $Spec.Verdict.ToLower() }
    return 'Backlog', 'not-started'
  }
  switch ($Task.status) {
    'pending' { return 'Backlog', 'queued-deps' }
    'ready' { return 'Backlog', 'queued-ready' }
    'dispatched' { return 'In Progress', 'working' }
    # A blocked task whose worker ended with no gate pending is handled as a failed one (Test-WorkerEnded).
    { $_ -eq 'failed' -or (Test-WorkerEnded $Task) } {
      if (Test-Cancelled $Task) { return 'Done', 'cancelled' }
      if ($Spec -and $Spec.Verdict -in $DoneVerdicts) { return 'Done', 'failed-resolved' }
      return 'Under Review', 'failed'
    }
    'blocked' {
      if ((Get-BlockedCauseOf $Task) -eq 'live') { return 'In Progress', 'blocked-no-gate' }
      return 'In Progress', 'blocked'
    }
    'completed' {
      if (-not $Spec) { return 'Done', 'inline-done' }
      if ($Spec.Verdict -in $DoneVerdicts) { return 'Done', $Spec.Verdict.ToLower() }
      # A finished review is done; its verdict shows on the card it reviews. So is a finished consult: its answer
      # went to the worker who asked.
      if ($Spec.Reviews -and -not $Spec.Verdict) { return 'Done', 'review-done' }
      if ($Spec.Consults -and -not $Spec.Verdict) { return 'Done', 'consult-done' }
      if ($Spec.Triages -and -not $Spec.Verdict) { return 'Done', 'triage-done' }
      if ($Spec.Verdict -eq 'Changes requested') { return 'In Progress', 'changes-requested' }
      if ($Spec.Verdict -eq 'Interim') { return 'Under Review', 'interim' }
      return 'Under Review', 'not-reviewed'
    }
    default { return 'In Progress', 'unknown' }
  }
}

function Get-StateLabel([string]$State, $Task) {
  if ($State -eq 'unknown') { return "Orca status: $($Task.status)" }
  $StateLabels[$State]
}

# The brief is what follows the first `---` line, below the agent (and team) prompt; src/task-actions.ts writes specs.
function Get-Brief([string]$Text, [switch]$WholeText) {
  $separator = [regex]::Match($Text, '(?m)^---\s*$')
  $brief = if ($separator.Success -and -not $WholeText) { $Text.Substring($separator.Index + $separator.Length) } else { $Text }
  $review = [regex]::Match($brief, '(?m)^## Review\s*$')
  if ($review.Success) { $brief = $brief.Substring(0, $review.Index) }
  $brief = $brief.Trim()
  if ($brief.Length -gt $BriefLimit) { $brief = $brief.Substring(0, $BriefLimit) + "`n…" }
  $brief
}

function New-Item-Record($Entry, $Spec) {
  $task = $Entry.Task
  $column, $state = Get-Placement $task $Spec
  $label = Get-StateLabel $state $task
  $result = if ($task) { Get-TaskResult $task } else { $null }
  $deps = @()
  if ($task -and "$($task.deps)".Trim()) { try { $deps = @("$($task.deps)" | ConvertFrom-Json) } catch { $deps = @() } }
  $rounds = [System.Collections.Generic.List[object]]::new()
  foreach ($roundTask in @($Entry.Rounds)) { $rounds.Add((New-Round $roundTask ($rounds.Count + 1))) }

  if ($Spec) {
    $persona = $Spec.Persona
    $title = if ($Spec.Heading) { $Spec.Heading -replace '^# Task:\s*', '' } else { $Spec.Name }
  } else {
    $taskTitle = "$($task.task_title)"
    $persona = if ($taskTitle -match '^([A-Za-z][\w-]*):' -and $AgentIds -contains $Matches[1].ToLower()) { $Matches[1].ToLower() } else { '-' }
    $title = $taskTitle
  }

  [pscustomobject]@{
    key          = if ($Spec) { "spec:$($Spec.File.BaseName)" } else { "task:$($task.id)" }
    column       = $column
    state        = $state
    label        = $label
    # An inline spec has no persona above a `---` line, so any `---` in it is just a divider.
    brief        = if ($Spec) { Get-Brief $Spec.Text } else { Get-Brief ("$($task.spec)" -replace "`r`n", "`n") -WholeText }
    priority     = if ($Spec) { $Spec.Priority } else { '-' }
    persona      = $persona
    name         = if ($Spec) { $Spec.Name } else { $title }
    title        = $title
    specFile     = if ($Spec) { "tasks/$($Spec.File.Name)" } else { $null }
    reviews      = if ($Spec) { $Spec.Reviews } else { $null }
    reviewRound  = if ($Spec) { $Spec.ReviewRound } else { $null }
    consults     = if ($Spec) { $Spec.Consults } else { $null }
    consultRound = if ($Spec) { $Spec.ConsultRound } else { $null }
    triages      = if ($Spec) { $Spec.Triages } else { $null }
    triageRound  = if ($Spec) { $Spec.TriageRound } else { $null }
    followUpOf   = if ($Spec) { $Spec.FollowUpOf } else { $null }
    followUpFrom = if ($Spec -and $Spec.FollowUpOf) { $Spec.From } else { $null }
    startManual  = if ($Spec) { [bool]$Spec.StartManual } else { $false }
    reviewer     = $null
    proposedAssignee = if ($Spec) { $Spec.Assignee } else { $null }
    proposedReviewer = if ($Spec) { $Spec.Reviewer } else { $null }
    dependsOn    = if ($Spec) { @($Spec.DependsOn) } else { @() }
    waitingFor   = @()
    branch       = if ($Spec) { $Spec.Branch } else { $null }
    specModified = if ($Spec) { Get-UtcIso $Spec.Modified } else { $null }
    taskId       = $task.id
    olderTaskIds = @($Entry.Older)
    runId        = $task.run_id
    runObjective = if ($task) { $Entry.RunObjective } else { $null }
    status       = $task.status
    workerEnded  = Test-WorkerEnded $task
    deps         = $deps
    createdAt    = if ($task) { Get-UtcIso $task.created_at } else { $null }
    completedAt  = if ($task) { Get-UtcIso $task.completed_at } else { $null }
    time         = if ($task) { Get-UtcKey ($task.completed_at ?? $task.created_at) } else { Get-UtcKey $Spec.Modified }
    report       = Get-Report $result
    rounds       = @($rounds)
    review       = if ($Spec -and $Spec.ReviewLines.Count) { [pscustomobject]@{ verdict = $Spec.Verdict; lines = @($Spec.ReviewLines) } } else { $null }
  }
}

function Format-Cell([string]$Text, [int]$Width) {
  if ($Text.Length -le $Width) { return $Text.PadRight($Width) }
  $Text.Substring(0, $Width - 3) + '...'
}

$tasks = @(Get-OrcaTasks | ForEach-Object {
    [pscustomobject]@{
      Task         = $_.Task
      RunObjective = $_.RunObjective
      Spec         = ("$($_.Task.spec)" -replace "`r`n", "`n").TrimEnd()
      Used         = $false
    }
  })

$items = [System.Collections.Generic.List[object]]::new()

foreach ($file in @(Get-ChildItem -Path $TasksDir -Filter '*.md' -File -ErrorAction SilentlyContinue)) {
  $spec = Read-Spec $file
  # Orca keeps the spec as it was at start; reviews are only appended ("## Review"), so the file starts with it.
  $hits = @($tasks | Where-Object { $_.Spec -and $spec.Text.StartsWith($_.Spec, [StringComparison]::Ordinal) })
  # Fallback for a spec edited after start, e.g. a changed Priority line. Not for a review, consult or triage spec: every
  # review of a card has the same heading, and nothing edits one after its start, so they link by their start only.
  if (-not $hits -and $spec.Heading -and -not $spec.Reviews -and -not $spec.Consults -and -not $spec.Triages) {
    $hits = @($tasks | Where-Object { ($_.Spec -split "`n") -ccontains $spec.Heading })
  }
  $hits | ForEach-Object { $_.Used = $true }
  $sorted = @($hits | Sort-Object { Get-UtcKey $_.Task.created_at })
  $latest = $sorted | Select-Object -Last 1
  $entry = [pscustomobject]@{
    Task         = $latest.Task
    RunObjective = $latest.RunObjective
    Older        = @($sorted | Select-Object -SkipLast 1 | ForEach-Object { $_.Task.id })
    Rounds       = @($sorted | ForEach-Object { $_.Task })
  }
  $items.Add((New-Item-Record $entry $spec))
}

# Tasks started with an inline --spec have no file, so they carry no Priority and no "## Review". A conflict
# resolver the board started for a card's Approve & merge (its spec has a **Resolves:** line) shows in that card's
# Merge section, not as a card of its own.
foreach ($task in @($tasks | Where-Object { -not $_.Used -and "$($_.Task.spec)" -notmatch '(?m)^\*\*Resolves:\*\*' })) {
  $entry = [pscustomobject]@{ Task = $task.Task; RunObjective = $task.RunObjective; Older = @(); Rounds = @($task.Task) }
  $items.Add((New-Item-Record $entry $null))
}

# Link each review card to the card it reviews (a spec named by its agent's old ID still reaches it). A review
# counts for the card's current round (one round per task run); while it runs the card reads "In review: <name>",
# once it is back "Reviewed by <name>". A review spec no Orca task runs yet (a start cut off by a reload) leaves the
# card not reviewed: the board starts that spec.
foreach ($reviewItem in @($items | Where-Object { $_.reviews })) {
  $original = Find-SpecItem $reviewItem.reviews
  if (-not $original) { continue }
  $round = if ($original.taskId) { @($original.olderTaskIds).Count + 1 } else { 1 }
  if ($reviewItem.reviewRound -ne $round) { continue }
  # A started review wins over one not started; among the same kind, the later spec name.
  $previous = $original.reviewer
  if ($previous) {
    $previousStarted = [bool]$previous.status
    $started = [bool]$reviewItem.taskId
    if ($previousStarted -and -not $started) { continue }
    if ($previousStarted -eq $started -and $previous.key -gt $reviewItem.key) { continue }
  }
  $original.reviewer = [pscustomobject]@{ key = $reviewItem.key; persona = $reviewItem.persona; round = $round; status = $reviewItem.status; workerEnded = $reviewItem.workerEnded }
  if ($original.column -eq 'Under Review' -and $original.state -in 'not-reviewed', 'reviewing', 'reviewed') {
    $name = if ($AgentNames[$reviewItem.persona]) { $AgentNames[$reviewItem.persona] } else { $reviewItem.persona }
    if (-not $reviewItem.taskId) {
      $original.state = 'not-reviewed'
      $original.label = "Review not started: $name"
    } elseif ($reviewItem.status -eq 'completed') {
      $original.state = 'reviewed'
      $original.label = "Reviewed by $name"
    } else {
      $original.state = 'reviewing'
      $original.label = "In review: $name"
    }
  }
}

# While the lead triages what a reviewed round leaves over, the card's label says so; its state stays as it is.
foreach ($triageItem in @($items | Where-Object { $_.triages -and $_.taskId -and $_.status -notin 'completed', 'failed' })) {
  $original = Find-SpecItem $triageItem.triages
  if (-not $original -or $original.state -ne 'reviewed') { continue }
  $round = if ($original.taskId) { @($original.olderTaskIds).Count + 1 } else { 1 }
  if ($triageItem.triageRound -ne $round) { continue }
  $name = if ($AgentNames[$triageItem.persona]) { $AgentNames[$triageItem.persona] } else { $triageItem.persona }
  $original.label = "Triaging: $name"
}

# A card not started yet waits while a task it depends on (by title or spec file; a file named by an agent's old ID
# reaches it under the new one) is not Done. A dependency that matches no card also waits, so a typo never starts
# work early; one that names a removed card waits for a removed task, which only a person's Start or an edit of the
# line ends. The worker starts it once nothing waits.
foreach ($item in @($items | Where-Object { $_.state -eq 'not-started' -and @($_.dependsOn).Count })) {
  $waiting = [System.Collections.Generic.List[string]]::new()
  $waitingRemoved = [System.Collections.Generic.List[string]]::new()
  foreach ($dependency in @($item.dependsOn)) {
    $ref = "$dependency".Trim()
    $file = ($ref -replace '^tasks/', '' -replace '\.md$', '')
    $match = $items | Where-Object { $_.key -ne $item.key -and ($_.title -eq $ref -or $_.specFile -eq "tasks/$file.md") } | Select-Object -First 1
    if (-not $match) { $match = Find-SpecItem "tasks/$file.md" $item.key }
    if ($match) {
      if ($match.column -ne 'Done') { $waiting.Add($match.title) }
      continue
    }
    $removed = $RemovedCards | Where-Object { "$($_.title)" -eq $ref -or ("$($_.specFile)" -and "$($_.specFile)" -eq "tasks/$file.md") } | Select-Object -First 1
    if ($removed) {
      $waiting.Add("$ref (removed task)")
      $waitingRemoved.Add("$ref (removed task)")
    } else {
      $waiting.Add("$ref (no such task)")
    }
  }
  if ($waiting.Count) {
    $item.waitingFor = @($waiting)
    # Only a card that waits for a removed task carries the list, as the Node reader builds it.
    if ($waitingRemoved.Count) { $item | Add-Member -NotePropertyName waitingForRemoved -NotePropertyValue @($waitingRemoved) -Force }
    $item.state = 'waiting'
    $item.label = "Waiting for: $($waiting -join '; ')"
  }
}

if ($Json) {
  [pscustomobject]@{
    generatedAt = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
    teamFolder  = $TeamFolder
    columns     = $Columns
    items       = @($items)
  } | ConvertTo-Json -Depth 8 -Compress
  return
}

foreach ($column in $Columns) {
  $rows = @($items | Where-Object column -EQ $column)
  if ($column -eq 'Done') {
    $rows = @($rows | Sort-Object time -Descending)
  } else {
    $rows = @($rows | Sort-Object { $PriorityRank[$_.priority] ?? 9 }, time)
  }
  $hidden = 0
  if ($column -eq 'Done' -and -not $All -and $rows.Count -gt $DoneShown) {
    $hidden = $rows.Count - $DoneShown
    $rows = @($rows | Select-Object -First $DoneShown)
  }
  $header = "$column ($($rows.Count + $hidden))"
  if ($hidden) { $header += "  $DoneShown newest; -All shows every one" }
  Write-Output $header
  if (-not $rows) { Write-Output '  (empty)' }
  foreach ($row in $rows) {
    $persona = if ($row.persona -eq '-') { '-' } else { (Get-Culture).TextInfo.ToTitleCase($row.persona) }
    $line = '  {0,-3} {1,-7}{2} {3}' -f $row.priority, $persona, (Format-Cell $row.name $NameWidth), $row.label
    if ($row.taskId) { $line += "  $($row.taskId)" }
    Write-Output $line
  }
  Write-Output ''
}
