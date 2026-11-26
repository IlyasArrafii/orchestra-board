// The one Full report of a finished card, built by the board from what it keeps: each round's report, each review,
// the notes that sent a round back, the consults, the lead's triage, and Approve & merge's landing. Nothing runs and
// nothing is read from an agent, so the same text builds today and after the task's worktree and branch are gone.
import type { Agent, BoardItem, BoardReport, RoundCommit, TaskRound, TriageListed } from './protocol'
import {
  consultTasksOf,
  historyEntry,
  keptTriageItems,
  reviewTasksOf,
  roundPersona,
  savedReport,
  triageReportItems,
  triageTasksOf,
  type CardHistory,
  type HistoryLinked,
  type SavedReport
} from './card-detail'
import { cleanupLines } from './shared/merge-steps'
import {
  PERSON_AUTHOR,
  VERDICT_LABEL,
  briefSection,
  closedWithoutMerge,
  countsAsFailed,
  formatDuration,
  latestReportOf,
  parseUtc,
  personaName,
  reviewEntries,
  reportedFailed,
  reportedFailureText,
  reviewVerdict,
  roundStarts,
  roundStatus,
  roundsOf,
  triageListOf,
  triageRaisedBy,
  triageSummary,
  triageUnplaced,
  type RenameMap,
  type ReviewEntry,
  type TriageItem
} from './shared/model'
import type { RecordedRun } from './task-actions'

/** The most of the built report the board sends: Orca refuses a panel answer over 1 MiB, and the JSON adds to it. */
const REPORT_LIMIT_BYTES = 700 * 1024
const NOT_KEPT = '*not kept*'

export type CardReportInput = {
  item: BoardItem
  /** The board's cards, review, consult and triage cards too, to reach the tasks linked to `item`. */
  all: BoardItem[]
  history: CardHistory | null
  runs: RecordedRun[]
  agents: Agent[]
  renamed?: RenameMap
}

/** A review, consult or triage of the card: its board card when it still has one, else what the history kept of it. */
type LinkedTask = {
  kind: 'review' | 'consult' | 'triage'
  key: string
  round: number
  taskId: string
  persona: string
  report: BoardReport | null
  saved: SavedReport | null
  /** The task's Orca status, as the board last read it. */
  status: string | null
  workerEnded?: boolean
  /** A consult's question, from the asker's brief. */
  question: string | null
  /** A triage: what it changed in the task's worktree, as the board saw on its completion. */
  worktreeChanged: string | null
  /** A triage: its item list, from its spec, else as the card's history kept it; null when neither holds it. */
  items: TriageListed[] | null
}

type Context = {
  item: BoardItem
  history: CardHistory | null
  rounds: TaskRound[]
  reviews: LinkedTask[]
  consults: LinkedTask[]
  triages: Array<LinkedTask & { reportItems: TriageItem[] }>
  lines: string[]
  runs: RecordedRun[]
  agents: Agent[]
  name: (persona: string | null | undefined) => string
  saved: (taskId: string) => SavedReport | null
  commits: (round: TaskRound) => RoundCommit[]
  sendBacks: ReviewEntry[]
}

const unique = (values: string[]) => [...new Set(values.filter(Boolean))]

const shortHash = (hash: string) => hash.slice(0, 7)

/** An ISO time or a time in ms as "2026-11-12 09:30 UTC"; null for a time the card did not keep. */
function stamp(value: string | number | null | undefined): string | null {
  const ms = typeof value === 'number' ? value : parseUtc(value)
  if (ms === null || !Number.isFinite(ms)) return null
  const iso = new Date(ms).toISOString()
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`
}

/** When a card's verdict line was written (a date-only line names its UTC day). */
function verdictTime(lines: string[]): number | null {
  const verdict = reviewEntries(lines)
    .filter((entry) => /^(Merged|Closed|Approved)\b/.test(entry.head))
    .at(-1)
  if (!verdict) return null
  return verdict.when ?? (verdict.date ? parseUtc(verdict.date) : null)
}

/** A report's subject and body as two blocks; nothing for a report with neither. */
function reportLines(report: BoardReport | null | undefined, label: string): string[] {
  if (!report) return []
  const subject = report.subject?.trim()
  const body = report.body?.trim()
  if (!subject && !body) return []
  return [...(subject ? [`**${label}** ${subject}`, ''] : []), ...(body ? [body, ''] : [])]
}

/** The note the board kept of a task's report file, or why it kept no text. */
function savedNote(saved: SavedReport): string {
  const when = stamp(saved.savedAt)
  const from = `*From the report file the board kept, \`${saved.path}\`${when ? ` (saved ${when})` : ''}.*`
  if (saved.text !== null) return saved.cut ? `${from}\n\n*The board cut it at the size it keeps.*` : from
  if (saved.relative) return '*The board kept no text of the report file: its path was not absolute, and the task had no worktree to read it in.*'
  return '*The board kept no text of the report file: it was gone when the agent reported.*'
}

