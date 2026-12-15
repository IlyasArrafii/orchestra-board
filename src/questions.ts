// The lead's questions to the person: every ready-for-human or needs-info line of a card's triages, kept in
// state/questions.json of the team folder (they outlive the card's worktree and its merge), numbered per card in the
// order its triages asked them. The person answers one with `orchestra-board answer` (a request, worker.ts), the lead
// acts on the answer once in a read-only run (an answer spec, task-actions.ts), and an action for the person or an
// answer kept with no lead stays open until the person marks it done or dismisses it. This module is the record and
// its words: what a read adds, the answer's refusals, the lead's report, the event log's lines and state/questions.md.
// Node only.
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { BoardReport, ItemAttention, QuestionActed, QuestionRecord } from './protocol'
import { clipLine, type LogDraft } from './event-log'
import { STATE_DIR } from './board-cli'
import { writeWhole } from './task-actions'
import { ANSWER_AGAIN, answerAttentionText, answerCommand, answeredText, bracketedLine, commandCardName, DETAIL_SEPARATOR, folded, isAction, isAnswerKept, isQuestionOutcome, questionCommand, questionOpen, questionOutcomeText, questionStatusText, questionTime, reportedFailureText, unquoteTitle, type TriageItem } from './shared/model'

export const QUESTIONS_FILE = 'questions.json'
/** What `orchestra-board questions` prints: the CLI's contract. */
export const QUESTIONS_MD = 'questions.md'

/**
 * `seeded`: the board has read its triages once, so a question it adds now is news (the first read adds the questions
 * of the triages it already holds, and writes no event for them). `triages`: the Orca tasks of the triages read.
 * `pendingReports`: the triages read while their reports were unavailable. Older records start with none pending.
 */
export type QuestionsState = { version: 1; seeded: boolean; triages: string[]; pendingReports: string[]; questions: QuestionRecord[] }

export const emptyQuestions = (): QuestionsState => ({ version: 1, seeded: false, triages: [], pendingReports: [], questions: [] })

const fileOf = (folder: string, name: string) => join(folder, STATE_DIR, name)

/** state/questions.json; a missing or broken file reads as none, not seeded. */
export async function readQuestions(folder: string): Promise<QuestionsState> {
  const file = fileOf(folder, QUESTIONS_FILE)
  if (!existsSync(file)) return emptyQuestions()
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8')) as Partial<QuestionsState>
    if (parsed?.version !== 1 || !Array.isArray(parsed.questions)) return emptyQuestions()
    return {
      version: 1,
      seeded: parsed.seeded === true,
      triages: Array.isArray(parsed.triages) ? parsed.triages.filter((id) => typeof id === 'string') : [],
      pendingReports: Array.isArray(parsed.pendingReports) ? parsed.pendingReports.filter((id) => typeof id === 'string') : [],
      questions: parsed.questions
    }
  } catch {
    return emptyQuestions()
  }
}

/** Writes a state file whole, only when its text changed. */
async function writeIfChanged(file: string, text: string): Promise<boolean> {
  if (existsSync(file) && (await readFile(file, 'utf8').catch(() => '')) === text) return false
  await writeWhole(file, text)
  return true
}

/** state/questions.json and state/questions.md, each written only when its text changed. */
export async function writeQuestions(folder: string, state: QuestionsState, name: (id: string) => string): Promise<void> {
  await writeIfChanged(fileOf(folder, QUESTIONS_FILE), `${JSON.stringify(state, null, 1)}\n`)
  await writeIfChanged(fileOf(folder, QUESTIONS_MD), questionsMarkdown(state, name))
}

/**
 * The record's changes, one after another per folder: each reads the file, changes it and writes it whole, so a read's
 * pass and an answer that come together never drop each other's change. A job's error goes to its caller.
 */
export class QuestionStore {
  private chain: Promise<unknown> = Promise.resolve()

  constructor(private readonly name: () => (id: string) => string) {}

  change<T>(folder: string, job: (state: QuestionsState) => T | Promise<T>): Promise<T> {
    const next = this.chain.then(async () => {
      const state = await readQuestions(folder)
      const result = await job(state)
      await writeQuestions(folder, state, this.name())
      return result
    })
    this.chain = next.catch(() => undefined)
    return next
  }

  read(folder: string): Promise<QuestionsState> {
    const next = this.chain.then(() => readQuestions(folder))
    this.chain = next.catch(() => undefined)
    return next
  }
}

