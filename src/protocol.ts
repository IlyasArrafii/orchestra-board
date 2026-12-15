// The worker <-> editor contract, declared once: the worker and every editor module read it.
// BoardItem is one item of the board's snapshot; the column rules live in src/board-read.ts (README, "How cards move").

export type Column = 'Backlog' | 'In Progress' | 'Under Review' | 'Done'

/** The reader's stable state codes (board-read.ts); `label` carries the English text for each. */
export type ItemState =
  | 'not-started'
  | 'waiting'
  | 'queued-deps'
  | 'queued-ready'
  | 'working'
  | 'blocked'
  | 'blocked-no-gate'
  | 'cancelled'
  | 'failed'
  | 'failed-resolved'
  | 'inline-done'
  | 'approved'
  | 'merged'
  | 'closed'
  | 'changes-requested'
  | 'interim'
  | 'not-reviewed'
  | 'reviewing'
  | 'reviewed'
  | 'review-done'
  | 'consult-done'
  | 'triage-done'
  | 'answer-done'
  | 'unknown'

export type Priority = 'P1' | 'P2' | 'P3' | '-'

export type BoardReport = {
  outcome: string | null
  subject: string | null
  /** Empty in `board.load`; `board.item` sends it. */
  body: string
  filesModified: string[]
  /**
   * The full report file the agent named (`--report-path`), in the agent's own folder: the board copies its text into
   * the card's history when the agent reports (see SavedReportInfo). Null or left out when it named none.
   */
  reportPath?: string | null
}

/**
 * How the board picked who did a round, reviewed it or answered a consult, as the card's history keeps it: Jev's pick
 * with the Choice's probability and the companion Noul's probability that anyone fits, the spec's `**Assignee:**` or
 * `**Reviewer:**` line, the person on the board (a button, a dialog or `orchestra-board`), the card's assignee (a later
 * start of the agent first picked for the card: a rework or a Retry), or a fallback (`why`).
 */
export type PickHow =
  | { by: 'jev'; probability: number; anyFits: number }
  | { by: 'line'; line: 'Assignee' | 'Reviewer' }
  | { by: 'person' }
  | { by: 'assignee' }
  | { by: 'fallback'; why: string }

/** Who was picked, how, and when (ISO). */
export type RoundPick = { agent: string; how: PickHow; at: string }

/**
 * A full report the board saved from the agent's `reportPath` (state/history/<spec>.json): `missing` when the file was
 * gone when the agent reported, `cut` when it was longer than the board keeps, `relative` (with `missing`) when the path
 * was not absolute and the task had no worktree to read it in. Its text comes from `task.fullReport`.
 */
export type SavedReportInfo = { path: string; savedAt: string; missing: boolean; cut: boolean; relative?: boolean }

/**
 * The `## Review` lines of a spec, blank lines left out. A line indented with spaces continues the line above
 * (a note written over several lines); the reader keeps that indent, and never reads a verdict from such a line.
 */
export type BoardReview = { verdict: string | null; lines: string[] }

/** A file a commit changed; `added` and `removed` are null for a binary file. */
export type ChangedFile = { path: string; added: number | null; removed: number | null }
export type RoundCommit = { hash: string; subject: string; committedAt: string; files: ChangedFile[] }

/** One hunk of a file's diff: `lines` start with ' ' (unchanged), '-' (removed) or '+' (added). */
export type DiffHunk = { oldStart: number; oldLines: number; newStart: number; newLines: number; section: string; lines: string[] }

/** One file of a task's diff. `path` is the new path (the old one for a deleted file); `oldPath` is set on a rename. */
export type DiffFile = {
  path: string
  oldPath: string | null
  status: 'M' | 'A' | 'D' | 'R'
  /** Null for a binary file, which has no lines. */
  added: number | null
  removed: number | null
  binary: boolean
  /** Too large to send with the others: no hunks, and Load diff asks `task.diffFile` for it alone. */
  folded: boolean
  hunks: DiffHunk[]
  /** The last hunk reaches the end of the new file, so no unchanged lines follow it. */
  endsAtEnd: boolean
}

export type DiffCommit = { hash: string; subject: string; author: string; committedAt: string }

/**
 * A task's whole change: from where its branch left the base (`base`) to its tip (`head`), or after the branch is
 * gone, from the recorded merge's first parent's merge base to its second parent (`source: 'merge'`).
 */
export type TaskDiff = {
  base: string
  head: string
  source: 'branch' | 'merge'
  /** The range's commits, newest first. */
  commits: DiffCommit[]
  files: DiffFile[]
  /** The task's worktree still exists, so a file's path opens in Orca's editor (`task.openChanged`). */
  canOpen: boolean
}

/**
 * Lines of one side of a conflict, each with its line number in that side's own file (the base's, the task
 * branch's, or the merge base's for the original). A number is null for a line that side's file does not hold
 * there, such as a line git merged in from the other branch.
 */
export type ConflictSide = { lines: string[]; numbers: (number | null)[] }

/**
 * A conflicting file's parts, in order: unchanged lines (the same on both sides, numbered on each side), conflicts,
 * each with the base's side, the task's side and the original (the merge base's lines, null when git wrote none),
 * and gaps: unchanged lines left out of the answer, which load with the whole file. `label` names the original
 * as git's marker does (the merge base's short hash).
 */
export type ConflictPart =
  | { kind: 'context'; lines: string[]; base: (number | null)[]; task: (number | null)[] }
  | { kind: 'conflict'; base: ConflictSide; task: ConflictSide; original: (ConflictSide & { label: string }) | null }
  | { kind: 'gap'; count: number }

/** One file that conflicts with the base, as the merge of the two branches leaves it. */
export type ConflictFile = {
  path: string
  /** git's messages about this path, such as "CONFLICT (modify/delete): …"; a file with no lines shows them instead. */
  messages: string[]
  /** How many conflicts the file holds (0 for a conflict of another kind, or a binary file). */
  conflicts: number
  /** The lines of its conflicts (both sides and the original): over View changes' limit, the file is folded. */
  lines: number
  binary: boolean
  /** Too large to send with the others: no parts, and Load asks `task.conflicts` for this file alone (as a gap does). */
  folded: boolean
  /** Empty for a conflict of another kind (modify/delete, rename), a binary file or a folded one. */
  parts: ConflictPart[]
}

/**
 * The conflict between a card's base and its branch as they are now (`git merge-tree`, which changes no ref, index
 * or worktree): `conflicts` with its files, `clean` when they merge cleanly now, or `failed` with why it could not
 * be read (git older than 2.38, or git's own message).
 */
export type TaskConflicts =
  | { state: 'conflicts'; base: string; branch: string; files: ConflictFile[]; notes: string[] }
  | { state: 'clean'; base: string; branch: string }
  | { state: 'failed'; base: string; branch: string; message: string }

