import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import type { TeamConfig } from './protocol'
import {
  appendReview,
  assignSpec,
  BOARD_TERMINAL_TITLE,
  briefTemplate,
  createReviewSpec,
  createSpec,
  createTaskWorktree,
  ensureBoardHome,
  launchFlags,
  orcaCandidates,
  porcelainPaths,
  readBoardHome,
  readRuns,
  readSpecBranch,
  recordRun,
  refuseUncommitted,
  removeSpecLine,
  setOrcaRunner,
  setPriority,
  setSpecBranch,
  setSpecLine,
  splitSpec,
  taskBranchName,
  type TerminalRow,
  uncommittedFiles,
  workerStartArgs,
  worktreeLine,
  worktreePlan,
  worktreeSelector
} from './task-actions'

const config: TeamConfig = {
  version: 1,
  roles: [],
  teams: [{ id: 'core', name: 'Core', description: '' }],
  agents: [
    { id: 'bagas', name: 'Bagas', role: 'Senior Software Engineer', team: 'core', agent: 'claude', model: 'm', effort: null, active: true, color: '#000000', note: '' },
    { id: 'rizki', name: 'Rizki', role: 'Principal', team: null, agent: 'claude', model: 'm', effort: null, active: true, color: '#000000', note: '' }
  ],
  board: { picker: 'jev', lead: null, branch: 'new', commands: false },
  renamed: {}
}