/** A card's questions, actions and answers kept with no lead, by number. */
export const questionsOf = (state: Pick<QuestionsState, 'questions'>, card: string): QuestionRecord[] =>
  state.questions.filter((question) => question.card === card).sort((a, b) => a.n - b.n)

/** The count of open questions, actions and answers kept with no lead, by card key. */
export function openCounts(state: Pick<QuestionsState, 'questions'>): Map<string, number> {
  const counts = new Map<string, number>()
  for (const question of state.questions) if (questionOpen(question)) counts.set(question.card, (counts.get(question.card) ?? 0) + 1)
  return counts
}

/** A finished triage. Its items are null while the report is unavailable. */
export type FinishedTriage = { card: string; title: string; spec: string | null; triage: string; taskId: string; round: number | null; lead: string; at: string; items: TriageItem[] | null }

/** The triage report's line a question came from, written back in the report's own format (History's is model.ts's). */
function reportLine(item: TriageItem): string {
  const marker = item.items.length ? ` (${item.items.length === 1 ? 'item' : 'items'} ${item.items.join(', ')})` : ''
  return `- [${item.outcome}] ${item.text}${marker}${item.detail ? ` — ${item.detail}` : ''}${item.recommends ? ` — recommends: ${item.recommends}` : ''}`
}

/**
 * Adds questions numbered after the card's last, in the order each triage asked them. A new triage's question adds
 * nothing if an open question of the card has the same words. A triage read without its report can add questions
 * when that report arrives, checking for repeats in every status. Returns the additions and `quiet` on the first read.
 */
export function addQuestions(state: QuestionsState, triages: FinishedTriage[]): { added: QuestionRecord[]; quiet: boolean } {
  const quiet = !state.seeded
  const added: QuestionRecord[] = []
  const read = new Set(state.triages)
  const pending = new Set(state.pendingReports)
  const recorded = new Set(state.questions.map((question) => question.triageTask))
  for (const triage of [...triages].sort((a, b) => a.at.localeCompare(b.at))) {
    const readBefore = read.has(triage.taskId)
    if (readBefore && !pending.has(triage.taskId)) continue
    if (recorded.has(triage.taskId)) {
      pending.delete(triage.taskId)
      continue
    }
    if (!readBefore) {
      read.add(triage.taskId)
      state.triages.push(triage.taskId)
    }
    if (triage.items === null) {
      pending.add(triage.taskId)
      continue
    }
    pending.delete(triage.taskId)
    for (const item of triage.items) {
      if (!isQuestionOutcome(item.outcome)) continue
      const text = item.detail || item.text
      const mine = questionsOf(state, triage.card)
      if (mine.some((question) => (readBefore || (question.status === 'open' && !question.closed)) && folded(question.text) === folded(text))) continue
      const question: QuestionRecord = {
        card: triage.card,
        title: triage.title,
        spec: triage.spec,
        n: (mine.at(-1)?.n ?? 0) + 1,
        thing: item.text,
        text,
        recommends: item.recommends,
        outcome: item.outcome,
        line: reportLine(item),
        triage: triage.triage,
        triageTask: triage.taskId,
        round: triage.round,
        lead: triage.lead,
        askedAt: triage.at,
        status: 'open',
        answer: null,
        run: null,
        acted: null,
        closed: null
      }
      state.questions.push(question)
      added.push(question)
      recorded.add(triage.taskId)
    }
  }
  state.pendingReports = [...pending]
  state.seeded = true
  return { added, quiet }
}

/**
 * Whether a question still needs its card on the board: exactly the ones Remove card closes with it. That is an open
 * question or action, and an answer the lead has not acted on (waiting for it, left by a run that stopped, or with no
 * lead); not one the lead acted on, a closed one or a dismissed one.
 */
const needsCard = (question: QuestionRecord): boolean =>
  !question.closed && question.status !== 'dismissed' && (question.status !== 'acted' || isAction(question))

/**
 * Closes the questions and actions a card's removal leaves without it, as "card removed"; returns how many. `keep`
 * leaves one as it is: a lead run still acting records what the lead did, so its question waits for that run to end.
 */
