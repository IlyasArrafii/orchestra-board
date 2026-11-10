// board.ps1 for real, against a stand-in `orca` that serves one Run: the card's rounds, the `## Review` lines with an
// indented note, and the review and dependency links of specs started before their agent was renamed.
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, test } from 'orca/testing'
import { runBoard } from './board-source'
import { recordOutsideMerge } from './task-actions'
import { reviewTasksOf } from './card-detail'
import type { Agent, BoardItem } from './protocol'
import { countsAsFailed, ownerOf, planMove } from './shared/model'
import { readConfig, saveAgent } from './team-store'

const SCRIPT = fileURLToPath(new URL('../scripts/board.ps1', import.meta.url))

function standInOrca(bin: string, runs: unknown, tasks: unknown): void {
  writeFileSync(join(bin, 'runs.json'), JSON.stringify({ ok: true, result: { runs } }))
  writeFileSync(join(bin, 'tasks.json'), JSON.stringify({ ok: true, result: { tasks } }))
  if (process.platform === 'win32') {
    writeFileSync(join(bin, 'orca.cmd'), '@echo off\r\nif "%2"=="run-list" (type "%~dp0runs.json") else (type "%~dp0tasks.json")\r\n')
  } else {
    writeFileSync(join(bin, 'orca'), '#!/bin/sh\nif [ "$2" = "run-list" ]; then cat "$(dirname "$0")/runs.json"; else cat "$(dirname "$0")/tasks.json"; fi\n')
    chmodSync(join(bin, 'orca'), 0o755)
  }
}

test('board.ps1 sends every round with its report, and an indented review line is never a verdict', async () => {
  const root = mkdtempSync(join(tmpdir(), 'orchestra-script-'))
  const team = join(root, '.orca-team')
  const bin = join(root, 'bin')
  const savedPath = process.env.PATH
  try {
    for (const dir of [join(team, 'tasks'), join(team, 'agents'), bin]) mkdirSync(dir, { recursive: true })
    writeFileSync(join(team, 'team.json'), JSON.stringify({ version: 1, roles: [], teams: [], agents: [{ id: 'bagas', name: 'Bagas', role: 'Engineer', agent: 'claude', active: true }] }))
    const spec = '# Bagas\nYou build.\n\n---\n\n# Task: Wrap\n\n**Priority:** P2\n\n## Goal\nGo'
    const review = [
      '## Review',
      'Changes requested — 2026-11-09 (user via Budi). Fix it.',
      'Rework — 2026-11-09 (user via Orchestra Board). Bagas restarted with the changes above.',
      'Interim — 2026-11-09 11:00 UTC (user via Orchestra Board). Notes:',
      '  1. Approved — looks like a verdict, but it continues the note.',
      '  2. Merged — so does this one.',
      ''
    ].join('\n')
    writeFileSync(join(team, 'tasks', 'bagas-wrap.md'), `${spec}\n\n${review}`)
    const result = (subject: string, files: string[]) => JSON.stringify({ outcome: 'succeeded', subject, body: `${subject}, in full.`, filesModified: files })
    standInOrca(bin, [{ id: 'run_1', objective: 'Orchestra Board' }], [
      { id: 'task_2', status: 'completed', spec, task_title: 'Bagas: Wrap', created_at: '2026-11-09 10:00:00', completed_at: '2026-11-09 10:40:00', result: result('Round two', ['b.ts']) },
      { id: 'task_1', status: 'completed', spec, task_title: 'Bagas: Wrap', created_at: '2026-11-09 08:00:00', completed_at: '2026-11-09 09:00:00', result: result('Round one', ['a.ts', 'b.ts']) }
    ])
    process.env.PATH = `${bin}${delimiter}${savedPath ?? ''}`

    const snapshot = await runBoard(team, SCRIPT)
    const card = snapshot.items.find((entry) => entry.key === 'spec:bagas-wrap')
    assert.ok(card)
    assert.equal(card.review?.verdict, 'Interim', 'the indented "Approved" and "Merged" lines are not verdicts')
    assert.equal(card.state, 'interim')
    assert.deepEqual(card.review?.lines.slice(3), ['  1. Approved — looks like a verdict, but it continues the note.', '  2. Merged — so does this one.'])
    assert.equal(card.taskId, 'task_2')
    assert.deepEqual(card.olderTaskIds, ['task_1'])
    assert.deepEqual(
      card.rounds?.map((round) => [round.round, round.taskId, round.createdAt, round.completedAt, round.report?.subject, round.report?.filesModified]),
      [
        [1, 'task_1', '2026-11-09T08:00:00Z', '2026-11-09T09:00:00Z', 'Round one', ['a.ts', 'b.ts']],
        [2, 'task_2', '2026-11-09T10:00:00Z', '2026-11-09T10:40:00Z', 'Round two', ['b.ts']]
      ]
    )
    assert.equal(card.rounds?.[0].report?.body, 'Round one, in full.')
    assert.equal(card.rounds?.[0].title, 'Bagas: Wrap')
  } finally {
    process.env.PATH = savedPath
    rmSync(root, { recursive: true, force: true })
  }
})

