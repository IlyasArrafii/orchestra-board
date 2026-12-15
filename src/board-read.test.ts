// Compare the Node reader's output with saved snapshots from the original reader. Each fixture uses a stand-in
// `orca` on PATH (pathOrca) and placeholders for the team folder, generatedAt and other clock values.
// Also check which commands the reader runs, which Orca CLI it uses and how the worker shares reads.
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { test as nodeTest } from 'node:test'
import { assert, test } from 'orca/testing'
import { removeTempFolder, runWithCleanup } from './test-temp-folder'
import { testNodeCommand } from './test-node-command'
import { BoardReader, cliOrca, orcaOnPath, pathOrca, printedFolder, readBoard, SharedReads, sortLikePowerShell, type OrcaCall, type OrcaFileRun } from './board-read'
import { orcaCandidates } from './task-actions'
import { childEnv, type ScriptSnapshot } from './board-source'
import type { Agent, BoardItem } from './protocol'
import { mergeBlocker, nextStep } from './shared/model'

/** Every state the reader gives a card ('unknown' is an Orca status it does not know). */
const ALL_STATES = [
  'not-started', 'waiting', 'queued-deps', 'queued-ready', 'working', 'blocked', 'blocked-no-gate', 'cancelled', 'failed',
  'failed-resolved', 'inline-done', 'approved', 'merged', 'closed', 'changes-requested', 'interim', 'not-reviewed',
  'reviewing', 'reviewed', 'review-done', 'consult-done', 'triage-done', 'unknown'
]

type Answers = { replies: Record<string, unknown>; failing?: string[] }

/**
 * A stand-in `orca` on PATH for the reader. It answers by "<command> [<run>] [<cursor>]" from answers.json, exits 1
 * for a key (or a command) in `failing`, and writes each call to calls.txt.
 */
function standInOrca(bin: string, answers: Answers): void {
  writeFileSync(join(bin, 'answers.json'), JSON.stringify(answers))
  writeFileSync(join(bin, 'calls.txt'), '')
  writeFileSync(
    join(bin, 'orca.cjs'),
    [
      "const { readFileSync, appendFileSync } = require('node:fs')",
      "const { join } = require('node:path')",
      'const args = process.argv.slice(2)',
      "appendFileSync(join(__dirname, 'calls.txt'), args.join(' ') + '\\n')",
      "const { replies, failing = [] } = JSON.parse(readFileSync(join(__dirname, 'answers.json'), 'utf8'))",
      "const after = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : '')",
      "const key = [args[1], after('--run'), after('--cursor')].filter(Boolean).join(' ')",
      "if (failing.includes(args[1]) || failing.includes(key)) { process.stderr.write('orca: the host did not answer'); process.exit(1) }",
      'process.stdout.write(JSON.stringify({ ok: true, result: replies[key] || {} }))'
    ].join('\n')
  )
  if (process.platform === 'win32') {
    writeFileSync(join(bin, 'orca.cmd'), `@echo off\r\n${testNodeCommand()} "%~dp0orca.cjs" %*\r\n`)
  } else {
    writeFileSync(join(bin, 'orca'), `#!/bin/sh\n${testNodeCommand()} "$(dirname "$0")/orca.cjs" "$@"\n`)
    chmodSync(join(bin, 'orca'), 0o755)
  }
}

const calls = (bin: string) => readFileSync(join(bin, 'calls.txt'), 'utf8').split('\n').filter(Boolean)

/** A temporary team folder and a stand-in bin on PATH, removed after `run`. */
async function withFolder(run: (paths: { team: string; bin: string }) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'orchestra-read-'))
  const team = join(root, '.orca-team')
  const bin = join(root, 'bin')
  const savedPath = process.env.PATH
  return runWithCleanup(async () => {
    for (const dir of [join(team, 'tasks'), join(team, 'agents'), bin]) mkdirSync(dir, { recursive: true })
    process.env.PATH = `${bin}${delimiter}${savedPath ?? ''}`
    await run({ team, bin })
  }, () => {
    process.env.PATH = savedPath
    removeTempFolder(root)
  })
}

/** Times on or after this one came from the clock while the tests ran (the fixtures' own times are older). */
const STARTED = Math.floor(Date.now() / 1000) * 1000
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z?$/

/** A snapshot with the values that change per run as the saved expectations write them. */
function withPlaceholders(snapshot: ScriptSnapshot): unknown {
  const clockFree = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(clockFree)
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, clockFree(entry)]))
    if (typeof value === 'string' && ISO_TIME.test(value) && Date.parse(value.endsWith('Z') ? value : `${value}Z`) >= STARTED) return '<clock>'
    return value
  }
  return { ...(clockFree(JSON.parse(JSON.stringify(snapshot))) as object), generatedAt: '<generatedAt>', teamFolder: '<team>' }
}

/** The saved snapshot for a fixture, with placeholders for values that change between runs. */
const expected = (name: string): unknown => JSON.parse(readFileSync(new URL(`./board-read.expected/${name}.json`, import.meta.url), 'utf8'))

/** The Node reader on a fixture folder and its Orca answers; its snapshot must be the saved one. */
async function assertExpected(name: string, team: string, bin: string, answers: Answers): Promise<ScriptSnapshot> {
  standInOrca(bin, answers)
  const node = await readBoard(team, pathOrca())
  assert.equal(node.teamFolder, printedFolder(resolve(team)))
  assert.match(node.generatedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/)
  assert.deepEqual(withPlaceholders(node), expected(name), `the board matches the saved snapshot for ${name}`)
  return node
}

type TaskSeed = { id: string; status: string; created?: string; completed?: string | null; result?: string; deps?: string; title?: string }
type CardSeed = { file?: string; agent: string; title: string; lines?: string[]; review?: string[]; tasks?: TaskSeed[]; run?: string; crlf?: boolean; startedAs?: string }

const persona = (agent: string) => `# ${agent}\nYou work.\n`
const specText = (card: CardSeed) => `${persona(card.agent)}\n---\n\n# Task: ${card.title}\n\n${(card.lines ?? ['**Priority:** P2']).join('\n')}\n\n## Goal\nDo it.\n`
const done = (subject: string, extra: Record<string, unknown> = {}) => JSON.stringify({ outcome: 'succeeded', subject, body: `${subject}.`, filesModified: ['src/a.ts'], ...extra })

