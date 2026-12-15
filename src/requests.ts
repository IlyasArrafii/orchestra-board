// Board actions from any CLI. `orchestra-board assign|start|review|steer|remove|answer`, `start --next` and `session --new-tab` (ORCHESTRA.md,
// through the board's Node CLI, board-cli.ts) write one JSON file per request in <team folder>/requests; the worker claims it (requests/processing/), runs it through the
// card queue like the board's own button, and writes the outcome to requests/done/<same name>. Node only.
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { INBOX_QUIET_MS, REQUESTS_DIR } from './inbox'
import type { BoardItem } from './protocol'
import { isTaskCard, linkOf } from './shared/model'

export { REQUESTS_DIR }
const PROCESSING_DIR = 'processing'
const DONE_DIR = 'done'
export const REQUEST_ACTIONS = ['assign', 'start', 'review', 'steer', 'remove', 'session', 'next', 'answer'] as const

export type RequestAction = (typeof REQUEST_ACTIONS)[number]
/**
 * A request on a card. `update`: a steer's update to the task; its `agent`, when given, signs the Steer line.
 * A removal's `agent`, when given, signs its History lines, as a steer's does; `replacedBy`: its replacement (a
 * card's title or spec file), whose links follow it.
 */
export type CardRequest = { action: Exclude<RequestAction, 'session' | 'next' | 'answer'>; task: string; agent: string | null; update?: string; replacedBy?: string; question?: never }
/** Start session for an agent, in a new Orca tab, with an optional topic. */
export type SessionRequest = { action: 'session'; agent: string; topic: string }
/** `start --next [n]`: Start next… with the first `count` cards of its list ticked; null: as many as there are free slots. */
export type NextRequest = { action: 'next'; count: number | null }
/**
 * `orchestra-board answer <task> <n>`: the person's answer to the lead's question `question` of the card, or `dismiss`
 * (close it) or `done` (an action for the person, taken). `agent`: the agent whose session relays it, when given.
 */
export type AnswerRequest = { action: 'answer'; task: string; question: number; kind: 'answer' | 'dismiss' | 'done'; answer: string | null; agent: string | null; replacedBy?: never }
export type BoardRequest = CardRequest | SessionRequest | NextRequest | AnswerRequest
export type RequestOutcome = { ok: boolean; message: string }

export const INTERRUPTED_MESSAGE =
  'The board restarted while it ran this request, so it was not run again. Check the card with `orchestra-board tasks`, and send the request again if it did not happen.'
/** A steer cut off by a restart: its line and its send may both have happened, so it names the worker's session. */
export const STEER_INTERRUPTED_MESSAGE =
  "The board restarted while it ran this steer, so it was not run again. The update may be recorded in the spec as a `Steer` line and may have reached the worker: check the worker's session before you send it again."

/**
 * One request file: `{ "action": "assign" | "start" | "review" | "steer" | "remove", "task": "<title or spec file>", "agent": "<name or id>" }`,
 * and for steer `"update": "<the update>"` (its agent is optional: who signs the line); remove may name the agent
 * who signs its History lines, and may name `"replacedBy": "<title or spec file>"`, the card that replaces it; or
 * `{ "action": "session", "agent": "<name or id>", "topic": "<topic>" }` (the topic is optional); or
 * `{ "action": "next", "count": <n> | null }` (`start --next [n]`); or
 * `{ "action": "answer", "task": "<title or spec file>", "question": <n>, "answer": "<text>" }`, with `"dismiss": true` or
 * `"done": true` in place of `"answer"`, and `"agent"` for the agent whose session relays it.
 */