/** One item of a lead's triage as its spec numbered it: the number, and the agents that wrote it (none for an old list). */
export type TriageListed = { n: number; names: string[] }

/** One Orca task of a card: the first start is round 1, and each rework adds a round. */
export type TaskRound = {
  round: number
  taskId: string
  /** Orca's task title ("<agent name>: <title>"). */
  title: string | null
  status: string | null
  /** See BoardItem.workerEnded. */
  workerEnded?: boolean
  createdAt: string | null
  completedAt: string | null
  report: BoardReport | null
  /** Only `board.item`: the agent who did the round (from the board's run records or the task title), else the card's. */
  persona?: string
  /**
   * Only `board.item`: the model and effort the board started the round with (its run record). Left out for a
   * round the board did not start or recorded before it kept them; null when the agent had none set.
   */
  model?: string | null
  effort?: string | null
  /**
   * Only `board.item`: the commits on the task's branch made while this round's task ran (the latest round
   * started before the commit). Left out when there is no branch or git could not read it.
   */
  commits?: RoundCommit[]
  /** Only `board.item`: who was picked for this round's task and how (the card's history), when the board recorded it. */
  picked?: RoundPick
  /** Only `board.item`: the full report saved for this round's task, when its agent named a report file. */
  fullReport?: SavedReportInfo
  /**
   * Only `board.item`: the Follow-ups of the saved full report, when the report's own body has none (an agent that keeps
   * its body to three sentences puts the section in its report file).
   */
  followUps?: string[]
  /** Only `board.item`, a triage: what it changed in the task's worktree (HEAD or `git status`), as the board saw on completion. */
  worktreeChanged?: string
}

/** One card: a spec file, a task started with an inline spec, or a spec joined to its task. */
export type BoardItem = {
  key: string
  column: Column
  state: ItemState
  label: string
  priority: Priority
  persona: string
  name: string
  title: string
  specFile: string | null
  specModified: string | null
  taskId: string | null
  olderTaskIds: string[]
  runId: string | null
  runObjective: string | null
  /** Orca's task status, as Orca says it. */
  status: string | null
  /**
   * Orca says `blocked`, but no decision gate is pending and the task's latest dispatch stopped, failed or exited
   * (Orca leaves a task blocked after worker-stop and worker-abandon): the board handles it as a failed task
   * (countsAsFailed). False or left out otherwise, and when the reader could not read gate-list or worker-list.
   */
  workerEnded?: boolean
  deps: string[]
  createdAt: string | null
  completedAt: string | null
  time: string
  report: BoardReport | null
  review: BoardReview | null
  /** Spec lines a lead agent (or you) wrote: `**Assignee:**`, `**Reviewer:**` (agent IDs), `**Depends on:**` (task titles or spec files) and `**Branch:**` (new, current, or a branch name). */
  proposedAssignee: string | null
  proposedReviewer: string | null
  dependsOn: string[]
  /** Titles of `dependsOn` tasks that are not Done yet (or not found); the card waits in Backlog until it is empty. */
  waitingFor: string[]
  /**
   * The keys of the cards in `waitingFor` that are on the board (the reader's own match of each `**Depends on:**`
   * entry), for the worker-slot queue's order. Left out when the card waits for no card on the board.
   */
  waitsOn?: string[]
  /**
   * The entries of `waitingFor` that name a removed card (state/removed-tasks.json): only a person's Start, or an edit of
   * the `**Depends on:**` line, ends that wait. Left out on an older board.
   */
  waitingForRemoved?: string[]
  branch: string | null
  /** Review cards: the spec they review (`**Reviews:** tasks/x.md (round n)`). */
  reviews: string | null
  reviewRound: number | null
  /**
   * Consult cards: the spec whose worker asked (`**Consults:** tasks/x.md (n)`, n the asking round). A consult is a
   * teammate's read-only answer to a worker's question in the middle of its task; it lives inside that task's card.
   */
  consults?: string | null
  consultRound?: number | null
  /**
   * Triage cards: the spec whose leftovers the team's lead triages (`**Triages:** tasks/x.md (round n)`). A triage is
   * the lead's read-only pass over what an approved round leaves over; it lives inside that task's card.
   */
  triages?: string | null
  triageRound?: number | null
  /**
   * Answer runs: the spec of the card whose question the person answered (`**Answers:** tasks/x.md (question n)`), and
   * the question's number. The lead's read-only run on the person's answer lives inside that card, as a triage does.
   */
  answers?: string | null
  answerQuestion?: number | null
  /**
   * The count of open questions, actions for the person and answers kept with no lead on this card
   * (state/questions.json). Included on every card with an open entry, even in Done.
   */
  openQuestions?: number
  /** Only `board.item`: every question of this card's triages, and every action for the person, by number. */
  questions?: QuestionRecord[]
  /**
   * Only `board.item`, on a triage: its item list as the card's history kept it (each item's number and who raised
   * it), read when its spec no longer holds the list.
   */
  triageItems?: TriageListed[] | null
  /**
   * The board's reading of a finished triage: the bracketed lines of its saved full report, handed over when Orca's report
   * lists no items in the board's format, so every reader takes the items by one rule (triageReportItems).
   */
  savedReportText?: string | null
  /** A task a lead's triage wrote: the title of the task it follows up (`**Follow-up of:**`). */
  followUpOf?: string | null
  /** A follow-up's `**From:**` line, as written ("Agent Lead (agent-lead), through inbox/"): the lead whose triage wrote it. */
  followUpFrom?: string | null
  /** `**Start:** manual`: never started by the import, the picker or a dependency; only by a person's Start. */
  startManual?: boolean
  /** Original cards: the review of their current round, when one exists. */
  reviewer: { key: string; persona: string; round: number; status: string | null; workerEnded?: boolean } | null
  /** Only the board snapshot: whether the full card can open Full report. */
  cardReportAvailable?: boolean
  /** The task brief (the spec below its persona prompt). Only `board.item` sends it. */
  brief?: string
  /** Every Orca task of the card, oldest first (`taskId` is the last one). Only `board.item` sends it. */
  rounds?: TaskRound[]
  /**
   * Only `board.item`: the review tasks of this card, every round, oldest first, each in full (brief, report,
   * rounds), so the details can open a review whether or not it shows as a card.
   */
  reviewTasks?: BoardItem[]
  /** Only `board.item`: the brokered consults of this card, every round, oldest first, each in full like a review. */
  consultTasks?: BoardItem[]
  /** Only `board.item`: the lead's triages of this card, every round, oldest first, each in full like a review. */
  triageTasks?: BoardItem[]
  /**
   * Only `board.item`: the cards a triage of this card wrote (their `**Follow-up of:**` names this card), and the cards
   * its triages' `task:` titles name, so the triage's History entry links them and offers Start.
   */
  followUps?: BoardItem[]
  /**
   * Only `board.item`, for a follow-up: the lines of its parent's triage reports that name it (`— task: <title>`), each
   * with its item and the lead's reason. Empty when none is found.
   */
  followUpWhy?: FollowUpWhy[]
  /** Only `board.item`, for a card with a triage: its triages' other outcomes, counted. */
  triageCounts?: TriageCounts | null
  /**
   * Only `board.item`: the tasks its triages wrote that were removed from the board (state/removed-tasks.json), by
   * title, with the out-of-scope file the removal recorded (null when none).
   */
  removedFollowUps?: Array<{ title: string; outOfScope: string | null }>
  /**
   * Only `board.item`: where each of this card's own links leads on the full board, by its `**Depends on:**` and
   * `**Follow-up of:**` text and by Orca dependency task ID. It reads them against the whole board, by the rules the
   * board's load resolves links with, so the answer holds whichever snapshot the details show: a target the snapshot
   * holds is that card, and one it does not hold is an older Done card left out of the load. board.load never sends it:
   * its snapshot names one hop of links, so a chain of follow-ups does not grow the load.
   */
  linkTargets?: CardLinkTargets
  /**
   * Only `board.item`, for a Done card: what it still holds (open sessions, and on Merged its worktree or branch), which
   * Clean up (`task.cleanup`) closes and removes. Left out when nothing is left or Orca could not be read.
   */
  cleanup?: CleanupLeft | null
  /** Only `board.item`, while a Done card's cleanup is recorded as waiting: the runs holding it, or that it is about to run. */
  cleanupWaiting?: CleanupWaiting
  /**
   * The board's own mark on the card, from its Run's mail and its check for dead workers: a worker that escalated
   * and waits for you, or one whose terminal is gone with no report, which the board stopped (Retry starts it again).
   * On a task card it also shows its current review's mark. Left out when there is none.
   */
  attention?: ItemAttention | null
  /** The board's worker-slot queue: set on a card that waits in Backlog for a free worker slot. Left out otherwise. */
  slot?: WorkerSlot | null
}