/** Writes each card's spec file (with its `## Review` lines) and returns Orca's tasks for them, by Run. */
function seed(team: string, cards: CardSeed[], inline: Array<TaskSeed & { run: string; spec: string }> = []): Record<string, unknown[]> {
  const byRun: Record<string, unknown[]> = {}
  for (const card of cards) {
    const text = specText(card)
    if (card.file) {
      let body = card.review ? `${text}\n## Review\n${card.review.join('\n')}\n` : text
      if (card.crlf) body = `\uFEFF${body.replace(/\n/g, '\r\n')}`
      writeFileSync(join(team, 'tasks', card.file), body)
    }
    for (const task of card.tasks ?? []) {
      ;(byRun[card.run ?? 'run_1'] ??= []).push({
        id: task.id,
        run_id: card.run ?? 'run_1',
        spec: card.startedAs ?? text,
        status: task.status,
        task_title: task.title ?? `${card.agent}: ${card.title}`,
        created_at: task.created ?? '2026-11-09 08:00:00',
        completed_at: task.completed ?? null,
        result: task.result ?? 'null',
        deps: task.deps ?? '[]'
      })
    }
  }
  for (const task of inline) {
    ;(byRun[task.run] ??= []).push({ id: task.id, run_id: task.run, spec: task.spec, status: task.status, task_title: task.title ?? '', created_at: task.created ?? '2026-11-09 08:00:00', completed_at: task.completed ?? null, result: task.result ?? 'null', deps: task.deps ?? '[]' })
  }
  return byRun
}

const completed = (id: string, subject = 'Done', extra: Partial<TaskSeed> = {}): TaskSeed => ({ id, status: 'completed', completed: '2026-11-09T09:30:00.419Z', result: done(subject), ...extra })
/** A round its worker reported as failed: Orca marks the task failed and keeps the worker's report. */
const reportedFailed = (id: string): TaskSeed => ({ id, status: 'failed', completed: '2026-11-09T09:30:00.419Z', result: done('A check outside the change fails', { outcome: 'failed' }) })