async function withFolder(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'orchestra-tasks-'))
  for (const sub of ['tasks', 'agents', 'teams', 'templates']) mkdirSync(join(dir, sub))
  writeFileSync(join(dir, 'agents', 'bagas.md'), '# Bagas\nYou build.\n')
  writeFileSync(join(dir, 'agents', 'rizki.md'), '# Rizki\nYou review.\n')
  writeFileSync(join(dir, 'teams', 'core.md'), '# Core rules\n')
  writeFileSync(join(dir, 'templates', 'task-brief.md'), '# Task: <judul singkat>\n\n**Priority:** <P1|P2|P3>\n\n<!-- fill it in -->\n\n## Goal\n<goal>\n')
  try {
    await run(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('the brief template drops its title, priority and comment', () =>
  withFolder(async (dir) => {
    assert.equal(await briefTemplate(dir), '## Goal\n<goal>')
  }))

test('a new task is team prompt + agent prompt + --- + brief, or starts at --- when unassigned', () =>
  withFolder(async (dir) => {
    const made = await createSpec(dir, config, { title: 'Add login endpoint!', priority: 'P1', agentId: 'bagas', brief: '## Goal\nShip it' })
    assert.equal(made.key, 'spec:bagas-add-login-endpoint')
    const text = readFileSync(join(dir, 'tasks', 'bagas-add-login-endpoint.md'), 'utf8')
    assert.ok(text.startsWith('# Core rules\n\n# Bagas\nYou build.\n\n---\n\n# Task: Add login endpoint!\n\n**Priority:** P1\n\n## Goal\nShip it'))
    const again = await createSpec(dir, config, { title: 'Add login endpoint', priority: 'P2', agentId: 'bagas', brief: '' })
    assert.equal(again.key, 'spec:bagas-add-login-endpoint-2')
    const open = await createSpec(dir, config, { title: 'Pick a worker', priority: 'P3', agentId: null, brief: 'x' })
    assert.equal(open.key, 'spec:unassigned-pick-a-worker')
    assert.ok(readFileSync(join(dir, 'tasks', 'unassigned-pick-a-worker.md'), 'utf8').startsWith('---\n\n# Task: Pick a worker'))
  }))

test('the first task of a team set up on the board creates tasks/', () =>
  withFolder(async (dir) => {
    rmSync(join(dir, 'tasks'), { recursive: true })
    const made = await createSpec(dir, config, { title: 'First task', priority: 'P2', agentId: null, brief: 'x' })
    assert.deepEqual(readdirSync(join(dir, 'tasks')), ['unassigned-first-task.md'])
    assert.equal(made.specFile, 'tasks/unassigned-first-task.md')
  }))

test('assigning swaps the prompts above --- and renames the file; the brief stays', () =>
  withFolder(async (dir) => {
    await createSpec(dir, config, { title: 'Pick a worker', priority: 'P3', agentId: null, brief: '## Goal\nKeep me' })
    const toRizki = await assignSpec(dir, config, 'spec:unassigned-pick-a-worker', 'rizki')
    assert.equal(toRizki.key, 'spec:rizki-pick-a-worker')
    const text = readFileSync(join(dir, 'tasks', 'rizki-pick-a-worker.md'), 'utf8')
    assert.equal(splitSpec(text).head, '# Rizki\nYou review.')
    assert.ok(splitSpec(text).body.includes('## Goal\nKeep me'))
    const back = await assignSpec(dir, config, toRizki.key, null)
    assert.equal(back.key, 'spec:unassigned-pick-a-worker')
    assert.deepEqual(readdirSync(join(dir, 'tasks')), ['unassigned-pick-a-worker.md'])
    await assert.rejects(() => assignSpec(dir, config, 'spec:unassigned-pick-a-worker', 'ghost'), /no agent/)
  }))

test('priority and review lines', () =>
  withFolder(async (dir) => {
    const { key } = await createSpec(dir, config, { title: 'Ship', priority: 'P3', agentId: 'bagas', brief: '## Goal\nGo' })
    const file = join(dir, 'tasks', 'bagas-ship.md')
    await setPriority(dir, key, 'P1')
    let text = readFileSync(file, 'utf8')
    assert.ok(text.includes('# Task: Ship\n\n**Priority:** P1\n'))
    const line = await appendReview(dir, key, 'Approved', 'PR #9   open', new Date('2026-11-08T14:00:59Z'))
    assert.equal(line, 'Approved — 2026-11-08 14:00 UTC (user via Orchestra Board). PR #9 open')
    await appendReview(dir, key, 'Merged', '', new Date('2026-11-09T09:05:00Z'))
    text = readFileSync(file, 'utf8')
    assert.ok(text.trimEnd().endsWith('## Review\nApproved — 2026-11-08 14:00 UTC (user via Orchestra Board). PR #9 open\nMerged — 2026-11-09 09:05 UTC (user via Orchestra Board).'))
  }))

test('a note over several lines keeps its line breaks, indented under its verdict line', () =>
  withFolder(async (dir) => {
    const { key } = await createSpec(dir, config, { title: 'Wrap', priority: 'P2', agentId: 'bagas', brief: '## Goal\nGo' })
    const line = await appendReview(dir, key, 'Changes requested', 'Fix these:\r\n1. The header wraps.\n\n2. Copy is missing.\n   - on the branch row\n', new Date('2026-11-09T10:30:00Z'))
    assert.equal(line, 'Changes requested — 2026-11-09 10:30 UTC (user via Orchestra Board). Fix these:\n  1. The header wraps.\n  2. Copy is missing.\n     - on the branch row')
    assert.ok(readFileSync(join(dir, 'tasks', 'bagas-wrap.md'), 'utf8').endsWith(`## Review\n${line}\n`))
  }))

test('the orca CLI next to the app comes first, never the app itself', () => {
  const app = join(mkdtempSync(join(tmpdir(), 'orchestra-app-')), 'Orca.exe')
  const bin = join(app, '..', 'resources', 'bin')
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(bin, 'orca.exe'), '')
  assert.deepEqual(orcaCandidates(app, 'win32'), [join(bin, 'orca.exe'), 'orca'])
  assert.deepEqual(orcaCandidates(join(tmpdir(), 'nowhere', 'Orca.exe'), 'win32'), ['orca'])
  rmSync(join(app, '..'), { recursive: true, force: true })
})

test('a review spec carries the reviewer prompts, links back to the card and quotes the report read-only', () =>
  withFolder(async (dir) => {
    const target = {
      name: 'bagas-add-login',
      specFile: 'tasks/bagas-add-login.md',
      title: 'Add login',
      priority: 'P1' as const,
      persona: 'bagas',
      taskId: 'task_1',
      round: 2,
      report: { subject: 'Login added', body: 'Done.\n---\nTests pass.', filesModified: ['apps/api/src/login.ts'] }
    }
    const spec = await createReviewSpec(dir, config, target, 'rizki')
    assert.equal(spec.key, 'spec:rizki-review-add-login-r2')
    const { head, body } = splitSpec(readFileSync(spec.specPath, 'utf8'))
    assert.ok(head.includes('You review.') && head.includes('# Core rules') === false, 'the reviewer prompt, not the implementer prompt')
    assert.ok(body.includes('**Reviews:** tasks/bagas-add-login.md (round 2)'))
    assert.ok(body.includes('Implementer: Bagas (Senior Software Engineer); Orca task task_1.'))
    assert.ok(body.includes('> ***'), 'a --- line in the report cannot split the spec')
    assert.ok(body.includes('**Read-only:**'))
    assert.ok(body.includes('`apps/api/src/login.ts`'))
    const again = await createReviewSpec(dir, config, target, 'rizki')
    assert.notEqual(again.key, spec.key, 'a second review of the same round gets its own file')
    await assert.rejects(() => createReviewSpec(dir, config, target, 'ghost'), /no agent/)
  }))

test('launch flags come from team.json, and the lead is never started', () => {
  const [bagas] = config.agents
  assert.deepEqual(launchFlags(bagas), ['--agent', 'claude', '--model', 'm'])
  assert.deepEqual(launchFlags({ ...bagas, effort: 'xhigh' }), ['--agent', 'claude', '--model', 'm', '--effort', 'xhigh'])
  assert.deepEqual(launchFlags({ ...bagas, model: null, effort: 'xhigh' }), ['--agent', 'claude'])
  assert.throws(() => launchFlags({ ...bagas, name: 'Krisna', agent: null }), /lead/)
})

test('runs the board started are kept in state/orchestra-runs.json', () =>
  withFolder(async (dir) => {
    assert.deepEqual(await readRuns(dir), [])
    await recordRun(dir, { runId: 'run_1', taskId: 'task_1', dispatchId: 'd_1', key: 'spec:bagas-x', agent: 'bagas', kind: 'work' }, new Date('2026-11-08T00:00:00Z'))
    await recordRun(dir, { runId: 'run_2', taskId: 'task_2', dispatchId: 'd_2', key: 'spec:rizki-review-x', agent: 'rizki', kind: 'review' })
    const runs = await readRuns(dir)
    assert.deepEqual(runs.map((run) => run.taskId), ['task_1', 'task_2'])
    assert.equal(runs[0].startedAt, '2026-11-08T00:00:00.000Z')
    writeFileSync(join(dir, 'state', 'orchestra-runs.json'), 'not json')
    assert.deepEqual(await readRuns(dir), [])
  }))

test('a start goes to the board Run as the board terminal, never to whichever session is current', () => {
  const [bagas] = config.agents
  const args = workerStartArgs({ agent: { ...bagas, effort: 'xhigh' }, specPath: 'C:\\team\\tasks\\bagas-x.md', title: 'Add login', worktree: worktreeSelector(null, 'C:\\repo'), home: { terminal: 'term_board', runId: 'run_board' } })
  const flag = (name: string) => args[args.indexOf(name) + 1]
  assert.deepEqual(args.slice(0, 2), ['orchestration', 'worker-start'])
  assert.equal(flag('--run'), 'run_board')
  assert.equal(flag('--from'), 'term_board')
  assert.equal(flag('--worktree'), 'path:C:/repo')
  assert.equal(flag('--task-title'), 'Bagas: Add login')
  assert.equal(flag('--effort'), 'xhigh')
  assert.ok(Number(flag('--timeout-ms')) < 110_000, 'the start fits in the editor request timeout')
})

test('a task runs in the checkout, or in the worktree of its branch; the Branch line sits under Priority', () =>
  withFolder(async (dir) => {
    assert.equal(worktreeSelector(null, 'C:\\repo'), 'path:C:/repo')
    assert.equal(worktreeSelector('current', 'C:\\repo'), 'path:C:/repo')
    assert.equal(worktreeSelector('orchestra/bagas-ship', 'C:\\repo'), 'branch:orchestra/bagas-ship')
    assert.equal(taskBranchName('bagas-ship'), 'orchestra/bagas-ship')
    const { key } = await createSpec(dir, config, { title: 'Ship', priority: 'P2', agentId: 'bagas', brief: '## Goal\nGo' })
    assert.equal(await readSpecBranch(dir, key), null)
    await setSpecBranch(dir, key, 'orchestra/bagas-ship')
    assert.equal(await readSpecBranch(dir, key), 'orchestra/bagas-ship')
    assert.ok(readFileSync(join(dir, 'tasks', 'bagas-ship.md'), 'utf8').includes('**Priority:** P2\n**Branch:** orchestra/bagas-ship\n'))
    await setSpecBranch(dir, key, 'current')
    assert.equal(await readSpecBranch(dir, key), 'current', 'a second write replaces the line')
  }))

test('the board home reads as empty until the board has opened one', () =>
  withFolder(async (dir) => {
    assert.deepEqual(await readBoardHome(dir), {})
    mkdirSync(join(dir, 'state'), { recursive: true })
    writeFileSync(join(dir, 'state', 'orchestra-board.json'), JSON.stringify({ terminal: 'term_1', runId: 'run_1' }))
    assert.deepEqual(await readBoardHome(dir), { terminal: 'term_1', runId: 'run_1' })
  }))

/** Orca's terminals and Runs for ensureBoardHome: create, run-use and close change them as Orca would. */
type HomeOrca = {
  terminals: TerminalRow[]
  runs: Array<{ id: string; coordinator_handle: string | null }>
  calls: string[][]
  refuseClose?: boolean
  /** Runs per run-list page; run-list answers with one page and a nextCursor while more remain. */
  runPageSize?: number
  /** run-list never stops answering with a nextCursor. */
  endlessRunPages?: boolean
}

const REPO = 'C:\\code\\app'
const boardTab = (handle: string, extra: Partial<TerminalRow> = {}): TerminalRow => ({
  handle,
  title: BOARD_TERMINAL_TITLE,
  worktreePath: 'C:/code/app',
  connected: true,
  orphaned: false,
  lastOutputAt: 0,
  ...extra
})

async function withHomeOrca(
  orca: Omit<HomeOrca, 'calls'>,
  run: (dir: string, state: HomeOrca) => Promise<void>,
  saved: object = { terminal: 'term_gone', runId: 'run_board' }
): Promise<void> {
  const state: HomeOrca = { ...orca, calls: [] }
  const flag = (args: string[], name: string) => args[args.indexOf(name) + 1]
  setOrcaRunner(async (args) => {
    state.calls.push(args)
    const command = args.slice(0, 2).join(' ')
    if (command === 'terminal list') return { terminals: state.terminals.map((row) => ({ ...row })) }
    if (command === 'orchestration run-list') {
      const size = state.runPageSize ?? state.runs.length
      const start = args.includes('--cursor') ? Number(flag(args, '--cursor')) : 0
      const end = start + size
      const runs = state.runs.slice(start, end).map((row) => ({ ...row }))
      return { runs, nextCursor: state.endlessRunPages || end < state.runs.length ? String(end) : null }
    }
    if (command === 'terminal create') {
      state.terminals.push(boardTab('term_new'))
      return { terminal: { handle: 'term_new' } }
    }
    if (command === 'terminal close') {
      if (state.refuseClose) throw new Error('terminal_not_found')
      state.terminals = state.terminals.filter((row) => row.handle !== flag(args, '--terminal'))
      return { closed: true }
    }
    if (command === 'orchestration run-use') {
      const target = state.runs.find((row) => row.id === flag(args, '--id'))
      if (target) target.coordinator_handle = flag(args, '--from')
      return { runId: flag(args, '--id') }
    }
    if (command === 'orchestration run-create') {
      state.runs.push({ id: 'run_created', coordinator_handle: flag(args, '--from') })
      return { runId: 'run_created' }
    }
    throw new Error(`The stand-in orca has no answer for: ${args.join(' ')}`)
  })
  try {
    await withFolder(async (dir) => {
      mkdirSync(join(dir, 'state'), { recursive: true })
      writeFileSync(join(dir, 'state', 'orchestra-board.json'), JSON.stringify(saved))
      await run(dir, state)
    })
  } finally {
    setOrcaRunner(null)
  }
}

const commands = (state: HomeOrca) => state.calls.map((args) => args.slice(0, 2).join(' '))
const closed = (state: HomeOrca) => state.calls.filter((args) => args[0] === 'terminal' && args[1] === 'close').map((args) => args[args.indexOf('--terminal') + 1])
const homeInput = (dir: string) => ({ teamFolder: dir, repoRoot: REPO, inboxScript: 'C:\\plugin\\inbox.ps1' })

test('after Orca issues new handles, the board adopts its terminal left in the checkout and moves its Run there; no tab opens', () =>
  withHomeOrca(
    {
      terminals: [
        boardTab('term_after'),
        { handle: 'term_shell', title: 'Terminal 1', worktreePath: 'C:/code/app', connected: true, orphaned: false },
        boardTab('term_other_repo', { worktreePath: 'C:/code/docs', lastOutputAt: 9 })
      ],
      runs: [{ id: 'run_board', coordinator_handle: 'term_gone' }]
    },
    async (dir, state) => {
      assert.deepEqual(await ensureBoardHome({}, homeInput(dir)), { terminal: 'term_after', runId: 'run_board' })
      assert.ok(!commands(state).includes('terminal create'), 'no new tab')
      assert.deepEqual(
        state.calls.find((args) => args[1] === 'run-use'),
        ['orchestration', 'run-use', '--id', 'run_board', '--from', 'term_after']
      )
      assert.deepEqual(closed(state), [], "another checkout's board terminal and other tabs are left alone")
      assert.deepEqual(await readBoardHome(dir), { terminal: 'term_after', runId: 'run_board' })
    }
  ))

test('with two leftover board terminals the newest is kept and the other closed; one that coordinates a Run is never closed', () =>
  withHomeOrca(
    {
      terminals: [
        boardTab('term_older', { lastOutputAt: 100 }),
        boardTab('term_newest', { lastOutputAt: 300 }),
        boardTab('term_coordinator', { lastOutputAt: 400 }),
        boardTab('term_dead', { connected: false, lastOutputAt: 900 })
      ],
      runs: [
        { id: 'run_board', coordinator_handle: 'term_gone' },
        { id: 'run_someone', coordinator_handle: 'term_coordinator' }
      ]
    },
    async (dir, state) => {
      assert.deepEqual(await ensureBoardHome({}, homeInput(dir)), { terminal: 'term_newest', runId: 'run_board' }, "neither a disconnected tab nor one that coordinates another Run is adopted")
      assert.deepEqual(closed(state), ['term_older', 'term_dead'])
      assert.ok(
        state.calls.filter((args) => args[1] === 'close').every((args) => args.includes('--tab')),
        'the whole tab closes'
      )
      assert.deepEqual(
        state.terminals.map((row) => row.handle),
        ['term_newest', 'term_coordinator']
      )
      // The next start finds the saved terminal and changes nothing.
      state.calls.length = 0
      assert.deepEqual(await ensureBoardHome({}, homeInput(dir)), { terminal: 'term_newest', runId: 'run_board' })
      assert.deepEqual(commands(state), ['terminal list', 'orchestration run-list'])
    }
  ))

test("the saved terminal stays the board's while Orca lists it; the board terminal it replaced as the Run's coordinator closes", () =>
  withHomeOrca(
    {
      terminals: [boardTab('term_saved'), boardTab('term_board_run', { lastOutputAt: 1 }), boardTab('term_newer', { lastOutputAt: 5 })],
      runs: [{ id: 'run_board', coordinator_handle: 'term_board_run' }]
    },
    async (dir, state) => {
      assert.deepEqual(await ensureBoardHome({}, homeInput(dir)), { terminal: 'term_saved', runId: 'run_board' })
      assert.deepEqual(state.calls.find((args) => args[1] === 'run-use')?.slice(-2), ['--from', 'term_saved'])
      assert.deepEqual(closed(state), ['term_board_run', 'term_newer'])
    },
    { terminal: 'term_saved', runId: 'run_board' }
  ))

test("a board terminal that still coordinates the board's Run is adopted before a newer one", () =>
  withHomeOrca(
    {
      terminals: [boardTab('term_board_run', { lastOutputAt: 1 }), boardTab('term_newer', { lastOutputAt: 5 })],
      runs: [{ id: 'run_board', coordinator_handle: 'term_board_run' }]
    },
    async (dir, state) => {
      assert.deepEqual(await ensureBoardHome({}, homeInput(dir)), { terminal: 'term_board_run', runId: 'run_board' })
      assert.ok(!commands(state).includes('orchestration run-use'), 'the Run is already there')
      assert.deepEqual(closed(state), ['term_newer'])
    }
  ))

test('without a board terminal the board opens one without focus, titled Orchestra Board, and moves its Run there', () =>
  withHomeOrca(
    {
      terminals: [{ handle: 'term_shell', title: 'Terminal 1', worktreePath: 'C:/code/app', connected: true, orphaned: false }],
      runs: [{ id: 'run_board', coordinator_handle: 'term_gone' }]
    },
    async (dir, state) => {
      assert.deepEqual(await ensureBoardHome({}, homeInput(dir)), { terminal: 'term_new', runId: 'run_board' })
      const create = state.calls.find((args) => args[1] === 'create') ?? []
      assert.equal(create[create.indexOf('--title') + 1], 'Orchestra Board')
      assert.equal(create[create.indexOf('--worktree') + 1], 'path:C:/code/app')
      assert.ok(!create.includes('--focus'), 'the tab opens without taking focus')
      assert.deepEqual(state.calls.find((args) => args[1] === 'run-use')?.slice(-2), ['--from', 'term_new'])
    }
  ))

test('an agent session titled Orchestra Board is neither adopted nor closed', () =>
  withHomeOrca(
    {
      terminals: [
        boardTab('term_claude', { agentIdentity: 'claude', lastOutputAt: 9 }),
        boardTab('term_after', { lastOutputAt: 1 }),
        boardTab('term_older', { lastOutputAt: 0 })
      ],
      runs: [{ id: 'run_board', coordinator_handle: 'term_gone' }]
    },
    async (dir, state) => {
      assert.deepEqual(await ensureBoardHome({}, homeInput(dir)), { terminal: 'term_after', runId: 'run_board' })
      assert.deepEqual(closed(state), ['term_older'])
      assert.ok(state.terminals.some((row) => row.handle === 'term_claude'), "the agent's tab stays open")
    }
  ))

test('an agent session titled Orchestra Board is not adopted when it is the only one; the board opens its own', () =>
  withHomeOrca(
    {
      terminals: [boardTab('term_claude', { agentIdentity: 'claude', lastOutputAt: 9 })],
      runs: [{ id: 'run_board', coordinator_handle: 'term_gone' }]
    },
    async (dir, state) => {
      assert.deepEqual(await ensureBoardHome({}, homeInput(dir)), { terminal: 'term_new', runId: 'run_board' })
      assert.deepEqual(closed(state), [])
    }
  ))

test('the board reads every page of run-list, so a coordinator listed on a later page is never closed', () =>
  withHomeOrca(
    {
      terminals: [boardTab('term_newest', { lastOutputAt: 3 }), boardTab('term_coordinator', { lastOutputAt: 2 }), boardTab('term_older', { lastOutputAt: 1 })],
      runs: [
        { id: 'run_board', coordinator_handle: 'term_gone' },
        { id: 'run_a', coordinator_handle: 'term_x' },
        { id: 'run_someone', coordinator_handle: 'term_coordinator' }
      ],
      runPageSize: 2
    },
    async (dir, state) => {
      assert.deepEqual(await ensureBoardHome({}, homeInput(dir)), { terminal: 'term_newest', runId: 'run_board' })
      assert.deepEqual(
        state.calls.filter((args) => args[1] === 'run-list').map((args) => args.slice(2)),
        [['--full'], ['--full', '--cursor', '2']]
      )
      assert.deepEqual(closed(state), ['term_older'])
    }
  ))

test('when run-list does not end, the board closes nothing that pass', () =>
  withHomeOrca(
    {
      terminals: [boardTab('term_newest', { lastOutputAt: 3 }), boardTab('term_older', { lastOutputAt: 1 })],
      runs: [{ id: 'run_board', coordinator_handle: 'term_gone' }],
      runPageSize: 1,
      endlessRunPages: true
    },
    async (dir, state) => {
      assert.deepEqual(await ensureBoardHome({}, homeInput(dir)), { terminal: 'term_newest', runId: 'run_board' })
      assert.deepEqual(closed(state), [])
    }
  ))

test('a board terminal that will not close does not stop the start', () =>
  withHomeOrca(
    { terminals: [boardTab('term_a', { lastOutputAt: 2 }), boardTab('term_b', { lastOutputAt: 1 })], runs: [{ id: 'run_board', coordinator_handle: 'term_a' }], refuseClose: true },
    async (dir, state) => {
      assert.deepEqual(await ensureBoardHome({}, homeInput(dir)), { terminal: 'term_a', runId: 'run_board' })
      assert.deepEqual(closed(state), ['term_b'])
    }
  ))

test("a task's own worktree is a child of the team's checkout, made from the branch it is on", () => {
  const rows = [
    { id: 'repo1::C:/repo', repoId: 'repo1', path: 'C:/repo', branch: 'refs/heads/feature/billing' },
    { id: 'repo1::C:/repo-old', repoId: 'repo1', path: 'C:/repo-old', branch: 'refs/heads/orchestra/bagas-old' }
  ]
  const plan = worktreePlan(rows, 'C:\\repo\\', 'bagas-ship')
  assert.equal(plan.branch, 'orchestra/bagas-ship')
  const flag = (name: string) => plan.args?.[plan.args.indexOf(name) + 1]
  assert.deepEqual(plan.args?.slice(0, 2), ['worktree', 'create'])
  assert.equal(flag('--name'), 'bagas-ship')
  assert.equal(flag('--repo'), 'id:repo1')
  assert.equal(flag('--parent-worktree'), 'id:repo1::C:/repo')
  assert.equal(flag('--base-branch'), 'feature/billing', 'a branch the user made in the workspace is the base, so tasks are its children')
  assert.deepEqual(worktreePlan(rows, 'C:/repo', 'bagas-old'), { branch: 'orchestra/bagas-old', args: null }, 'an existing worktree of the branch is reused')
  assert.throws(() => worktreePlan(rows, 'C:/elsewhere', 'x'), /No Orca worktree holds/)
})

test('the Worktree line sits under the Branch line, is written once, keeps a $ in the path, and can be removed', () =>
  withFolder(async (dir) => {
    const { key } = await createSpec(dir, config, { title: 'Ship', priority: 'P2', agentId: 'bagas', brief: '## Goal\nGo' })
    await setSpecBranch(dir, key, 'orchestra/bagas-ship')
    await setSpecLine(dir, key, 'Worktree', worktreeLine('C:\\repo$1'))
    await setSpecLine(dir, key, 'Worktree', worktreeLine('C:\\repo$1'))
    const text = readFileSync(join(dir, 'tasks', 'bagas-ship.md'), 'utf8')
    assert.ok(
      text.includes("**Priority:** P2\n**Branch:** orchestra/bagas-ship\n**Worktree:** work only in the current folder, this task's worktree. Do not edit the team's checkout (C:\\repo$1).\n\n## Goal"),
      text
    )
    await removeSpecLine(dir, key, 'Worktree')
    assert.ok(readFileSync(join(dir, 'tasks', 'bagas-ship.md'), 'utf8').includes('**Branch:** orchestra/bagas-ship\n\n## Goal'))
    await removeSpecLine(dir, key, 'Worktree')
  }))

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { stdio: 'pipe' })