/**
 * A card that waits for a free worker slot (Settings → Decisions → Max concurrent workers). `place`: its place in line
 * (1 = next); `busy` of `max` slots are taken. `as`: the priority it queues at, taken from a card that waits for it
 * (directly or through a chain), with that card's title; null when it queues at its own. `waiting`: how many unfinished
 * cards wait for it; `ahead`: that number put it ahead of a card of its priority that was ready earlier.
 */
export type WorkerSlot = {
  place: number
  busy: number
  max: number
  as: { priority: Priority; title: string } | null
  waiting: number
  ahead: boolean
  /**
   * The person queued it (Start next…, `orchestra-board start --next`): ticking it was their Start, given ahead, so the
   * board starts it by itself although nothing else would. `agent`: the worker they chose for a card with no assignee;
   * null for a card with one, which starts with whoever is its assignee then. Left out when the board queued it.
   */
  byYou?: { agent: string | null }
  /**
   * Queued by the person, and waiting for a clean checkout: the team's checkout has uncommitted work and the card runs
   * in a new branch, so it is not in line (`place` 0) and holds no slot until the checkout is clean.
   */
  checkout?: boolean
}

/**
 * One card of Start next…, the cards that may start now in the worker queue's order (src/worker-slots.ts, readyList).
 * `place`: 1 is the first. `priority`: as the queue ranks it, `as` the card it takes it from (null: its own). `waiting`:
 * how many unfinished cards wait for it. `agent`: its worker, or with `suggested` the worker suggested for a card that
 * has none yet (its Assignee line, else Jev's pick, else the best fit); null when nothing is suggested. `manual`:
 * it waits for the person's Start (`**Start:** manual`, a triage's follow-up). `slot`: what it shows while it waits.
 */
export type ReadyCard = {
  key: string
  title: string
  place: number
  priority: Priority
  ownPriority: Priority
  as: { priority: Priority; title: string } | null
  waiting: number
  agent: string | null
  suggested: boolean
  manual: boolean
  slot: WorkerSlot | null
}

/** A card of Start next… that waits for unfinished cards: greyed below the list, with what it waits for. */
export type ReadyWaiting = { key: string; title: string; priority: Priority; agent: string | null; waitsFor: string[] }

/** Start next…: the slots (`busy` of `max` taken, `free` open), the cards that may start now in order, and those that wait. */
export type ReadyList = { busy: number; max: number; free: number; cards: ReadyCard[]; waiting: ReadyWaiting[] }

/**
 * A ticked card of Start next…: its key and the worker chosen in its row (null: the row's own worker). `kept`: the
 * worker is the suggestion the row showed, left as it was (its Assignee line, Jev's pick or the best fit); a worker
 * the person changed in the row, or one that no longer is the suggestion at the press, is their own pick instead.
 */
export type NextPick = { key: string; agent: string | null; kept?: boolean }

/**
 * What Start next… did: the cards it started (with their worker), queued (with their place in line), that wait for a
 * clean checkout, and did not start, with why. `message` says it all as one toast.
 */
export type StartNextResult = {
  message: string
  started: Array<{ title: string; agent: string }>
  queued: Array<{ title: string; place: number }>
  checkout: string[]
  notStarted: Array<{ title: string; why: string }>
}

/**
 * A worker that needs the person: `escalation` (it said so), `stopped` (it died without a report; the board stopped
 * it), or `silent` (its terminal is gone but Orca cannot say it exited, so the person decides to stop and retry).
 * `paused` needs nobody yet: the worker ended its turn without reporting (`reason: 'idle'`; "Needs you" after 15
 * minutes without a report or activity), or hit a usage limit (`'limit'`; the board continues it after the reset).
 */
export type ItemAttention = {
  kind: 'escalation' | 'stopped' | 'silent' | 'paused'
  agent: string
  text: string
  at: string
  reason?: 'idle' | 'limit'
  /** A limit: when it resets as the text says it ("6:40pm (Asia/Jakarta)"), and that moment (ISO); null when the text names no time. */
  resets?: string | null
  resetAt?: string | null
  /** An idle turn: the last line of the worker's output, as Orca quoted it. */
  lastLine?: string
}

/**
 * Open sessions of a card's tasks (work and reviews, every round), the path of its own worktree (Merged only), if any,
 * and its own branch when no worktree of it is left (Merged only). `inMergeSection`: the card has a Merge section
 * (Approve & merge landed it), whose Cleanup step holds Clean up, so the side panel links there instead.
 */
export type CleanupLeft = { sessions: number; worktree: string | null; branch: string | null; inMergeSection?: boolean }
/**
 * A Done card whose cleanup is held back: `message` says it in the card's words, and `runs` names each run Stop ends.
 * `runs` is empty once no run holds the cleanup any more and before the board has run it: the message then says it is
 * about to run, and the board offers no Stop.
 */
export type CleanupWaiting = { message: string; runs: string[] }