export function closeForRemoved(state: QuestionsState, cards: string[], at: string, keep: (question: QuestionRecord) => boolean = () => false): number {
  let closed = 0
  for (const question of state.questions) {
    if (!cards.includes(question.card) || !needsCard(question) || keep(question)) continue
    question.closed = { by: 'card-removed', relayedBy: null, at }
    closed += 1
  }
  return closed
}

/**
 * The questions of cards that left the board another way than Remove card. A card whose spec file was renamed reads as
 * a new card of the same title (as the event log reads it): its questions move to it, so an answer still runs. Any
 * other card is gone, so nobody could answer, act on or dismiss them: they close as "card removed". A question whose
 * lead run still acts is left as it is until the run ends, since its report records what the lead did. `cards` are the
 * task cards of a read that succeeded; `removing` are the keys of cards Remove card is removing now, which count as
 * present until it forgets them.
 */
export function followCards(state: QuestionsState, cards: Array<{ key: string; title: string; specFile: string | null }>, at: string, removing: Iterable<string> = []): void {
  const keys = new Set([...cards.map((card) => card.key), ...removing])
  const gone = [...new Set(state.questions.filter((question) => needsCard(question) && !answerRunning(question) && !keys.has(question.card)).map((question) => question.card))]
  const asked = new Set(state.questions.map((question) => question.card))
  const removed: string[] = []
  for (const key of gone) {
    const title = folded(state.questions.find((question) => question.card === key)?.title ?? '')
    const renamed = cards.find((card) => !asked.has(card.key) && folded(card.title) === title)
    if (!renamed) {
      removed.push(key)
      continue
    }
    asked.add(renamed.key)
    for (const question of state.questions.filter((entry) => entry.card === key)) {
      question.card = renamed.key
      question.spec = renamed.specFile ?? question.spec
    }
  }
  closeForRemoved(state, removed, at, answerRunning)
}

/**
 * A card's questions after an agent rename moved its spec from `from` to `to`: every question of the card moves,
 * whatever its status, so the card's History keeps them and an answer the lead has not acted on yet still runs. The
 * number, answer, run and closing stay as they are; `spec` is the file's new name (`tasks/<to>.md`). When `to` already
 * holds questions none move, since two questions of one card would share a number: `kept` names the card then, so the
 * caller can log it. A question that is not of `from` is left alone.
 */
export function moveCardQuestions(state: QuestionsState, from: string, to: string, spec: string): { moved: number; kept: string | null } {
  if (from === to) return { moved: 0, kept: null }
  const mine = state.questions.filter((question) => question.card === from)
  if (!mine.length) return { moved: 0, kept: null }
  if (state.questions.some((question) => question.card === to)) return { moved: 0, kept: mine[0].title }
  for (const question of mine) {
    question.card = to
    question.spec = spec
  }
  return { moved: mine.length, kept: null }
}

// ---- the answer ----

/**
 * The person answers a question, dismisses an entry, or marks an action or an answer kept with no lead done.
 * `relayedBy` names the agent that relayed the request.
 */
export type AnswerInput = { kind: 'answer' | 'dismiss' | 'done'; text: string | null; relayedBy: string | null }

/**
 * Why the board refuses an answer, in the board's words; null when it takes it. `count` is how many questions the
 * card has. A question may be answered again only after its lead stopped without acting on it.
 */
export function answerRefusal(card: { title: string }, questions: QuestionRecord[], n: number, input: AnswerInput, name: (id: string) => string = (id) => id): string | null {
  const title = `"${card.title}"`
  if (!questions.length) return `${title} has no question from the lead.`
  const question = questions.find((entry) => entry.n === n)
  if (!question) return `${title} has no question ${n}: ${title} has ${questions.length} ${questions.length === 1 ? 'question' : 'questions'}.`
  const what = `Question ${n} of ${title}`
  if (question.closed?.by === 'card-removed') return `${what} was closed when its card was removed.`
  if (question.closed?.by === 'dismissed') return `${what} is already dismissed by you at ${questionTime(question.closed.at)}.`
  if (question.closed?.by === 'done') return `${what} is already done: you marked it done at ${questionTime(question.closed.at)}.`
  if (input.kind === 'done') return isAction(question) || isAnswerKept(question) ? null : `${what} cannot be marked done. Only actions for you and answers kept with no lead take --done.`
  if (input.kind === 'answer' && !input.text?.trim()) return 'The answer is empty: give the answer, or close the question with --dismiss.'
  if (isAction(question)) return input.kind === 'dismiss' ? null : `${what} is an action for you now: mark it done with --done, or close it with --dismiss.`
  if (question.status === 'open') return null
  // An answer the lead did not act on yet, did not act on, or that no lead can act on, may be dismissed: a run that
  // never ends leaves the person a way out, and its report is then left alone. One the lead stopped on may be answered again.
  const settled = !question.acted || question.acted.outcome === 'not-acted' || question.acted.outcome === 'no-lead'
  if (input.kind === 'dismiss' && settled) return null
  if (input.kind === 'answer' && question.acted?.outcome === 'not-acted') return null
  return `${what} is already ${answeredText(question, name) ?? questionStatusText(question, name)}.`
}

