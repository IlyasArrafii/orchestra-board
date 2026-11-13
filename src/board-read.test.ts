// The Node board reader against board.ps1: both read the same fixture team folders through the same stand-in `orca`
// on PATH (pathOrca), and their snapshots must be equal apart from generatedAt. Also: what the Node reader asks Orca (no
// `check`, no write, task-lists at once), and the reader that picks Node or board.ps1, falls back and compares the two.
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { test as nodeTest } from 'node:test'
import { fileURLToPath } from 'node:url'
import { assert, test } from 'orca/testing'
import { BoardReader, cliOrca, diffSnapshots, orcaOnPath, pathOrca, printedFolder, readBoard, readerMode, SharedReads, sortLikePowerShell, type OrcaCall, type OrcaFileRun } from './board-read'
import { orcaCandidates } from './task-actions'
import { childEnv, pwshCandidates, runBoard, type ScriptSnapshot } from './board-source'
import type { BoardItem } from './protocol'

const SCRIPT = fileURLToPath(new URL('../scripts/board.ps1', import.meta.url))

/** Every state board.ps1 gives a card ('unknown' is an Orca status it does not know). */
const ALL_STATES = [
  'not-started', 'waiting', 'queued-deps', 'queued-ready', 'working', 'blocked', 'blocked-no-gate', 'cancelled', 'failed',
  'failed-resolved', 'inline-done', 'approved', 'merged', 'closed', 'changes-requested', 'interim', 'not-reviewed',
  'reviewing', 'reviewed', 'review-done', 'consult-done', 'triage-done', 'unknown'
]

const pwsh = pwshCandidates(childEnv(process.env), process.platform).find((candidate) => {
  const probe = spawnSync(candidate, ['-NoProfile', '-NonInteractive', '-Command', 'exit 0'], { windowsHide: true })
  return !probe.error && probe.status === 0
})
const NO_PWSH = pwsh ? false : 'PowerShell 7 (pwsh) was not found, so board.ps1 cannot run: the parity checks are skipped'
if (NO_PWSH) console.log(`board-read.test: ${NO_PWSH}`)

type Answers = { replies: Record<string, unknown>; failing?: string[] }