test('after a rename, the specs in Orca keep their text, each review round keeps its task, and a dependency follows the card', async () => {
  const root = mkdtempSync(join(tmpdir(), 'orchestra-script-'))
  const team = join(root, '.orca-team')
  const bin = join(root, 'bin')
  const tasks = join(team, 'tasks')
  const savedPath = process.env.PATH
  try {
    for (const dir of [tasks, join(team, 'agents'), join(team, 'state'), bin]) mkdirSync(dir, { recursive: true })
    const member = (id: string, name: string): Agent => ({ id, name, role: 'Engineer', team: null, agent: 'claude', model: null, effort: null, active: true, color: '#123456', note: '' })
    await saveAgent(team, member('bagas', 'Bagas'), '# Bagas\n\nYou build.', true)
    await saveAgent(team, member('tris', 'Tris'), '# Tris\n\nYou review.', true)

    // Bagas reported three rounds; Tris reviewed each. The reviews share one heading, so only the start of each
    // file tells them apart in Orca.
    const work = '# Bagas\n\nYou build.\n\n---\n\n# Task: Wrap\n\n**Priority:** P2\n**Assignee:** bagas\n**Reviewer:** tris\n\n## Goal\nGo'
    const reviewName = (round: number) => `tris-review-wrap${round > 1 ? `-r${round}` : ''}`
    const reviewSpec = (round: number) => `# Tris\n\nYou review.\n\n---\n\n# Task: Review — Wrap\n\n**Priority:** P2\n**Reviews:** tasks/bagas-wrap.md (round ${round})\n\n## Goal\nReview.`
    const next = '# Tris\n\nYou review.\n\n---\n\n# Task: Next\n\n**Priority:** P2\n**Depends on:** tasks/bagas-wrap.md\n'
    const reviewLines = '\n\n## Review\nChanges requested — 2026-11-09 (user). Fix it.\nRework — 2026-11-09 (user via Orchestra Board). Bagas restarted.\n'
    writeFileSync(join(tasks, 'bagas-wrap.md'), `${work}${reviewLines}`)
    for (const round of [1, 2, 3]) writeFileSync(join(tasks, `${reviewName(round)}.md`), `${reviewSpec(round)}\n`)
    writeFileSync(join(tasks, 'tris-next.md'), next)
    const record = (taskId: string, key: string, agent: string) => ({ runId: 'run_1', taskId, dispatchId: 'd', key: `spec:${key}`, agent, kind: 'work', startedAt: 'x' })
    const runs = [1, 2, 3].flatMap((round) => [record(`task_${round}`, 'bagas-wrap', 'bagas'), record(`task_r${round}`, reviewName(round), 'tris')])
    writeFileSync(join(team, 'state', 'orchestra-runs.json'), JSON.stringify({ runs }))
    const done = (subject: string) => JSON.stringify({ outcome: 'succeeded', subject, body: subject, filesModified: [] })
    const at = (hour: number) => `2026-11-09 ${String(hour).padStart(2, '0')}:00:00`
    standInOrca(bin, [{ id: 'run_1', objective: 'Orchestra Board' }], [1, 2, 3].flatMap((round) => [
      { id: `task_${round}`, status: 'completed', spec: work, task_title: 'Bagas: Wrap', created_at: at(round * 3), completed_at: at(round * 3 + 1), result: done(`Wrap ${round}`) },
      { id: `task_r${round}`, status: 'completed', spec: reviewSpec(round), task_title: 'Tris: Review — Wrap', created_at: at(round * 3 + 1), completed_at: at(round * 3 + 2), result: done(`Review ${round}`) }
    ]))
    process.env.PATH = `${bin}${delimiter}${savedPath ?? ''}`

    const briefs = (names: string[]) => names.map((name) => readFileSync(join(tasks, `${name}.md`), 'utf8').split('\n## Review')[0])
    const startedBefore = briefs(['bagas-wrap', reviewName(1), reviewName(2), reviewName(3)])
    const bagas = (await readConfig(team)).agents.find((entry) => entry.id === 'bagas') as Agent
    const state = await saveAgent(team, { ...bagas, name: 'Bagus' }, '# Bagus\n\nYou build.', false, new Set(['tris-next']))
    assert.deepEqual(state.config.renamed, { bagas: 'bagus' })
    assert.deepEqual(briefs(['bagus-wrap', reviewName(1), reviewName(2), reviewName(3)]), startedBefore, 'the text above ## Review of every started spec is byte for byte the same')
    assert.equal(readFileSync(join(tasks, 'tris-next.md'), 'utf8'), next, 'a Depends on line is never rewritten')

    const waiting = await runBoard(team, SCRIPT)
    const card = waiting.items.find((entry) => entry.key === 'spec:bagus-wrap')
    assert.ok(card)
    assert.deepEqual([card.taskId, card.olderTaskIds], ['task_3', ['task_1', 'task_2']])
    assert.deepEqual([card.state, card.label, card.reviewer?.key, card.reviewer?.round], ['reviewed', 'Reviewed by Tris', `spec:${reviewName(3)}`, 3])
    for (const round of [1, 2, 3]) {
      const review = waiting.items.find((entry) => entry.key === `spec:${reviewName(round)}`)
      assert.ok(review)
      assert.deepEqual([review.taskId, review.olderTaskIds, review.reviewRound], [`task_r${round}`, [], round], `review round ${round} keeps its own task`)
      assert.equal(ownerOf(review, waiting.items, state.config.renamed)?.key, card.key)
    }
    assert.deepEqual(reviewTasksOf(card, waiting.items, state.config.renamed).map((entry) => entry.taskId), ['task_r1', 'task_r2', 'task_r3'])
    const dependant = waiting.items.find((entry) => entry.key === 'spec:tris-next')
    assert.deepEqual([dependant?.state, dependant?.waitingFor], ['waiting', ['Wrap']], 'it waits for the renamed card, not for a missing one')

    writeFileSync(join(tasks, 'bagus-wrap.md'), `${readFileSync(join(tasks, 'bagus-wrap.md'), 'utf8')}Approved — 2026-11-09 (user). Good.\n`)
    const released = await runBoard(team, SCRIPT)
    assert.equal(released.items.find((entry) => entry.key === 'spec:bagus-wrap')?.column, 'Done')
    const free = released.items.find((entry) => entry.key === 'spec:tris-next')
    assert.deepEqual([free?.state, free?.waitingFor], ['not-started', []], 'the renamed card being Done releases it')
  } finally {
    process.env.PATH = savedPath
    rmSync(root, { recursive: true, force: true })
  }
})