/** Records the person's answer, dismiss or done on a question the board takes (answerRefusal said null). */
export function recordAnswer(question: QuestionRecord, input: AnswerInput, at: string): void {
  if (input.kind === 'dismiss' || input.kind === 'done') {
    question.closed = { by: input.kind === 'dismiss' ? 'dismissed' : 'done', relayedBy: input.relayedBy, at }
    if (input.kind === 'dismiss' && !isAction(question)) question.status = 'dismissed'
    return
  }
  question.answer = { text: (input.text ?? '').trim(), relayedBy: input.relayedBy, at }
  question.status = 'answered'
  question.run = null
  question.acted = null
}

/** A question whose answer waits for a lead run: answered or waiting for the lead, not started, not acted on, not closed. */
export const answerDue = (question: QuestionRecord): boolean =>
  !question.closed && Boolean(question.answer) && !question.run && !question.acted && (question.status === 'answered' || question.status === 'waits-for-lead')

/** A lead run on an answer that started and was not settled yet. */
export const answerRunning = (question: QuestionRecord): boolean => Boolean(question.run) && !question.acted && !question.closed

// ---- the lead's report on an answer ----

export type AnswerOutcome = 'ready-for-agent' | 'wontfix' | 'for-you' | 'none'
const ANSWER_OUTCOMES: AnswerOutcome[] = ['ready-for-agent', 'wontfix', 'for-you', 'none']

/** The lead's one line on an answer: `- [<outcome>] <the thing> — <detail>`, with its task, record or after. */
export type AnswerLine = { outcome: AnswerOutcome; thing: string; detail: string; task: string | null; record: string | null; after: string | null }