/**
 * A stand-in `orca` on PATH for both readers. It answers by "<command> [<run>] [<cursor>]" from answers.json, exits 1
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
    writeFileSync(join(bin, 'orca.cmd'), '@echo off\r\nnode "%~dp0orca.cjs" %*\r\n')
  } else {
    writeFileSync(join(bin, 'orca'), '#!/bin/sh\nexec node "$(dirname "$0")/orca.cjs" "$@"\n')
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
  try {
    for (const dir of [join(team, 'tasks'), join(team, 'agents'), bin]) mkdirSync(dir, { recursive: true })
    process.env.PATH = `${bin}${delimiter}${savedPath ?? ''}`
    await run({ team, bin })
  } finally {
    process.env.PATH = savedPath
    rmSync(root, { recursive: true, force: true })
  }
}

const withoutTime = ({ generatedAt: _generatedAt, ...rest }: ScriptSnapshot) => rest

/** Both readers on the same folder and the same Orca answers; the snapshots must agree. */
async function assertParity(team: string, bin: string, answers: Answers): Promise<ScriptSnapshot> {
  standInOrca(bin, answers)
  const script = await runBoard(team, SCRIPT)
  const node = await readBoard(team, pathOrca())
  assert.equal(diffSnapshots(script, node)?.first, undefined, 'the first difference between board.ps1 and the Node reader')
  assert.deepEqual(withoutTime(node), withoutTime(script))
  assert.match(node.generatedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/)
  return script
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

/** The main fixture: a card in every column and state, every link kind, paging, and Orca's blocked cases. */
function mainFixture(team: string): Answers {
  writeFileSync(
    join(team, 'team.json'),
    JSON.stringify({
      version: 1,
      agents: [
        { id: 'bagas', name: 'Bagas' },
        { id: 'Tris', name: 'Tris' },
        { id: 'lead', name: 'Lena' },
        { id: 'dewi', name: 'Dewi' },
        { id: 'dewi-lestari', name: 'Dewi Lestari' }
      ],
      // bgs is Bagas's old ID; `ghost` points to nobody and is ignored.
      renamed: { bgs: 'bagas', ghost: 'nobody' }
    })
  )
  const longBrief = `**Priority:** p1\n\n${'Long brief line.\n'.repeat(2_500)}`
  const cards: CardSeed[] = [
    { file: 'bagas-idle.md', agent: 'Bagas', title: 'Idle', lines: ['**Priority:** P3', '**Start:** manual', '**Assignee:** bagas', '**Reviewer:** tris', '**Branch:** new'] },
    { file: 'bagas-later.md', agent: 'Bagas', title: 'Later', lines: ['**Priority:** P2', '**Depends on:** Idle; tasks/missing.md', '**Depends on:** none'] },
    { file: 'bagas-free.md', agent: 'Bagas', title: 'Free', lines: ['**Priority:** P2', '**Depends on:** tasks/bagas-shipped.md'] },
    { file: 'bagas-renamed-dep.md', agent: 'Bagas', title: 'Renamed dep', lines: ['**Depends on:** tasks/bgs-oldname.md'] },
    { file: 'bagas-old.md', agent: 'Bagas', title: 'Old', review: ['Approved — 2026-11-08 (user). Fine.'] },
    { file: 'bagas-pend.md', agent: 'Bagas', title: 'Pend', tasks: [{ id: 'task_pend', status: 'pending' }] },
    { file: 'bagas-ready.md', agent: 'Bagas', title: 'Ready', crlf: true, tasks: [{ id: 'task_ready', status: 'ready', created: '2026-11-09T12:00:00' }] },
    { file: 'dewi-lestari-work.md', agent: 'Dewi Lestari', title: 'Work', run: 'run_2', tasks: [{ id: 'task_work', status: 'dispatched', deps: '["task_pend"]' }] },
    { file: 'bagas-gated.md', agent: 'Bagas', title: 'Gated', tasks: [{ id: 'task_gated', status: 'blocked' }] },
    { file: 'bagas-gated2.md', agent: 'Bagas', title: 'Gated two', tasks: [{ id: 'task_gated2', status: 'blocked' }] },
    { file: 'bagas-live.md', agent: 'Bagas', title: 'Live', tasks: [{ id: 'task_live', status: 'blocked' }] },
    { file: 'bagas-ended.md', agent: 'Bagas', title: 'Ended', tasks: [{ id: 'task_ended', status: 'blocked' }] },
    { file: 'bagas-unread.md', agent: 'Bagas', title: 'Unread', run: 'run_3', tasks: [{ id: 'task_unread', status: 'blocked' }] },
    { file: 'bagas-broke.md', agent: 'Bagas', title: 'Broke', tasks: [{ id: 'task_broke', status: 'failed', result: 'worker crashed' }] },
    { file: 'bagas-dropped.md', agent: 'Bagas', title: 'Dropped', tasks: [{ id: 'task_dropped', status: 'failed', result: 'Cancelled by the user' }] },
    { file: 'bagas-gaveup.md', agent: 'Bagas', title: 'Gave up', review: ['Closed — 2026-11-09 (user). Not needed.'], tasks: [{ id: 'task_gaveup', status: 'failed', result: '{"outcome":"failed","subject":"Could not","body":"No."}' }] },
    { file: 'bagas-shipped.md', agent: 'Bagas', title: 'Shipped', review: ['Approved — 2026-11-09 (user). Good.'], tasks: [completed('task_shipped', 'Shipped', { result: done('Shipped', { reportPath: '  C:/reports/shipped.md ', filesModified: ['a.ts', '', null, 'b.ts'] }) })] },
    { file: 'bagas-merged.md', agent: 'Bagas', title: 'Merged', lines: ['**Priority:** P1', '**Branch:** orchestra/bagas-merged'], review: ['Approved — 2026-11-09 (user).', 'Merged — 2026-11-09 10:00 UTC (user via Orchestra Board).'], tasks: [completed('task_merged')] },
    { file: 'bagas-closed.md', agent: 'Bagas', title: 'Closed', review: ['Closed — 2026-11-09 (user).'], tasks: [completed('task_closed')] },
    { file: 'tris-review-shipped.md', agent: 'Tris', title: 'Review — Shipped', lines: ['**Priority:** P2', '**Reviews:** tasks/bagas-shipped.md (round 1)'], tasks: [completed('task_rev_shipped', 'Reviewed')] },
    { file: 'tris-consult-shipped.md', agent: 'Tris', title: 'Consult — Shipped', lines: ['**Consults:** tasks/bagas-shipped.md (1)'], tasks: [completed('task_con_shipped', 'Answered')] },
    { file: 'lead-triage-shipped.md', agent: 'Lena', title: 'Triage — Shipped', lines: ['**Triages:** tasks/bagas-shipped.md (round 1)'], tasks: [completed('task_tri_shipped', 'Triaged')] },
    { file: 'bagas-redo.md', agent: 'Bagas', title: 'Redo', review: ['Changes requested — 2026-11-09 (user). Fix it.'], tasks: [completed('task_redo')] },
    { file: 'bagas-redo2.md', agent: 'Bagas', title: 'Redo two', review: ['Changes requested — 2026-11-09 (user). Fix it.', 'Rework — 2026-11-09 (user via Orchestra Board). Restarted.'], tasks: [completed('task_redo2')] },
    { file: 'bagas-interim.md', agent: 'Bagas', title: 'Interim', review: ['Interim — 2026-11-09 (user). Notes:', '  1. Approved — part of the note.', '', '  2. Merged — so is this.  '], tasks: [completed('task_interim')] },
    { file: 'bagas-plain.md', agent: 'Bagas', title: 'Plain', tasks: [completed('task_plain', 'Plain', { result: done('Plain', { body: 'x'.repeat(20_050) }) })] },
    { file: 'bagas-await.md', agent: 'Bagas', title: 'Await', tasks: [completed('task_await')] },
    { file: 'tris-review-await.md', agent: 'Tris', title: 'Review — Await', lines: ['**Reviews:** tasks/bagas-await.md'] },
    { file: 'bagas-inrev.md', agent: 'Bagas', title: 'In rev', tasks: [completed('task_inrev')] },
    { file: 'tris-review-inrev.md', agent: 'Tris', title: 'Review — In rev', lines: ['**Reviews:** tasks/bagas-inrev.md (round 1)'], tasks: [{ id: 'task_rev_inrev', status: 'dispatched' }] },
    { file: 'tris-review-inrev-x.md', agent: 'Tris', title: 'Review — In rev', lines: ['**Reviews:** tasks/bagas-inrev.md (round 1)', '**Note:** a second review'] },
    { file: 'bagas-tri.md', agent: 'Bagas', title: 'Tri', tasks: [completed('task_tri')] },
    { file: 'tris-review-tri.md', agent: 'Tris', title: 'Review — Tri', lines: ['**Reviews:** tasks/bagas-tri.md (round 1)'], tasks: [completed('task_rev_tri')] },
    { file: 'lead-triage-tri.md', agent: 'Lena', title: 'Triage — Tri', lines: ['**Triages:** tasks/bagas-tri.md (round 1)'], tasks: [{ id: 'task_tri_tri', status: 'dispatched' }] },
    // Three rounds, two started in the same second: board.ps1's Sort-Object puts them in an order a stable sort would not.
    { file: 'bagas-rounds.md', agent: 'Bagas', title: 'Rounds', tasks: [completed('task_r_x', 'X', { created: '2026-11-09 11:00:00' }), completed('task_r_y', 'Y', { created: '2026-11-09 11:00:00' }), completed('task_r_z', 'Z', { created: '2026-11-09 09:00:00' })] },
    { file: 'tris-review-rounds.md', agent: 'Tris', title: 'Review — Rounds', lines: ['**Reviews:** tasks/bagas-rounds.md (round 1)'], tasks: [completed('task_rev_r1')] },
    { file: 'tris-review-rounds-r3.md', agent: 'Tris', title: 'Review — Rounds', lines: ['**Reviews:** tasks/bagas-rounds.md (round 3)'], tasks: [completed('task_rev_r3')] },
    { file: 'bagas-oldname.md', agent: 'Bagas', title: 'Old name', tasks: [completed('task_oldname')] },
    { file: 'tris-review-oldname.md', agent: 'Tris', title: 'Review — Old name', lines: ['**Reviews:** tasks/bgs-oldname.md (round 1)'], tasks: [completed('task_rev_oldname')] },
    { file: 'bagas-odd.md', agent: 'Bagas', title: 'Odd', tasks: [{ id: 'task_odd', status: 'paused' }] },
    // Started as P2, edited to P1 since: linked by its heading.
    { file: 'bagas-edited.md', agent: 'Bagas', title: 'Edited', lines: ['**Priority:** P1'], startedAs: specText({ agent: 'Bagas', title: 'Edited' }), tasks: [{ id: 'task_edited', status: 'dispatched' }] },
    { file: 'bagas-follow.md', agent: 'Bagas', title: 'Follow', lines: ['**Priority:** P3', '**Follow-up of:** Shipped', '**From:** Lena (lead), through inbox/'] },
    { file: 'bagas-long.md', agent: 'Bagas', title: 'Long', lines: [longBrief] },
    { file: 'unassigned-thing.md', agent: 'Nobody', title: 'Thing' },
    { file: 'dewi-solo.md', agent: 'Dewi', title: 'Solo' }
  ]
  const byRun = seed(team, cards, [
    { id: 'task_inline', run: 'run_1', status: 'completed', spec: '# Task: Inline thing\r\n\r\n---\r\nBelow the divider.', title: 'bagas: Inline thing', completed: '2026-11-09 09:00:00', result: done('Inline') },
    { id: 'task_inline2', run: 'run_2', status: 'dispatched', spec: 'Do a quick fix.', title: 'Nobody: quick fix' },
    { id: 'task_resolver', run: 'run_1', status: 'dispatched', spec: '# Task: Resolve\n\n**Resolves:** tasks/bagas-merged.md\n', title: 'Bagas: Resolve' }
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

nodeTest('board.ps1 and the Node reader build the same board: every column and state, links, paging and blocked cases', { skip: NO_PWSH }, () =>
  withFolder(async ({ team, bin }) => {
    const answers = mainFixture(team)
    const snapshot = await assertParity(team, bin, answers)
    const states = new Set(snapshot.items.map((item) => item.state as string))
    assert.deepEqual(ALL_STATES.filter((state) => !states.has(state)), [], 'the fixture reaches every state')
    assert.deepEqual([...new Set(snapshot.items.map((item) => item.column))].sort(), ['Backlog', 'Done', 'In Progress', 'Under Review'])
    const card = (key: string) => snapshot.items.find((item) => item.key === key) as BoardItem
    // A few of the cases the fixture is there for, read from board.ps1's own answer.
    assert.deepEqual(card('spec:bagas-rounds').rounds?.map((round) => round.taskId), ['task_r_z', 'task_r_y', 'task_r_x'])
    assert.deepEqual([card('spec:bagas-rounds').label, card('spec:bagas-inrev').label, card('spec:bagas-await').label, card('spec:bagas-tri').label], ['Reviewed by Tris', 'In review: Tris', 'Review not started: Tris', 'Triaging: Lena'])
    assert.deepEqual(card('spec:bagas-later').waitingFor, ['Idle', 'tasks/missing.md (no such task)'])
    assert.deepEqual([card('spec:bagas-renamed-dep').state, card('spec:bagas-oldname').state], ['waiting', 'reviewed'])
    assert.deepEqual([card('spec:bagas-gated2').state, card('spec:bagas-unread').state, card('spec:bagas-ended').state], ['blocked', 'blocked', 'failed'])
    assert.equal(card('task:task_inline').persona, 'bagas')
    assert.ok(!snapshot.items.some((item) => item.key === 'task:task_resolver' || item.key === 'task:task_legacy'))
  })
)

nodeTest('board.ps1 and the Node reader agree without a readable team.json, and with no runs at all', { skip: NO_PWSH }, () =>
  withFolder(async ({ team, bin }) => {
    writeFileSync(join(team, 'agents', 'bagas.md'), '# Bagas\n')
    writeFileSync(join(team, 'agents', 'Tris.md'), '# Tris\n')
    const cards: CardSeed[] = [
      { file: 'bagas-one.md', agent: 'Bagas', title: 'One', tasks: [completed('task_one')] },
      { file: 'tris-review-one.md', agent: 'Tris', title: 'Review — One', lines: ['**Reviews:** tasks/bagas-one.md (round 1)'], tasks: [{ id: 'task_rev_one', status: 'dispatched' }] },
      { file: 'tris-two.md', agent: 'Tris', title: 'Two', lines: ['**Depends on:** one'] }
    ]
    const byRun = seed(team, cards)
    const answers: Answers = { replies: { 'run-list': { runs: [{ id: 'run_1', objective: 'Board' }] }, 'task-list run_1': { tasks: byRun.run_1 } } }
    writeFileSync(join(team, 'team.json'), '{ not json')
    const broken = await assertParity(team, bin, answers)
    assert.equal(broken.items.find((item) => item.key === 'spec:bagas-one')?.label, 'In review: tris', 'no names without team.json: the ID')
    rmSync(join(team, 'team.json'))
    await assertParity(team, bin, answers)
    await assertParity(team, bin, { replies: { 'run-list': { runs: [] } } })
  })
)

nodeTest('board.ps1 and the Node reader agree when gate-list or worker-list fails: a blocked card keeps the gate label', { skip: NO_PWSH }, () =>
  withFolder(async ({ team, bin }) => {
    for (const failing of ['gate-list', 'worker-list']) {
      const answers = mainFixture(team)
      await assertParity(team, bin, { ...answers, failing: [failing] })
    }
  })
)

nodeTest('board.ps1 and the Node reader agree on a team folder given with a lower-case drive letter', { skip: NO_PWSH || (process.platform !== 'win32' && 'drive letters are a Windows matter: skipped') }, () =>
  withFolder(async ({ team, bin }) => {
    const lower = `${team[0].toLowerCase()}${team.slice(1)}`
    assert.match(lower, /^[a-z]:\\/, 'the folder has a drive letter')
    const snapshot = await assertParity(lower, bin, { replies: { 'run-list': { runs: [] } } })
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
  try {
    mkdirSync(join(root, 'tasks'))
    const snapshot = await readBoard(root, orca)
    assert.equal(most, runs.length, 'every task-list was open at once')
    assert.deepEqual(snapshot.items.map((item) => item.taskId), runs.map((runId) => `task_${runId}`))
    assert.deepEqual(seen.filter((call) => call.includes('task-list')).length, runs.length)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("the Node reader of a folder with no team yet is an empty board and asks Orca nothing", async () => {
  const root = mkdtempSync(join(tmpdir(), 'orchestra-read-'))
  try {
    const snapshot = await readBoard(root, async () => assert.fail('no orca call'))
    assert.deepEqual([snapshot.items, snapshot.columns], [[], ['Backlog', 'In Progress', 'Under Review', 'Done']])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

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

test('orcaOnPath finds the orca board.ps1 runs: the first PATH folder that has one, in PATHEXT order on Windows', () => {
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
  return run({ exec: join(root, 'Orca.exe'), cli }).finally(() => rmSync(root, { recursive: true, force: true }))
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

test('cliOrca with no orca CLI fails the read, and in node mode that read falls back to board.ps1', () =>
  withApp(false, async ({ exec }) => {
    const none = cliOrca({ ...childEnv(process.env), PATH: '', Path: '' }, orcaCandidates(exec))
    await assert.rejects(() => none(['orchestration', 'run-list']), /The orca CLI was not found\.$/)
    const root = mkdtempSync(join(tmpdir(), 'orchestra-read-'))
    try {
      mkdirSync(join(root, 'tasks'))
      const lines: string[] = []
      const reader = new BoardReader({
        log: (line) => lines.push(line),
        node: (folder) => readBoard(folder, none),
        powershell: async () => snapshotOf([{ key: 'spec:a', label: 'from PowerShell' }])
      })
      assert.equal((await reader.read(root, 'node')).items[0].label, 'from PowerShell')
      assert.equal(lines[0], 'Board read fell back to PowerShell: The orca CLI was not found.')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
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

test('diffSnapshots names each card that differs with its first field, and ignores generatedAt', () => {
  const script = snapshotOf([{ key: 'spec:a', state: 'working', label: 'Working' }, { key: 'spec:b', state: 'failed' }, { key: 'spec:c' }])
  assert.equal(diffSnapshots(script, { ...structuredClone(script), generatedAt: 'later' }), null)
  const node = snapshotOf([{ key: 'spec:a', state: 'blocked', label: 'Blocked' }, { key: 'spec:b', state: 'failed' }, { key: 'spec:d' }])
  const difference = diffSnapshots(script, node)
  assert.deepEqual(difference?.cards, [{ key: 'spec:a', field: 'state' }, { key: 'spec:c', field: 'only in board.ps1' }, { key: 'spec:d', field: 'only in Node' }])
  assert.equal(difference?.first, 'spec:a state: board.ps1 "working", Node "blocked"')
  const reordered = snapshotOf([{ key: 'spec:b', state: 'failed' }, { key: 'spec:a', state: 'working', label: 'Working' }, { key: 'spec:c' }])
  assert.deepEqual(diffSnapshots(script, reordered)?.cards, [{ key: '(board)', field: 'order' }])
})

test('diffSnapshots with a second Node read counts only what board.ps1 has against both Node reads', () => {
  const node = snapshotOf([{ key: 'spec:a', state: 'working' }, { key: 'spec:b', state: 'failed' }, { key: 'spec:gone' }])
  // spec:a moved and spec:new was added while board.ps1 read, spec:gone was removed: the second Node read shows it too.
  const script = snapshotOf([{ key: 'spec:a', state: 'blocked' }, { key: 'spec:b', state: 'merged' }, { key: 'spec:new' }])
  const again = snapshotOf([{ key: 'spec:a', state: 'blocked' }, { key: 'spec:b', state: 'failed' }, { key: 'spec:new' }])
  const difference = diffSnapshots(script, node, again)
  assert.deepEqual(difference?.cards, [{ key: 'spec:b', field: 'state' }])
  assert.equal(difference?.first, 'spec:b state: board.ps1 "merged", Node "failed"')
  assert.deepEqual(diffSnapshots({ ...script, teamFolder: 'C:\\other' }, node, { ...again, teamFolder: 'C:\\other' })?.cards, [{ key: 'spec:b', field: 'state' }], 'a board field that changed is no difference either')
  assert.deepEqual(diffSnapshots({ ...script, teamFolder: 'C:\\other' }, node, again)?.cards[0], { key: '(board)', field: 'teamFolder' })
  assert.equal(diffSnapshots(script, node, script), null)
  // One card added just before board.ps1's read and one just after: no card moved.
  const before = snapshotOf([{ key: 'spec:a' }, { key: 'spec:b' }])
  const during = snapshotOf([{ key: 'spec:a' }, { key: 'spec:x' }, { key: 'spec:b' }])
  const after = snapshotOf([{ key: 'spec:a' }, { key: 'spec:x' }, { key: 'spec:b' }, { key: 'spec:y' }])
  assert.equal(diffSnapshots(during, before, after), null)
  assert.deepEqual(diffSnapshots(snapshotOf([{ key: 'spec:b' }, { key: 'spec:x' }, { key: 'spec:a' }]), before, after)?.cards, [{ key: '(board)', field: 'order' }])
})

/** A BoardReader with stand-in readers on a clock that moves 250 ms per read; `lines` is the plugin log. */
function readerWith(answers: { node?: () => Promise<ScriptSnapshot>; powershell?: () => Promise<ScriptSnapshot> }) {
  const lines: string[] = []
  const fallbacks: number[] = []
  const used: string[] = []
  const clock = { now: 0 }
  const plain = async () => snapshotOf([{ key: 'spec:a', state: 'working' }])
  const timed = (name: string, answer: () => Promise<ScriptSnapshot>) => async () => {
    used.push(name)
    clock.now += 250
    return answer()
  }
  const reader = new BoardReader({
    log: (line) => lines.push(line),
    node: timed('node', answers.node ?? plain),
    powershell: timed('powershell', answers.powershell ?? plain),
    onFallback: (state) => fallbacks.push(state.count),
    clock: () => clock.now
  })
  return { reader, lines, fallbacks, used, clock }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

test('readerMode reads the Board reader setting, Node when it is unset or unknown', () => {
  assert.deepEqual(['node', 'powershell', 'node-compare', undefined, 'bash'].map(readerMode), ['node', 'powershell', 'node-compare', 'node', 'node'])
})

test("with Node, the board is the Node reader's; a Node error falls back to board.ps1 for that read, says so in the log and counts it", async () => {
  let fail: string | null = null
  const { reader, lines, fallbacks, used } = readerWith({
    node: async () => {
      if (fail) throw new Error(fail)
      return snapshotOf([{ key: 'spec:a', state: 'working', label: 'from Node' }])
    },
    powershell: async () => snapshotOf([{ key: 'spec:a', state: 'working', label: 'from PowerShell' }])
  })
  assert.equal((await reader.read('C:\\team', 'node')).items[0].label, 'from Node')
  assert.deepEqual(used, ['node'], 'board.ps1 does not run')
  assert.deepEqual(lines, ['Board read 1: the Node reader took 250 ms.'])
  fail = 'orca orchestration run-list failed: no host'
  assert.equal((await reader.read('C:\\team', 'node')).items[0].label, 'from PowerShell')
  assert.deepEqual(lines.slice(1), ['Board read fell back to PowerShell: orca orchestration run-list failed: no host'])
  assert.deepEqual(reader.fallbacks, { count: 1, lastReason: 'orca orchestration run-list failed: no host', lastAt: 500 })
  fail = 'tasks/ could not be read'
  await reader.read('C:\\team', 'node')
  assert.deepEqual(fallbacks, [1, 2])
  assert.equal(reader.fallbacks.lastReason, 'tasks/ could not be read')
})

test('a lasting Node failure is logged once per ten minutes, while every read still falls back and counts', async () => {
  const { reader, lines, fallbacks, clock } = readerWith({
    node: async () => {
      throw new Error('orca orchestration run-list failed: no host')
    },
    powershell: async () => snapshotOf([{ key: 'spec:a', state: 'working', label: 'from PowerShell' }])
  })
  const fellBack = (line: string) => line.startsWith('Board read fell back')
  for (let index = 0; index < 6; index += 1) assert.equal((await reader.read('C:\\team', 'node')).items[0].label, 'from PowerShell')
  assert.deepEqual(lines.filter(fellBack), ['Board read fell back to PowerShell: orca orchestration run-list failed: no host'])
  assert.deepEqual(fallbacks, [1, 2, 3, 4, 5, 6])
  assert.deepEqual([reader.fallbacks.count, reader.fallbacks.lastReason], [6, 'orca orchestration run-list failed: no host'])
  clock.now += 10 * 60_000
  assert.equal((await reader.read('C:\\team', 'node-compare')).items[0].label, 'from PowerShell')
  assert.deepEqual(lines.filter(fellBack).slice(1), ['Board read fell back to PowerShell: orca orchestration run-list failed: no host (Again on 5 more reads since it was last logged.)'])
  assert.equal(reader.fallbacks.count, 7)
})

test('a fallback with a new reason is logged at once', async () => {
  let reason = 'first reason'
  const { reader, lines } = readerWith({
    node: async () => {
      throw new Error(reason)
    }
  })
  await reader.read('C:\\team', 'node')
  await reader.read('C:\\team', 'node')
  reason = 'second reason'
  await reader.read('C:\\team', 'node')
  assert.deepEqual(lines.filter((line) => line.startsWith('Board read fell back')), ['Board read fell back to PowerShell: first reason', 'Board read fell back to PowerShell: second reason'])
  assert.equal(reader.fallbacks.count, 3)
})

test('when the Node reader and board.ps1 both fail, the read fails with both reasons', async () => {
  const { reader } = readerWith({
    node: async () => {
      throw new Error('node broke')
    },
    powershell: async () => {
      throw new Error('PowerShell 7 (pwsh) was not found')
    }
  })
  await assert.rejects(() => reader.read('C:\\team', 'node'), /The Node reader failed \(node broke\), and so did PowerShell: PowerShell 7 \(pwsh\) was not found/)
  assert.equal(reader.fallbacks.count, 1)
})

test('with PowerShell, only board.ps1 reads; the log notes the time of every tenth read', async () => {
  const { reader, lines, used } = readerWith({})
  for (let index = 0; index < 11; index += 1) await reader.read('C:\\team', 'powershell')
  assert.deepEqual([...new Set(used)], ['powershell'])
  assert.deepEqual(lines, ['Board read 1 (PowerShell): board.ps1 took 250 ms.', 'Board read 11 (PowerShell): board.ps1 took 250 ms.'])
})

test("Node, compare with PowerShell: the board is Node's at once, board.ps1 runs after it and the log names the cards that differ", async () => {
  let releasePowerShell: () => void = () => undefined
  const { reader, lines, used } = readerWith({
    powershell: async () => {
      await new Promise<void>((resolve) => {
        releasePowerShell = resolve
      })
      return snapshotOf([{ key: 'spec:a', state: 'blocked' }])
    }
  })
  const shown = await reader.read('C:\\team', 'node-compare')
  assert.equal(shown.items[0].state, 'working', 'shown before board.ps1 answers')
  await settle()
  assert.deepEqual(used, ['node', 'powershell'])
  releasePowerShell()
  await settle()
  assert.deepEqual(lines, [
    'Board read 1: the Node reader took 250 ms, board.ps1 250 ms.',
    'The Node board reader differs from board.ps1 on 1 card: spec:a (state). First: spec:a state: board.ps1 "blocked", Node "working".'
  ])
})

test('the comparison logs a lasting difference once per ten minutes, an error the same way, and never fails', async () => {
  const node = snapshotOf([{ key: 'spec:a', state: 'working' }])
  const differing = snapshotOf([{ key: 'spec:a', state: 'blocked' }])
  let answer: () => Promise<ScriptSnapshot> = async () => node
  const { reader, lines, clock } = readerWith({ powershell: () => answer() })
  const compare = async (next: () => Promise<ScriptSnapshot>, timedRead: number | null = null) => {
    answer = next
    await reader.compare('C:\\team', node, 120, timedRead)
  }

  await compare(async () => node, 1)
  assert.deepEqual(lines, ['Board read 1: the Node reader took 120 ms, board.ps1 250 ms.'])
  lines.length = 0
  for (let index = 0; index < 5; index += 1) await compare(async () => differing)
  assert.equal(lines.length, 1, 'the same difference is logged once')
  assert.match(lines[0], /^The Node board reader differs from board\.ps1 on 1 card: spec:a \(state\)\. First: spec:a state: board\.ps1 "blocked", Node "working"\.$/)
  clock.now += 10 * 60_000
  await compare(async () => differing)
  assert.equal(lines.length, 2, 'logged again after ten minutes')
  assert.match(lines[1], /\(Again on 4 more reads since it was last logged\.\)$/)

  const failing = async (): Promise<ScriptSnapshot> => {
    throw new Error('PowerShell 7 (pwsh) was not found')
  }
  await compare(failing)
  await compare(failing)
  assert.deepEqual(lines.slice(2), ["board.ps1 failed in the comparison (the board shows the Node reader's result): PowerShell 7 (pwsh) was not found"])
  lines.length = 0
  await compare(failing, 11)
  assert.deepEqual(lines, ['Board read 11: the Node reader took 120 ms, board.ps1 250 ms and failed.'])
})

test('the comparison does not count a card that changed between the first Node read and board.ps1', async () => {
  let nodeReads = 0
  const { reader, lines, used } = readerWith({
    // The card moves after the first Node read: board.ps1 and the second Node read both see it blocked.
    node: async () => snapshotOf([{ key: 'spec:a', state: (nodeReads += 1) === 1 ? 'working' : 'blocked' }]),
    powershell: async () => snapshotOf([{ key: 'spec:a', state: 'blocked' }])
  })
  const shown = await reader.read('C:\\team', 'node-compare')
  for (let index = 0; index < 5; index += 1) await settle()
  assert.equal(shown.items[0].state, 'working')
  assert.deepEqual(used, ['node', 'powershell', 'node'])
  assert.deepEqual(lines, ['Board read 1: the Node reader took 250 ms, board.ps1 250 ms.'])
})

test('the comparison logs a card where board.ps1 differs from both Node reads, with the value the board showed', async () => {
  const { reader, lines } = readerWith({ powershell: async () => snapshotOf([{ key: 'spec:a', state: 'blocked' }]) })
  await reader.compare('C:\\team', snapshotOf([{ key: 'spec:a', state: 'working' }]), 100, null)
  assert.deepEqual(lines, ['The Node board reader differs from board.ps1 on 1 card: spec:a (state). First: spec:a state: board.ps1 "blocked", Node "working".'])
})

test("a failed second Node read is logged as the comparison's failure, rate-limited, with no difference and no fallback", async () => {
  let nodeReads = 0
  const { reader, lines, fallbacks, used } = readerWith({
    node: async () => {
      nodeReads += 1
      if (nodeReads > 1) throw new Error('orca orchestration task-list failed: no host')
      return snapshotOf([{ key: 'spec:a', state: 'working' }])
    },
    powershell: async () => snapshotOf([{ key: 'spec:a', state: 'blocked' }])
  })
  const shown = await reader.read('C:\\team', 'node-compare')
  for (let index = 0; index < 5; index += 1) await settle()
  assert.equal(shown.items[0].state, 'working', 'the board shows the first Node read')
  assert.deepEqual(used, ['node', 'powershell', 'node'])
  await reader.compare('C:\\team', shown, 100, null)
  assert.deepEqual(lines, [
    'Board read 1: the Node reader took 250 ms, board.ps1 250 ms.',
    "The second Node read failed in the comparison (the board shows the first Node read's result): orca orchestration task-list failed: no host"
  ])
  assert.deepEqual([fallbacks, reader.fallbacks.count], [[], 0])
})

test('the comparison skips board.ps1 while the last one still runs, and never touches the snapshot the board shows', async () => {
  let release: () => void = () => undefined
  let runs = 0
  const node = snapshotOf([{ key: 'spec:a', state: 'working' }])
  const frozen = structuredClone(node)
  const { reader, lines } = readerWith({
    powershell: async () => {
      runs += 1
      await new Promise<void>((resolve) => {
        release = resolve
      })
      return snapshotOf([{ key: 'spec:a', state: 'working' }])
    }
  })
  const first = reader.compare('C:\\team', node, 100, null)
  await settle()
  await reader.compare('C:\\team', node, 100, 21)
  assert.equal(runs, 1)
  assert.deepEqual(lines, ['Board read 21: the Node reader took 100 ms (board.ps1 was still busy with the last comparison).'])
  release()
  await first
  assert.deepEqual(node, frozen)
  assert.equal(lines.length, 1)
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