export function parseRequest(text: string): BoardRequest | { error: string } {
  let value: unknown
  try {
    value = JSON.parse(text.replace(/^﻿/, ''))
  } catch {
    return { error: 'The request is not JSON.' }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { error: 'The request is not a JSON object.' }
  const { action, task, agent, update } = value as Record<string, unknown>
  if (typeof action !== 'string' || !(REQUEST_ACTIONS as readonly string[]).includes(action)) {
    return { error: `"action" must be one of ${REQUEST_ACTIONS.join(', ')}.` }
  }
  if (action === 'next') {
    const { count } = value as Record<string, unknown>
    if (count !== undefined && count !== null && !(typeof count === 'number' && Number.isInteger(count) && count > 0)) return { error: '"count" must be a whole number above 0: orchestra-board start --next [n].' }
    return { action, count: typeof count === 'number' ? count : null }
  }
  if (action === 'session') {
    if (typeof agent !== 'string' || !agent.trim()) return { error: 'session needs an agent: orchestra-board session <agent> --new-tab.' }
    const { topic } = value as Record<string, unknown>
    if (topic !== undefined && topic !== null && typeof topic !== 'string') return { error: '"topic" must be text.' }
    return { action, agent: agent.trim(), topic: typeof topic === 'string' ? topic : '' }
  }
  if (typeof task !== 'string' || !task.trim()) return { error: '"task" must name a card by its title or spec file.' }
  if (agent !== undefined && agent !== null && typeof agent !== 'string') return { error: '"agent" must be an agent name or ID.' }
  const named = typeof agent === 'string' && agent.trim() ? agent.trim() : null
  if (action === 'answer') return parseAnswer(value as Record<string, unknown>, task.trim(), named)
  if (action === 'steer') {
    if (typeof update !== 'string' || !update.trim()) return { error: 'steer needs the update: orchestra-board steer <task> "<update>".' }
    return { action, task: task.trim(), agent: named, update: update.trim() }
  }
  if (action === 'remove') {
    const { replacedBy } = value as Record<string, unknown>
    if (replacedBy === undefined || replacedBy === null) return { action, task: task.trim(), agent: named }
    if (typeof replacedBy !== 'string' || !replacedBy.trim()) return { error: '"replacedBy" must name a card by its title or spec file: orchestra-board remove <task> [agent] --replaced-by <task>.' }
    return { action, task: task.trim(), agent: named, replacedBy: replacedBy.trim() }
  }
  // Start may name an agent, remove never needs one.
  if (!named && action !== 'start') return { error: `${action} needs an agent: orchestra-board ${action} <task> <agent>.` }
  return { action: action as CardRequest['action'], task: task.trim(), agent: named }
}

/** An answer request: one of `"answer": "<text>"`, `"dismiss": true` or `"done": true`, and the question's number. */
function parseAnswer(value: Record<string, unknown>, task: string, agent: string | null): AnswerRequest | { error: string } {
  const { question, answer, dismiss, done } = value
  if (!(typeof question === 'number' && Number.isInteger(question) && question > 0)) return { error: '"question" must be the number of the question, a whole number above 0: orchestra-board answer <task> <n> "<answer>".' }
  const given = [answer !== undefined && answer !== null, dismiss === true, done === true].filter(Boolean).length
  if (given !== 1) return { error: 'An answer request has exactly one of "answer": "<text>", "dismiss": true or "done": true.' }
  if (dismiss === true) return { action: 'answer', task, question, kind: 'dismiss', answer: null, agent }
  if (done === true) return { action: 'answer', task, question, kind: 'done', answer: null, agent }
  if (typeof answer !== 'string') return { error: '"answer" must be text.' }
  if (!answer.trim()) return { error: 'The answer is empty: give the answer, or close the question with --dismiss.' }
  return { action: 'answer', task, question, kind: 'answer', answer, agent }
}

/**
 * The request files ready to claim, oldest name first: a file that parses is ready at once (the CLI writes it
 * whole with a rename); one that does not is left for INBOX_QUIET_MS, since a CLI may still be writing it.
 */
export async function readyRequests(teamFolder: string, now: number = Date.now()): Promise<{ ready: string[]; waiting: number }> {
  const dir = join(teamFolder, REQUESTS_DIR)
  if (!existsSync(dir)) return { ready: [], waiting: 0 }
  const ready: string[] = []
  let waiting = 0
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.json')) continue
    const file = join(dir, entry.name)
    try {
      const text = await readFile(file, 'utf8')
      if ('error' in parseRequest(text) && now - (await stat(file)).mtimeMs < INBOX_QUIET_MS) {
        waiting += 1
        continue
      }
    } catch {
      // Claimed by another pass, or removed, in between.
      continue
    }
    ready.push(entry.name)
  }
  ready.sort()
  return { ready, waiting }
}

/**
 * Moves the request to processing/ and reads it; null when another pass claimed it first. A stale outcome of the
 * same name goes once the claim is ours (never before: the pass that won may have written it), so the CLI that
 * waits never reads an older answer.
 */