/** Every round of the work, the history's rounds too when Orca no longer lists a task (a finished card's). */
function reportRounds(item: BoardItem, history: CardHistory | null): TaskRound[] {
  const rounds = new Map<string, TaskRound>()
  for (const round of roundsOf(item)) rounds.set(round.taskId, round)
  for (const entry of history?.rounds ?? []) {
    if (!rounds.has(entry.taskId)) {
      rounds.set(entry.taskId, { round: entry.round, taskId: entry.taskId, title: null, status: null, createdAt: null, completedAt: null, report: null })
    }
  }
  return [...rounds.values()].sort((a, b) => a.round - b.round || a.taskId.localeCompare(b.taskId))
}

/** The card's review, consult and triage tasks, with a history entry whose card is gone added as itself. */
function linkedTasks(kind: 'review' | 'consult' | 'triage', cards: BoardItem[], history: CardHistory | null): LinkedTask[] {
  const tasks = new Map<string, LinkedTask>()
  for (const card of cards) {
    const round = (kind === 'review' ? card.reviewRound : kind === 'consult' ? card.consultRound : card.triageRound) ?? 1
    tasks.set(card.key, {
      kind,
      key: card.key,
      round,
      taskId: card.taskId ?? '',
      persona: card.persona,
      // A review's latest report wins over the card's copy; a triage's too.
      report: latestReportOf(card) ?? null,
      saved: savedReport(history, card.taskId ?? ''),
      status: card.status,
      workerEnded: card.workerEnded,
      question: kind === 'consult' ? briefSection(card.brief, 'Question') || null : null,
      worktreeChanged: kind === 'triage' ? (card.rounds?.at(-1)?.worktreeChanged ?? null) : null,
      items: kind === 'triage' ? triageListOf({ brief: card.brief, triageItems: keptTriageItems(history, card.taskId) }) : null
    })
  }
  const linked: HistoryLinked[] = (history?.linked ?? []).filter((entry) => entry.kind === kind)
  for (const entry of linked) {
    if (tasks.has(entry.key) || [...tasks.values()].some((task) => task.taskId === entry.taskId)) continue
    tasks.set(entry.key, {
      kind,
      key: entry.key,
      round: entry.round,
      taskId: entry.taskId,
      persona: entry.picked?.agent ?? '',
      report: null,
      saved: entry.report ?? null,
      status: null,
      question: null,
      worktreeChanged: null,
      items: triageListOf({ triageItems: entry.items })
    })
  }
  // A stable sort by round keeps the order the board linked them in (oldest first), which a key sort loses.
  return [...tasks.values()].sort((a, b) => a.round - b.round)
}

function contextOf(input: CardReportInput): Context {
  const { item, all, history, runs, agents, renamed = {} } = input
  const lines = item.review?.lines ?? []
  // An unnamed task reads as not kept, never as the card's own agent.
  const name = (persona: string | null | undefined) => (persona ? personaName(persona, agents) : NOT_KEPT)
  return {
    item,
    history,
    rounds: reportRounds(item, history),
    reviews: linkedTasks('review', reviewTasksOf(item, all, renamed), history),
    consults: linkedTasks('consult', consultTasksOf(item, all, renamed), history),
    triages: linkedTasks('triage', triageTasksOf(item, all, renamed), history).map((triage) => ({
      ...triage,
      reportItems: countsAsFailed(triage) ? [] : triageReportItems(triage.report?.body, triage.saved?.text)
    })),
    lines,
    runs,
    agents,
    name,
    saved: (taskId) => savedReport(history, taskId),
    commits: (round) => {
      const entry = historyEntry(history, round.taskId)
      return (entry && 'commits' in entry ? entry.commits : null) ?? round.commits ?? []
    },
    sendBacks: roundStarts(lines)
  }
}

/** What each round's worker is: the history's pick, the board's run record, else the card's agent. */
function roundWorker(context: Context, round: TaskRound): string {
  const picked = historyEntry(context.history, round.taskId)?.picked?.agent
  return context.name(picked || roundPersona(round, context.runs, context.agents, context.item.persona))
}