/** A git repository with one commit, holding `.orca-team` (the board's, in the team's .gitignore or not). */
async function withRepo(run: (repo: string, team: string) => Promise<void>): Promise<void> {
  const repo = mkdtempSync(join(tmpdir(), 'orchestra-git-'))
  try {
    git(repo, 'init', '-q')
    writeFileSync(join(repo, 'README.md'), '# Repo\n')
    git(repo, 'add', '.')
    git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '-m', 'first')
    const team = join(repo, '.orca-team')
    mkdirSync(join(team, 'tasks'), { recursive: true })
    writeFileSync(join(team, 'tasks', 'bagas-ship.md'), '---\n\n# Task: Ship\n')
    mkdirSync(join(repo, '.claude', 'skills', 'orchestra-board'), { recursive: true })
    writeFileSync(join(repo, '.claude', 'skills', 'orchestra-board', 'SKILL.md'), 'skill\n')
    await run(repo, team)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
}

test("uncommitted work counts file by file, apart from the board's own files", () =>
  withRepo(async (repo, team) => {
    assert.deepEqual(await uncommittedFiles(repo, team), [], 'the team folder and the board skill are the board files, not work')
    await refuseUncommitted(repo, team)
    writeFileSync(join(repo, 'README.md'), '# Repo, changed\n')
    mkdirSync(join(repo, 'src'))
    writeFileSync(join(repo, 'src', 'timing.ts'), 'export {}\n')
    writeFileSync(join(repo, 'src', 'worker.ts'), 'export {}\n')
    assert.deepEqual(await uncommittedFiles(repo, team), ['README.md', 'src/timing.ts', 'src/worker.ts'], 'a new folder counts each file in it')
    await assert.rejects(() => refuseUncommitted(repo, team), (error: unknown) => {
      const { message } = error as Error
      assert.ok((error as { uncommitted?: boolean }).uncommitted, 'marked, so an automatic start tries again')
      assert.match(message, /uncommitted changes in 3 files \(README\.md, src\/timing\.ts, src\/worker\.ts\),/)
      assert.match(message, /Commit them, or run the task in the current checkout \(Settings → Board → Where tasks run, or a \*\*Branch:\*\* current line in the spec\), then start it again\.$/)
      return true
    })
    git(repo, 'add', '.')
    git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '-m', 'second')
    writeFileSync(join(repo, 'README.md'), '# Repo, changed again\n')
    await assert.rejects(() => refuseUncommitted(repo, team), /uncommitted changes in 1 file \(README\.md\),/)
    for (const name of ['a', 'b', 'c', 'd', 'e', 'f', 'g']) writeFileSync(join(repo, `${name}.txt`), name)
    await assert.rejects(() => refuseUncommitted(repo, team), /uncommitted changes in 8 files \(README\.md, a\.txt, b\.txt, c\.txt, d\.txt and 3 more\),/)
  }))

