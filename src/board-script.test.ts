// board.ps1 for real, against a stand-in `orca` that serves one Run with two tasks of one spec: the card's rounds,
// and the `## Review` lines with an indented note.
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, test } from 'orca/testing'
import { runBoard } from './board-source'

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