/** The first line of a send-back's note, and who wrote it: you, the board for a review, or the board for a triage. */
function sendBackWho(entry: ReviewEntry): string {
  const by = entry.by?.trim()
  if (!by || by === PERSON_AUTHOR || by.toLowerCase() === 'user') return 'you'
  const named = /^(.*) via Orchestra Board$/.exec(by)
  if (!named) return by
  const triage = /'s triage of round \d+:/.test(entry.note.split('\n')[0])
  return `the board, for ${named[1]}'s ${triage ? 'triage' : 'review'}`
}

/** One round of the work: its report, the note that sent it back, and its review. */
function roundSection(context: Context, round: TaskRound): string[] {
  const saved = context.saved(round.taskId)
  const out = [`### Round ${round.round} · ${roundWorker(context, round)} · ${roundStatus(round)}`, '']
  if (saved?.text) out.push(savedNote(saved), '', saved.text.trim(), '')
  else {
    if (saved) out.push(savedNote(saved), '')
    const report = reportLines(round.report, 'Report:')
    if (report.length) out.push(...report)
    else if (!saved) out.push(NOT_KEPT, '')
  }
  // The nth send-back is the one that started the round after it.
  const sent = context.sendBacks[round.round - 1]
  if (sent) out.push(`**Sent back** by ${sendBackWho(sent)}:`, '', sent.note.trim(), '')
  // A round reviewed twice (a retried review) shows the one that stood: the latest round's own review when the
  // board names it (the one the card was merged on), else the last one the board linked.
  const current = round.round === (context.item.taskId ? context.item.olderTaskIds.length + 1 : 1)
  const named = current && context.item.reviewer ? context.reviews.find((entry) => entry.key === context.item.reviewer?.key) : undefined
  const review = named ?? context.reviews.filter((entry) => entry.round === round.round).at(-1)
  if (review) out.push(...reviewSection(context, review))
  return out
}

function reviewState(review: LinkedTask): string {
  if (reportedFailed(review)) return reportedFailureText('reported as failed', review.report?.subject)
  if (countsAsFailed(review)) return 'stopped'
  const verdict = reviewVerdict(review.report?.subject)
  return verdict ? VERDICT_LABEL[verdict] : 'no verdict'
}

function reviewSection(context: Context, review: LinkedTask): string[] {
  const state = reviewState(review)
  const out = [`#### Review of round ${review.round} · ${context.name(review.persona)} · ${state}`, '']
  // A review's subject and body stay beside its saved report (unlike a round's report, which the file replaces).
  const report = reportLines(review.report, 'Review:')
  if (report.length) out.push(...report)
  if (review.saved?.text) out.push(savedNote(review.saved), '', review.saved.text.trim(), '')
  else if (review.saved) out.push(savedNote(review.saved), '')
  else if (!report.length) out.push(NOT_KEPT, '')
  return out
}

function consultSection(context: Context): string[] {
  const out: string[] = ['## Consults', '']
  for (const consult of context.consults) {
    const round = context.rounds.find((entry) => entry.round === consult.round)
    const asked = round ? roundWorker(context, round) : context.name(context.item.persona)
    const subject = consult.report?.subject ?? null
    const verdict = reviewVerdict(subject)
    out.push(`### ${context.name(consult.persona)} · round ${consult.round}`, '')
    out.push(`**Asked:** ${asked} asked ${context.name(consult.persona)}.`, '')
    out.push(...(consult.question ? [`**Question:** ${consult.question}`, ''] : [`**Question:** ${NOT_KEPT}`, '']))
    if (verdict) out.push(`**Verdict:** ${VERDICT_LABEL[verdict]}${subject ? ` — ${subject}` : ''}`, '')
    else if (subject) out.push(`**Verdict:** ${subject}`, '')
    else out.push(`**Verdict:** ${NOT_KEPT}`, '')
    // A consult is one short block: its answer's subject and body, not the whole saved file.
    if (consult.saved) out.push(`*The board kept its full report file, \`${consult.saved.path}\`.*`, '')
    out.push(...reportLines(consult.report, 'Answer:'))
  }
  return out
}

const OUTCOME_LABEL: Record<TriageItem['outcome'], string> = {
  blocks: 'Blocks',
  'ready-for-agent': 'Ready for an agent',
  'ready-for-human': 'Ready for a person',
  'needs-info': 'Needs info',
  wontfix: 'Wontfix'
}