test('git status paths: a rename names its new path, and a path with spaces is kept whole', () => {
  assert.deepEqual(porcelainPaths(''), [])
  assert.deepEqual(porcelainPaths(' M README.md\0R  src/new name.ts\0src/old.ts\0?? notes.txt\0'), ['README.md', 'src/new name.ts', 'notes.txt'])
  assert.deepEqual(porcelainPaths('C  copy.ts\0from.ts\0 D gone.ts\0'), ['copy.ts', 'gone.ts'])
})

test('the check takes no lock in the checkout: it never rewrites the index while the person may be committing', () =>
  withRepo(async (repo, team) => {
    // README.md's times no longer match the index, so a plain `git status` would refresh the index (under index.lock).
    const index = join(repo, '.git', 'index')
    const hourAgo = new Date(Date.now() - 3_600_000)
    utimesSync(index, hourAgo, hourAgo)
    utimesSync(join(repo, 'README.md'), new Date(Date.now() - 60_000), new Date(Date.now() - 60_000))
    const before = statSync(index).mtimeMs
    assert.deepEqual(await uncommittedFiles(repo, team), [])
    assert.equal(statSync(index).mtimeMs, before)
  }))

test('a folder that is not a git checkout refuses the start and says why', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchestra-nogit-'))
  return assert
    .rejects(() => uncommittedFiles(dir, join(dir, '.orca-team')), /could not check the team's checkout .* with git/)
    .finally(() => rmSync(dir, { recursive: true, force: true }))
})