/** The first line of the lead's report in the board's format whose outcome is one of the four; null when there is none. */
export function parseAnswerReport(body: string | null | undefined): AnswerLine | null {
  for (const raw of (body ?? '').replace(/\r\n/g, '\n').split('\n')) {
    const bracketed = bracketedLine(raw)
    if (!bracketed) continue
    const outcome = bracketed.outcome as AnswerOutcome
    if (!ANSWER_OUTCOMES.includes(outcome)) continue
    let rest = bracketed.rest
    const take = (marker: string): string | null => {
      const found = new RegExp(`\\s+[—–-]\\s+${marker}:\\s*(.+?)\\s*(?=\\s+[—–-]\\s+(?:task|record|after):|$)`, 'i').exec(rest)
      if (!found) return null
      rest = `${rest.slice(0, found.index)}${rest.slice(found.index + found[0].length)}`
      return unquoteTitle(found[1]) || null
    }
    const task = take('task')
    const record = take('record')
    const after = take('after')
    const parts = rest.split(DETAIL_SEPARATOR)
    return { outcome, thing: parts[0].trim(), detail: parts.slice(1).join(' — ').trim(), task, record: record ?? /out-of-scope\/[^\s`]+\.md/.exec(rest)?.[0] ?? null, after }
  }
  return null
}

/** The words between the lead's name and its detail, written by actedOf and read by answerDetail. */
const answerClauses = {
  wontfix: ' recorded your answer as a wontfix: ',
  'for-you': ' says this is for you to do: ',
  none: ' found nothing to do with your answer: '
}

/** The detail in a stored outcome, after the clause that follows the lead's name. */
export function answerDetail(acted: QuestionActed, lead?: string): string | undefined {
  const { outcome, text } = acted
  if (outcome !== 'wontfix' && outcome !== 'none' && outcome !== 'for-you') return undefined
  const clause = answerClauses[outcome]
  const prefix = lead === undefined ? undefined : lead + clause
  if (prefix && text.startsWith(prefix)) return text.slice(prefix.length)
  const start = text.indexOf(clause)
  return start < 0 ? undefined : text.slice(start + clause.length)
}

/** What the lead did with an answer, in the board's words, from its line. A run with no line acted on nothing. */
export function actedOf(line: AnswerLine | null, lead: string, at: string): QuestionActed {
  if (!line) return { outcome: 'not-acted', text: `${lead} did not act on your answer: its report has no line in the board's format`, at }
  const said = line.detail || line.thing
  switch (line.outcome) {
    case 'ready-for-agent':
      return { outcome: 'ready-for-agent', text: `${lead} wrote a task from your answer: ${line.task ?? line.thing}`, task: line.task ?? line.thing, at }
    case 'wontfix':
      return { outcome: 'wontfix', text: `${lead}${answerClauses.wontfix}${line.thing}${line.record ? ` (${line.record})` : ''}`, record: line.record, at }
    case 'for-you':
      return { outcome: 'for-you', text: `${lead}${answerClauses['for-you']}${said}${line.after ? ` (after ${line.after})` : ''}`, after: line.after, at }
    case 'none':
      return { outcome: 'none', text: `${lead}${answerClauses.none}${said}`, at }
  }
}

/** A run that stopped before it acted on the answer. */
export function notActed(lead: string, at: string, report?: BoardReport | null): QuestionActed {
  const reason = report
    ? reportedFailureText(`${lead} reported the run on your answer as failed`, report.subject)
    : `${lead} did not act on your answer: the run stopped without a report`
  const end = /[.!?]$/.test(reason) ? '' : '.'
  return { outcome: 'not-acted', text: `${reason}${end} ${ANSWER_AGAIN}`, at }
}

/** An answer no lead can act on: no lead is set, or it has no agent CLI. */
export const noLead = (why: string, at: string): QuestionActed => ({ outcome: 'no-lead', text: `No lead to act on your answer (${why}): act on it yourself.`, at })

// ---- the event log's lines ----

function draft(question: QuestionRecord, type: LogDraft['type'], id: string, text: string, extra: Partial<LogDraft> = {}): LogDraft {
  return {
    id,
    type,
    card: question.card,
    title: question.title,
    spec: question.spec,
    round: question.round,
    column: null,
    label: null,
    agents: question.lead ? { lead: question.lead } : {},
    text,
    question: question.n,
    ...extra
  }
}

/** A question the lead asks: `needs-you` with reason question, its number of the card's `of`, its text and recommendation. */
export function askedDraft(question: QuestionRecord, of: number, lead: string): LogDraft {
  return draft(question, 'needs-you', `question:${question.card}:${question.n}:${question.triageTask ?? question.askedAt}`, `${lead} asks (${question.n} of ${of}): ${oneLine(question.text)}`, {
    reason: 'question',
    of,
    asker: lead,
    ask: question.text,
    thing: question.thing,
    recommends: question.recommends,
    outcome: question.outcome,
    command: answerCommand(question),
    cardName: commandCardName(question)
  })
}

/** The person's answer, dismiss or done, with the agent that relayed it. */
export function answeredDraft(question: QuestionRecord, input: AnswerInput, at: string, name: (id: string) => string): LogDraft {
  const what = isAction(question) ? 'action' : 'question'
  const relayed = input.relayedBy ? ` (relayed by ${name(input.relayedBy)})` : ''
  const text =
    input.kind === 'answer'
      ? `you answered question ${question.n}${relayed}: ${oneLine(input.text ?? '')}`
      : input.kind === 'dismiss'
        ? `you dismissed ${what} ${question.n}${relayed}`
        : `you marked ${what} ${question.n} done${relayed}`
  return draft(question, 'answered', `answered:${question.card}:${question.n}:${at}`, text, { kind: input.kind, answer: input.kind === 'answer' ? input.text : null, relayedBy: input.relayedBy })
}

/** What the lead did with an answer (or that nobody acted on it). */
export function actedDraft(question: QuestionRecord, acted: QuestionActed): LogDraft {
  // Its id names the run (or the answer, with no run), not the time it was read: a pass written again writes it once.
  return draft(question, 'acted', `acted:${question.card}:${question.n}:${question.run?.key ?? 'none'}:${question.run?.at ?? question.answer?.at ?? acted.at}`, oneLine(acted.text), {
    agents: question.run ? { lead: question.run.lead } : question.lead ? { lead: question.lead } : {},
    outcome: acted.outcome,
    task: acted.task ?? null,
    record: acted.record ?? null,
    after: acted.after ?? null
  })
}

/**
 * An action for the person: when it opens, and again (`due`) once the card it waits for is Done. `afterRemoved`:
 * that card is gone from the board instead of Done, so the due line names it as gone, as `actionForYouEvent` does.
 */
export function actionDraft(question: QuestionRecord, due: boolean, afterRemoved = false): LogDraft {
  const action = question.acted ? answerDetail(question.acted) ?? question.acted.text : question.text
  const text = due ? `action ${question.n} is due now that ${question.acted?.after ?? 'the task it waits for'} is ${afterRemoved ? 'gone' : 'Done'}: ${oneLine(action)}` : `action for you (${question.n}): ${oneLine(action)}`
  return draft(question, 'needs-you', `action:${question.card}:${question.n}:${due ? 'due' : 'open'}:${question.run?.at ?? question.acted?.at ?? ''}`, text, {
    reason: 'action',
    after: question.acted?.after ?? null,
    due,
    command: answerCommand(question),
    cardName: commandCardName(question)
  })
}

const oneLine = (text: string) => clipLine(text, 500)

/** One line per mark of an answer task, including when the question's card is Done. */
export function answerAttentionDraft(question: QuestionRecord, mark: ItemAttention, taskId: string, lead: string, name: string): LogDraft {
  return draft(question, mark.kind === 'paused' ? 'paused' : 'needs-you', `answer-attention:${taskId}:${mark.kind}:${mark.at}`,
    `${name}'s run on your answer to question ${question.n}: ${answerAttentionText(mark)}`,
    { agents: { lead }, role: 'answer', reason: mark.reason ?? mark.kind })
}

// ---- state/questions.md ----

/** Open questions, actions and answers kept with no lead come first. `--all` lists answered and closed entries under this heading. */
export const CLOSED_HEADING = '# Answered and closed'

function block(question: QuestionRecord, of: number, name: (id: string) => string): string[] {
  const lead = question.lead ? name(question.lead) : 'The lead'
  const action = isAction(question)
  const lines = [
    `## ${question.title} · ${action ? 'action' : 'question'} ${question.n} of ${of}`,
    '',
    `Card: ${question.title}${question.spec ? ` (${question.spec})` : ''}`,
    `Status: ${questionStatusText(question, name)}`,
    `${action ? 'Question' : 'Asks'}: ${oneLine(question.text)}`
  ]
  if (question.recommends) lines.push(`${lead} recommends: ${oneLine(question.recommends)}`)
  const answered = answeredText(question, name)
  if (answered) lines.push(`Answer: ${oneLine(answered)}`)
  if (question.acted) lines.push(`${action ? 'Action' : 'Lead'}: ${oneLine(questionOutcomeText(question))}`)
  const command = questionCommand(question)
  if (command) lines.push(`Command: ${command}`)
  return [...lines, '']
}

export function questionsMarkdown(state: QuestionsState, name: (id: string) => string = (id) => id): string {
  const count = new Map<string, number>()
  for (const question of state.questions) count.set(question.card, (count.get(question.card) ?? 0) + 1)
  const byCard = (a: QuestionRecord, b: QuestionRecord) => a.askedAt.localeCompare(b.askedAt) || a.card.localeCompare(b.card) || a.n - b.n
  const open = state.questions.filter(questionOpen).sort(byCard)
  const marked = state.questions.filter((question) => answerRunning(question) && question.run?.attention).sort(byCard)
  const rest = state.questions.filter((question) => !questionOpen(question) && !marked.includes(question)).sort(byCard)
  const lines = [
    '# Questions for you',
    '',
    open.length
      ? `${open.length} open: the lead's questions, the actions for you and the answers kept with no lead, each with its command. Answer with the person's own words only.`
      : 'No open questions or actions.',
    ''
  ]
  for (const question of open) lines.push(...block(question, count.get(question.card) ?? 1, name))
  if (marked.length) {
    lines.push('# Answer runs that are paused or need you', '')
    for (const question of marked) lines.push(...block(question, count.get(question.card) ?? 1, name))
  }
  lines.push(CLOSED_HEADING, '')
  if (!rest.length) lines.push('None.', '')
  for (const question of rest) lines.push(...block(question, count.get(question.card) ?? 1, name))
  return `${lines.join('\n').trimEnd()}\n`
}