/** The main fixture: a card in every column and state, every link kind, paging, and Orca's blocked cases. */
function mainFixture(team: string): Answers {
  writeFileSync(
    join(team, 'team.json'),
    JSON.stringify({
      version: 1,
      agents: [
        { id: 'agent-a', name: 'Agent A' },
        { id: 'Reviewer-B', name: 'Reviewer B' },
        { id: 'lead', name: 'Lena' },
        { id: 'dewi', name: 'Dewi' },
        { id: 'dewi-lestari', name: 'Dewi Lestari' }
      ],
      // bgs is Agent A's old ID; `ghost` points to nobody and is ignored.
      renamed: { bgs: 'agent-a', ghost: 'nobody' }
    })
  )
  const longBrief = `**Priority:** p1\n\n${'Long brief line.\n'.repeat(2_500)}`
  const cards: CardSeed[] = [
    { file: 'agent-a-idle.md', agent: 'Agent A', title: 'Idle', lines: ['**Priority:** P3', '**Start:** manual', '**Assignee:** agent-a', '**Reviewer:** reviewer-b', '**Branch:** new'] },
    { file: 'agent-a-later.md', agent: 'Agent A', title: 'Later', lines: ['**Priority:** P2', '**Depends on:** Idle; tasks/missing.md', '**Depends on:** none'] },
    { file: 'agent-a-free.md', agent: 'Agent A', title: 'Free', lines: ['**Priority:** P2', '**Depends on:** tasks/agent-a-shipped.md'] },
    { file: 'agent-a-renamed-dep.md', agent: 'Agent A', title: 'Renamed dep', lines: ['**Depends on:** tasks/bgs-oldname.md'] },
    { file: 'agent-a-old.md', agent: 'Agent A', title: 'Old', review: ['Approved — 2026-11-08 (user). Fine.'] },
    { file: 'agent-a-pend.md', agent: 'Agent A', title: 'Pend', tasks: [{ id: 'task_pend', status: 'pending' }] },
    { file: 'agent-a-ready.md', agent: 'Agent A', title: 'Ready', crlf: true, tasks: [{ id: 'task_ready', status: 'ready', created: '2026-11-09T12:00:00' }] },
    { file: 'dewi-lestari-work.md', agent: 'Dewi Lestari', title: 'Work', run: 'run_2', tasks: [{ id: 'task_work', status: 'dispatched', deps: '["task_pend"]' }] },
    { file: 'agent-a-gated.md', agent: 'Agent A', title: 'Gated', tasks: [{ id: 'task_gated', status: 'blocked' }] },
    { file: 'agent-a-gated2.md', agent: 'Agent A', title: 'Gated two', tasks: [{ id: 'task_gated2', status: 'blocked' }] },
    { file: 'agent-a-live.md', agent: 'Agent A', title: 'Live', tasks: [{ id: 'task_live', status: 'blocked' }] },
    { file: 'agent-a-ended.md', agent: 'Agent A', title: 'Ended', tasks: [{ id: 'task_ended', status: 'blocked' }] },
    { file: 'agent-a-unread.md', agent: 'Agent A', title: 'Unread', run: 'run_3', tasks: [{ id: 'task_unread', status: 'blocked' }] },
    { file: 'agent-a-broke.md', agent: 'Agent A', title: 'Broke', tasks: [{ id: 'task_broke', status: 'failed', result: 'worker crashed' }] },
    { file: 'agent-a-dropped.md', agent: 'Agent A', title: 'Dropped', tasks: [{ id: 'task_dropped', status: 'failed', result: 'Cancelled by the user' }] },
    { file: 'agent-a-dropped-merged.md', agent: 'Agent A', title: 'Dropped merged', review: ['Merged — 2026-11-09 10:00 UTC (user via Orchestra Board).'], tasks: [{ id: 'task_dropped_merged', status: 'failed', result: 'Cancelled by the user' }] },
    { file: 'agent-a-gaveup.md', agent: 'Agent A', title: 'Gave up', review: ['Closed — 2026-11-09 (user). Not needed.'], tasks: [{ id: 'task_gaveup', status: 'failed', result: '{"outcome":"failed","subject":"Could not","body":"No."}' }] },
    { file: 'agent-a-shipped.md', agent: 'Agent A', title: 'Shipped', review: ['Approved — 2026-11-09 (user). Good.'], tasks: [completed('task_shipped', 'Shipped', { result: done('Shipped', { reportPath: '  C:/reports/shipped.md ', filesModified: ['a.ts', '', null, 'b.ts'] }) })] },
    { file: 'agent-a-merged.md', agent: 'Agent A', title: 'Merged', lines: ['**Priority:** P1', '**Branch:** orchestra/agent-a-merged'], review: ['Approved — 2026-11-09 (user).', 'Merged — 2026-11-09 10:00 UTC (user via Orchestra Board).'], tasks: [completed('task_merged')] },
    { file: 'agent-a-closed.md', agent: 'Agent A', title: 'Closed', review: ['Closed — 2026-11-09 (user).'], tasks: [completed('task_closed')] },
    { file: 'reviewer-b-review-shipped.md', agent: 'Reviewer B', title: 'Review — Shipped', lines: ['**Priority:** P2', '**Reviews:** tasks/agent-a-shipped.md (round 1)'], tasks: [completed('task_rev_shipped', 'Reviewed')] },
    { file: 'reviewer-b-consult-shipped.md', agent: 'Reviewer B', title: 'Consult — Shipped', lines: ['**Consults:** tasks/agent-a-shipped.md (1)'], tasks: [completed('task_con_shipped', 'Answered')] },
    { file: 'lead-triage-shipped.md', agent: 'Lena', title: 'Triage — Shipped', lines: ['**Triages:** tasks/agent-a-shipped.md (round 1)'], tasks: [completed('task_tri_shipped', 'Triaged')] },
    { file: 'agent-a-redo.md', agent: 'Agent A', title: 'Redo', review: ['Changes requested — 2026-11-09 (user). Fix it.'], tasks: [completed('task_redo')] },
    { file: 'agent-a-redo2.md', agent: 'Agent A', title: 'Redo two', review: ['Changes requested — 2026-11-09 (user). Fix it.', 'Rework — 2026-11-09 (user via Orchestra Board). Restarted.'], tasks: [completed('task_redo2')] },
    { file: 'agent-a-interim.md', agent: 'Agent A', title: 'Interim', review: ['Interim — 2026-11-09 (user). Notes:', '  1. Approved — part of the note.', '', '  2. Merged — so is this.  '], tasks: [completed('task_interim')] },
    { file: 'agent-a-plain.md', agent: 'Agent A', title: 'Plain', tasks: [completed('task_plain', 'Plain', { result: done('Plain', { body: 'x'.repeat(20_050) }) })] },
    { file: 'agent-a-await.md', agent: 'Agent A', title: 'Await', tasks: [completed('task_await')] },
    { file: 'reviewer-b-review-await.md', agent: 'Reviewer B', title: 'Review — Await', lines: ['**Reviews:** tasks/agent-a-await.md'] },
    { file: 'agent-a-inrev.md', agent: 'Agent A', title: 'In rev', tasks: [completed('task_inrev')] },
    { file: 'reviewer-b-review-inrev.md', agent: 'Reviewer B', title: 'Review — In rev', lines: ['**Reviews:** tasks/agent-a-inrev.md (round 1)'], tasks: [{ id: 'task_rev_inrev', status: 'dispatched' }] },
    { file: 'reviewer-b-review-inrev-x.md', agent: 'Reviewer B', title: 'Review — In rev', lines: ['**Reviews:** tasks/agent-a-inrev.md (round 1)', '**Note:** a second review'] },
    { file: 'agent-a-tri.md', agent: 'Agent A', title: 'Tri', tasks: [completed('task_tri')] },
    { file: 'reviewer-b-review-tri.md', agent: 'Reviewer B', title: 'Review — Tri', lines: ['**Reviews:** tasks/agent-a-tri.md (round 1)'], tasks: [completed('task_rev_tri')] },
    { file: 'lead-triage-tri.md', agent: 'Lena', title: 'Triage — Tri', lines: ['**Triages:** tasks/agent-a-tri.md (round 1)'], tasks: [{ id: 'task_tri_tri', status: 'dispatched' }] },
    // Two rounds started in the same second. The saved snapshot puts those two in reverse input order, as an unstable
    // sort does (sortLikePowerShell).
    { file: 'agent-a-rounds.md', agent: 'Agent A', title: 'Rounds', tasks: [completed('task_r_x', 'X', { created: '2026-11-09 11:00:00' }), completed('task_r_y', 'Y', { created: '2026-11-09 11:00:00' }), completed('task_r_z', 'Z', { created: '2026-11-09 09:00:00' })] },
    { file: 'reviewer-b-review-rounds.md', agent: 'Reviewer B', title: 'Review — Rounds', lines: ['**Reviews:** tasks/agent-a-rounds.md (round 1)'], tasks: [completed('task_rev_r1')] },
    { file: 'reviewer-b-review-rounds-r3.md', agent: 'Reviewer B', title: 'Review — Rounds', lines: ['**Reviews:** tasks/agent-a-rounds.md (round 3)'], tasks: [completed('task_rev_r3')] },
    { file: 'agent-a-oldname.md', agent: 'Agent A', title: 'Old name', tasks: [completed('task_oldname')] },
    { file: 'reviewer-b-review-oldname.md', agent: 'Reviewer B', title: 'Review — Old name', lines: ['**Reviews:** tasks/bgs-oldname.md (round 1)'], tasks: [completed('task_rev_oldname')] },
    // Rounds their worker reported as failed: a review not started yet keeps the failure; a started review, running or
    // finished, shows as it does for a completed round; a merged one reads Merged.
    { file: 'agent-a-flagged.md', agent: 'Agent A', title: 'Flagged', tasks: [reportedFailed('task_flagged')] },
    { file: 'reviewer-b-review-flagged.md', agent: 'Reviewer B', title: 'Review — Flagged', lines: ['**Reviews:** tasks/agent-a-flagged.md (round 1)'] },
    { file: 'agent-a-flagged-inrev.md', agent: 'Agent A', title: 'Flagged in rev', tasks: [reportedFailed('task_flagged_inrev')] },
    { file: 'reviewer-b-review-flagged-inrev.md', agent: 'Reviewer B', title: 'Review — Flagged in rev', lines: ['**Reviews:** tasks/agent-a-flagged-inrev.md (round 1)'], tasks: [{ id: 'task_rev_flagged_inrev', status: 'dispatched' }] },
    { file: 'agent-a-flagged-rev.md', agent: 'Agent A', title: 'Flagged rev', tasks: [reportedFailed('task_flagged_rev')] },
    { file: 'reviewer-b-review-flagged-rev.md', agent: 'Reviewer B', title: 'Review — Flagged rev', lines: ['**Reviews:** tasks/agent-a-flagged-rev.md (round 1)'], tasks: [completed('task_rev_flagged_rev', 'Approve')] },
    { file: 'agent-a-flagged-merged.md', agent: 'Agent A', title: 'Flagged merged', lines: ['**Branch:** orchestra/agent-a-flagged-merged'], review: ['Merged — 2026-11-09 10:00 UTC (user via Orchestra Board).'], tasks: [reportedFailed('task_flagged_merged')] },
    { file: 'agent-a-flagged-approved.md', agent: 'Agent A', title: 'Flagged approved', review: ['Approved — 2026-11-09 (user). PR open.'], tasks: [reportedFailed('task_flagged_approved')] },
    // A round that failed with no report still follows its Done verdict.
    { file: 'agent-a-broke-merged.md', agent: 'Agent A', title: 'Broke merged', review: ['Merged — 2026-11-09 10:00 UTC (user via Orchestra Board).'], tasks: [{ id: 'task_broke_merged', status: 'failed', result: 'worker crashed' }] },
    { file: 'agent-a-broke-approved.md', agent: 'Agent A', title: 'Broke approved', review: ['Approved — 2026-11-09 (user). PR open.'], tasks: [{ id: 'task_broke_approved', status: 'failed', result: 'worker crashed' }] },
    { file: 'agent-a-broke-closed.md', agent: 'Agent A', title: 'Broke closed', review: ['Closed — 2026-11-09 (user).'], tasks: [{ id: 'task_broke_closed', status: 'failed', result: 'worker crashed' }] },
    { file: 'agent-a-odd.md', agent: 'Agent A', title: 'Odd', tasks: [{ id: 'task_odd', status: 'paused' }] },
    // Started as P2, edited to P1 since: linked by its heading.
    { file: 'agent-a-edited.md', agent: 'Agent A', title: 'Edited', lines: ['**Priority:** P1'], startedAs: specText({ agent: 'Agent A', title: 'Edited' }), tasks: [{ id: 'task_edited', status: 'dispatched' }] },
    { file: 'agent-a-follow.md', agent: 'Agent A', title: 'Follow', lines: ['**Priority:** P3', '**Follow-up of:** Shipped', '**From:** Lena (lead), through inbox/'] },
    { file: 'agent-a-long.md', agent: 'Agent A', title: 'Long', lines: [longBrief] },
    { file: 'unassigned-thing.md', agent: 'Nobody', title: 'Thing' },
    { file: 'dewi-solo.md', agent: 'Dewi', title: 'Solo' }
  ]
  const byRun = seed(team, cards, [
    { id: 'task_inline', run: 'run_1', status: 'completed', spec: '# Task: Inline thing\r\n\r\n---\r\nBelow the divider.', title: 'agent-a: Inline thing', completed: '2026-11-09 09:00:00', result: done('Inline') },
    { id: 'task_inline2', run: 'run_2', status: 'dispatched', spec: 'Do a quick fix.', title: 'Nobody: quick fix' },
    { id: 'task_resolver', run: 'run_1', status: 'dispatched', spec: '# Task: Resolve\n\n**Resolves:** tasks/agent-a-merged.md\n', title: 'Agent A: Resolve' }
  ])
  writeFileSync(join(team, 'tasks', 'notes.md'), 'just some notes, no heading\n')
  writeFileSync(join(team, 'tasks', 'ignored.txt'), 'not a spec')
  // Spec files keep their own times: specModified and a not-started card's time come from them.
  const old = new Date('2026-11-01T10:00:00Z')
  for (const name of readdirSync(join(team, 'tasks'))) utimesSync(join(team, 'tasks', name), old, old)
  const worker = (dispatchId: string, taskId: string, state: string, liveness: string) => ({ dispatchId, taskId, state, liveness })
  return {
    replies: {
      'run-list': { runs: [{ id: 'run_1', objective: 'Orchestra Board' }, { id: 'run_legacy', objective: 'Old', legacy: 1 }], nextCursor: 'p2' },
      'run-list p2': { runs: [{ id: 'run_2', objective: null, legacy: 0 }, { id: 'run_3', objective: 'Third' }] },
      'task-list run_1': { tasks: byRun.run_1 },
      'task-list run_2': { tasks: byRun.run_2 },
      'task-list run_3': { tasks: byRun.run_3 },
      'task-list run_legacy': { tasks: [{ id: 'task_legacy', status: 'completed', spec: 'legacy', task_title: 'Legacy' }] },
      'gate-list run_1': { gates: [{ id: 'gate_1', taskId: 'task_gated' }], nextCursor: 'g2' },
      'gate-list run_1 g2': { gates: [{ id: 'gate_2', task_id: 'task_gated2' }] },
      'worker-list run_1': { workers: [worker('ctx_e2', 'task_ended', 'stopped', 'live'), worker('ctx_l', 'task_live', 'ready', 'live')], nextCursor: 'w2' },
      'worker-list run_1 w2': { workers: [worker('ctx_e1', 'task_ended', 'ready', 'live')], nextCursor: 'w2' }
    },
    failing: ['gate-list run_3']
  }
}