/**
 * Who raised a group's items, at the end of the group's own line (triageRaisedBy): the board shows the report with a
 * Markdown that has no nested lists, so a sub-bullet would read as one more group. Nothing for a line from before groups.
 */
function raisedBy(item: TriageItem, list: TriageListed[] | null): string {
  const raised = triageRaisedBy(item, list)
  return raised ? ` · ${raised}` : ''
}

function triageSection(context: Context): string[] {
  const out: string[] = ['## Triage', '']
  for (const triage of context.triages) {
    out.push(`### ${context.name(triage.persona)} · round ${triage.round}`, '')
    if (countsAsFailed(triage)) {
      out.push(triage.report ? `_${reportedFailureText('reported as failed', triage.report.subject)}_` : '*The triage stopped without a report.*', '')
      if (triage.saved?.text) out.push(savedNote(triage.saved), '', triage.saved.text.trim(), '')
      else if (triage.report?.body) out.push(triage.report.body.trim(), '')
      if (triage.worktreeChanged) out.push(`**Worktree:** ${triage.worktreeChanged}`, '')
      continue
    }
    if (triage.status !== null && triage.status !== 'completed' && !triage.report && !triage.saved?.text) {
      out.push('*The triage is still running; its report is not there yet.*', '')
      continue
    }
    const { reportItems } = triage
    out.push(`_${triageSummary(reportItems)}_`, '')
    if (!triage.report && !triage.saved?.text) out.push(NOT_KEPT, '')
    for (const item of reportItems) {
      // The parser leaves the item's `— task: …` in its detail too: it shows once, after the reason (if any).
      const detail = item.task ? item.detail.split(/(?:^|\s+[—–-]\s+)task:/i)[0].trim() : item.detail
      out.push(`- **${OUTCOME_LABEL[item.outcome]}** — ${item.text}${detail ? ` — ${detail}` : ''}${item.task ? ` — task: ${item.task}` : ''}${item.recommends ? ` — recommends: ${item.recommends}` : ''}${raisedBy(item, triage.items)}`)
    }
    if (reportItems.length) out.push('')
    const unplaced = triageUnplaced(reportItems, triage.items)
    if (unplaced) out.push(unplaced, '')
    // One line per group, so a question two agents raised is asked once.
    const questions = reportItems.filter((item) => item.outcome === 'ready-for-human' || item.outcome === 'needs-info')
    if (questions.length) {
      out.push('**Questions for you:**', '')
      for (const item of questions) out.push(`- ${item.text}${item.detail ? ` — ${item.detail}` : ''}${item.recommends ? ` (${context.name(triage.persona)} recommends: ${item.recommends})` : ''}${raisedBy(item, triage.items)}`)
      out.push('')
    }
    if (triage.saved?.text) out.push(savedNote(triage.saved), '', triage.saved.text.trim(), '')
    else if (triage.report?.body && !reportItems.length) out.push(triage.report.body.trim(), '')
    if (triage.worktreeChanged) out.push(`**Worktree:** ${triage.worktreeChanged}`, '')
  }
  return out
}

/** "Merged into `<base>` as `<hash>` on <date>", "Approved: waits for Approve & merge", or "Closed without a merge". */
function outcomeText(context: Context): string {
  const { item, history } = context
  if (closedWithoutMerge(item.state)) return 'Closed without a merge'
  if (item.state !== 'merged') return item.column === 'Done' ? `Done · ${item.label}` : 'Approved: waits for Approve & merge'
  const landing = history?.landing
  const base = landing?.base ?? null
  const hash = landing?.merge?.hash ?? history?.merge ?? null
  const at = stamp(landing?.merge?.at) ?? stamp(verdictTime(context.lines))
  if (base && hash && at) return `Merged into \`${base}\` as \`${shortHash(hash)}\` on ${at}`
  const said: string[] = []
  if (base) said.push(`into \`${base}\``)
  if (hash) said.push(`as \`${shortHash(hash)}\``)
  if (at) said.push(`on ${at}`)
  return said.length ? `Merged ${said.join(' ')} (the rest was not kept)` : 'Merged (the base, the merge commit and its date were not kept)'
}

/** The task's one commit: the landing's when Approve & merge kept it, else the latest commit the history saved. */
function taskCommit(context: Context): { hash: string; subject: string; files: RoundCommit['files'] } | null {
  const landing = context.history?.landing?.commit
  const commits = context.rounds.flatMap((round) => context.commits(round))
  const latest = [...commits].sort((a, b) => (parseUtc(a.committedAt) ?? 0) - (parseUtc(b.committedAt) ?? 0)).at(-1) ?? null
  if (landing) return { hash: landing.hash, subject: landing.subject, files: latest?.files ?? [] }
  return latest ? { hash: latest.hash, subject: latest.subject, files: latest.files } : null
}