/**
 * One part of what a cleanup did: `done` (removed, deleted), `kept` with its reason, or `none` (nothing to clean).
 * `reason` is short and names no dispatch ID, for the Cleanup step's line; `detail` is the whole account, IDs
 * included, for its tooltip.
 */
export type CleanupPart = { state: 'done' | 'kept' | 'none'; reason: string; detail: string }

/**
 * What a cleanup did, part by part, next to its sentence (cleanUpTaskResult). `sessions`: how many it closed, how
 * many had moved to a later round (their terminal belongs to a later Dispatch now) with their Dispatches in `movedIds`
 * (absent on a result saved before the board took them down), the ones Orca kept or that would not close, each with its
 * reason, and `error` when Orca's worker list could not be read (nothing was closed).
 * `worktree` and `branch` are `none` on a cleanup that does not remove them (Closed).
 */
export type CleanupResult = {
  sessions: { closed: number; moved: number; movedIds?: string[]; kept: { dispatchId: string; reason: string }[]; error: string | null }
  worktree: CleanupPart
  branch: CleanupPart
}

/** A Why line of a follow-up: the item of its parent's triage line that names it, and the lead's reason, as written. */
export type FollowUpWhy = { item: string; reason: string }

/** A triage's outcomes besides its tasks: questions for the person (ready-for-human and needs-info) and wontfix items. */
export type TriageCounts = { questions: number; wontfix: number }

/** One Orca task of a card that Remove card stops: its work, a review, a consult, the lead's triage or a conflict resolver. */
export type RemovalWork = { kind: 'work' | 'review' | 'consult' | 'triage' | 'answer' | 'resolve'; agent: string; taskId: string }

/**
 * What Remove card takes away, for its confirmation (`task.removePlan`). Nothing changes while it is read.
 * `refused`: why the card cannot be removed now (a Merged card, a session that is not the card's open in its worktree).
 * `worktree`: the card's worktree (`path`, null when only its branch is left) and the branch the board made for it, with
 * the commits not in `base` and the uncommitted files the removal loses (null when git could not count them), and the
 * terminals there with no agent that printed output lately (`activeShells`), which the removal stops with it.
 * `files`: the files it deletes, from the team folder. `dependents`: the titles of the cards whose `**Depends on:**`
 * names it. `unread`: what could not be read, so the list may miss something. `replacement`: the card named to replace it
 * and how the links follow it (null when none is named).
 */
export type RemovalPlan = {
  key: string
  title: string
  refused: string | null
  running: RemovalWork[]
  sessions: number
  worktree: { path: string | null; branch: string; base: string | null; commits: number | null; uncommitted: string[] | null; activeShells: string[] } | null
  files: string[]
  dependents: string[]
  unread: string[]
  replacement: ReplacementPlan | null
}

/**
 * How the links follow the card that replaces a removed one. `moved`: the dependents that have not started, which
 * wait for the replacement instead; `kept`: those that started or are Done, whose `**Depends on:**` line stays.
 * `gains`: the waits of the removed card the replacement gains (it has not started); `lost`: those not Done yet that
 * it cannot keep (it started, so its spec is not edited).
 */
export type ReplacementPlan = { key: string; title: string; started: boolean; moved: string[]; kept: string[]; gains: string[]; lost: string[] }

export type Agent = {
  id: string
  name: string
  role: string
  team: string | null
  /** Orca agent id for `worker-start --agent`; null for the lead, who is never a worker. */
  agent: string | null
  model: string | null
  effort: string | null
  active: boolean
  color: string
  note: string
}

export type Team = { id: string; name: string; description: string }

/** Who picks the worker and the reviewer: Jev (TypeSafe), a lead agent (through **Assignee:** / **Reviewer:** lines it writes), or you. */
export type Picker = 'jev' | 'lead' | 'me'
/** Where a task runs: a new branch and worktree of its own (child of the team's branch), or the current checkout. */
export type BranchMode = 'new' | 'current'
/** When a worker reports: the board starts the review with the picked reviewer (`auto`), or asks you who reviews (`ask`). */
export type ReviewMode = 'auto' | 'ask'
/**
 * How a worker consults a teammate: through the board (`board`, the default), where Jev picks the teammate and the
 * board starts it read-only in the asking task's worktree with the task's full context; or inside the worker's own
 * session (a subagent) when its CLI can do that (`in-session`), else through the board.
 */
export type ConsultMode = 'board' | 'in-session'
/**
 * The team's rules, in team.json `board`. When the picker cannot decide, the board asks you. `commands`: the
 * board keeps the `orchestra-board` command (a Claude Code skill and .orca-team/ORCHESTRA.md) in the repository.
 * `reviewRounds`: how many review rounds the board runs by itself (1 to 5, default 1): a round is a review, then,
 * when it asks for changes, the worker's rework. The last round's rework is not reviewed again: the card waits for you.
 */
export type BoardPolicy = {
  picker: Picker
  lead: string | null
  branch: BranchMode
  commands: boolean
  reviews: ReviewMode
  consults: ConsultMode
  /** Settings → Decisions → Review rounds: how many review ↔ rework rounds the board runs by itself (1 to 5). */
  reviewRounds: number
  /**
   * Settings → Decisions → Max concurrent workers (1 to 10, default 3): how many cards the board's agents may work on
   * at once. Only a new card's automatic first start waits for a free slot; see src/worker-slots.ts.
   */
  maxWorkers: number
  /**
   * Settings → Decisions, "The lead triages what a task leaves over": after an approving review, the lead (`lead`)
   * turns follow-ups and advisory findings into tasks, records, questions or blockers. On by default; does nothing without a lead.
   */
  leadTriage: boolean
  /** Settings → Board, "Merge checks": commands Approve & merge runs from the repository root, in order, after the ones it finds. */
  checks: MergeCheckConfig[]
  /** Settings → Board → Check time limit: minutes each Approve & merge check can run (1 to 240, default 20). */
  checkMinutes: number
  /** Settings → Board, "Merge conflicts are resolved by": an agent ID, or null for the task's worker. */
  resolver: string | null
}

/** A check a team adds itself: a name, and a command run from the repository root by the system shell. */
export type MergeCheckConfig = { name: string; command: string }

/**
 * A file in the team's checkout that blocks Approve & merge: its path, how it differs from the branch's commit, and
 * whether it is an empty untracked file (a stray one a shell redirect left behind is what this names).
 */
export type CheckoutFile = {
  path: string
  kind: 'untracked' | 'added' | 'modified' | 'deleted' | 'renamed' | 'conflicted'
  empty: boolean
}

/**
 * The team's checkout as a failed step found it: the folder the section's copy button copies, the base branch it
 * should be on, the branch it is on, and the files in the way.
 */