test('the board snapshot covers every column and state, links, paging and blocked cards', () =>
  withFolder(async ({ team, bin }) => {
    const answers = mainFixture(team)
    const snapshot = await assertExpected('main', team, bin, answers)
    const states = new Set(snapshot.items.map((item) => item.state as string))
    assert.deepEqual(ALL_STATES.filter((state) => !states.has(state)), [], 'the fixture reaches every state')
    assert.deepEqual([...new Set(snapshot.items.map((item) => item.column))].sort(), ['Backlog', 'Done', 'In Progress', 'Under Review'])
    const card = (key: string) => snapshot.items.find((item) => item.key === key) as BoardItem
    // A few of the cases the fixture is there for.
    assert.deepEqual(card('spec:agent-a-rounds').rounds?.map((round) => round.taskId), ['task_r_z', 'task_r_y', 'task_r_x'])
    assert.deepEqual([card('spec:agent-a-rounds').label, card('spec:agent-a-inrev').label, card('spec:agent-a-await').label, card('spec:agent-a-tri').label], ['Reviewed by Reviewer B', 'In review: Reviewer B', 'Review not started: Reviewer B', 'Triaging: Lena'])
    assert.deepEqual(card('spec:agent-a-later').waitingFor, ['Idle', 'tasks/missing.md (no such task)'])
    assert.deepEqual([card('spec:agent-a-renamed-dep').state, card('spec:agent-a-oldname').state], ['waiting', 'reviewed'])
    assert.deepEqual([card('spec:agent-a-gated2').state, card('spec:agent-a-unread').state, card('spec:agent-a-ended').state], ['blocked', 'blocked', 'failed'])
    assert.deepEqual(
      ['agent-a-flagged', 'agent-a-flagged-inrev', 'agent-a-flagged-rev', 'agent-a-flagged-merged', 'agent-a-flagged-approved', 'agent-a-gaveup'].map((name) => [card(`spec:${name}`).state, card(`spec:${name}`).label]),
      [
        ['failed', 'Failed: needs a look'],
        ['reviewing', 'In review: Reviewer B'],
        ['reviewed', 'Reviewed by Reviewer B'],
        ['merged', 'Merged'],
        ['approved', 'Approved'],
        ['failed-resolved', 'Failed, resolved']
      ],
      'a round reported as failed shows its started review and follows its Done verdict'
    )
    assert.deepEqual(
      ['agent-a-broke-merged', 'agent-a-broke-approved', 'agent-a-broke-closed', 'agent-a-dropped', 'agent-a-dropped-merged'].map((name) => {
        const { column, state, label, report } = card(`spec:${name}`)
        return [column, state, label, report]
      }),
      [
        ['Done', 'merged', 'Merged', null],
        ['Done', 'approved', 'Approved', null],
        ['Done', 'failed-resolved', 'Failed, resolved', null],
        ['Done', 'cancelled', 'Cancelled', null],
        ['Done', 'cancelled', 'Cancelled', null]
      ],
      'a failed round with no report follows its Done verdict, and a cancelled task still reads Cancelled'
    )
    assert.equal(card('spec:agent-a-dropped-merged').review?.verdict, 'Merged', 'cancellation takes precedence over a Merged verdict')
    assert.equal(card('task:task_inline').persona, 'agent-a')
    assert.ok(!snapshot.items.some((item) => item.key === 'task:task_resolver' || item.key === 'task:task_legacy'))
  })
)