/** The header: the outcome, the agents, the rounds, the time, and the task's commit with its files. */
function header(context: Context): string[] {
  const { item, rounds, reviews, triages, consults } = context
  const out = [`# ${item.title}`, '', `**Outcome:** ${outcomeText(context)}`, '']
  const workers = unique(rounds.map((round) => roundWorker(context, round)))
  const reviewers = unique(reviews.map((review) => context.name(review.persona)))
  const leads = unique(triages.map((triage) => context.name(triage.persona)))
  const agents = [
    workers.length ? `${workers.join(', ')} (work)` : '',
    reviewers.length ? `${reviewers.join(', ')} (review)` : '',
    leads.length ? `${leads.join(', ')} (triage)` : ''
  ].filter(Boolean)
  if (agents.length) out.push(`**Agents:** ${agents.join(' · ')}`, '')
  out.push(`**Rounds:** ${rounds.length || NOT_KEPT}`, '')
  const first = rounds
    .map((round) => parseUtc(round.createdAt))
    .filter((value): value is number => value !== null)
    .sort((a, b) => a - b)[0]
  const closed = closedWithoutMerge(item.state)
  const ended =
    item.state === 'merged'
      ? (parseUtc(context.history?.landing?.merge?.at ?? null) ?? verdictTime(context.lines))
      : closed
        ? (verdictTime(context.lines) ?? parseUtc(item.completedAt))
        : null
  if (first !== undefined && ended !== null) out.push(`**Took:** ${formatDuration(ended - first)}, from ${stamp(first)} to ${stamp(ended)}`, '')
  else if (first !== undefined) out.push(`**Took:** from ${stamp(first)}${item.state === 'merged' || closed ? ' (its end was not kept)' : ' (not merged yet)'}`, '')
  else out.push(`**Took:** ${NOT_KEPT}`, '')
  const commit = taskCommit(context)
  if (!commit) out.push(`**Commit:** ${NOT_KEPT}`, '')
  else {
    const counted = commit.files.filter((file) => file.added !== null || file.removed !== null)
    const added = counted.reduce((sum, file) => sum + (file.added ?? 0), 0)
    const removed = counted.reduce((sum, file) => sum + (file.removed ?? 0), 0)
    const totals = counted.length ? ` · ${commit.files.length} file${commit.files.length === 1 ? '' : 's'}, +${added} −${removed}` : ''
    out.push(`**Commit:** \`${shortHash(commit.hash)}\` ${commit.subject}${totals}`, '')
    for (const file of commit.files) {
      const counts = file.added === null && file.removed === null ? '' : ` +${file.added ?? 0} −${file.removed ?? 0}`
      out.push(`- \`${file.path}\`${counts}`)
    }
    if (commit.files.length) out.push('')
  }
  if (consults.length) out.push(`**Consults:** ${consults.length}`, '')
  return out
}

/** What the card asked for: the brief's Goal, the one part of the brief the report quotes. */
function asked(context: Context): string[] {
  const goal = briefSection(context.item.brief, 'Goal')
  return goal ? ['## What was asked', '', goal, ''] : []
}