export type MergeCheckout = {
  root: string
  base: string
  /** The branch the checkout is on; null for a detached HEAD. */
  branch: string | null
  /** At most ten files in the way, each with its kind; `more` counts the rest. */
  files: CheckoutFile[]
  more: number
}

/**
 * One step of Approve & merge, in the order it runs: the landing-shape checks (`shape`, no agent), the trial merge of
 * the branch into a temporary worktree of the base (`trial`), the project's checks there (`check`), then the merge
 * into the team's checkout (`land`). `merge` is how a card merged before the trial and the merge were told apart saved
 * both: the first such step is the trial, a later one the merge (mergeGroups). `detail` says what a step found;
 * `output` is the end of a check command's output.
 */
export type MergeStep = {
  kind: 'shape' | 'trial' | 'check' | 'land' | 'merge'
  name: string
  command: string | null
  state: 'pending' | 'running' | 'passed' | 'failed' | 'skipped'
  detail: string
  output: string
  /** A failed check's failing tests (the test runner's block, cut down), shown above `output`; absent on older saves. */
  failing?: string
  /**
   * The team's checkout, when it is what failed this step: its branch, the files in the way and the folder to copy.
   * Absent on older saves, and on every step the checkout did not fail: `detail` then says it in one line.
   */
  checkout?: MergeCheckout
  ms: number | null
  /** Whether the task's worker can fix this step when it fails (a check, or the task's own shape), so Send back is offered. */
  worker: boolean
}

/** Lines changed against the base (`git diff --numstat <base>...<branch>`), summed. */
export type MergeTotals = { files: number; added: number; removed: number }

/**
 * Where a card's Merge section is: `ready` (no click yet), `checking`, `failed` (a check failed or the board refused:
 * nothing merged), `conflict`, `resolving` (an agent resolves the conflict), `resolved` (it reported), `merged`.
 */
export type MergePhase = 'ready' | 'checking' | 'failed' | 'conflict' | 'resolving' | 'resolved' | 'merged'

/**
 * What a card's Merge section shows. Before the merge, base, commit and totals are read from git on each look, with
 * the last click's steps; after it, everything comes from the card's history (state/history/<spec>.json), so the
 * section stays once the cleanup deleted the branch.
 */
export type MergeView = {
  key: string
  phase: MergePhase
  base: string | null
  branch: string | null
  /** The task's own commits on its branch: the latest one's message is the one that lands. */
  commit: { hash: string; subject: string; body: string; count: number } | null
  totals: MergeTotals | null
  steps: MergeStep[]
  /** Files that conflict with the base (phase `conflict`). */
  conflicts: string[]
  /** Why nothing merged, or what went wrong. */
  message: string | null
  merge: { hash: string; at: string } | null
  /** What the cleanup after the merge said; `cleanupLeft`: it kept something, so Clean up is offered. */
  cleanup: string | null
  cleanupLeft: boolean
  /** What that cleanup did, part by part, for the Cleanup step. Left out on a card merged before it was kept: the sentence shows. */
  cleanupResult?: CleanupResult | null
  resolver: MergeResolver | null
  updatedAt: string
}

/**
 * The agent that resolves a card's conflict, in the task's worktree. `pausedAt`: it ended a turn without reporting;
 * `activeAt`: Orca showed it working since; `waiting`: no activity for 15 minutes, so it waits for the person.
 * `restored`: what the board undid in the task's worktree before the start (a rebase or merge an earlier resolver
 * left there).
 */
export type MergeResolver = {
  agent: string
  name: string
  taskId: string
  dispatchId?: string
  startedAt: string
  report: string | null
  pausedAt?: string | null
  activeAt?: string | null
  waiting?: boolean
  /** A usage limit: when it resets as the text says it ("6:40pm (Asia/Jakarta)"), and that moment (ISO); null when the text names no time. */
  resets?: string | null
  resetAt?: string | null
  restored?: string | null
  /** The full branch tip named in the warning after this resolver ended without reporting a successful resolution. */
  unreportedTip?: string
}

/**
 * `renamed`: old agent ID → the ID the agent has now, written when an agent is renamed (chained on repeated renames,
 * dropped when the agent is deleted). Specs started before the rename, inbox briefs and run records may still name
 * the old ID; the board follows the map to the agent.
 */
export type TeamConfig = { version: 1; roles: string[]; teams: Team[]; agents: Agent[]; board: BoardPolicy; renamed: Record<string, string> }

export type FitLevel = 'Poor fit' | 'Partial fit' | 'Good fit' | 'Strong fit'

/**
 * Jev's pick for a role (assignee or reviewer): the agent its Choice picked, with that option's probability, and
 * `anyFits`, the companion Noul's probability that any candidate fits at all (a Choice always picks one option).
 * With a single candidate no Choice is asked: the candidate is the pick, with probability 1.
 */
export type JevPick = { agent: string; probability: number; anyFits: number }

/** Jev's judgments about one card. Probabilities and confidence are Jev's own numbers. */
export type Decision = {
  model: string
  assessedAt: number
  /** Best agent for the task, with the probability of every candidate. */
  suggested: JevPick & { probabilities: Record<string, number> }
  /** Fit of every active worker for this task, by agent id. */
  fits: Record<string, FitScore>
  /** How well the assigned agent fits; null when the card has no assigned agent on the team. */
  fit: ({ agent: string } & FitScore) | null
  /** Who should review the work: never the implementer; null when no other agent can review. */
  reviewer: JevPick | null
  priority: { suggested: Exclude<Priority, '-'>; score: number; confidence: number }
}

export type FitScore = { level: FitLevel; score: number; confidence: number }

/** A spec line the team check flags: an Assignee or Reviewer naming no active agent, a Depends on naming no card, an agent with no prompt. */
export type CardIssue = { line: 'Assignee' | 'Reviewer' | 'Depends on' | 'Prompt'; ref: string; text: string }

/** A card not Done that the team check flagged. `fixable`: not in Orca yet, so its lines can still change. */
export type CardProblem = { key: string; title: string; fixable: boolean; issues: CardIssue[] }

export type OmittedDoneCard = { key: string; title: string }

/**
 * Where the own links of one card lead on the full board: for each link, the card it names there, by its key (the one
 * board.item takes) and its title. A link that names no card has no entry.
 */
export type CardLinkTargets = {
  /** Exact `**Depends on:**` entry or `**Follow-up of:**` text → the card it names on the full board. */
  refs?: Record<string, OmittedDoneCard>
  /** Orca dependency task ID → the card it names on the full board. */
  deps?: Record<string, OmittedDoneCard>
}

/**
 * Links resolved against the full board. Only loaded sources and omitted Done targets appear.
 * An entry takes precedence over matching against the loaded cards, including when finding incoming links.
 */