test('a card follows the review of its round started last, whatever its reviewer ID sorts', () =>
  withFolder(async ({ team }) => {
    writeFileSync(
      join(team, 'team.json'),
      JSON.stringify({
        version: 1,
        agents: [
          { id: 'worker', name: 'Worker' },
          { id: 'reviewer-a', name: 'Reviewer A' },
          { id: 'reviewer-b', name: 'Reviewer B' }
        ]
      })
    )
    // A review round the card already used, so Next step offers Send back rather than sending it back by itself.
    const usedRound = [
      'Changes requested — 2026-11-09 10:30 UTC (Reviewer A via Orchestra Board). Reviewer A\'s review of round 1:',
      '  Request changes: fix it',
      "Rework — 2026-11-09 10:30 UTC (Reviewer A via Orchestra Board). Worker continues with the changes above: amend the task's commit, add no commit."
    ]
    const card = (name: string, review?: string[]) => ({
      file: `worker-${name.toLowerCase()}.md`,
      agent: 'Worker',
      title: `Card ${name}`,
      lines: ['**Priority:** P2', `**Branch:** orchestra/worker-${name.toLowerCase()}`],
      ...(review ? { review } : {}),
      tasks: [completed(`task_card_${name.toLowerCase()}`, 'Done', { created: '2026-11-09 08:00:00' })]
    })
    const review = (letter: 'a' | 'b', name: string, createdAt: string | null = null, subject = 'Approve: good') => ({
      file: `reviewer-${letter}-review-${name.toLowerCase()}.md`,
      agent: `Reviewer ${letter.toUpperCase()}`,
      title: `Review — Card ${name}`,
      lines: ['**Priority:** P2', `**Reviews:** tasks/worker-${name.toLowerCase()}.md (round 1)`],
      ...(createdAt ? { tasks: [completed(`task_review_${letter}_${name.toLowerCase()}`, subject, { created: createdAt })] } : {})
    })
    const byRun = seed(team, [
      card('A'),
      review('b', 'A', '2026-11-09 09:00:00'),
      review('a', 'A', '2026-11-09 10:00:00'),
      card('B', usedRound),
      review('b', 'B', '2026-11-09 09:00:00'),
      review('a', 'B', '2026-11-09 10:00:00', 'Request changes: fix it'),
      card('C'),
      review('a', 'C', '2026-11-09 09:00:00'),
      review('b', 'C', '2026-11-09 10:00:00'),
      card('D'),
      review('b', 'D', '2026-11-09 09:00:00'),
      review('a', 'D'),
      card('E'),
      review('a', 'E', '2026-11-09 09:00:00'),
      review('b', 'E')
    ])
    const snapshot = await readBoard(team, async (args) =>
      args[1] === 'run-list' ? { runs: [{ id: 'run_1', objective: 'Board' }] } : { tasks: Object.values(byRun).flat() }
    )
    const find = (key: string) => snapshot.items.find((item) => item.key === key) as BoardItem
    const chosen = (name: string) => {
      const entry = find(`spec:worker-${name.toLowerCase()}`)
      const review = entry.reviewer ? find(entry.reviewer.key) : null
      return { entry, review }
    }
    const agents: Agent[] = ['worker', 'reviewer-a', 'reviewer-b'].map((id) => ({ id, name: id === 'worker' ? 'Worker' : `Reviewer ${id.at(-1)?.toUpperCase()}`, role: 'Engineer', team: 'core', agent: 'claude', model: 'm', effort: null, active: true, color: '#000000', note: '' }))
    const board = { picker: 'me' as const, reviews: 'auto' as const, reviewRounds: 1 }

    // The later-started review approves, though its reviewer ID sorts earlier: the card follows it and merges.
    const a = chosen('A')
    assert.deepEqual([a.entry.reviewer?.persona, a.entry.label, a.review?.createdAt], ['reviewer-a', 'Reviewed by Reviewer A', '2026-11-09T10:00:00Z'])
    assert.equal(mergeBlocker(a.entry, a.review, 1), null, 'Approve & merge is offered on the later review')

    // The later-started review asks for changes after an earlier approval: the card follows it, and Next step sends back.
    const b = chosen('B')
    assert.deepEqual([b.entry.reviewer?.persona, b.entry.label, b.review?.report?.subject], ['reviewer-a', 'Reviewed by Reviewer A', 'Request changes: fix it'])
    assert.equal(mergeBlocker(b.entry, b.review, 1), 'The review of round 1 asks for changes.')
    const step = nextStep({ item: b.entry, board, agents, decision: undefined, review: b.review })
    assert.equal(step?.case, 'changes')
    assert.deepEqual(step?.actions[0], { kind: 'send-back' })
    assert.match(step?.text ?? '', /^Reviewer A: Request changes\./)

    // The later-started review's ID also sorts later: time still decides, for the same later review.
    const c = chosen('C')
    assert.deepEqual([c.entry.reviewer?.persona, c.entry.label, c.review?.createdAt], ['reviewer-b', 'Reviewed by Reviewer B', '2026-11-09T10:00:00Z'])
    assert.equal(mergeBlocker(c.entry, c.review, 1), null)

    // A started review wins over one not started, whichever reviewer ID sorts first.
    assert.deepEqual([chosen('D').entry.reviewer?.persona, chosen('D').entry.label], ['reviewer-b', 'Reviewed by Reviewer B'])
    assert.equal(find('spec:reviewer-a-review-d').taskId, null)
    assert.deepEqual([chosen('E').entry.reviewer?.persona, chosen('E').entry.label], ['reviewer-a', 'Reviewed by Reviewer A'])
    assert.equal(find('spec:reviewer-b-review-e').taskId, null)
  })
)