/**
 * A stand-in `orca` that answers run-list, task-list, gate-list and worker-list from `answers` (worker-list in two pages:
 * `--cursor next` reads the second), and exits 1 for every command named in `failing`.
 */
function pagedOrca(bin: string, answers: { runs: unknown; tasks: unknown; gates: unknown[]; workers: unknown[][] }, failing: string[] = []): void {
  const [first = [], second = []] = answers.workers
  const replies = {
    'run-list': { runs: answers.runs },
    'task-list': { tasks: answers.tasks },
    'gate-list': { gates: answers.gates, runId: 'run_1' },
    'worker-list': { workers: first, ...(second.length ? { nextCursor: 'next' } : {}) },
    'worker-list next': { workers: second }
  }
  writeFileSync(join(bin, 'answers.json'), JSON.stringify({ replies, failing }))
  writeFileSync(
    join(bin, 'orca.cjs'),
    [
      "const { readFileSync, appendFileSync } = require('node:fs')",
      "const { join } = require('node:path')",
      'const args = process.argv.slice(2)',
      "appendFileSync(join(__dirname, 'calls.txt'), args.join(' ') + '\\n')",
      "const { replies, failing } = JSON.parse(readFileSync(join(__dirname, 'answers.json'), 'utf8'))",
      "if (failing.includes(args[1])) { process.stderr.write('orca: the host did not answer'); process.exit(1) }",
      "const cursor = args.includes('--cursor') ? ' ' + args[args.indexOf('--cursor') + 1] : ''",
      'process.stdout.write(JSON.stringify({ ok: true, result: replies[args[1] + cursor] || {} }))'
    ].join('\n')
  )
  if (process.platform === 'win32') {
    writeFileSync(join(bin, 'orca.cmd'), '@echo off\r\nnode "%~dp0orca.cjs" %*\r\n')
  } else {
    writeFileSync(join(bin, 'orca'), '#!/bin/sh\nexec node "$(dirname "$0")/orca.cjs" "$@"\n')
    chmodSync(join(bin, 'orca'), 0o755)
  }
}