export type OmittedDoneLinks = {
  /** Omitted card key (accepted by board.item) → title. */
  titles: Record<string, string>
  /** Loaded source card key → its outgoing links to omitted cards. */
  sources: Record<string, {
    /** Exact Depends on entry or Follow-up of text → omitted key. */
    refs?: Record<string, string>
    /** Orca dependency task ID → omitted key. */
    deps?: Record<string, string>
  }>
}

export type BoardSnapshot = {
  generatedAt: string
  /** Null until a team folder is chosen; the board then shows Setup. */
  teamFolder: string | null
  columns: Column[]
  items: BoardItem[]
  /** Older Done cards omitted to fit the panel response, excluding their linked records. */
  omittedDone: number
  /** Outgoing links from loaded cards to cards left out of this load. */
  omittedDoneLinks?: OmittedDoneLinks
  agents: Agent[]
  teams: Team[]
  board: BoardPolicy
  /** team.json `renamed`: old agent ID → current ID. */
  renamed: Record<string, string>
  /** The team check, run on each refresh and after each team change; the decisions bar lists these cards. */
  problems: CardProblem[]
  /** Current Jev decisions by card key; stale ones (spec, brief or agents changed) are left out. */
  decisions: Record<string, Decision>
  /** Keys of the cards whose automatic review did not start: they wait for you in the decisions bar. */
  reviewFailed: string[]
  /**
   * Keys of the cards whose current hand-back is written already and waits only for the worker's start
   * (`automaticSendBack` pending, or `triageSendBack` pending for the card's current triage, the board's or the
   * person's): the board retries it, so the card is no review left with changes. Empty when none.
   */
  pendingSendBacks: string[]
}

/**
 * The board's watch on its Run's mail (Settings → Board): `idle` until the board has a Run, `error` after a failed
 * check (it tries again after a short back-off). `lastReopenAt`: when the watch last found the board's terminal closed
 * or gone and moved the board's Run to another one. Times are epoch milliseconds.
 */
export type WatchStatus = { state: 'watching' | 'idle' | 'error' | 'stopped'; runId: string | null; lastMessageAt: number | null; lastError: string | null; lastErrorAt: number | null; lastReopenAt: number | null }
export type BoardCounts = Record<Column, number>

export type BoardResult =
  | { ok: true; snapshot: BoardSnapshot; loadedAt: number }
  | { ok: false; error: string; teamFolder: string | null; loadedAt: number }

/** A team as one JSON file: team.json with every prompt inside, for Settings → Export / Import. */
export type TeamExport = {
  format: 'orchestra-board-team'
  version: 1
  exportedAt: string
  roles: string[]
  board: BoardPolicy
  teams: Array<Team & { prompt: string }>
  agents: Array<Agent & { prompt: string }>
}

export type TeamState = {
  config: TeamConfig
  prompts: { agents: Record<string, string>; teams: Record<string, string> }
  /** Spec files per agent id, so the UI can say why an agent cannot be deleted. */
  specCounts: Record<string, number>
  /**
   * Cards not Done whose Assignee or Reviewer line names the agent, by agent id, so Settings can warn before a rename
   * or a delete. The worker fills it from the board; left out when the board has not loaded.
   */
  namedOnCards?: Record<string, { notStarted: number; started: number }>
}

/** A model Orca discovered for an agent CLI (agent-model-catalog.json). `id` is what --model takes. */
export type CatalogModel = {
  id: string
  label: string
  description: string
  isDefault: boolean
  efforts: Array<{ value: string; label: string }>
  defaultEffort: string | null
}

/** An agent CLI Orca knows, and whether this machine has it. */
export type DetectedAgent = {
  id: string
  label: string
  installed: boolean
  enabled: boolean
  isDefault: boolean
  /** What worker-start accepts for it: a model and effort, a model only, or neither (the agent uses its own config). */
  takes: 'model+effort' | 'model' | 'none'
  models: CatalogModel[]
}

/** An Orca bot the board can assign a card to (`orca bot list`). Its address is `bot:<name>`. */
export type Bot = {
  id: string
  name: string
  /** The agent CLI the bot runs on, when Orca names one. */
  agent: string | null
  paused: boolean
}

/** The address the board mails a bot at (`orca orchestration send --to bot:<name>`). */
export const BOT_PREFIX = 'bot:'

/** A folder Setup offers: a workspace's .orca-team. `workspace` is the workspace folder's name. */
export type FolderSuggestion = { path: string; workspace: string; branch: string | null; hasTeam: boolean; focused: boolean }

/** `pluginFolderWarning`: set when the team folder lies inside the board's own plugin folder (see src/setup.ts). */
export type SetupInfo = { teamFolder: string | null; suggestions: FolderSuggestion[]; pluginFolderWarning: string | null }


/** The kinds of desktop notification the board shows, each with its switch in Settings → Board. */
export type NotifyKind = 'results' | 'waits' | 'done' | 'problems'

/** The plugin settings behind those switches (orca-plugin.json): one for all, then one per kind. Each is on unless false. */
export const NOTIFY_SETTINGS: { all: string } & Record<NotifyKind, string> = {
  all: 'notifications',
  results: 'notifyResults',
  waits: 'notifyWaits',
  done: 'notifyDone',
  problems: 'notifyProblems'
}

export type Verdict = 'Merged' | 'Approved' | 'Closed'

export type JevStatus = {
  configured: boolean
  last4: string | null
  protection: 'os-keyring' | 'unavailable' | 'unknown'
  auto: boolean
  model: string
  pending: number
  lastError: string | null
  /** Why Jev's decisions could not be saved (Orca's storage refused them); apart from Jev's own errors. */
  saveError: string | null
  lastAssessedAt: number | null
}