test('the reader handles missing or invalid team.json and an empty run list', () =>
  withFolder(async ({ team, bin }) => {
    writeFileSync(join(team, 'agents', 'agent-a.md'), '# Agent A\n')
    writeFileSync(join(team, 'agents', 'Reviewer-B.md'), '# Reviewer B\n')
    const cards: CardSeed[] = [
      { file: 'agent-a-one.md', agent: 'Agent A', title: 'One', tasks: [completed('task_one')] },
      { file: 'reviewer-b-review-one.md', agent: 'Reviewer B', title: 'Review — One', lines: ['**Reviews:** tasks/agent-a-one.md (round 1)'], tasks: [{ id: 'task_rev_one', status: 'dispatched' }] },
      { file: 'reviewer-b-two.md', agent: 'Reviewer B', title: 'Two', lines: ['**Depends on:** one'] }
    ]
    const byRun = seed(team, cards)
    const answers: Answers = { replies: { 'run-list': { runs: [{ id: 'run_1', objective: 'Board' }] }, 'task-list run_1': { tasks: byRun.run_1 } } }
    writeFileSync(join(team, 'team.json'), '{ not json')
    const broken = await assertExpected('team-json-unreadable', team, bin, answers)
    assert.equal(broken.items.find((item) => item.key === 'spec:agent-a-one')?.label, 'In review: reviewer-b', 'no names without team.json: the ID')
    rmSync(join(team, 'team.json'))
    await assertExpected('team-json-missing', team, bin, answers)
    await assertExpected('no-runs', team, bin, { replies: { 'run-list': { runs: [] } } })
  })
)

test('a blocked card keeps its gate label when gate-list or worker-list fails', () =>
  withFolder(async ({ team, bin }) => {
    for (const failing of ['gate-list', 'worker-list']) {
      const answers = mainFixture(team)
      await assertExpected(`${failing}-failing`, team, bin, { ...answers, failing: [failing] })
    }
  })
)

nodeTest('the reader uppercases the drive letter of the team folder', { skip: process.platform !== 'win32' && 'drive letters are a Windows matter: skipped' }, () =>
  withFolder(async ({ team, bin }) => {
    const lower = `${team[0].toLowerCase()}${team.slice(1)}`
    assert.match(lower, /^[a-z]:\\/, 'the folder has a drive letter')
    const snapshot = await assertExpected('lower-case-drive', lower, bin, { replies: { 'run-list': { runs: [] } } })
    assert.equal(snapshot.teamFolder, `${team[0].toUpperCase()}${team.slice(1)}`)
  })
)

test('the Node reader asks Orca only run-list, task-list, gate-list and worker-list, never check, and writes nothing', () =>
  withFolder(async ({ team, bin }) => {
    standInOrca(bin, mainFixture(team))
    const filesBefore = (dir: string) => Object.fromEntries(readdirSync(dir, { recursive: true }).map(String).map((name) => [name, statSync(join(dir, name)).mtimeMs]))
    const before = filesBefore(team)
    const snapshot = await readBoard(team, pathOrca())
    assert.ok(snapshot.items.length > 40)
    const made = calls(bin)
    assert.ok(made.length > 0)
    for (const call of made) assert.match(call, /^orchestration (run-list|task-list|gate-list|worker-list) .*--json$/)
    assert.ok(!made.some((call) => /\bcheck\b/.test(call)), 'no check call')
    assert.ok(made.includes('orchestration worker-list --run run_1 --cursor w2 --json'), 'the second page of workers')
    assert.ok(!made.includes('orchestration task-list --run run_legacy --full --json'), 'a legacy Run is not read')
    assert.deepEqual(filesBefore(team), before, 'no file written or touched')
  })
)

test('the Node reader asks for the task-lists of all Runs at once and keeps their order', async () => {
  const runs = ['run_a', 'run_b', 'run_c', 'run_d']
  let open = 0
  let most = 0
  const seen: string[] = []
  const orca: OrcaCall = async (args) => {
    seen.push(args.join(' '))
    if (args[1] === 'run-list') return { runs: runs.map((id) => ({ id, objective: id })) }
    open += 1
    most = Math.max(most, open)
    const runId = args[args.indexOf('--run') + 1]
    // The first Run answers last: the order still follows the Runs.
    await new Promise((resolve) => setTimeout(resolve, 60 - runs.indexOf(runId) * 15))
    open -= 1
    return { tasks: [{ id: `task_${runId}`, run_id: runId, status: 'dispatched', spec: `Inline ${runId}`, task_title: runId, created_at: '2026-11-09 08:00:00', deps: '[]', result: 'null' }] }
  }
  const root = mkdtempSync(join(tmpdir(), 'orchestra-read-'))
  return runWithCleanup(async () => {
    mkdirSync(join(root, 'tasks'))
    const snapshot = await readBoard(root, orca)
    assert.equal(most, runs.length, 'every task-list was open at once')
    assert.deepEqual(snapshot.items.map((item) => item.taskId), runs.map((runId) => `task_${runId}`))
    assert.deepEqual(seen.filter((call) => call.includes('task-list')).length, runs.length)
  }, () => removeTempFolder(root))
})

test("the Node reader of a folder with no team yet is an empty board and asks Orca nothing", async () => {
  const root = mkdtempSync(join(tmpdir(), 'orchestra-read-'))
  return runWithCleanup(async () => {
    const snapshot = await readBoard(root, async () => assert.fail('no orca call'))
    assert.deepEqual([snapshot.items, snapshot.columns], [[], ['Backlog', 'In Progress', 'Under Review', 'Done']])
  }, () => removeTempFolder(root))
})

test('a bot card reads its assignee from the Assignee line and its state from ## Review, with no Orca task', () =>
  withFolder(async ({ team }) => {
    const write = (name: string, review: string) =>
      writeFileSync(join(team, 'tasks', name), `---\n\n# Task: Ship it\n\n**Priority:** P2\n\n**Assignee:** bot:Senior Software Enginer\n\n## Goal\nDo it.\n${review}`)
    write('bot-senior-software-enginer-idle.md', '')
    write('bot-senior-software-enginer-working.md', '\n## Review\nStarted — 2026-11-09 09:00 UTC (Orchestra Board). handed to Senior Software Enginer\n')
    write('bot-senior-software-enginer-done.md', '\n## Review\nApproved — 2026-11-09 09:00 UTC (user via Orchestra Board).\n')
    const snapshot = await readBoard(team, async () => ({ runs: [] }))
    const item = (suffix: string) => snapshot.items.find((entry) => entry.key === `spec:bot-senior-software-enginer-${suffix}`) as BoardItem
    assert.equal(item('idle').persona, 'bot:Senior Software Enginer')
    assert.equal(item('idle').taskId, null, 'no Orca task is fabricated for a bot card')
    assert.deepEqual([item('idle').column, item('idle').state], ['Backlog', 'not-started'])
    assert.deepEqual([item('working').column, item('working').state], ['In Progress', 'working'], 'a handed-over bot card reads In Progress, not stuck in Backlog')
    assert.deepEqual([item('done').column, item('done').state], ['Done', 'approved'], "the bot's verdict moves the card to Done")
  })
)