test('a blocked task reads "Blocked by decision gate" only with a pending gate; one whose worker ended is failed, a review stopped; one with a live worker is "Blocked"; a failed gate-list or worker-list keeps the gate label', async () => {
  const root = mkdtempSync(join(tmpdir(), 'orchestra-script-'))
  const team = join(root, '.orca-team')
  const bin = join(root, 'bin')
  const savedPath = process.env.PATH
  try {
    for (const dir of [join(team, 'tasks'), join(team, 'agents'), bin]) mkdirSync(dir, { recursive: true })
    const agents = [
      { id: 'bagas', name: 'Bagas', role: 'Engineer', agent: 'claude', active: true },
      { id: 'tris', name: 'Tris', role: 'Reviewer', agent: 'claude', active: true }
    ]
    writeFileSync(join(team, 'team.json'), JSON.stringify({ version: 1, roles: [], teams: [], agents }))
    const work = (title: string) => `# Bagas\nYou build.\n\n---\n\n# Task: ${title}\n\n**Priority:** P2\n\n## Goal\nGo`
    const reviewSpec = '# Tris\nYou review.\n\n---\n\n# Task: Review — Shipped\n\n**Priority:** P2\n**Reviews:** tasks/bagas-shipped.md (round 1)\n\n## Goal\nReview.'
    const specs: Record<string, string> = { 'bagas-gated': work('Gated'), 'bagas-ended': work('Ended'), 'bagas-live': work('Live'), 'bagas-shipped': work('Shipped'), 'tris-review-shipped': reviewSpec }
    for (const [name, text] of Object.entries(specs)) writeFileSync(join(team, 'tasks', `${name}.md`), `${text}\n`)
    const done = JSON.stringify({ outcome: 'succeeded', subject: 'Shipped', body: 'Shipped.', filesModified: [] })
    const task = (id: string, spec: string, status: string, extra: object = {}) => ({ id, run_id: 'run_1', spec, status, task_title: id, created_at: '2026-11-10 08:00:00', completed_at: null, ...extra })
    const tasks = [
      task('task_gated', specs['bagas-gated'], 'blocked'),
      task('task_ended', specs['bagas-ended'], 'blocked'),
      task('task_live', specs['bagas-live'], 'blocked'),
      task('task_shipped', specs['bagas-shipped'], 'completed', { result: done, completed_at: '2026-11-10 09:00:00' }),
      task('task_review', reviewSpec, 'blocked', { created_at: '2026-11-10 09:05:00' })
    ]
    const worker = (dispatchId: string, taskId: string, state: string, liveness: string) => ({ dispatchId, taskId, state, liveness, terminalState: 'released' })
    const answers = {
      runs: [{ id: 'run_1', objective: 'Orchestra Board' }],
      tasks,
      // Orca's concise gate row has taskId, its --full row task_id.
      gates: [{ id: 'gate_1', task_id: 'task_gated', status: 'pending', question: 'Which schema?' }],
      workers: [
        [worker('ctx_g', 'task_gated', 'ready', 'live'), worker('ctx_e2', 'task_ended', 'stopped', 'exited'), worker('ctx_l', 'task_live', 'ready', 'live')],
        // Older dispatches, on the second page: the newest one of a task decides.
        [worker('ctx_e1', 'task_ended', 'ready', 'live'), worker('ctx_l0', 'task_live', 'stopped', 'exited'), worker('ctx_r', 'task_review', 'ready', 'exited')]
      ]
    }
    process.env.PATH = `${bin}${delimiter}${savedPath ?? ''}`
    const view = async (failing: string[] = []) => {
      pagedOrca(bin, answers, failing)
      const snapshot = await runBoard(team, SCRIPT)
      const card = (name: string) => snapshot.items.find((entry) => entry.key === `spec:${name}`)
      return { snapshot, card }
    }

    const { snapshot, card } = await view()
    const placed = (name: string) => [card(name)?.column, card(name)?.state, card(name)?.label, card(name)?.status, card(name)?.workerEnded]
    assert.deepEqual(placed('bagas-gated'), ['In Progress', 'blocked', 'Blocked by decision gate', 'blocked', false])
    assert.deepEqual(placed('bagas-ended'), ['Under Review', 'failed', 'Failed: needs a look', 'blocked', true], 'placed as a failed task, while Orca still says blocked')
    assert.deepEqual(placed('bagas-live'), ['In Progress', 'blocked-no-gate', 'Blocked', 'blocked', false])
    assert.deepEqual(placed('tris-review-shipped'), ['Under Review', 'failed', 'Failed: needs a look', 'blocked', true], 'an exited review worker')
    assert.equal(card('bagas-ended')?.rounds?.[0].workerEnded, true)
    const shipped = card('bagas-shipped')
    assert.deepEqual(shipped?.reviewer && [shipped.reviewer.status, shipped.reviewer.workerEnded], ['blocked', true])
    assert.equal(countsAsFailed(shipped?.reviewer), true, 'the details call the review stopped')
    const review = card('tris-review-shipped') as BoardItem
    assert.equal(ownerOf(review, snapshot.items), null, 'a stopped review stays a card of its own, as a failed one does')
    assert.equal(planMove(review, 'Done').action, 'verdict', 'it can be closed')
    assert.equal(planMove(card('bagas-ended') as BoardItem, 'Done').action, 'verdict')
    assert.equal(planMove(card('bagas-gated') as BoardItem, 'Done').action, 'refuse')
    const calls = readFileSync(join(bin, 'calls.txt'), 'utf8')
    assert.match(calls, /^orchestration gate-list --run run_1 --status pending --json$/m)
    assert.match(calls, /^orchestration worker-list --run run_1 --cursor next --json$/m)

    for (const failing of ['gate-list', 'worker-list']) {
      const { snapshot: failed, card: cardOf } = await view([failing])
      assert.equal(failed.items.length, snapshot.items.length, `${failing} failing: the board still loads`)
      for (const name of ['bagas-gated', 'bagas-ended', 'bagas-live', 'tris-review-shipped']) {
        const entry = cardOf(name)
        assert.deepEqual([entry?.column, entry?.state, entry?.label, entry?.workerEnded], ['In Progress', 'blocked', 'Blocked by decision gate', false], `${failing} failing: ${name} keeps today's label`)
      }
      assert.equal(cardOf('bagas-shipped')?.reviewer?.workerEnded, false)
    }
  } finally {
    process.env.PATH = savedPath
    rmSync(root, { recursive: true, force: true })
  }
})