declare module 'orca' {
  interface PluginRequests {
    /** The latest board; `force` reads the board now instead of answering from the 5 s cache. */
    'board.load': { input: { force?: boolean }; output: BoardResult }
    /** Start next…: the cards that may start now, in the worker queue's order, and the cards that wait (readyList). */
    'board.ready': { output: ReadyList }
    /**
     * Start next…'s button: of the ticked cards, in the list's order, the first start at once up to the free worker
     * slots, together, as Start on each does; the rest join the worker queue as cards the person queued.
     */
    'board.startNext': { input: { cards: NextPick[] }; output: StartNextResult }
    /** Take out of the queue: a card the person queued waits for Start again. */
    'task.unqueue': { input: { key: string }; output: { message: string } }
    /** One card with its brief and the full worker report. */
    'board.item': { input: { key: string }; output: { item: BoardItem | null } }
    /** Opens `tasks/<name>.md` of the team folder in an Orca editor tab. */
    'board.openSpec': { input: { specFile: string }; output: { opened: boolean } }
    /** The team folder (null before one is chosen) and the folders Setup offers from Orca's workspaces. */
    'board.setup': { output: SetupInfo }
    /** Saves the Team folder setting (an absolute path; the folder is created when missing) and reloads the board. */
    'board.setTeamFolder': { input: { path: string }; output: { teamFolder: string } }
    'team.load': { output: TeamState }
    'team.saveAgent': { input: { agent: Agent; prompt: string; create: boolean }; output: TeamState }
    'team.deleteAgent': { input: { id: string }; output: TeamState }
    'team.saveTeam': { input: { team: Team; prompt: string; create: boolean }; output: TeamState }
    'team.deleteTeam': { input: { id: string }; output: TeamState }
    /**
     * Saves the board settings the request carries; the fields it leaves out keep their saved values, so a Settings
     * save sends only what its control changed.
     */
    'team.saveBoard': { input: { board: Partial<BoardPolicy> }; output: TeamState }
    'team.export': { output: TeamExport }
    /** Adds the agents and teams of an export, and updates the ones with the same ID; nothing is deleted. */
    'team.import': { input: { data: unknown }; output: { state: TeamState; message: string } }
    'jev.status': { output: JevStatus }
    'jev.setToken': { input: { token: string }; output: JevStatus }
    'jev.clearToken': { output: JevStatus }
    'jev.test': { output: { ok: boolean; message: string } }
    /** Assess one card now, ignoring the cache. */
    'jev.assess': { input: { key: string }; output: { decision: Decision | null; error: string | null } }
    /** Queue every card whose decision is missing or stale (`all`: every card). */
    'jev.assessAll': { input: { all?: boolean }; output: JevStatus }
    /** Agent CLIs from Orca: `orca agent installed`, or (older Orca) its disabled list and which binaries this machine has; models from its catalog. */
    /** `error`: detection failed. `catalogError`: why Orca's model list could not be read (the agents carry no models). */
    /** `detectedAt`: when this result was read (epoch ms; a cached result keeps its time), null when it failed. */
    /** `fallbackReason`: why the agents were read from Orca's files instead of `orca agent installed` (null when it answered). */
    'agents.detect': {
      input: { refresh?: boolean }
      output: { agents: DetectedAgent[]; error: string | null; catalogError: string | null; fallbackReason: string | null; detectedAt: number | null }
    }
    /** Orca bots the board can assign a card to, from `orca bot list`. `unreachable` names bots it could not reach. */
    'bots.detect': { input: { refresh?: boolean }; output: { bots: Bot[]; unreachable: string[]; error: string | null } }
    /** The brief template for a new task, without its title and priority lines. */
    'task.template': { output: { brief: string } }
    /** A new spec in tasks/. `assignee`: an agent id, 'jev' (Jev picks the best fit now) or 'later' (decided at start). */
    'task.create': {
      /** `branch`: new, current, or a branch (left out: the team's rule). `dependsOn`: titles of tasks it waits for. */
      input: { title: string; priority: Exclude<Priority, '-'>; assignee: string; brief: string; branch?: string; dependsOn?: string[] }
      output: { key: string; assigned: string | null; message: string }
    }
    /** Branches of the team's repository that have an Orca worktree, for New task's Branch field. */
    'task.branches': { output: { current: string | null; branches: string[] } }
    /** Reassign a spec that is not in Orca yet; null leaves it for Jev to pick at start. */
    'task.assign': { input: { key: string; agent: string | null }; output: { key: string } }
    /**
     * The team check's fixes, for a card not in Orca yet: `value` sets the line (an agent for Assignee or Reviewer, the
     * remaining titles for Depends on) and null drops it.
     */
    'task.fixLine': { input: { key: string; line: 'Assignee' | 'Reviewer' | 'Depends on'; value: string | null }; output: { key: string; message: string } }
    'task.priority': { input: { key: string; priority: Exclude<Priority, '-'> }; output: { key: string } }
    /**
     * Move a card to another column, as planMove allows. `agent` is who starts it when the card has no assignee.
     * Merged and Closed close the card's sessions; Merged also removes its worktree once its branch has landed.
     */
    'task.move': { input: { key: string; to: Column; verdict?: Verdict; note?: string; agent?: string }; output: { message: string; started: boolean } }
    /**
     * Closes a Done card's sessions. For Merged, it also removes the worktree and branch once landed.
     * With `stop`, ends the lead's runs holding cleanup and lets the board finish it automatically; `notStopped` then
     * names the runs Orca did not stop, so the caller can say the stop was only partly good.
     */
    'task.cleanup': { input: { key: string; stop?: true }; output: { message: string; waits?: boolean; notStopped?: string[] } }
    /** What Remove card would stop, close and delete, for its confirmation; it changes nothing. */
    /** `replacedBy`: the key of the card that replaces it, whose links the plan shows (Replaced by). */
    'task.removePlan': { input: { key: string; replacedBy?: string | null }; output: { plan: RemovalPlan } }
    /**
     * Remove card: stops the card's running Orca tasks, closes their sessions, removes its worktree and branch, records
     * its Orca tasks as removed (the board leaves them out from then on) and deletes its spec, its review, consult and
     * triage specs and its history file. It stops at the first step that fails, and the card stays until all passed.
     * `replacedBy`: the key of the card that replaces it. Its links move first: the dependents that have not started
     * wait for it instead, and it gains the removed card's waits when it has not started; when they cannot move,
     * nothing is removed.
     */
    /** `outOfScope`: a follow-up removed as not needed is recorded in out-of-scope/ first (left out while a replacement is named). */
    'task.remove': { input: { key: string; replacedBy?: string | null; outOfScope?: boolean }; output: { message: string } }
    /**
     * Starts the same agent again on the same Orca task and worktree, after the board stopped a worker that left no
     * report; for a worker that is not answering, it stops the dispatch first.
     */
    'task.retry': { input: { key: string }; output: { message: string } }
    /**
     * Tells a paused worker (a usage limit with no time to wait for, or an idle turn) to continue where it stopped and
     * finish with worker_done, as the board's Run.
     */
    'task.continue': { input: { key: string }; output: { message: string } }
    /**
     * Sends the card's running worker (working, paused, or blocked with no decision gate) an update to its task on
     * its current dispatch, and records it as a `Steer` line under `## Review`. No round starts; a card where it does
     * not apply is refused with the way instead, and a note Orca refuses fails with the line taken back. `unconfirmed`:
     * Orca did not answer in time, so the line stays and `message` says to check the worker's session: the update may
     * have gone, and the caller must not send it blindly again.
     */
    'task.steer': { input: { key: string; update: string }; output: { message: string; unconfirmed?: true } }
    /** How the board's watch on its Run's mail is doing. */
    'watch.status': { output: WatchStatus }
    /** The card's whole change as a diff; `reason` says why there is none (no branch, no commits, the branch is gone). */
    'task.diff': { input: { key: string }; output: { diff: TaskDiff | null; reason: string | null } }
    /** One file of the card's diff, for a file `task.diff` sent folded (Load diff); `base` and `head` are the open view's. */
    'task.diffFile': { input: { key: string; base: string; head: string; path: string; oldPath?: string | null }; output: { file: DiffFile } }
    /** Lines `start` to `end` (1-based, inclusive) of a file as the open view's head has it, for folded unchanged lines. */
    'task.diffLines': { input: { key: string; base: string; head: string; path: string; start: number; end: number }; output: { lines: string[]; total: number } }
    /** Opens a changed file in Orca's editor, from the task's worktree. */
    'task.openChanged': { input: { key: string; path: string }; output: { opened: boolean } }
    /** The card's Merge section; null when the board does not merge this card. */
    'task.mergeStatus': { input: { key: string }; output: { view: MergeView | null } }
    /**
     * Approve & merge: checks the landing shape, merges into a temporary worktree of the base, runs the project's
     * checks there, then merges with --no-ff into the team's checkout and marks the card Merged. It goes on after the
     * answer; `merge.changed` brings each step.
     */
    'task.merge': { input: { key: string }; output: { view: MergeView } }
    /**
     * Starts the conflict resolver (Settings → Board) in the task's worktree with the resolve brief. A rebase or merge an
     * earlier resolver that no longer runs left there is aborted first. `note` (the person's, from View conflicts,
     * at most 4,000 characters) goes into the brief under its own heading; empty means none.
     */
    'task.resolve': { input: { key: string; note?: string }; output: { message: string; view: MergeView } }
    /**
     * View conflicts: the conflict between the card's base and its branch as they are now, while its Merge section is
     * at a conflict or a resolver works on one. `path` asks for that file alone, unfolded (Load on a folded file).
     */
    'task.conflicts': { input: { key: string; path?: string }; output: { conflicts: TaskConflicts } }
    /** Tells a resolver that paused without reporting, on its dispatch, to finish and report. */
    'task.continueResolve': { input: { key: string }; output: { message: string; view: MergeView } }
    /**
     * Stops the conflict resolver that has not reported and, once it no longer runs, aborts the rebase or merge it left
     * in the task's worktree: the card is back at its conflict.
     */
    'task.stopResolve': { input: { key: string }; output: { message: string; view: MergeView } }
    /**
     * The full report saved in the card's history for one of its tasks (a work round, a review or a consult): `key` is
     * the card's or the review's or consult's own key. `text` is null when the file was gone when the agent reported.
     */
    'task.fullReport': { input: { key: string; taskId: string }; output: { text: string | null; info: SavedReportInfo } }
    /**
     * The card's one Full report, built by the board from what it keeps (the card's history, its spec lines, its
     * rounds and its review, consult and triage cards), so it still builds after the task's worktree and branch are
     * gone. `markdown` is the report, `builtAt` when it was built. Before Done, the latest reported round needs an
     * approving review. In Done, a merge or a close with a reported round is enough. A refusal says why.
     */
    'task.cardReport': { input: { key: string }; output: { markdown: string; builtAt: string } }
    /** Start a review of the card's current round now; `reviewer` overrides Jev's pick. */
    'task.review': { input: { key: string; reviewer?: string }; output: { message: string } }
    /** Opens a working session with an agent: its CLI in a new terminal, told to write tasks to inbox/. */
    'session.start': { input: { agent: string; topic?: string }; output: { message: string } }
  }
  interface PluginPanelEvents {
    /** Posted after a refresh or a new Jev decision changed the board; editors ask `board.load` again. */
    'board.changed': { loadedAt: number; counts: BoardCounts | null }
    'jev.changed': JevStatus
    /** The watch on the board's Run started, read a message, failed or stopped. */
    'watch.changed': WatchStatus
    /**
     * Something the board did on its own (tasks from inbox/, a task whose dependencies are Done) or heard (a report, a
     * verdict, a card that waits for you): shown as a toast. Orca's desktop notification says the same (notify.ts).
     */
    'board.notice': { message: string; tone: 'success' | 'warning' }
    /** A card's Merge section changed: a step ran, the merge landed, the resolver started or reported. */
    'merge.changed': MergeView
    /** A held-back cleanup ran. The open card's details can read what's left again. */
    'cleanup.finished': { key: string }
    /**
     * The runs a Done card's cleanup waits for changed: one of several ended, or none is left. The open card's details
     * read again, so they stop naming a run that ended and offer no Stop for it.
     */
    'cleanup.runsChanged': { key: string }
    /** A lead's answer run gained, changed, or cleared a pause or needs-you mark. */
    'question.attentionChanged': { key: string }
  }
}