test("a handed-over bot card reads Changes requested and Interim as a completed task's card does, and a Rework reopens it", () =>
  withFolder(async ({ team }) => {
    const started = 'Started — 2026-11-09 09:00 UTC (Orchestra Board). handed to Bot One'
    const write = (name: string, assignee: string, lines: string[]) =>
      writeFileSync(join(team, 'tasks', `${name}.md`), `---\n\n# Task: Ship it\n\n**Priority:** P2\n\n**Assignee:** ${assignee}\n\n## Goal\nDo it.\n\n## Review\n${lines.join('\n')}\n`)
    write('bot-bot-one-changes', 'bot:Bot One', [started, 'Changes requested — 2026-11-09 10:00 UTC (Bot One). The header wraps.'])
    write('bot-bot-one-interim', 'bot:Bot One', [started, 'Interim — 2026-11-09 10:00 UTC (Bot One). Half of it is in.'])
    write('bot-bot-one-final', 'bot:Bot One', [started, 'Interim — 2026-11-09 10:00 UTC (Bot One). Half of it is in.', 'Approved — 2026-11-09 11:00 UTC (Bot One).'])
    write('bot-bot-one-rework', 'bot:Bot One', [
      started,
      'Changes requested — 2026-11-09 10:00 UTC (user via Orchestra Board). The header wraps.',
      'Rework — 2026-11-09 10:01 UTC (user via Orchestra Board).',
      'Started — 2026-11-09 10:01 UTC (Orchestra Board). handed to Bot One'
    ])
    // A card the board never handed to a bot has no Started line: with no Orca task it stays in Backlog, as before.
    write('unassigned-not-handed', '-', ['Changes requested — 2026-11-09 10:00 UTC (user via Orchestra Board). The header wraps.'])
    const snapshot = await readBoard(team, async () => ({ runs: [] }))
    const place = (name: string) => {
      const item = snapshot.items.find((entry) => entry.key === `spec:${name}`) as BoardItem
      return [item.column, item.state]
    }
    assert.deepEqual(place('bot-bot-one-changes'), ['In Progress', 'changes-requested'], 'Changes requested is the rework state, not working')
    assert.deepEqual(place('bot-bot-one-interim'), ['Under Review', 'interim'])
    assert.deepEqual(place('bot-bot-one-final'), ['Done', 'approved'], "the bot's final verdict after its Interim moves the card to Done")
    assert.deepEqual(place('bot-bot-one-rework'), ['In Progress', 'working'], 'a Rework line and a new handoff put the card back to working')
    assert.deepEqual(place('unassigned-not-handed'), ['Backlog', 'not-started'])
  })
)

test('sortLikePowerShell leaves equal keys where Sort-Object (.NET introsort) leaves them', () => {
  const order = (keys: string[]) => sortLikePowerShell(keys.map((key, index) => ({ key, index })), (entry) => entry.key).map((entry) => `${entry.key}${entry.index}`).join(',')
  // Each expected order is what `Sort-Object { $_.k }` printed in PowerShell 7 for the same input.
  assert.equal(order(['b', 'b', 'a']), 'a2,b1,b0')
  assert.equal(order(['b', 'a']), 'a1,b0')
  assert.equal(order(['b', 'b', 'a', 'a']), 'a2,a3,b0,b1')
  assert.equal(order(['c', 'b', 'b', 'a', 'a', 'b']), 'a3,a4,b1,b2,b5,c0')
  assert.equal(order([...Array<string>(17).fill('b'), 'a']), 'a17,b15,b14,b13,b12,b11,b10,b9,b8,b7,b6,b5,b4,b3,b2,b1,b16,b0')
  const sixty = sortLikePowerShell(Array.from({ length: 60 }, (_, index) => ({ key: String((index + 1) % 3), id: index + 1 })), (entry) => entry.key)
  assert.equal(
    sixty.map((entry) => entry.id).join(','),
    '30,57,54,51,48,45,42,39,36,33,27,24,21,18,60,12,15,3,6,9,37,40,7,43,16,49,4,52,55,58,46,34,1,31,28,19,13,25,10,22,32,17,2,56,14,53,20,50,47,23,44,26,11,41,8,29,59,35,5,38'
  )
})

test('orcaOnPath finds the orca on PATH: the first PATH folder that has one, in PATHEXT order on Windows', () => {
  const files = new Set([join('C:\\a', 'orca.cmd'), join('C:\\b', 'orca.exe'), join('C:\\b', 'orca.cmd'), join('/usr/bin', 'orca')])
  const exists = (path: string) => files.has(path)
  assert.equal(orcaOnPath({ Path: ['C:\\none', 'C:\\b', 'C:\\a'].join(delimiter), PATHEXT: '.COM;.EXE;.BAT;.CMD' }, 'win32', exists), join('C:\\b', 'orca.exe'))
  assert.equal(orcaOnPath({ PATH: ['C:\\a', 'C:\\b'].join(delimiter) }, 'win32', exists), join('C:\\a', 'orca.cmd'))
  assert.equal(orcaOnPath({ PATH: ['/usr/local/bin', '/usr/bin'].join(delimiter) }, 'linux', exists), join('/usr/bin', 'orca'))
  assert.equal(orcaOnPath({ PATH: '' }, 'linux', exists), null)
})

/** A folder that stands for the one Orca runs from: resources/bin holds a bundled CLI when `bundled` says so. */
function withApp(bundled: boolean, run: (paths: { exec: string; cli: string }) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'orchestra-app-'))
  const cli = join(root, 'resources', 'bin', process.platform === 'win32' ? 'orca.exe' : 'orca')
  if (bundled) {
    mkdirSync(join(root, 'resources', 'bin'), { recursive: true })
    writeFileSync(cli, '')
  }
  return runWithCleanup(() => run({ exec: join(root, 'Orca.exe'), cli }), () => removeTempFolder(root))
}

/** Every file the runner was asked to run, each answering run-list with no Runs. */
function recordingRun(): { run: OrcaFileRun; files: string[] } {
  const files: string[] = []
  return { files, run: async (file) => (files.push(file), { runs: [] }) }
}

test("cliOrca runs Orca's bundled CLI next to the app before the orca on PATH, without ELECTRON_RUN_AS_NODE", () =>
  withFolder(({ bin }) =>
    withApp(true, async ({ exec, cli }) => {
      standInOrca(bin, { replies: {} })
      const { run, files } = recordingRun()
      let env: NodeJS.ProcessEnv = {}
      const call = cliOrca({ ...childEnv(process.env), ELECTRON_RUN_AS_NODE: '1' }, orcaCandidates(exec), async (file, given, args) => ((env = given), run(file, given, args)))
      assert.deepEqual(await call(['orchestration', 'run-list']), { runs: [] })
      assert.deepEqual(files, [cli])
      assert.equal(env.ELECTRON_RUN_AS_NODE, undefined)
      assert.ok(!files.includes(orcaOnPath(childEnv(process.env)) ?? ''), 'the orca on PATH is not run')
    })
  )
)