/** One line per round, review, triage and the merge. */
function summary(context: Context): string[] {
  const out = ['## Summary', '']
  for (const round of context.rounds) {
    const subject = round.report?.subject ? ` · ${round.report.subject}` : ''
    const started = parseUtc(round.createdAt)
    const ended = parseUtc(round.completedAt)
    const took = started !== null && ended !== null ? ` · ${formatDuration(ended - started)}` : ''
    out.push(`- Round ${round.round} · ${roundWorker(context, round)} · ${roundStatus(round)}${subject}${took}`)
  }
  for (const review of context.reviews) {
    const subject = !countsAsFailed(review) && review.report?.subject ? ` · ${review.report.subject}` : ''
    out.push(`- Review of round ${review.round} · ${context.name(review.persona)} · ${reviewState(review)}${subject}`)
  }
  for (const triage of context.triages) {
    const state =
      countsAsFailed(triage)
        ? triage.report ? reportedFailureText('reported as failed', triage.report.subject) : 'stopped'
        : triage.status !== null && triage.status !== 'completed'
          ? 'running'
          : triage.report || triage.saved?.text
            ? triageSummary(triage.reportItems)
            : 'not kept'
    out.push(`- Triage of round ${triage.round} · ${context.name(triage.persona)} · ${state}`)
  }
  const landing = context.history?.landing
  if (landing) {
    const passed = landing.steps.filter((step) => step.state === 'passed').length
    const failed = landing.steps.filter((step) => step.state === 'failed').map((step) => step.name)
    const checks = landing.steps.length ? `${passed} of ${landing.steps.length} steps passed${failed.length ? `, failed: ${failed.join(', ')}` : ''}` : 'its steps were not kept'
    const merge = landing.merge ?? null
    out.push(`- Merge · ${checks}${merge ? ` · merge \`${shortHash(merge.hash)}\`` : ' · the merge commit was not kept'}`)
  } else if (context.item.state === 'merged') out.push(`- Merge · ${NOT_KEPT}, merged outside the board`)
  else if (closedWithoutMerge(context.item.state)) out.push('- Merge · closed without a merge')
  else out.push('- Merge · not merged yet')
  out.push('')
  return out
}

/** Approve & merge's steps, the merge commit and what the cleanup did. */
function mergeSection(context: Context): string[] {
  const landing = context.history?.landing ?? null
  const out = ['## Merge', '']
  if (!landing) {
    out.push(
      context.item.state === 'merged'
        ? `${NOT_KEPT}: the card was merged outside the board, so Approve & merge ran no step.`
        : closedWithoutMerge(context.item.state)
          ? 'No Approve & merge ran: the card was closed without a merge.'
          : 'Not merged yet: Approve & merge has not run.',
      ''
    )
    return out
  }
  if (landing.base || landing.commit) {
    const parts: string[] = []
    if (landing.base) parts.push(`base \`${landing.base}\``)
    if (landing.commit) parts.push(`commit \`${shortHash(landing.commit.hash)}\` ${landing.commit.subject}`)
    if (landing.totals) parts.push(`${landing.totals.files} file${landing.totals.files === 1 ? '' : 's'}, +${landing.totals.added} −${landing.totals.removed}`)
    out.push(`**Landing:** ${parts.join(' · ')}`, '')
  }
  if (landing.steps.length) {
    for (const step of landing.steps) out.push(`- **${step.name}** — ${step.state}${step.detail ? `: ${step.detail}` : ''}`)
    out.push('')
  } else out.push(`**Steps:** ${NOT_KEPT}`, '')
  if (landing.merge) out.push(`**Merge commit:** \`${shortHash(landing.merge.hash)}\` on ${stamp(landing.merge.at) ?? NOT_KEPT}`, '')
  else out.push(`**Merge commit:** ${NOT_KEPT}`, '')
  if (landing.cleanupResult) {
    out.push(`**Cleanup:** ${cleanupLines(landing.cleanupResult).map((line) => `${line.label}: ${line.text}`).join(' · ')}`, '')
  } else out.push(`**Cleanup:** ${landing.cleanup ?? NOT_KEPT}`, '')
  if (landing.cleanupLeft) out.push('*The cleanup kept something; the card still holds it.*', '')
  return out
}

/** The report as one Markdown text, cut only when Orca could not pass it on whole. */
export function buildCardReport(input: CardReportInput): string {
  const context = contextOf(input)
  const out = [...header(context), ...asked(context), ...summary(context)]
  if (context.rounds.length) {
    out.push('## Rounds', '')
    for (const round of context.rounds) out.push(...roundSection(context, round))
    // A review of a round the work list does not hold (a card read from its history only).
    const known = new Set(context.rounds.map((round) => round.round))
    for (const review of context.reviews.filter((entry) => !known.has(entry.round))) out.push(...reviewSection(context, review))
  }
  if (context.consults.length) out.push(...consultSection(context))
  if (context.triages.length) out.push(...triageSection(context))
  out.push(...mergeSection(context))
  let text = `${out.join('\n').trim()}\n`
  if (Buffer.byteLength(text, 'utf8') <= REPORT_LIMIT_BYTES) return text
  // Cut at the last paragraph before the limit; Buffer.toString drops a character the cut split.
  const head = Buffer.from(text, 'utf8').subarray(0, REPORT_LIMIT_BYTES).toString('utf8')
  const at = head.lastIndexOf('\n\n')
  text = `${(at > 0 ? head.slice(0, at) : head).replace(/�+$/, '').trim()}\n\n---\n\n*The board kept the first part of this report: the whole of it is larger than Orca can pass on.*\n`
  return text
}