/**
 * A question the lead's triage asked the person (a ready-for-human or needs-info line), as the board keeps it in
 * state/questions.json, numbered per card in the order the card's triages asked them. After an answer the lead acts on
 * it once. An action for the person (`for-you`) or an answer kept with no lead (`no-lead`, status `answered`)
 * stays open on the same number until the person marks it done or dismisses it.
 */
export type QuestionStatus = 'open' | 'answered' | 'waits-for-lead' | 'acted' | 'dismissed'

/** What came of an answer: the lead's outcome, or that no lead acted on it. */
export type QuestionActed = {
  outcome: 'ready-for-agent' | 'wontfix' | 'for-you' | 'none' | 'not-acted' | 'no-lead'
  /** The lead's line, or why nothing was done, in the board's words. */
  text: string
  /** ready-for-agent: the task's title. */
  task?: string | null
  /** wontfix: the out-of-scope record. */
  record?: string | null
  /** for-you: the exact title of the task after which the action is due. */
  after?: string | null
  /** What a read-only run changed in the worktree it ran in, when it changed something. */
  changed?: string | null
  at: string
}

export type QuestionRecord = {
  /** The card's key, title and spec file when it was asked (the record outlives the card). */
  card: string
  title: string
  spec: string | null
  n: number
  /** The thing the triage line is about, and the question it asks (its detail, else the thing). */
  thing: string
  text: string
  recommends: string | null
  outcome: 'ready-for-human' | 'needs-info'
  /** The triage line the question came from, in the board's format. */
  line: string
  /** The triage spec's key and its Orca task, the round it triaged and its lead's ID. */
  triage: string
  triageTask: string | null
  round: number | null
  lead: string | null
  askedAt: string
  status: QuestionStatus
  /** The person's latest answer; `relayedBy`: the agent whose session passed it on (null: the person's own). */
  answer: { text: string; relayedBy: string | null; at: string } | null
  /** The lead's run on the answer: its spec key and Orca task (null while it starts). */
  run: { key: string; taskId: string | null; lead: string; at: string; attention?: ItemAttention } | null
  acted: QuestionActed | null
  /** Closed by dismissal, by marking an action or an answer kept with no lead as done, or by card removal. */
  closed: { by: 'dismissed' | 'done' | 'card-removed'; relayedBy: string | null; at: string } | null
  /** An action with `after`: the after card's key once seen, and whether the board said again that it is due. */
  afterKey?: string | null
  afterDue?: boolean
}