test('cliOrca without a bundled CLI runs the orca on PATH, and moves past a bundled CLI that is not there (ENOENT)', () =>
  withFolder(({ bin }) =>
    withApp(false, async ({ exec, cli }) => {
      standInOrca(bin, { replies: { 'run-list': { runs: [{ id: 'run_1' }] } } })
      const onPath = orcaOnPath(childEnv(process.env))
      const { run, files } = recordingRun()
      await cliOrca(childEnv(process.env), orcaCandidates(exec), run)(['orchestration', 'run-list'])
      assert.deepEqual(files, [onPath])
      // A bundled candidate gone since the lookup: the real run fails with ENOENT and the orca on PATH answers.
      const call = cliOrca(childEnv(process.env), [cli, 'orca'])
      assert.deepEqual(await call(['orchestration', 'run-list']), { runs: [{ id: 'run_1' }] })
      assert.deepEqual(calls(bin), ['orchestration run-list --json'])
    })
  )
)

test('cliOrca with no orca CLI fails the call, and the board read fails with its error', () =>
  withApp(false, async ({ exec }) => {
    const none = cliOrca({ ...childEnv(process.env), PATH: '', Path: '' }, orcaCandidates(exec))
    await assert.rejects(() => none(['orchestration', 'run-list']), /The orca CLI was not found\.$/)
    const root = mkdtempSync(join(tmpdir(), 'orchestra-read-'))
    return runWithCleanup(async () => {
      mkdirSync(join(root, 'tasks'))
      const reader = new BoardReader({ log: () => undefined, read: (folder) => readBoard(folder, none) })
      await assert.rejects(() => reader.read(root), /^Error: The orca CLI was not found\.$/)
    }, () => removeTempFolder(root))
  })
)

function snapshotOf(items: Array<Partial<BoardItem> & { key: string }>): ScriptSnapshot {
  return { generatedAt: '2026-11-12T10:00:00Z', teamFolder: 'C:\\team', columns: ['Backlog', 'In Progress', 'Under Review', 'Done'], items: items as BoardItem[] }
}

test('printedFolder writes a drive letter in upper case and leaves every other path as it is', () => {
  assert.equal(printedFolder('c:\\work\\team'), 'C:\\work\\team')
  assert.equal(printedFolder('D:\\team'), 'D:\\team')
  assert.equal(printedFolder('\\\\server\\share\\team'), '\\\\server\\share\\team')
  assert.equal(printedFolder('/home/team'), '/home/team')
})

/** A BoardReader on a stand-in read and a clock that moves 250 ms per read; `lines` is the plugin log. */
function readerWith(answer: () => Promise<ScriptSnapshot>) {
  const lines: string[] = []
  const clock = { now: 0 }
  let reads = 0
  const reader = new BoardReader({
    log: (line) => lines.push(line),
    read: async () => {
      reads += 1
      clock.now += 250
      return answer()
    },
    clock: () => clock.now
  })
  return { reader, lines, reads: () => reads }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

test('a Node read that fails is a failed read with its error, and the next read tries Node again', async () => {
  let fail = true
  const { reader, lines, reads } = readerWith(async () => {
    if (fail) throw new Error('orca orchestration run-list failed: no host')
    return snapshotOf([{ key: 'spec:a', state: 'working' }])
  })
  await assert.rejects(() => reader.read('C:\\team'), /^Error: orca orchestration run-list failed: no host$/)
  await assert.rejects(() => reader.read('C:\\team'), /no host/)
  assert.equal(reads(), 2, 'each read asks the Node reader')
  fail = false
  assert.equal((await reader.read('C:\\team')).items[0].state, 'working')
  assert.equal(reads(), 3)
  assert.deepEqual(lines, [], 'a failed read logs nothing of its own: the board shows its error')
})

test('the log notes how long the Node reader took, about once every ten reads', async () => {
  const { reader, lines } = readerWith(async () => snapshotOf([]))
  for (let read = 0; read < 12; read += 1) await reader.read('C:\\team')
  assert.deepEqual(lines, ['Board read 1: the Node reader took 250 ms.', 'Board read 11: the Node reader took 250 ms.'])
})

test('shared reads: a forced call waits for a read that starts after it, and the calls that arrive meanwhile share it', async () => {
  const releases: Array<() => void> = []
  let started = 0
  const reads = new SharedReads(async () => {
    const number = ++started
    await new Promise<void>((resolve) => releases.push(resolve))
    return number
  })
  const first = reads.get(true)
  assert.equal(started, 1)
  assert.equal(reads.get(false), first, 'an unforced call takes the running read')
  const action = reads.get(true)
  const report = reads.get(true)
  assert.equal(action, report, 'both wait for the same next read')
  assert.equal(started, 1, 'the next read starts only once the running one ends')
  releases[0]()
  assert.equal(await first, 1)
  await settle()
  assert.equal(started, 2)
  const unforced = reads.get(false)
  releases[1]()
  assert.deepEqual([await action, await report, await unforced], [2, 2, 2], 'neither used the read that began before it')
  const alone = reads.get(true)
  assert.equal(started, 3, 'with nothing running, a forced call starts a read at once')
  releases[2]()
  assert.equal(await alone, 3)
})

test('shared reads: a failed read still lets the waiting calls have the next one', async () => {
  let started = 0
  let fail = true
  let release: () => void = () => undefined
  const reads = new SharedReads(async () => {
    started += 1
    await new Promise<void>((resolve) => {
      release = resolve
    })
    if (fail) throw new Error('read failed')
    return started
  })
  const failing = reads.get(true)
  const waiting = reads.get(true)
  release()
  await assert.rejects(failing, /read failed/)
  fail = false
  await settle()
  release()
  assert.equal(await waiting, 2)
})

test('shared reads: a call between the end of a read and the start of the read queued behind it joins that read', async () => {
  const releases: Array<() => void> = []
  let started = 0
  let open = 0
  let most = 0
  const reads = new SharedReads(async () => {
    started += 1
    open += 1
    most = Math.max(most, open)
    await new Promise<void>((resolve) => releases.push(resolve))
    open -= 1
    return started
  })
  const first = reads.get(true)
  const queued = reads.get(true)
  releases[0]()
  await first
  // The first read is over and the queued one has not begun yet: nothing runs right now.
  assert.equal(started, 1)
  const late = reads.get(true)
  const unforced = reads.get(false)
  assert.equal(late, queued, 'a forced call joins the queued read')
  assert.equal(unforced, queued)
  await settle()
  assert.equal(started, 2)
  releases[1]()
  assert.deepEqual([await queued, await late], [2, 2])
  assert.equal(most, 1, 'never two reads at once')
})