test('a new task worktree is made only from a clean checkout; with uncommitted work nothing is created', () =>
  withRepo(async (repo, team) => {
    const calls: string[][] = []
    setOrcaRunner(async (args) => {
      calls.push(args)
      if (args[1] === 'list') return { worktrees: [{ id: `repo1::${repo}`, repoId: 'repo1', path: repo, branch: 'refs/heads/main' }] }
      return { worktree: {} }
    })
    try {
      writeFileSync(join(repo, 'plugin.json'), '{"version":"0.5.0"}\n')
      await assert.rejects(() => createTaskWorktree({}, { repoRoot: repo, teamFolder: team, specName: 'bagas-ship' }), /uncommitted changes in 1 file \(plugin\.json\).*so nothing was created/)
      assert.deepEqual(calls.map((args) => args.slice(0, 2).join(' ')), ['worktree list'], 'no worktree create')
      rmSync(join(repo, 'plugin.json'))
      assert.equal(await createTaskWorktree({}, { repoRoot: repo, teamFolder: team, specName: 'bagas-ship' }), 'orchestra/bagas-ship')
      assert.deepEqual(calls.map((args) => args.slice(0, 2).join(' ')), ['worktree list', 'worktree list', 'worktree create'])
    } finally {
      setOrcaRunner(null)
    }
  }))