test('the Merged line written for a merge made outside the board takes the card from Under Review to Done · Merged', async () => {
  const root = mkdtempSync(join(tmpdir(), 'orchestra-script-'))
  const team = join(root, '.orca-team')
  const bin = join(root, 'bin')
  const savedPath = process.env.PATH
  try {
    for (const dir of [join(team, 'tasks'), join(team, 'agents'), bin]) mkdirSync(dir, { recursive: true })
    writeFileSync(join(team, 'team.json'), JSON.stringify({ version: 1, roles: [], teams: [], agents: [{ id: 'bagas', name: 'Bagas', role: 'Engineer', agent: 'claude', active: true }] }))
    const spec = '# Bagas\nYou build.\n\n---\n\n# Task: Ship\n\n**Priority:** P2\n**Branch:** orchestra/bagas-ship\n\n## Goal\nGo\n'
    writeFileSync(join(team, 'tasks', 'bagas-ship.md'), spec)
    const result = JSON.stringify({ outcome: 'succeeded', subject: 'Shipped', body: 'Shipped.', filesModified: [] })
    standInOrca(bin, [{ id: 'run_1', objective: 'Orchestra Board' }], [
      { id: 'task_1', status: 'completed', spec, task_title: 'Bagas: Ship', created_at: '2026-11-10 08:00:00', completed_at: '2026-11-10 09:00:00', result }
    ])
    process.env.PATH = `${bin}${delimiter}${savedPath ?? ''}`
    const before = (await runBoard(team, SCRIPT)).items.find((entry) => entry.key === 'spec:bagas-ship')
    assert.deepEqual([before?.column, before?.branch], ['Under Review', 'orchestra/bagas-ship'])

    await recordOutsideMerge(team, 'spec:bagas-ship', { branch: 'orchestra/bagas-ship', base: 'fix/0.5.0', merge: 'edb9de8' }, new Date('2026-11-10T10:00:00Z'))
    const after = (await runBoard(team, SCRIPT)).items.find((entry) => entry.key === 'spec:bagas-ship')
    assert.deepEqual([after?.column, after?.state, after?.review?.verdict], ['Done', 'merged', 'Merged'])
    assert.deepEqual(after?.review?.lines, ['Merged — 2026-11-10 10:00 UTC (detected by Orchestra Board: orchestra/bagas-ship is in fix/0.5.0 at edb9de8).'])
  } finally {
    process.env.PATH = savedPath
    rmSync(root, { recursive: true, force: true })
  }
})