export async function claimRequest(teamFolder: string, name: string): Promise<BoardRequest | { error: string } | null> {
  const dir = join(teamFolder, REQUESTS_DIR)
  await mkdir(join(dir, PROCESSING_DIR), { recursive: true })
  const claimed = join(dir, PROCESSING_DIR, name)
  try {
    await rename(join(dir, name), claimed)
  } catch (error) {
    if ((error as { code?: unknown }).code === 'ENOENT') return null
    throw error
  }
  await rm(join(dir, DONE_DIR, name), { force: true })
  return parseRequest(await readFile(claimed, 'utf8'))
}

/** Writes the outcome to done/<name> (whole, by a rename) and lets go of the claim. */
export async function finishRequest(teamFolder: string, name: string, outcome: RequestOutcome): Promise<void> {
  await writeOutcome(teamFolder, name, outcome)
  await rm(join(teamFolder, REQUESTS_DIR, PROCESSING_DIR, name), { force: true })
}

async function writeOutcome(teamFolder: string, name: string, outcome: RequestOutcome): Promise<void> {
  const dir = join(teamFolder, REQUESTS_DIR, DONE_DIR)
  await mkdir(dir, { recursive: true })
  const temp = join(dir, `${name}.tmp`)
  await writeFile(temp, `${JSON.stringify(outcome)}\n`, 'utf8')
  await rename(temp, join(dir, name))
}

/**
 * At the worker's start: a request still in processing/ was claimed by a worker that stopped before it finished.
 * It is never run again, since it may have started an agent already; its outcome says it was interrupted (an
 * outcome already written stays). A steer says instead that its update may be recorded and may have reached the
 * worker: no card shows a steer, so the generic advice to check `tasks` cannot be followed for it. Returns the
 * names it marked.
 */
export async function recoverRequests(teamFolder: string): Promise<string[]> {
  const dir = join(teamFolder, REQUESTS_DIR, PROCESSING_DIR)
  if (!existsSync(dir)) return []
  const marked: string[] = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.json')) continue
    if (!existsSync(join(teamFolder, REQUESTS_DIR, DONE_DIR, entry.name))) {
      const message = (await isSteerRequest(join(dir, entry.name))) ? STEER_INTERRUPTED_MESSAGE : INTERRUPTED_MESSAGE
      await writeOutcome(teamFolder, entry.name, { ok: false, message })
      marked.push(entry.name)
    }
    await rm(join(dir, entry.name), { force: true })
  }
  return marked
}

/** Whether the file parses as a steer request; a file that cannot be read is not one. */
async function isSteerRequest(file: string): Promise<boolean> {
  try {
    const request = parseRequest(await readFile(file, 'utf8'))
    return !('error' in request) && request.action === 'steer'
  } catch {
    return false
  }
}

const simple = (text: string) => text.replace(/\s+/g, ' ').trim().toLowerCase()
const specName = (ref: string) => simple(ref).replace(/\\/g, '/').replace(/^(?:.*\/)?tasks\//, '').replace(/\.md$/, '')

/**
 * The task card a request names: by spec file (`tasks/<name>.md`, `<name>.md` or `<name>`), else by title. Review
 * and consult tasks are not cards. Of several cards with one title, the one not Done; still several is an error.
 * `inline` also finds a card an Orca task with no spec file makes, by its title or its Orca task ID (remove).
 */
export function findRequestCard(ref: string, items: BoardItem[], inline = false): BoardItem | { error: string } {
  const loose = inline ? items.filter((item) => !item.specFile && !linkOf(item)) : []
  const byTask = loose.find((item) => item.taskId === ref.trim())
  if (byTask) return byTask
  const cards = [...items.filter(isTaskCard), ...loose]
  const file = specName(ref)
  const byFile = cards.find((item) => item.specFile && specName(item.specFile) === file)
  if (byFile) return byFile
  const titled = cards.filter((item) => simple(item.title) === simple(ref))
  const open = titled.filter((item) => item.column !== 'Done')
  const found = open.length ? open : titled
  if (found.length === 1) return found[0]
  if (found.length > 1) return { error: `${found.length} cards are titled "${ref}": ${found.map((item) => item.specFile ?? `Orca task ${item.taskId}`).join(', ')}. Name the spec file instead.` }
  return { error: `No card on the board is titled "${ref}" or has that spec file. \`orchestra-board tasks\` lists the cards.` }
}
