import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { rename as renameFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { assert, test } from 'orca/testing'
import { removeTempFolder, runWithCleanup } from './test-temp-folder'
import type { TeamConfig } from './protocol'
import { DEFAULT_BRIEF, templateBody } from './shared/brief'
import { REPORT_FILE_RULE, STOP_PROCESSES_RULE } from './shared/brief-rules'
import { cleanupLines } from './shared/merge-steps'
import { BOARD_TERMINAL_TITLE } from './board-terminal'
import {
  withDependsOn,
  withReviewPair,
  appendReview,
  appendReviewPair,
  applyErrorPaths,
  assignSpec,
  branchLanding,
  briefTemplate,
  cleanUpTaskResult,
  checksOutsideMerge,
  cleanupLeft,
  createAnswerSpec,
  createReviewSpec,
  LONG_CHECKS_RULE,
  fullReportLine,
  createSpec,
  createTaskWorktree,
  dispatchTerminal,
  dropRunRecords,
  ensureBoardHome,
  lastRun,
  openTerminal,
  reworkLine,
  startsAfresh,
  findTaskWorktree,
  gitCall,
  listAllWorkers,
  openSessions,
  orcaCandidates,
  outsideMerge,
  otherSessionsIn,
  porcelainEntries,
  readBoardHome,
  readNoTerminalSessions,
  readRuns,
  readSpecBranch,
  recordNoTerminalSessions,
  recordOutsideMerge,
  recordRun,
  removalLoss,
  removalWorktree,
  refuseUncommitted,
  removeSpecLine,
  renameRunRecords,
  reviewLink,
  reviewsRound,
  REVIEW_AXES,
  REVIEW_FINDINGS,
  isWriteWholeTemp,
  setOrcaRunner,
  setPriority,
  setRunVerdict,
  setSpecBranch,
  setSpecLine,
  splitSpec,
  taskBase,
  taskBranchName,
  type CleanupDeps,
  type GitCall,
  type OrcaCall,
  type RecordedRun,
  type TerminalRow,
  type WorkerRow,
  type WorktreeRow,
  uncommittedEntries,
  uncommittedFiles,
  launchSession,
  OrcaError,
  sessionLaunchArgs,
  sessionWorkspaceSelector,
  workerStartArgs,
  worktreeLine,
  worktreePlan,
  worktreeSelector,
  writeSpecWhole,
  writeWorkRules,
  writeWhole,
  botSendArgs,
  botHandoffBody,
  botNameOf,
  botSpecPrefix,
  botStartRefusal,
  isBotId,
  listBots,
  startBot,
  markBotStarted,
  withAssigneeLine
} from './task-actions'
import { launchFlags, launchSettings } from './launch'

const config: TeamConfig = {
  version: 1,
  roles: [],
  teams: [{ id: 'core', name: 'Core', description: '' }],
  agents: [
    { id: 'agent-a', name: 'Agent A', role: 'Senior Software Engineer', team: 'core', agent: 'claude', model: 'm', effort: null, active: true, color: '#000000', note: '' },
    { id: 'agent-archive', name: 'Agent Archive', role: 'Principal', team: null, agent: 'claude', model: 'm', effort: null, active: true, color: '#000000', note: '' }
  ],
  board: { picker: 'jev', lead: null, branch: 'new', commands: false, reviews: 'auto', consults: 'board', reviewRounds: 0, maxWorkers: 3, leadTriage: false, checks: [], checkMinutes: 20, resolver: null },
  renamed: {}
}

async function withFolder(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'orchestra-tasks-'))
  for (const sub of ['tasks', 'agents', 'teams', 'templates']) mkdirSync(join(dir, sub))
  writeFileSync(join(dir, 'agents', 'agent-a.md'), '# Agent A\nYou build.\n')
  writeFileSync(join(dir, 'agents', 'agent-archive.md'), '# Agent Archive\nYou review.\n')
  writeFileSync(join(dir, 'teams', 'core.md'), '# Core rules\n')
  writeFileSync(join(dir, 'templates', 'task-brief.md'), '# Task: <judul singkat>\n\n**Priority:** <P1|P2|P3>\n\n<!-- fill it in -->\n\n## Goal\n<goal>\n')
  return runWithCleanup(async () => {
    await run(dir)
  }, () => removeTempFolder(dir))
}

test('the brief template drops its title, priority and comment', () =>
  withFolder(async (dir) => {
    assert.equal(await briefTemplate(dir), '## Goal\n<goal>')
    rmSync(join(dir, 'templates', 'task-brief.md'))
    const fallback = await briefTemplate(dir)
    assert.ok(fallback.startsWith('## Goal\n'), "without a team template, New task starts from the board's own brief")
    assert.deepEqual([...fallback.matchAll(/^## (.+)$/gm)].map((match) => match[1]), ['Goal', 'Context', 'Scope', 'Out of scope', 'Acceptance criteria'])
    assert.ok(fallback.includes('Decisions taken:'))
    assert.equal(fallback, templateBody(DEFAULT_BRIEF), 'the New task dialog falls back to this same brief')
  }))

test('a new task is team prompt + agent prompt + --- + brief, or starts at --- when unassigned', () =>
  withFolder(async (dir) => {
    const made = await createSpec(dir, config, { title: 'Add login endpoint!', priority: 'P1', agentId: 'agent-a', brief: '## Goal\nShip it' })
    assert.equal(made.key, 'spec:agent-a-add-login-endpoint')
    const text = readFileSync(join(dir, 'tasks', 'agent-a-add-login-endpoint.md'), 'utf8')
    assert.ok(text.startsWith('# Core rules\n\n# Agent A\nYou build.\n\n---\n\n# Task: Add login endpoint!\n\n**Priority:** P1\n\n## Goal\nShip it'))
    const again = await createSpec(dir, config, { title: 'Add login endpoint', priority: 'P2', agentId: 'agent-a', brief: '' })
    assert.equal(again.key, 'spec:agent-a-add-login-endpoint-2')
    const open = await createSpec(dir, config, { title: 'Pick a worker', priority: 'P3', agentId: null, brief: 'x' })
    assert.equal(open.key, 'spec:unassigned-pick-a-worker')
    assert.ok(readFileSync(join(dir, 'tasks', 'unassigned-pick-a-worker.md'), 'utf8').startsWith('---\n\n# Task: Pick a worker'))
  }))

test('the first task of a team set up on the board creates tasks/', () =>
  withFolder(async (dir) => {
    removeTempFolder(join(dir, 'tasks'))
    const made = await createSpec(dir, config, { title: 'First task', priority: 'P2', agentId: null, brief: 'x' })
    assert.deepEqual(readdirSync(join(dir, 'tasks')), ['unassigned-first-task.md'])
    assert.equal(made.specFile, 'tasks/unassigned-first-task.md')
  }))

test('assigning swaps the prompts above --- and renames the file; the brief stays', () =>
  withFolder(async (dir) => {
    await createSpec(dir, config, { title: 'Pick a worker', priority: 'P3', agentId: null, brief: '## Goal\nKeep me' })
    const toArchive = await assignSpec(dir, config, 'spec:unassigned-pick-a-worker', 'agent-archive')
    assert.equal(toArchive.key, 'spec:agent-archive-pick-a-worker')
    const text = readFileSync(join(dir, 'tasks', 'agent-archive-pick-a-worker.md'), 'utf8')
    assert.equal(splitSpec(text).head, '# Agent Archive\nYou review.')
    assert.ok(splitSpec(text).body.includes('## Goal\nKeep me'))
    const back = await assignSpec(dir, config, toArchive.key, null)
    assert.equal(back.key, 'spec:unassigned-pick-a-worker')
    assert.deepEqual(readdirSync(join(dir, 'tasks')), ['unassigned-pick-a-worker.md'])
    await assert.rejects(() => assignSpec(dir, config, 'spec:unassigned-pick-a-worker', 'ghost'), /no agent/)
  }))

test('priority and review lines', () =>
  withFolder(async (dir) => {
    const { key } = await createSpec(dir, config, { title: 'Ship', priority: 'P3', agentId: 'agent-a', brief: '## Goal\nGo' })
    const file = join(dir, 'tasks', 'agent-a-ship.md')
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
    const { key } = await createSpec(dir, config, { title: 'Wrap', priority: 'P2', agentId: 'agent-a', brief: '## Goal\nGo' })
    const line = await appendReview(dir, key, 'Changes requested', 'Fix these:\r\n1. The header wraps.\n\n2. Copy is missing.\n   - on the branch row\n', new Date('2026-11-09T10:30:00Z'))
    assert.equal(line, 'Changes requested — 2026-11-09 10:30 UTC (user via Orchestra Board). Fix these:\n  1. The header wraps.\n  2. Copy is missing.\n     - on the branch row')
    assert.ok(readFileSync(join(dir, 'tasks', 'agent-a-wrap.md'), 'utf8').endsWith(`## Review\n${line}\n`))
  }))

test('a hand-back builds the Changes requested and Rework lines as two appendReview calls would, in one text', () =>
  withFolder(async (dir) => {
    const now = new Date('2026-11-09T10:30:00Z')
    const rework = 'Agent A continues with the changes above: amend the task\'s commit, add no commit.'
    const cases = [
      {
        name: 'agent-a-pair-review',
        spec: '# Task: Ship\n\n**Priority:** P2\n\n## Goal\nGo\n\n## Review\nApproved — 2026-11-08 14:00 UTC (user via Orchestra Board).\n',
        note: 'Fix the header.'
      },
      { name: 'agent-a-pair-no-review', spec: '# Task: Ship\n\n**Priority:** P2\n\n## Goal\nGo\n', note: 'Fix the header.' },
      {
        name: 'agent-a-pair-note',
        spec: '# Task: Ship\n\n**Priority:** P2\n\n## Goal\nGo\n',
        note: 'Fix these:\r\n1. The header wraps.\n\n2. Copy is missing.\n   - on the branch row\n'
      }
    ]
    for (const entry of cases) {
      const key = `spec:${entry.name}`
      const file = join(dir, 'tasks', `${entry.name}.md`)
      writeFileSync(file, entry.spec)
      const asked = await appendReview(dir, key, 'Changes requested', entry.note, now)
      const reworked = await appendReview(dir, key, 'Rework', rework, now)
      const built = withReviewPair(entry.spec, entry.note, rework, now)
      assert.equal(built.text, readFileSync(file, 'utf8'))
      assert.deepEqual(built.lines, [asked, reworked])
    }
  }))

test('the orca CLI next to the app comes first, never the app itself', () => {
  const app = join(mkdtempSync(join(tmpdir(), 'orchestra-app-')), 'Orca.exe')
  return runWithCleanup(() => {
    const bin = join(app, '..', 'resources', 'bin')
    mkdirSync(bin, { recursive: true })
    writeFileSync(join(bin, 'orca.exe'), '')
    assert.deepEqual(orcaCandidates(app, 'win32'), [join(bin, 'orca.exe'), 'orca'])
    assert.deepEqual(orcaCandidates(join(tmpdir(), 'nowhere', 'Orca.exe'), 'win32'), ['orca'])
  }, () => removeTempFolder(join(app, '..')))
})

test('a review spec carries the reviewer prompts, links back to the card and quotes the report read-only', () =>
  withFolder(async (dir) => {
    const target = {
      name: 'agent-a-add-login',
      specFile: 'tasks/agent-a-add-login.md',
      title: 'Add login',
      priority: 'P1' as const,
      persona: 'agent-a',
      taskId: 'task_1',
      round: 2,
      reportedFailed: false,
      report: { subject: 'Login added', body: 'Done.\n---\nTests pass.', filesModified: ['apps/api/src/login.ts'] }
    }
    const spec = await createReviewSpec(dir, config, target, 'agent-archive')
    assert.equal(spec.key, 'spec:agent-archive-review-add-login-r2')
    const { head, body } = splitSpec(readFileSync(spec.specPath, 'utf8'))
    assert.ok(head.includes('You review.') && head.includes('# Core rules') === false, 'the reviewer prompt, not the implementer prompt')
    assert.ok(body.includes('**Reviews:** tasks/agent-a-add-login.md (round 2)'))
    assert.ok(body.includes('Implementer: Agent A (Senior Software Engineer); Orca task task_1.'))
    assert.ok(body.includes('> ***'), 'a --- line in the report cannot split the spec')
    assert.ok(body.includes('**Read-only:**'))
    assert.ok(body.includes('`apps/api/src/login.ts`'))
    assert.equal(body.split(LONG_CHECKS_RULE).length - 1, 1, 'the review spec carries the shared rule once')
    assert.equal(body.split(REPORT_FILE_RULE).length - 1, 1, 'the review spec carries the report-file rule once')
    assert.equal(body.split(STOP_PROCESSES_RULE).length - 1, 1, 'the review spec carries the rule on stopping processes once')
    const again = await createReviewSpec(dir, config, target, 'agent-archive')
    assert.notEqual(again.key, spec.key, 'a second review of the same round gets its own file')
    await assert.rejects(() => createReviewSpec(dir, config, target, 'ghost'), /no agent/)

    // Every review checks two axes, whatever the reviewer's prompt says.
    assert.ok(body.includes(`## How to review\n${REVIEW_AXES.join('\n')}\n`))
    assert.match(body, /- \*\*Spec:\*\* .*missing or only partly done, behaviour nobody asked for, and requirements that look done but are wrong\. Quote the acceptance criterion each finding is about\./)
    assert.match(body, /- \*\*Standards:\*\* .*CLAUDE\.md, AGENTS\.md, CONTRIBUTING\.md, CODING_STANDARDS\.md and docs\/.*unclear names, duplicated logic, speculative generality .*scattered edits for one change\. A rule the repository documents always wins over this baseline\./)
    assert.match(body, /## Deliverables\n- A verdict first .*tagged `\[spec\]` or `\[standards\]` and has a severity .*a file, a line and a concrete scenario/)
    assert.ok(body.includes('the branch it left (`git merge-base` finds where), plus any uncommitted change'), 'no base known: the reviewer finds it')
    const named = readFileSync((await createReviewSpec(dir, config, { ...target, diff: { base: 'main', branch: 'orchestra/agent-a-add-login' } }, 'agent-archive')).specPath, 'utf8')
    assert.ok(named.includes('- The change: `git diff main...orchestra/agent-a-add-login` (the commits of the task\'s branch since it left `main`), plus any uncommitted change'))
    // The board's own review text names no agent and no team: only the spec's data does.
    for (const name of config.agents.flatMap((agent) => [agent.id, agent.name])) {
      assert.ok(![...REVIEW_AXES, REVIEW_FINDINGS].some((line) => line.toLowerCase().includes(name.toLowerCase())), name)
    }
  }))

test('only a round reported as failed asks the reviewer to say whether the change caused the failure', () =>
  withFolder(async (dir) => {
    const target = {
      name: 'agent-a-update-docs',
      specFile: 'tasks/agent-a-update-docs.md',
      title: 'Update docs',
      priority: 'P1' as const,
      persona: 'agent-a',
      taskId: 'task_1',
      round: 1,
      report: { subject: 'Docs updated', body: 'The docs are ready.', filesModified: ['README.md'] }
    }
    const failed = await createReviewSpec(dir, config, { ...target, reportedFailed: true }, 'agent-archive')
    const completed = await createReviewSpec(dir, config, { ...target, reportedFailed: false }, 'agent-archive')
    const failedBrief = readFileSync(failed.specPath, 'utf8')
    const completedBrief = readFileSync(completed.specPath, 'utf8')
    const note = '- The worker reported the round as failed. Check whether what failed comes from the change or from outside it (for example, a check that also fails on the base branch). Say which in the verdict.'
    const criterion = '- [ ] The verdict says whether what the worker reported as failing comes from the change.'
    const context = failedBrief.split('\n## Context\n')[1]?.split('\n## ')[0]
    const criteria = failedBrief.split('\n## Acceptance criteria\n')[1]?.split('\n## ')[0]
    assert.ok(context?.includes(`> The docs are ready.\n\n${note}\n`))
    assert.ok(criteria?.split('\n').includes(criterion))
    assert.equal(completedBrief, failedBrief.replace(`${note}\n`, '').replace(`${criterion}\n`, ''))
  }))

test("a review spec names the worker's full report file as the board knew it, and has no line without one", () =>
  withFolder(async (dir) => {
    const target = {
      name: 'agent-a-add-login',
      specFile: 'tasks/agent-a-add-login.md',
      title: 'Add login',
      priority: 'P1' as const,
      persona: 'agent-a',
      taskId: 'task_1',
      round: 1,
      reportedFailed: false,
      report: { subject: 'Login added', body: 'The full report is in report.md.', filesModified: ['src/login.ts'] }
    }
    const path = '/tmp/agent-run/report.md'
    const kept = { path, relative: false, copy: 'kept' as const }
    const keptLine = `- The worker's full report file: \`${path}\` (read-only; it is the Markdown the worker wrote, and it holds the evidence the report's excerpt leaves out).`
    const named = readFileSync((await createReviewSpec(dir, config, { ...target, fullReport: kept }, 'agent-archive')).specPath, 'utf8')
    assert.deepEqual(fullReportLine(kept), [keptLine], 'one helper says it, and the board kept a copy')
    assert.ok(named.includes(`- The worker's report: **Login added**\n${keptLine}\n`), 'the line is next to the report subject')
    // The file gone as the worker reported: the excerpt is of the report, and the agent is not sent to look for the file.
    const gone = { path, relative: false, copy: 'gone' as const }
    const goneLine = fullReportLine(gone)[0]
    const goneSpec = readFileSync((await createReviewSpec(dir, config, { ...target, fullReport: gone }, 'agent-archive')).specPath, 'utf8')
    assert.ok(goneSpec.includes(goneLine))
    assert.ok(goneLine.endsWith("so only the report's excerpt is here: do not go looking for the file."), 'the end says what is left')
    assert.ok(!goneSpec.includes('is left of it'), 'the excerpt is of the report, not of the file')
    // The board kept no copy: the file may be gone, and the agent knows before it looks.
    const uncopied = { path, relative: false, copy: 'none' as const }
    const uncopiedLine = `- The worker's full report file: \`${path}\` (read-only; the board kept no copy of it, so it may be gone; when it is there, it holds the evidence the report's excerpt leaves out).`
    assert.deepEqual(fullReportLine(uncopied), [uncopiedLine], 'a copy the board kept none of says the file may be gone')
    const uncopiedSpec = readFileSync((await createReviewSpec(dir, config, { ...target, fullReport: uncopied }, 'agent-archive')).specPath, 'utf8')
    assert.ok(uncopiedSpec.includes(uncopiedLine))
    // A path the board could not resolve is said as it is, whatever the board has of the file.
    const relativeLine = `- The worker's full report file: it named \`notes/report.md\`, which was not an absolute path and had no worktree to be read in, so the board cannot say where the file is; only the report's excerpt is here.`
    for (const copy of ['kept', 'gone', 'none'] as const) assert.deepEqual(fullReportLine({ path: 'notes/report.md', relative: true, copy }), [relativeLine], `a relative path reads the same with ${copy}`)
    // Nothing in any variant points above or below it: a triage spec puts it after the excerpt, a review spec before it.
    for (const line of [keptLine, goneLine, uncopiedLine, relativeLine]) assert.ok(!/\b(above|below)\b/i.test(line))
    // A report that names no file: the spec as it was.
    const plain = readFileSync((await createReviewSpec(dir, config, target, 'agent-archive')).specPath, 'utf8')
    assert.ok(!plain.includes("The worker's full report file"))
    assert.equal(plain, named.replace(`${keptLine}\n`, ''))
  }))

test('a review of a card left under its agent\'s old ID is named from its slug, and links the card\'s spec', () =>
  withFolder(async (dir) => {
    const renamed: TeamConfig = { ...config, renamed: { 'writer-old': 'agent-a' } }
    const target = {
      name: 'writer-old-add-login',
      specFile: 'tasks/writer-old-add-login.md',
      title: 'Add login',
      priority: 'P1' as const,
      persona: 'agent-a',
      taskId: 'task_1',
      round: 2,
      reportedFailed: false,
      report: { subject: 'Login added', body: 'Done.', filesModified: [] }
    }
    const spec = await createReviewSpec(dir, renamed, target, 'agent-archive')
    assert.equal(basename(spec.specPath), 'agent-archive-review-add-login-r2.md')
    assert.match(readFileSync(spec.specPath, 'utf8'), /^\*\*Reviews:\*\* tasks\/writer-old-add-login\.md \(round 2\)$/m, 'the link names the card\'s spec as it is')
  }))

test('an answer spec for a card left under its agent\'s old ID is named from its slug, with no old ID', () =>
  withFolder(async (dir) => {
    const renamed: TeamConfig = { ...config, renamed: { 'writer-old': 'agent-a' } }
    const target = { name: 'writer-old-ship-it', specFile: 'tasks/writer-old-ship-it.md', title: 'Ship it', priority: 'P1' as const, worker: 'agent-a' }
    const spec = await createAnswerSpec(dir, renamed, target, 'agent-archive', {
      question: { n: 2, text: 'Which port?', thing: 'The API port', recommends: 'PORT', line: '- [ready-for-human] Which port? — PORT' },
      answer: 'Use PORT.',
      openCards: [],
      outOfScope: [],
      code: { path: null, checkout: false }
    })
    assert.equal(basename(spec.specPath), 'agent-archive-answer-ship-it-q2.md')
    const body = readFileSync(spec.specPath, 'utf8')
    assert.match(body, /^\*\*Answers:\*\* tasks\/writer-old-ship-it\.md \(question 2\)$/m)
    assert.equal(body.split(LONG_CHECKS_RULE).length - 1, 1, 'the answer spec carries the shared rule once')
    assert.equal(body.split(REPORT_FILE_RULE).length - 1, 1, 'the answer spec carries the report-file rule once')
    assert.equal(body.split(STOP_PROCESSES_RULE).length - 1, 1, 'the answer spec carries the rule on stopping processes once')
  }))

test('launch flags come from team.json, and the lead is never started', () => {
  const [agentA] = config.agents
  assert.deepEqual(launchFlags(agentA), ['--agent', 'claude', '--model', 'm'])
  assert.deepEqual(launchFlags({ ...agentA, effort: 'xhigh' }), ['--agent', 'claude', '--model', 'm', '--effort', 'xhigh'])
  assert.deepEqual(launchFlags({ ...agentA, model: null, effort: 'xhigh' }), ['--agent', 'claude'], 'Orca refuses --effort without --model')
  assert.deepEqual(launchFlags({ ...agentA, agent: 'pi', model: 'provider-a/model-1', effort: 'high' }, 'orca'), ['--agent', 'pi', '--model', 'provider-a/model-1', '--effort', 'high'])
  assert.deepEqual(launchFlags({ ...agentA, agent: 'pi', model: null, effort: 'high' }, 'orca'), ['--agent', 'pi'], 'Pi also omits --effort without --model')
  assert.deepEqual(launchSettings({ ...agentA, effort: 'xhigh' }), { cli: 'claude', model: 'm', effort: 'xhigh' })
  assert.deepEqual(launchSettings({ ...agentA, model: null, effort: 'xhigh' }), { cli: 'claude', model: null, effort: null })
  assert.throws(() => launchFlags({ ...agentA, name: 'Krisna', agent: null }), /lead/)
})

test("an agent CLI's own flags for a model and an effort; a CLI without an effort flag starts without it", () => {
  const [agentA] = config.agents
  assert.deepEqual(launchFlags({ ...agentA, effort: 'xhigh' }, 'cli'), ['claude', '--model', 'm', '--effort', 'xhigh'])
  assert.deepEqual(launchFlags({ ...agentA, agent: 'codex', effort: 'high' }, 'cli'), ['codex', '--model', 'm', '-c', 'model_reasoning_effort=high'])
  assert.deepEqual(launchFlags({ ...agentA, agent: 'gemini', effort: 'high' }, 'cli'), ['gemini', '--model', 'm'])
  assert.deepEqual(launchFlags({ ...agentA, model: null }, 'cli'), ['claude'])
  assert.deepEqual(launchFlags({ ...agentA, agent: 'aider', effort: 'high' }, 'cli'), ['aider'], 'a CLI the orchestra-board session does not know gets no flags')
})

test("Start session launches the agent with its model and effort, in the team's workspace, with the first message", () => {
  const [agentA] = config.agents
  const repo = { kind: 'worktree' as const, id: 'repo1::C:/repo', path: 'C:\\repo' }
  const args = sessionLaunchArgs({ ...agentA, effort: 'xhigh' }, repo, 'You are Agent A. Topic: plan')
  const flag = (name: string) => args[args.indexOf(name) + 1]
  assert.deepEqual(args.slice(0, 2), ['agent', 'launch'])
  assert.deepEqual([flag('--agent'), flag('--model'), flag('--effort')], ['claude', 'm', 'xhigh'])
  assert.equal(flag('--worktree'), 'path:C:/repo')
  assert.equal(flag('--surface'), 'terminal')
  assert.equal(flag('--prompt'), 'You are Agent A. Topic: plan')
  assert.ok(!sessionLaunchArgs(agentA, repo, 'x').includes('--effort'))
})

test('Start session names a folder workspace by its id and a git worktree by its path', () => {
  assert.equal(sessionWorkspaceSelector({ kind: 'worktree', id: 'repo1::C:/repo', path: 'C:\\repo' }), 'path:C:/repo')
  assert.equal(sessionWorkspaceSelector({ kind: 'folder', id: 'f1', path: 'C:\\notes' }), 'folder:f1')
  assert.equal(sessionWorkspaceSelector({ kind: 'folder', id: 'folder:f1', path: 'C:\\notes' }), 'folder:f1', 'an id with its prefix keeps it')
})

test('a Start session launch Orca could not confirm is resumed with --retry-launch, never launched again', async () => {
  const calls: string[][] = []
  let answer: () => unknown = () => ({})
  setOrcaRunner(async (args) => {
    calls.push(args)
    return answer()
  })
  try {
    const args = ['agent', 'launch', '--agent', 'claude', '--prompt', 'hi']
    answer = () => {
      throw new OrcaError('Orca could not confirm the launch outcome', { data: { operationId: '1760000000000-abc' } })
    }
    await assert.rejects(launchSession({}, 'agent-a/w1', args), /may be running already: check the workspace's tabs.*--retry-launch 1760000000000-abc/)
    answer = () => {
      throw new OrcaError('timed out', { timedOut: true })
    }
    await assert.rejects(launchSession({}, 'agent-a/w1', [...args.slice(0, -1), 'changed topic']), /may be running already/) // a timed-out replay keeps the operationId
    answer = () => ({})
    assert.deepEqual(await launchSession({}, 'agent-a/w1', ['ignored']), { retried: true })
    assert.deepEqual(calls[1], [...args, '--retry-launch', '1760000000000-abc'], 'the same command, with the operationId')
    assert.deepEqual(calls[2], calls[1])
    assert.deepEqual(await launchSession({}, 'agent-a/w1', args), { retried: false }, 'a confirmed launch is forgotten')
    assert.deepEqual(calls[3], args)
  } finally {
    setOrcaRunner(null)
  }
})

test('a Start session launch that times out without an operationId says the session may have started', async () => {
  setOrcaRunner(async () => {
    throw new OrcaError('killed', { timedOut: true })
  })
  try {
    await assert.rejects(launchSession({}, 'agent-b/w1', ['agent', 'launch']), /did not answer within 60 s, and the session may have started anyway: check the workspace's tabs/)
  } finally {
    setOrcaRunner(null)
  }
})

test('runs the board started are kept in state/orchestra-runs.json', () =>
  withFolder(async (dir) => {
    assert.deepEqual(await readRuns(dir), [])
    await recordRun(dir, { runId: 'run_1', taskId: 'task_1', dispatchId: 'd_1', key: 'spec:agent-a-x', agent: 'agent-a', kind: 'work' }, new Date('2026-11-08T00:00:00Z'))
    await recordRun(dir, { runId: 'run_2', taskId: 'task_2', dispatchId: 'd_2', key: 'spec:agent-archive-review-x', agent: 'agent-archive', kind: 'review', model: 'm', effort: 'high' })
    const runs = await readRuns(dir)
    assert.deepEqual(runs.map((run) => run.taskId), ['task_1', 'task_2'])
    assert.deepEqual([runs[1].model, runs[1].effort], ['m', 'high'], 'what the start ran with')
    assert.equal(runs[0].startedAt, '2026-11-08T00:00:00.000Z')
    writeFileSync(join(dir, 'state', 'orchestra-runs.json'), 'not json')
    assert.deepEqual(await readRuns(dir), [])
  }))

const runRecord = (patch: Partial<RecordedRun>): RecordedRun => ({ runId: 'run_board', taskId: 't', dispatchId: 'ctx', key: 'spec:a-x', agent: 'a', kind: 'work', startedAt: '2026-11-09T00:00:00.000Z', ...patch })
const newRun = (n: number): Omit<RecordedRun, 'startedAt'> => ({ runId: 'run_board', taskId: `task_new_${n}`, dispatchId: `ctx_new_${n}`, key: `spec:a-new-${n}`, agent: 'a', kind: 'work' })
const runsFile = (dir: string) => join(dir, 'state', 'orchestra-runs.json')
const seedRuns = (dir: string, runs: RecordedRun[]) => {
  mkdirSync(join(dir, 'state'), { recursive: true })
  writeFileSync(runsFile(dir), JSON.stringify({ runs }))
}
const stateFiles = (dir: string) => readdirSync(join(dir, 'state')).sort()

test('two run records written at the same time both end up in the file', () =>
  withFolder(async (dir) => {
    await Promise.all([recordRun(dir, newRun(1)), recordRun(dir, newRun(2))])
    assert.deepEqual((await readRuns(dir)).map((run) => run.taskId).sort(), ['task_new_1', 'task_new_2'])
  }))

test('a run record and a consult verdict written at the same time both take effect', () =>
  withFolder(async (dir) => {
    seedRuns(dir, [runRecord({ taskId: 'task_work' }), runRecord({ taskId: 'task_consult', kind: 'consult', key: 'spec:b-consult-x', agent: 'b', verdict: null })])
    await Promise.all([recordRun(dir, newRun(1)), setRunVerdict(dir, 'task_consult', 'approve')])
    const runs = await readRuns(dir)
    assert.deepEqual(runs.map((run) => run.taskId), ['task_work', 'task_consult', 'task_new_1'])
    assert.equal(runs[1].verdict, 'approve')
    assert.equal(runs[0].verdict, undefined, "another record's verdict stays as it was")
  }))

test('a run record and an agent rename written at the same time both take effect', () =>
  withFolder(async (dir) => {
    seedRuns(dir, [runRecord({ taskId: 'task_old', key: 'spec:old-x', agent: 'old' }), runRecord({ taskId: 'task_other', key: 'spec:b-y', agent: 'b' })])
    await Promise.all([recordRun(dir, newRun(1)), renameRunRecords(dir, new Map([['old-x', 'fresh-x']]), 'old', 'fresh')])
    const runs = await readRuns(dir)
    assert.deepEqual(runs.map((run) => [run.taskId, run.key, run.agent]), [
      ['task_old', 'spec:fresh-x', 'fresh'],
      ['task_other', 'spec:b-y', 'b'],
      ['task_new_1', 'spec:a-new-1', 'a']
    ])
  }))

test('a run record written at the same time as a removal is kept, and the removed records are gone', () =>
  withFolder(async (dir) => {
    for (const recordFirst of [true, false]) {
      seedRuns(dir, [runRecord({ taskId: 'task_gone', key: 'spec:gone-x' }), runRecord({ taskId: 'task_gone_2', key: 'spec:other-key' }), runRecord({ taskId: 'task_stays', key: 'spec:stays-x' })])
      const record = () => recordRun(dir, newRun(1))
      const drop = () => dropRunRecords(dir, new Set(['spec:gone-x']), new Set(['task_gone_2']))
      const [first, second] = await Promise.all(recordFirst ? [record(), drop()] : [drop(), record()])
      assert.equal(recordFirst ? second : first, 2, 'the count of dropped records')
      assert.deepEqual((await readRuns(dir)).map((run) => run.taskId), ['task_stays', 'task_new_1'])
    }
  }))

test('a run record change whose write fails does not stop the next one', () =>
  withFolder(async (dir) => {
    const broken = join(dir, 'broken-team')
    mkdirSync(broken)
    writeFileSync(join(broken, 'state'), 'a file where the state folder should be')
    const [failed, written] = await Promise.allSettled([recordRun(broken, newRun(1)), recordRun(dir, newRun(2))])
    assert.equal(failed.status, 'rejected')
    assert.equal(written.status, 'fulfilled')
    assert.deepEqual((await readRuns(dir)).map((run) => run.taskId), ['task_new_2'])
    await recordRun(dir, newRun(3))
    assert.deepEqual((await readRuns(dir)).map((run) => run.taskId), ['task_new_2', 'task_new_3'], 'and the queue goes on')
  }))

test('after a burst of run record writes the file parses and the state folder holds no temporary file', () =>
  withFolder(async (dir) => {
    seedRuns(dir, [runRecord({ taskId: 'task_consult', kind: 'consult', key: 'spec:b-consult-x', agent: 'b' }), runRecord({ taskId: 'task_gone', key: 'spec:gone-x', agent: 'old' })])
    const burst: Promise<unknown>[] = []
    for (let n = 1; n <= 20; n += 1) burst.push(recordRun(dir, newRun(n)))
    burst.push(setRunVerdict(dir, 'task_consult', 'request-changes'), renameRunRecords(dir, new Map([['gone-x', 'kept-x']]), 'old', 'fresh'), dropRunRecords(dir, new Set(['spec:nothing']), new Set(['task_nothing'])))
    await Promise.all(burst)
    const parsed = JSON.parse(readFileSync(runsFile(dir), 'utf8')) as { runs: RecordedRun[] }
    assert.equal(parsed.runs.length, 22, 'no record was lost')
    assert.equal(parsed.runs[0].verdict, 'request-changes')
    assert.deepEqual([parsed.runs[1].key, parsed.runs[1].agent], ['spec:kept-x', 'fresh'])
    assert.deepEqual(stateFiles(dir), ['orchestra-runs.json'])
  }))

test('each run record change puts a new file in place, not the earlier file rewritten', () =>
  withFolder(async (dir) => {
    const ino = () => statSync(runsFile(dir), { bigint: true }).ino
    const seed = () => seedRuns(dir, [runRecord({ taskId: 'task_consult', kind: 'consult', key: 'spec:b-consult-x', agent: 'old' }), runRecord({ taskId: 'task_gone', key: 'spec:gone-x', agent: 'old' })])
    const whole = async (what: string, write: () => Promise<unknown>) => {
      seed()
      const before = ino()
      await write()
      assert.notEqual(ino(), before, `${what} left a new file at the run records' path`)
    }
    await whole('a recordRun', () => recordRun(dir, newRun(1)))
    await whole('a setRunVerdict', () => setRunVerdict(dir, 'task_consult', 'approve'))
    await whole('a renameRunRecords', () => renameRunRecords(dir, new Map([['gone-x', 'kept-x']]), 'old', 'fresh'))
    await whole('a dropRunRecords', () => dropRunRecords(dir, new Set(['spec:gone-x']), new Set(['task_gone'])))
    assert.deepEqual(stateFiles(dir), ['orchestra-runs.json'], 'no temporary file is left')
  }))

test('writeWhole whose rename fails for good throws, leaves no temporary file and keeps the earlier file', () =>
  withFolder(async (dir) => {
    const file = join(dir, 'state', 'whole.json')
    await writeWhole(file, 'earlier')
    let tries = 0
    const refused = async () => {
      tries += 1
      throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
    }
    await assert.rejects(writeWhole(file, 'later', refused), /disk full/)
    assert.equal(tries, 1, 'only a refusal for a moment is tried again')
    assert.equal(readFileSync(file, 'utf8'), 'earlier')
    assert.deepEqual(stateFiles(dir), ['whole.json'])
  }))

test('writeWhole gives up on a rename refused every time, after a few tries within about a second', () =>
  withFolder(async (dir) => {
    const file = join(dir, 'state', 'whole.json')
    await writeWhole(file, 'earlier')
    let tries = 0
    const refused = async () => {
      tries += 1
      throw Object.assign(new Error('busy'), { code: 'EBUSY' })
    }
    const started = Date.now()
    await assert.rejects(writeWhole(file, 'later', refused), /busy/)
    assert.ok(tries > 2 && tries <= 10, `tried ${tries} times`)
    assert.ok(Date.now() - started < 3000, 'it does not wait for long')
    assert.equal(readFileSync(file, 'utf8'), 'earlier')
    assert.deepEqual(stateFiles(dir), ['whole.json'])
  }))

test('a rename refused once is tried again, and the change is written', () =>
  withFolder(async (dir) => {
    for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
      const file = join(dir, 'state', `${code}.json`)
      let tries = 0
      const refusedOnce = async (from: string, to: string) => {
        tries += 1
        if (tries === 1) throw Object.assign(new Error(`${code}: operation not permitted`), { code })
        await renameFile(from, to)
      }
      await writeWhole(file, 'written', refusedOnce)
      assert.equal(tries, 2, code)
      assert.equal(readFileSync(file, 'utf8'), 'written', code)
    }
    assert.deepEqual(stateFiles(dir), ['EACCES.json', 'EBUSY.json', 'EPERM.json'], 'no temporary file is left')
  }))

test("the sweep's match accepts the temporary name writeWhole really writes", () =>
  withFolder(async (dir) => {
    const file = join(dir, 'state', 'orchestra-board.json')
    let temporary = ''
    await writeWhole(file, 'text', async (from, to) => {
      temporary = from
      await renameFile(from, to)
    })
    assert.ok(temporary, 'writeWhole renamed a temporary file into place')
    assert.ok(isWriteWholeTemp(basename(temporary)), `${basename(temporary)} is one of writeWhole's temporary files`)
  }))

test('a spec write puts a new file in place, so a read never sees the earlier file rewritten in place', () =>
  withFolder(async (dir) => {
    const { key } = await createSpec(dir, config, { title: 'Whole', priority: 'P3', agentId: 'agent-a', brief: '## Goal\nGo' })
    const file = join(dir, 'tasks', 'agent-a-whole.md')
    const ino = (path: string) => statSync(path, { bigint: true }).ino
    const whole = async (what: string, write: () => Promise<unknown>) => {
      const before = ino(file)
      await write()
      assert.notEqual(ino(file), before, `${what} left a new file at the spec's path`)
    }
    await whole('a priority change', () => setPriority(dir, key, 'P1'))
    await whole('an approve', () => appendReview(dir, key, 'Approved', 'Looks good', new Date('2026-11-10T09:00:00Z')))
    await whole('a hand-back', () => appendReviewPair(dir, key, 'Fix the header', reworkLine('Agent A'), new Date('2026-11-10T10:00:00Z')))
    const text = readFileSync(file, 'utf8')
    assert.ok(text.includes('**Priority:** P1'), 'the priority change is in the spec')
    assert.ok(text.includes('Approved — 2026-11-10 09:00 UTC (user via Orchestra Board). Looks good'), 'the approve is in the spec')
    assert.ok(text.includes('Changes requested — 2026-11-10 10:00 UTC (user via Orchestra Board). Fix the header'), 'the hand-back is in the spec')
    assert.ok(text.includes('Rework — 2026-11-10 10:00 UTC (user via Orchestra Board). Agent A continues with the changes above'), 'the rework line is in the spec')

    const open = await createSpec(dir, config, { title: 'Open', priority: 'P2', agentId: null, brief: '## Goal\nGo' })
    const openFile = join(dir, 'tasks', 'unassigned-open.md')
    const openInode = ino(openFile)
    const assigned = await assignSpec(dir, config, open.key, 'agent-archive')
    assert.equal(assigned.key, 'spec:agent-archive-open')
    const assignedFile = join(dir, 'tasks', 'agent-archive-open.md')
    assert.notEqual(ino(assignedFile), openInode, 'assigning wrote a new file, then renamed it')
    const assignedText = readFileSync(assignedFile, 'utf8')
    assert.ok(assignedText.startsWith('# Agent Archive\nYou review.\n\n---\n\n# Task: Open'), 'the assign wrote the new head above the brief')
    assert.ok(assignedText.includes('## Goal\nGo'), 'the assign kept the brief')

    const archiveInode = ino(assignedFile)
    const back = await assignSpec(dir, config, assigned.key, null)
    assert.equal(back.key, 'spec:unassigned-open')
    const backFile = join(dir, 'tasks', 'unassigned-open.md')
    assert.notEqual(ino(backFile), archiveInode, 'unassigning wrote a new file, then renamed it')
    const backText = readFileSync(backFile, 'utf8')
    assert.ok(backText.startsWith('---\n\n# Task: Open'), 'the unassign wrote the spec with no agent prompt')
    assert.ok(!backText.includes('You review.'), 'the old agent prompt is gone')
    assert.ok(backText.includes('## Goal\nGo'), 'the unassign kept the brief')
  }))

test('the rework rules section is written whole too', () =>
  withFolder(async (dir) => {
    const { key } = await createSpec(dir, config, { title: 'Rules', priority: 'P2', agentId: 'agent-a', brief: '## Goal\nGo' })
    const file = join(dir, 'tasks', 'agent-a-rules.md')
    const before = statSync(file, { bigint: true }).ino
    await writeWorkRules(dir, key, '## Consults and commits\n\nCommit once.')
    assert.notEqual(statSync(file, { bigint: true }).ino, before, 'the rules section left a new file at the spec\'s path')
    assert.ok(readFileSync(file, 'utf8').includes('## Consults and commits\n\nCommit once.'))
  }))

test('a spec write whose rename is refused every try still writes the text, and leaves no temporary file', () =>
  withFolder(async (dir) => {
    const { key } = await createSpec(dir, config, { title: 'Held', priority: 'P2', agentId: 'agent-a', brief: '## Goal\nGo' })
    const file = join(dir, 'tasks', 'agent-a-held.md')
    const before = statSync(file, { bigint: true }).ino
    const refused = async () => {
      throw Object.assign(new Error('busy'), { code: 'EBUSY' })
    }
    await writeSpecWhole(file, `${readFileSync(file, 'utf8')}\nlater\n`, refused)
    assert.ok(readFileSync(file, 'utf8').endsWith('\nlater\n'), 'the spec holds the new text')
    assert.equal(statSync(file, { bigint: true }).ino, before, 'the fallback wrote the earlier file in place')
    assert.deepEqual(readdirSync(join(dir, 'tasks')), ['agent-a-held.md'], 'no temporary file is left in tasks/')
  }))

test('a start goes to the board Run as the board terminal, never to whichever session is current', () => {
  const [agentA] = config.agents
  const args = workerStartArgs({ agent: { ...agentA, effort: 'xhigh' }, specPath: 'C:\\team\\tasks\\agent-a-x.md', title: 'Add login', worktree: worktreeSelector(null, 'C:\\repo'), home: { terminal: 'term_board', runId: 'run_board' } })
  const flag = (name: string) => args[args.indexOf(name) + 1]
  assert.deepEqual(args.slice(0, 2), ['orchestration', 'worker-start'])
  assert.equal(flag('--run'), 'run_board')
  assert.equal(flag('--from'), 'term_board')
  assert.equal(flag('--worktree'), 'path:C:/repo')
  assert.equal(flag('--task-title'), 'Agent A: Add login')
  assert.equal(flag('--effort'), 'xhigh')
  assert.ok(args.includes('--keep-open'), 'the session stays open after the agent reports, until the card is Done')
  assert.ok(Number(flag('--timeout-ms')) < 110_000, 'the start fits in the editor request timeout')
})

test('a start in an open terminal names the terminal and its worktree, and no agent, model or effort', () => {
  const [agentA] = config.agents
  const args = workerStartArgs({ agent: { ...agentA, effort: 'xhigh' }, specPath: 'C:\\team\\tasks\\agent-a-x.md', title: 'Add login', worktree: 'branch:orchestra/agent-a-x', home: { terminal: 'term_board', runId: 'run_board' }, terminal: 'term_worker' })
  const flag = (name: string) => args[args.indexOf(name) + 1]
  assert.equal(flag('--terminal'), 'term_worker')
  assert.equal(flag('--worktree'), 'branch:orchestra/agent-a-x')
  for (const name of ['--agent', '--model', '--effort']) assert.ok(!args.includes(name), name)
  assert.equal(flag('--spec-file'), 'C:\\team\\tasks\\agent-a-x.md')
  assert.ok(args.includes('--keep-open'))
})

test('a bot handoff sends the spec to bot:<name> as a handoff, never a worker-start', () => {
  const args = botSendArgs({ botName: 'Senior Software Enginer', title: 'Add login', body: '# Task: Add login', home: { terminal: 'term_board', runId: 'run_board' } })
  const flag = (name: string) => args[args.indexOf(name) + 1]
  assert.deepEqual(args.slice(0, 4), ['orchestration', 'send', '--to', 'bot:Senior Software Enginer'])
  assert.equal(flag('--type'), 'handoff')
  assert.equal(flag('--subject'), 'Add login')
  assert.equal(flag('--body'), '# Task: Add login')
  assert.equal(flag('--run'), 'run_board')
  assert.equal(flag('--from'), 'term_board')
  assert.ok(!args.includes('worker-start'), 'a bot start never runs worker-start')
})

test("a bot's handoff body is the spec, then the caller's note, then how to reply with a verdict and the title", () => {
  const spec = '---\r\n\r\n# Task: Add login\r\n\r\n**Priority:** P1\r\n\r\n## Goal\r\nShip it.\r\n\r\n'
  const plain = botHandoffBody(spec, 'Add login')
  assert.ok(plain.startsWith('---\n\n# Task: Add login\n\n**Priority:** P1\n\n## Goal\nShip it.\n\n## Reporting back to Orchestra Board\n'), 'the spec comes first, as the file holds it')
  assert.ok(!plain.includes('## Note from Orchestra Board'), 'no note section without a note')
  assert.ok(plain.includes("`orca orchestration reply --id <this message's id> --body <reply>`"), 'the bot replies to the handoff message itself')
  assert.ok(plain.includes('first line starts with its verdict, one of: Approved, Merged, Closed, Changes requested, Interim, Rework.'), 'the verdicts botReplyVerdict reads')
  assert.ok(plain.includes('names this card\'s title: "Add login".'), 'the reply names the card, so a bot with several cards can be placed')
  assert.ok(plain.endsWith('leaves the card as it is.\n'))

  const withNote = botHandoffBody(spec, 'Add login', { subject: 'Changes requested', body: 'The header wraps on narrow screens.\r\nFix it in this round.' })
  const note = withNote.indexOf('## Note from Orchestra Board: Changes requested\n\nThe header wraps on narrow screens.\nFix it in this round.')
  assert.ok(note > withNote.indexOf('Ship it.'), "a rework round's note reaches the bot, after the spec")
  assert.ok(note < withNote.indexOf('## Reporting back to Orchestra Board'), 'the reply instruction stays last')
  assert.equal(botHandoffBody(spec, 'Add login', { subject: 'Empty', body: '  \n ' }), plain, 'an empty note adds nothing')
})

test('bot id helpers tell a bot from an agent and make its file-name prefix', () => {
  assert.ok(isBotId('bot:Name'))
  assert.ok(!isBotId('agent-a'))
  assert.equal(botNameOf('bot:Name'), 'Name')
  assert.equal(botSpecPrefix('Senior Software Enginer'), 'bot-senior-software-enginer')
})

test('an unknown, unreachable or paused bot is refused, never silently replaced', () => {
  const bots = [
    { id: '1', name: 'Bot One', agent: 'claude', paused: false },
    { id: '2', name: 'Paused Bot', agent: 'omp', paused: true }
  ]
  assert.equal(botStartRefusal(bots, [], 'Bot One'), null)
  assert.equal(botStartRefusal(bots, [], 'Missing'), 'There is no bot "Missing".')
  assert.equal(botStartRefusal(bots, ['Bot One'], 'Bot One'), 'The bot "Bot One" is not reachable.')
  assert.equal(botStartRefusal(bots, [], 'Paused Bot'), 'The bot "Paused Bot" is paused.')
})

test('a bot assignee is written as bot:<name> with a slug file-name prefix and no prompt head', () =>
  withFolder(async (dir) => {
    const made = await createSpec(dir, config, { title: 'Add login endpoint', priority: 'P1', agentId: 'bot:Senior Software Enginer', brief: '## Goal\nShip it' })
    assert.equal(made.key, 'spec:bot-senior-software-enginer-add-login-endpoint')
    const text = readFileSync(join(dir, made.specFile), 'utf8')
    assert.ok(text.includes('**Assignee:** bot:Senior Software Enginer'), 'the exact address is in the Assignee line')
    assert.ok(text.startsWith('---\n'), 'a bot has no prompt head')
    assert.ok(!text.includes('# Core rules'), 'no team or agent prompt for a bot')
  }))

test('assigning a bot renames the spec to its slug and writes the Assignee line', () =>
  withFolder(async (dir) => {
    const open = await createSpec(dir, config, { title: 'Pick a worker', priority: 'P2', agentId: null, brief: 'x' })
    const made = await assignSpec(dir, config, open.key, 'bot:Senior Software Enginer')
    assert.equal(made.key, 'spec:bot-senior-software-enginer-pick-a-worker')
    const text = readFileSync(join(dir, 'tasks', 'bot-senior-software-enginer-pick-a-worker.md'), 'utf8')
    assert.ok(text.includes('**Assignee:** bot:Senior Software Enginer'))
  }))

test('markBotStarted writes a Started line under ## Review, not a verdict', () =>
  withFolder(async (dir) => {
    const made = await createSpec(dir, config, { title: 'Add login', priority: 'P1', agentId: 'bot:Bot One', brief: 'x' })
    await markBotStarted(dir, made.key, 'Bot One')
    const text = readFileSync(join(dir, made.specFile), 'utf8')
    assert.ok(/^## Review\nStarted — .*\(Orchestra Board\)\. handed to Bot One$/m.test(text), 'the Started marker names the bot and no verdict')
  }))

test('withAssigneeLine sets, replaces and removes the Assignee line', () => {
  assert.equal(withAssigneeLine('# Task: x\n\n**Priority:** P1\n\nbody', 'bot:A'), '# Task: x\n\n**Priority:** P1\n**Assignee:** bot:A\n\nbody')
  assert.equal(withAssigneeLine('**Assignee:** old\nbody', 'bot:A'), '**Assignee:** bot:A\nbody')
  assert.equal(withAssigneeLine('**Assignee:** old\nbody', null), 'body')
})

test('bot list comes from orca bot list', async () => {
  setOrcaRunner(async (args) => {
    assert.deepEqual(args.slice(0, 2), ['bot', 'list'])
    return { bots: [{ id: '1', name: 'Bot One', agent: 'claude', paused: false }], unreachable: ['Gone'] }
  })
  try {
    const { bots, unreachable } = await listBots({})
    assert.equal(bots.length, 1)
    assert.equal(bots[0].name, 'Bot One')
    assert.equal(bots[0].agent, 'claude')
    assert.deepEqual(unreachable, ['Gone'])
  } finally {
    setOrcaRunner(null)
  }
})

test('startBot sends the handoff and returns no taskId', async () => {
  const sent: string[][] = []
  setOrcaRunner(async (args) => {
    sent.push(args)
    return { runId: 'run_board' }
  })
  try {
    const result = await startBot({}, { botName: 'Bot One', title: 'Add login', body: 'spec', home: { terminal: 'term_board', runId: 'run_board' } })
    assert.equal(result.runId, 'run_board')
    assert.equal(sent.length, 1)
    assert.equal(sent[0][sent[0].indexOf('--to') + 1], 'bot:Bot One')
    assert.equal(sent[0][sent[0].indexOf('--type') + 1], 'handoff')
  } finally {
    setOrcaRunner(null)
  }
})

test("a rework goes to the last work dispatch's terminal while it is open, and to a new agent when it is not", async () => {
  const run = (patch: Partial<RecordedRun>): RecordedRun => ({ runId: 'run_board', taskId: 't', dispatchId: 'ctx_1', key: 'spec:a-x', agent: 'a', kind: 'work', startedAt: '2026-11-09T00:00:00.000Z', ...patch })
  const runs = [
    run({ dispatchId: 'ctx_1' }),
    run({ dispatchId: 'ctx_review', kind: 'review', key: 'spec:b-review-x', agent: 'b' }),
    run({ dispatchId: 'ctx_2', key: 'spec:old-name-x' }),
    run({ dispatchId: 'ctx_other', key: 'spec:a-other' }),
    run({ dispatchId: '', key: 'spec:a-x' })
  ]
  assert.equal(lastRun(runs, 'work', ['spec:a-x', 'spec:old-name-x'])?.dispatchId, 'ctx_2', 'the last start under any of its names, with a dispatch')
  assert.equal(lastRun(runs, 'work', ['spec:a-x'], 'a')?.dispatchId, 'ctx_1')
  assert.equal(lastRun(runs, 'work', ['spec:a-x'], 'c'), null, "another agent's start")
  assert.equal(lastRun(runs, 'review', ['spec:b-review-x'], 'b')?.dispatchId, 'ctx_review')
  assert.equal(lastRun([], 'work', ['spec:a-x']), null)

  assert.equal(openTerminal({ terminal: 'term_1', terminalState: 'retained', liveness: 'live' }), 'term_1')
  assert.equal(openTerminal({ terminal: 'term_1' }), 'term_1')
  assert.equal(openTerminal({ terminal: 'term_1', terminalState: 'released' }), null)
  assert.equal(openTerminal({ terminal: 'term_1', liveness: 'exited' }), null)
  assert.equal(openTerminal({ terminal: null }), null)
  assert.equal(openTerminal(null), null)

  const shows: Record<string, unknown> = { ctx_open: { terminal: 'term_open', terminalState: 'retained', liveness: 'live' }, ctx_gone: { terminal: 'term_gone', terminalState: 'released' } }
  const orca: OrcaCall = async (args) => {
    const shown = shows[args[args.indexOf('--dispatch') + 1]]
    if (!shown) throw new OrcaError('dispatch_not_found', { code: 'dispatch_not_found' })
    return shown
  }
  assert.equal(await dispatchTerminal(orca, 'ctx_open'), 'term_open')
  assert.equal(await dispatchTerminal(orca, 'ctx_gone'), null)
  assert.equal(await dispatchTerminal(orca, 'ctx_unknown'), null, 'a dispatch Orca cannot show has no terminal')
})

test('a refused start in an open terminal starts a new agent; one that may have started does not', () => {
  assert.equal(startsAfresh(new OrcaError('The terminal is being released.', { code: 'terminal_releasing' })), true)
  assert.equal(startsAfresh(new OrcaError('timed out', { timedOut: true })), false)
  assert.equal(startsAfresh(new OrcaError('unknown', { code: 'outcome_unknown' })), false)
  assert.equal(startsAfresh(new OrcaError('failed after the task', { data: { taskId: 'task_9' } })), false)
  assert.equal(startsAfresh(new Error('not from orca')), false)
})

test('every Rework line says to amend the task commit and add none', () => {
  assert.equal(reworkLine('Agent A'), "Agent A continues with the changes above: amend the task's commit, add no commit.")
})

test('a task runs in the checkout, or in the worktree of its branch; the Branch line sits under Priority', () =>
  withFolder(async (dir) => {
    assert.equal(worktreeSelector(null, 'C:\\repo'), 'path:C:/repo')
    assert.equal(worktreeSelector('current', 'C:\\repo'), 'path:C:/repo')
    assert.equal(worktreeSelector('orchestra/agent-a-ship', 'C:\\repo'), 'branch:orchestra/agent-a-ship')
    assert.equal(taskBranchName('agent-a-ship'), 'orchestra/agent-a-ship')
    const { key } = await createSpec(dir, config, { title: 'Ship', priority: 'P2', agentId: 'agent-a', brief: '## Goal\nGo' })
    assert.equal(await readSpecBranch(dir, key), null)
    await setSpecBranch(dir, key, 'orchestra/agent-a-ship')
    assert.equal(await readSpecBranch(dir, key), 'orchestra/agent-a-ship')
    assert.ok(readFileSync(join(dir, 'tasks', 'agent-a-ship.md'), 'utf8').includes('**Priority:** P2\n**Branch:** orchestra/agent-a-ship\n'))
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
const homeInput = (dir: string) => ({ teamFolder: dir, repoRoot: REPO, executable: 'C:\\Orca\\Orca.exe', platform: 'windows' as const })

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
      assert.equal(create[create.indexOf('--shell') + 1], 'cmd.exe', 'on Windows the tab runs cmd, which runs the .cmd it is given')
      assert.equal(create[create.indexOf('--command') + 1], `"${join(dir, 'board-terminal.cmd')}"`, "the board's Node program, through its launcher")
      assert.ok(!create.some((arg) => /pwsh|powershell|\.ps1/i.test(arg)), 'no PowerShell')
      assert.ok(existsSync(join(dir, 'board-terminal.mjs')) && existsSync(join(dir, 'board-terminal.cmd')), 'the program and its launcher are in the team folder')
      assert.deepEqual(state.calls.find((args) => args[1] === 'run-use')?.slice(-2), ['--from', 'term_new'])
    }
  ))

test('on macOS and Linux the board opens its terminal on board-terminal.sh, in the login shell', () =>
  withHomeOrca({ terminals: [], runs: [{ id: 'run_board', coordinator_handle: 'term_gone' }] }, async (dir, state) => {
    await ensureBoardHome({}, { ...homeInput(dir), executable: '/opt/Orca/orca', platform: 'posix' })
    const create = state.calls.find((args) => args[1] === 'create') ?? []
    assert.ok(!create.includes('--shell'), 'Orca starts the login shell there')
    assert.equal(create[create.indexOf('--command') + 1], `sh '${join(dir, 'board-terminal.sh')}'`)
    assert.ok(!create.some((arg) => /pwsh|powershell|\.ps1/i.test(arg)), 'no PowerShell')
  }))

test('a board terminal left in the checkout is reused whatever program it runs, and nothing is written for a new one', () =>
  withHomeOrca({ terminals: [boardTab('term_existing')], runs: [{ id: 'run_board', coordinator_handle: 'term_existing' }] }, async (dir, state) => {
    assert.deepEqual(await ensureBoardHome({}, homeInput(dir)), { terminal: 'term_existing', runId: 'run_board' })
    assert.ok(!commands(state).includes('terminal create'), 'no new tab')
    assert.deepEqual(closed(state), [], 'and the old tab stays open')
    assert.ok(!existsSync(join(dir, 'board-terminal.mjs')), 'the program is written only when a tab opens on it')
  }))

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

test('a write of the board home puts a new file in place, so a cut-off write never leaves half of one', () =>
  withHomeOrca(
    { terminals: [boardTab('term_after')], runs: [{ id: 'run_board', coordinator_handle: 'term_gone' }] },
    async (dir) => {
      const file = join(dir, 'state', 'orchestra-board.json')
      const before = statSync(file, { bigint: true }).ino
      assert.deepEqual(await ensureBoardHome({}, homeInput(dir)), { terminal: 'term_after', runId: 'run_board' })
      assert.notEqual(statSync(file, { bigint: true }).ino, before, 'the write left a new file at the home file\'s path')
      assert.deepEqual(await readBoardHome(dir), { terminal: 'term_after', runId: 'run_board' })
      assert.deepEqual(stateFiles(dir), ['orchestra-board.json'], 'no temporary file is left')
    }
  ))

test("a task's own worktree is a child of the team's checkout, made from the branch it is on", () => {
  const rows = [
    { id: 'repo1::C:/repo', repoId: 'repo1', path: 'C:/repo', branch: 'refs/heads/feature/billing' },
    { id: 'repo1::C:/repo-old', repoId: 'repo1', path: 'C:/repo-old', branch: 'refs/heads/orchestra/agent-a-old' }
  ]
  const plan = worktreePlan(rows, 'C:\\repo\\', 'agent-a-ship')
  assert.equal(plan.branch, 'orchestra/agent-a-ship')
  const flag = (name: string) => plan.args?.[plan.args.indexOf(name) + 1]
  assert.deepEqual(plan.args?.slice(0, 2), ['worktree', 'create'])
  assert.equal(flag('--name'), 'agent-a-ship')
  assert.equal(flag('--repo'), 'id:repo1')
  assert.equal(flag('--parent-worktree'), 'id:repo1::C:/repo')
  assert.equal(flag('--base-branch'), 'feature/billing', 'a branch the user made in the workspace is the base, so tasks are its children')
  assert.deepEqual(worktreePlan(rows, 'C:/repo', 'agent-a-old'), { branch: 'orchestra/agent-a-old', args: null }, 'an existing worktree of the branch is reused')
  assert.throws(() => worktreePlan(rows, 'C:/elsewhere', 'x'), /No Orca worktree holds/)
})

test('the Worktree line sits under the Branch line, is written once, keeps a $ in the path, and can be removed', () =>
  withFolder(async (dir) => {
    const { key } = await createSpec(dir, config, { title: 'Ship', priority: 'P2', agentId: 'agent-a', brief: '## Goal\nGo' })
    await setSpecBranch(dir, key, 'orchestra/agent-a-ship')
    await setSpecLine(dir, key, 'Worktree', worktreeLine('C:\\repo$1'))
    await setSpecLine(dir, key, 'Worktree', worktreeLine('C:\\repo$1'))
    const text = readFileSync(join(dir, 'tasks', 'agent-a-ship.md'), 'utf8')
    assert.ok(
      text.includes("**Priority:** P2\n**Branch:** orchestra/agent-a-ship\n**Worktree:** work only in the current folder, this task's worktree. Do not edit the team's checkout (C:\\repo$1).\n\n## Goal"),
      text
    )
    await removeSpecLine(dir, key, 'Worktree')
    assert.ok(readFileSync(join(dir, 'tasks', 'agent-a-ship.md'), 'utf8').includes('**Branch:** orchestra/agent-a-ship\n\n## Goal'))
    await removeSpecLine(dir, key, 'Worktree')
  }))

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { stdio: 'pipe' })

/** A git repository with one commit, holding `.orca-team` (the board's, in the team's .gitignore or not). */
async function withRepo(run: (repo: string, team: string) => Promise<void>): Promise<void> {
  const repo = mkdtempSync(join(tmpdir(), 'orchestra-git-'))
  return runWithCleanup(async () => {
    git(repo, 'init', '-q')
    writeFileSync(join(repo, 'README.md'), '# Repo\n')
    git(repo, 'add', '.')
    git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '-m', 'first')
    const team = join(repo, '.orca-team')
    mkdirSync(join(team, 'tasks'), { recursive: true })
    writeFileSync(join(team, 'tasks', 'agent-a-ship.md'), '---\n\n# Task: Ship\n')
    mkdirSync(join(repo, '.claude', 'skills', 'orchestra-board'), { recursive: true })
    writeFileSync(join(repo, '.claude', 'skills', 'orchestra-board', 'SKILL.md'), 'skill\n')
    await run(repo, team)
  }, () => removeTempFolder(repo))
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
      assert.match(message, /uncommitted changes in 3 files \(README\.md \(modified\), src\/timing\.ts \(untracked\), src\/worker\.ts \(untracked\)\),/)
      assert.match(message, /a new branch for this task would start without them, so nothing was created\./)
      assert.match(message, /Commit them, or run the task in the current checkout \(Settings → Board → Where tasks run, or a \*\*Branch:\*\* current line in the spec\), then start it again\.$/)
      return true
    })
    git(repo, 'add', '.')
    git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '-m', 'second')
    writeFileSync(join(repo, 'README.md'), '# Repo, changed again\n')
    await assert.rejects(() => refuseUncommitted(repo, team), /uncommitted changes in 1 file \(README\.md \(modified\)\),/)
    writeFileSync(join(repo, 'Board'), '')
    for (const name of ['a', 'b', 'c', 'd', 'e', 'f', 'g']) writeFileSync(join(repo, `${name}.txt`), name)
    await assert.rejects(() => refuseUncommitted(repo, team), /uncommitted changes in 9 files \(README\.md \(modified\), Board \(untracked, empty file\), a\.txt \(untracked\), b\.txt \(untracked\), c\.txt \(untracked\) and 4 more\),/)
  }))

test('git status entries name each kind of change, and a rename or copy its new path', () => {
  assert.deepEqual(porcelainEntries(''), [])
  assert.deepEqual(
    porcelainEntries(
      ' M README.md\0?? Board\0A  added.ts\0AM edited-after-add.ts\0 D gone.ts\0R  src/new name.ts\0src/old.ts\0C  copy.ts\0from.ts\0UU conflict.ts\0DD both-gone.ts\0'
    ),
    [
      { path: 'README.md', kind: 'modified' },
      { path: 'Board', kind: 'untracked' },
      { path: 'added.ts', kind: 'added' },
      { path: 'edited-after-add.ts', kind: 'added' },
      { path: 'gone.ts', kind: 'deleted' },
      { path: 'src/new name.ts', kind: 'renamed' },
      { path: 'copy.ts', kind: 'renamed' },
      { path: 'conflict.ts', kind: 'conflicted' },
      { path: 'both-gone.ts', kind: 'conflicted' }
    ]
  )
})

test('the merge check reads each file with its kind, apart from the board files', () =>
  withRepo(async (repo, team) => {
    assert.deepEqual(await uncommittedEntries(repo, team), [])
    writeFileSync(join(repo, 'Board'), '')
    writeFileSync(join(repo, 'README.md'), '# Repo, changed\n')
    assert.deepEqual(await uncommittedEntries(repo, team), [
      { path: 'README.md', kind: 'modified' },
      { path: 'Board', kind: 'untracked' }
    ])
  }))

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
  return runWithCleanup(async () => {
    const team = join(dir, '.orca-team')
    await assert.rejects(() => uncommittedFiles(dir, team), /could not check the team's checkout .* with git/)
    await assert.rejects(() => refuseUncommitted(dir, team), /could not check the team's checkout .* with git, so it made no branch for this task/)
    await assert.rejects(() => uncommittedEntries(dir, team), /could not read the team's checkout .* with git/)
  }, () => removeTempFolder(dir))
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
      writeFileSync(join(repo, 'plugin.json'), '{"version":"1.0.0"}\n')
      await assert.rejects(() => createTaskWorktree({}, { repoRoot: repo, teamFolder: team, specName: 'agent-a-ship' }), /uncommitted changes in 1 file \(plugin\.json \(untracked\)\).*so nothing was created/)
      assert.deepEqual(calls.map((args) => args.slice(0, 2).join(' ')), ['worktree list'], 'no worktree create')
      rmSync(join(repo, 'plugin.json'))
      assert.equal(await createTaskWorktree({}, { repoRoot: repo, teamFolder: team, specName: 'agent-a-ship' }), 'orchestra/agent-a-ship')
      assert.deepEqual(calls.map((args) => args.slice(0, 2).join(' ')), ['worktree list', 'worktree list', 'worktree create'])
    } finally {
      setOrcaRunner(null)
    }
  }))

const workerRow = (taskId: string, terminalState: string): WorkerRow => ({ dispatchId: `ctx_${taskId}`, taskId, terminal: `term_${taskId}`, terminalState })

test("a card's open sessions are its tasks' workers that still hold a terminal, one per Dispatch", () => {
  const rows: WorkerRow[] = [
    workerRow('task_1', 'retained'),
    workerRow('task_1', 'retained'),
    workerRow('task_2', 'active'),
    workerRow('task_3', 'released'),
    // A context-only Dispatch owns no terminal.
    { dispatchId: 'ctx_context', taskId: 'task_4' },
    workerRow('task_9', 'retained')
  ]
  assert.deepEqual(
    openSessions(rows, ['task_1', 'task_2', 'task_3', 'task_4']).map((row) => row.dispatchId),
    ['ctx_task_1', 'ctx_task_2']
  )
})

test('the worker list is read page by page over every Run; a call bound to one Run lists each Run instead', async () => {
  const calls: string[][] = []
  const all: OrcaCall = async (args) => {
    calls.push(args)
    return args.includes('--cursor')
      ? { workers: [workerRow('task_2', 'retained')], scope: { source: 'all' } }
      : { workers: [workerRow('task_1', 'retained')], scope: { source: 'all' }, nextCursor: 'page2' }
  }
  assert.deepEqual((await listAllWorkers(all)).map((row) => row.taskId), ['task_1', 'task_2'])
  assert.equal(calls[1][calls[1].indexOf('--cursor') + 1], 'page2')
  const bound: OrcaCall = async (args) => {
    if (args[1] === 'run-list') return { runs: [{ id: 'run_board' }, { id: 'run_lead' }] }
    const run = args.includes('--run') ? args[args.indexOf('--run') + 1] : null
    return { workers: [workerRow(run === 'run_lead' ? 'task_lead' : 'task_1', 'retained')], scope: { source: run ? 'flag' : 'bound' } }
  }
  assert.deepEqual((await listAllWorkers(bound)).map((row) => row.taskId), ['task_1', 'task_lead'])
})

test("git apply's errors name each file once, in git's order; a path with spaces is kept whole", () => {
  const stderr = [
    "warning: in the working copy of 'a.txt', LF will be replaced by CRLF the next time Git touches it",
    'error: patch failed: sp ace.txt:1',
    'error: sp ace.txt: patch does not apply',
    'error: gone.txt: already exists in working directory',
    'error: patch failed: a.txt:3',
    'error: a.txt: patch does not apply',
    'error: a.txt: patch does not apply'
  ].join('\n')
  assert.deepEqual(applyErrorPaths(stderr), ['sp ace.txt', 'gone.txt', 'a.txt'])
  assert.deepEqual(applyErrorPaths('error: corrupt patch at line 3'), [])
})

type GitAnswer = string | { code: number; stderr?: string } | undefined

/**
 * Orca and git as cleanUpTask sees them, answered in memory. `git` answers a call with its output, or with an exit
 * code (and stderr) to fail with (`--is-ancestor` exits 1 for "no"); unanswered calls print nothing and succeed.
 * `release` answers worker-release for a Dispatch (default: released); `failRelease` makes it fail.
 * `git worktree list` lists the Orca worktrees, those in `emptied` (Orca deleted their files) as prunable. `worktree rm`
 * takes the worktree out of Orca's list; with `heldOpen` it fails instead, and Orca's list keeps the worktree with
 * that text as its `removalError`.
 */
function fakeCleanup(options: {
  workers?: WorkerRow[]
  worktrees?: WorktreeRow[]
  terminals?: TerminalRow[]
  git?: (args: string[], cwd: string) => GitAnswer
  release?: Record<string, { state: string; reason?: string }>
  failRelease?: string
  emptied?: string[]
  heldOpen?: string
}) {
  let worktrees = options.worktrees ?? []
  const listed = () =>
    worktrees.map((row) => [`worktree ${row.path}`, 'HEAD 0000000', `branch ${row.branch}`, ...(options.emptied?.includes(row.path ?? '') ? ['prunable gitdir file points to non-existent location'] : []), ''].join('\n')).join('\n')
  const orcaCalls: string[][] = []
  const timeouts: Array<number | undefined> = []
  const gitCalls: Array<{ args: string[]; cwd: string }> = []
  const deps: CleanupDeps = {
    orca: async (args, timeoutMs) => {
      orcaCalls.push(args)
      timeouts.push(timeoutMs)
      const command = args.slice(0, 2).join(' ')
      if (command === 'orchestration worker-list') return { workers: options.workers ?? [], scope: { source: 'all' } }
      if (command === 'orchestration worker-release') {
        if (args[3] === options.failRelease) throw new Error('the worker has not settled')
        return { dispatchId: args[3], ...(options.release?.[args[3]] ?? { state: 'released' }) }
      }
      if (command === 'worktree list') return { worktrees }
      if (command === 'terminal list') return { terminals: options.terminals ?? [] }
      if (command === 'worktree rm') {
        const id = args[3].slice('id:'.length)
        if (options.heldOpen) {
          worktrees = worktrees.map((row) => (row.id === id ? { ...row, removalError: options.heldOpen } : row))
          throw new Error(options.heldOpen)
        }
        worktrees = worktrees.filter((row) => row.id !== id)
        return { removed: true }
      }
      throw new Error(`No answer for orca ${args.join(' ')}`)
    },
    git: async (args, cwd) => {
      gitCalls.push({ args, cwd })
      const answer = options.git?.(args, cwd) ?? (args[0] === 'worktree' && args[1] === 'list' ? listed() : '')
      if (typeof answer !== 'string') throw Object.assign(new Error(answer.stderr ?? `git exited with ${answer.code}`), { code: answer.code })
      return answer
    }
  }
  return { deps, orcaCalls, timeouts, gitCalls }
}

/** The cleanup's sentence; the part-by-part result has tests of its own. */
const cleanUpTask = async (deps: CleanupDeps, input: Parameters<typeof cleanUpTaskResult>[1]) => (await cleanUpTaskResult(deps, input)).message

const CHECKOUT = 'C:/repo'
/**
 * The team folder whose state/ holds the landing check's patch; only a check with a patch writes to it. One per test
 * process: suites that run at once (a merge check and workers' own) must not remove each other's.
 */
const TEAM = join(tmpdir(), `orchestra-cleanup-team-${process.pid}`)
const teamOf = (teamFolder: string) => ({ teamFolder, saveHistory: async () => undefined })
const TEAM_INPUT = teamOf(TEAM)
const TASK_WORKTREES: WorktreeRow[] = [
  { id: 'r::C:/repo', repoId: 'r', path: 'C:/repo', branch: 'refs/heads/release/1.0' },
  { id: 'r::C:/wt/ship', repoId: 'r', path: 'C:/wt/ship', branch: 'refs/heads/orchestra/agent-a-ship', baseRef: 'release/1.0' }
]
/** Round 1 (started by a lead in its own Run), round 2, the review, a review released already, and another card's worker. */
const CARD_WORKERS = [workerRow('task_lead', 'retained'), workerRow('task_2', 'retained'), workerRow('task_review', 'active'), workerRow('task_old_review', 'released'), workerRow('task_other', 'retained')]
const CARD_TASKS = ['task_lead', 'task_2', 'task_review', 'task_old_review']
const released = (calls: string[][]) => calls.filter((args) => args[1] === 'worker-release').map((args) => args[3])
const removes = (calls: string[][]) => calls.filter((args) => args[1] === 'rm')
/** A merged branch at abc1234 that Orca deleted with its worktree. */
const gone = (args: string[]): GitAnswer => (args[0] === 'rev-parse' ? (args.includes('--short') ? 'abc1234\n' : { code: 1 }) : undefined)

test('Merged with a merged branch closes every open session of the card, removes its worktree and deletes the branch, naming its last commit', async () => {
  const { deps, orcaCalls, timeouts, gitCalls } = fakeCleanup({ workers: CARD_WORKERS, worktrees: TASK_WORKTREES, git: gone })
  const message = await cleanUpTask(deps, { ...TEAM_INPUT, repoRoot: CHECKOUT, taskIds: CARD_TASKS, branch: 'orchestra/agent-a-ship', merged: true })
  assert.deepEqual(released(orcaCalls), ['ctx_task_lead', 'ctx_task_2', 'ctx_task_review'])
  assert.deepEqual(removes(orcaCalls), [['worktree', 'rm', '--worktree', 'id:r::C:/wt/ship', '--delete-branch']])
  assert.equal(timeouts[orcaCalls.findIndex((args) => args[1] === 'rm')], 60_000, "inside the editor's 110 s request")
  assert.ok(gitCalls.some((call) => call.args.join(' ') === 'merge-base --is-ancestor orchestra/agent-a-ship release/1.0' && call.cwd === CHECKOUT))
  assert.ok(gitCalls.some((call) => call.args[0] === 'status' && call.cwd === 'C:/wt/ship'), 'the worktree is checked for uncommitted work')
  assert.ok(!gitCalls.some((call) => call.args[0] === 'branch'), 'Orca deleted the branch')
  assert.equal(message, 'Closed 3 sessions of the task. Removed the worktree and deleted the branch orchestra/agent-a-ship, was abc1234 (merged into release/1.0).')
})

test('Merged with a branch that is not merged closes the sessions but keeps the worktree and the branch, naming the file that does not apply', async () => {
  return runWithCleanup(async () => {
    const { deps, orcaCalls, gitCalls } = fakeCleanup({
      workers: CARD_WORKERS,
      worktrees: TASK_WORKTREES,
      git: (args) => {
        if (args[1] === '--is-ancestor') return { code: 1 }
        if (args[0] === 'merge-base') return 'fork\n'
        if (args[0] === 'diff') return 'diff --git a/src/b.ts b/src/b.ts\n'
        if (args[0] === 'apply') return { code: 1, stderr: 'error: patch failed: src/b.ts:1\nerror: src/b.ts: patch does not apply' }
        return undefined
      }
    })
    const message = await cleanUpTask(deps, { ...TEAM_INPUT, repoRoot: CHECKOUT, taskIds: CARD_TASKS, branch: 'orchestra/agent-a-ship', merged: true })
    assert.deepEqual(released(orcaCalls), ['ctx_task_lead', 'ctx_task_2', 'ctx_task_review'])
    assert.deepEqual(removes(orcaCalls), [], 'the worktree stays')
    assert.ok(!gitCalls.some((call) => call.args[0] === 'branch'), 'the branch stays')
    const check = gitCalls.find((call) => call.args[0] === 'apply')
    assert.equal(check?.cwd, CHECKOUT, "checked against the base branch's checkout")
    assert.deepEqual(check?.args.slice(0, 3), ['apply', '--check', '--reverse'], 'read-only')
    assert.ok(check?.args[3]?.startsWith(join(TEAM, 'state', 'landing-')), "the patch is written under the team folder's state/")
    assert.deepEqual(readdirSync(join(TEAM, 'state')), [], 'and removed after the check')
    assert.equal(message, "Closed 3 sessions of the task. Kept the worktree and the branch orchestra/agent-a-ship: it is not merged into release/1.0 (src/b.ts differs in release/1.0's checkout).")
  }, () => removeTempFolder(TEAM))
})

test('Closed closes the sessions only: the worktree and the branch are not looked at', async () => {
  const { deps, orcaCalls, gitCalls } = fakeCleanup({ workers: CARD_WORKERS, worktrees: TASK_WORKTREES })
  const message = await cleanUpTask(deps, { ...TEAM_INPUT, repoRoot: CHECKOUT, taskIds: CARD_TASKS, branch: 'orchestra/agent-a-ship', merged: false })
  assert.deepEqual(released(orcaCalls), ['ctx_task_lead', 'ctx_task_2', 'ctx_task_review'])
  assert.deepEqual(orcaCalls.map((args) => args[1]), ['worker-list', 'worker-release', 'worker-release', 'worker-release'])
  assert.deepEqual(gitCalls, [])
  assert.equal(message, 'Closed 3 sessions of the task.')
  // A card closed before it started has no task: nothing to say.
  assert.equal(await cleanUpTask(fakeCleanup({}).deps, { ...TEAM_INPUT, repoRoot: CHECKOUT, taskIds: [], branch: null, merged: false }), '')
})

test('worker-release: released, already released and pending count as closed; a terminal Orca keeps is said with its reason and keeps the worktree', async () => {
  const { deps, orcaCalls } = fakeCleanup({
    workers: CARD_WORKERS,
    worktrees: TASK_WORKTREES,
    git: gone,
    release: { ctx_task_lead: { state: 'already_released' }, ctx_task_2: { state: 'release_pending' }, ctx_task_review: { state: 'retained', reason: 'identity_unproven' } }
  })
  const message = await cleanUpTask(deps, { ...TEAM_INPUT, repoRoot: CHECKOUT, taskIds: CARD_TASKS, branch: 'orchestra/agent-a-ship', merged: true })
  assert.equal(
    message,
    'Closed 2 sessions of the task. Orca kept open: ctx_task_review (retained, identity_unproven). Kept the worktree and the branch orchestra/agent-a-ship: a session of the task may still be open in it.'
  )
  assert.deepEqual(removes(orcaCalls), [])
  const closedOnly = fakeCleanup({ workers: CARD_WORKERS, release: { ctx_task_2: { state: 'retained', reason: 'user_kept' } } })
  assert.equal(
    await cleanUpTask(closedOnly.deps, { ...TEAM_INPUT, repoRoot: CHECKOUT, taskIds: CARD_TASKS, branch: 'orchestra/agent-a-ship', merged: false }),
    'Closed 2 sessions of the task. Orca kept open: ctx_task_2 (retained, user_kept).'
  )
})

const onTerminal = (taskId: string, terminal: string, terminalState: string): WorkerRow => ({ dispatchId: `ctx_${taskId}`, taskId, terminal, terminalState })
/** As Orca lists them, newest first: round 2's work and review continued in round 1's terminals and were released. */
const MOVED_WORKERS = [
  onTerminal('task_r2_review', 'term_review', 'released'),
  onTerminal('task_r2', 'term_work', 'released'),
  onTerminal('task_r1_review', 'term_review', 'retained'),
  onTerminal('task_r1', 'term_work', 'retained')
]
const MOVED_TASKS = ['task_r1', 'task_r1_review', 'task_r2', 'task_r2_review']

test("a session that continued in a later round's terminal is not open: Left over shows none and Merged removes the worktree", async () => {
  assert.deepEqual(openSessions(MOVED_WORKERS, MOVED_TASKS), [])
  const moved = { ctx_task_r1: { state: 'retained', reason: 'ownership_transferred' }, ctx_task_r1_review: { state: 'retained', reason: 'ownership_transferred' } }
  const left = fakeCleanup({ workers: MOVED_WORKERS, worktrees: TASK_WORKTREES, release: moved })
  assert.deepEqual(await cleanupLeft(left.deps, { repoRoot: CHECKOUT, taskIds: MOVED_TASKS, branch: 'orchestra/agent-a-ship', merged: true }), { sessions: 0, worktree: 'C:/wt/ship', branch: null })
  const { deps, orcaCalls } = fakeCleanup({ workers: MOVED_WORKERS, worktrees: TASK_WORKTREES, git: gone, release: moved })
  const message = await cleanUpTask(deps, { ...TEAM_INPUT, repoRoot: CHECKOUT, taskIds: MOVED_TASKS, branch: 'orchestra/agent-a-ship', merged: true })
  assert.deepEqual(removes(orcaCalls), [['worktree', 'rm', '--worktree', 'id:r::C:/wt/ship', '--delete-branch']])
  assert.equal(message, 'No session of the task was open. Removed the worktree and deleted the branch orchestra/agent-a-ship, was abc1234 (merged into release/1.0).')
  // The same Dispatch listed twice (in two Runs) is not another Dispatch: it stays open.
  assert.deepEqual(openSessions([onTerminal('task_r1', 'term_work', 'retained'), onTerminal('task_r1', 'term_work', 'active')], ['task_r1']).map((row) => row.dispatchId), ['ctx_task_r1'])
})

test('when every row on a terminal reads retained, worker-release tells them apart: a moved session counts as moved, one Orca keeps keeps the worktree', async () => {
  const workers = [onTerminal('task_r2', 'term_work', 'retained'), onTerminal('task_r1', 'term_work', 'retained')]
  const tasks = ['task_r1', 'task_r2']
  assert.deepEqual(openSessions(workers, tasks).map((row) => row.dispatchId), ['ctx_task_r2', 'ctx_task_r1'])
  const left = fakeCleanup({ workers, worktrees: TASK_WORKTREES })
  assert.deepEqual(await cleanupLeft(left.deps, { repoRoot: CHECKOUT, taskIds: tasks, branch: 'orchestra/agent-a-ship', merged: true }), { sessions: 1, worktree: 'C:/wt/ship', branch: null }, 'one terminal, one session')

  const kept = fakeCleanup({
    workers,
    worktrees: TASK_WORKTREES,
    git: gone,
    release: { ctx_task_r1: { state: 'retained', reason: 'ownership_transferred' }, ctx_task_r2: { state: 'retained', reason: 'user_kept' } }
  })
  assert.equal(
    await cleanUpTask(kept.deps, { ...TEAM_INPUT, repoRoot: CHECKOUT, taskIds: tasks, branch: 'orchestra/agent-a-ship', merged: true }),
    '1 session had moved to a later round. Orca kept open: ctx_task_r2 (retained, user_kept). Kept the worktree and the branch orchestra/agent-a-ship: a session of the task may still be open in it.'
  )
  assert.deepEqual(removes(kept.orcaCalls), [])

  const closed = fakeCleanup({ workers, worktrees: TASK_WORKTREES, git: gone, release: { ctx_task_r1: { state: 'retained', reason: 'ownership_transferred' } } })
  const result = await cleanUpTaskResult(closed.deps, { ...TEAM_INPUT, repoRoot: CHECKOUT, taskIds: tasks, branch: 'orchestra/agent-a-ship', merged: true })
  assert.equal(
    result.message,
    'Closed 1 session of the task. 1 session had moved to a later round. Removed the worktree and deleted the branch orchestra/agent-a-ship, was abc1234 (merged into release/1.0).'
  )
  // The Cleanup step shows the moved session next to the closed one, its Dispatch ID in the tooltip only.
  assert.deepEqual(result.result.sessions, { closed: 1, moved: 1, movedIds: ['ctx_task_r1'], kept: [], error: null })
  assert.deepEqual(cleanupLines(result.result)[0], { label: 'Sessions', state: 'done', text: 'closed 1, 1 moved to a later round', title: 'ctx_task_r1: moved to a later round' })
})

test('a retained session whose terminal no other Dispatch owns stays open and keeps the worktree', async () => {
  const workers = [onTerminal('task_r1', 'term_work', 'retained'), onTerminal('task_r2', 'term_other', 'released')]
  assert.deepEqual(openSessions(workers, ['task_r1', 'task_r2']).map((row) => row.dispatchId), ['ctx_task_r1'])
  const { deps, orcaCalls } = fakeCleanup({ workers, worktrees: TASK_WORKTREES, git: gone, release: { ctx_task_r1: { state: 'retained', reason: 'external_terminal' } } })
  assert.equal(
    await cleanUpTask(deps, { ...TEAM_INPUT, repoRoot: CHECKOUT, taskIds: ['task_r1', 'task_r2'], branch: 'orchestra/agent-a-ship', merged: true }),
    'Orca kept open: ctx_task_r1 (retained, external_terminal). Kept the worktree and the branch orchestra/agent-a-ship: a session of the task may still be open in it.'
  )
  assert.deepEqual(removes(orcaCalls), [])
})

test('the cleanup returns what it did part by part next to its sentence: sessions closed and kept with reasons, the worktree and the branch', async () => {
  const removed = await cleanUpTaskResult(fakeCleanup({ workers: CARD_WORKERS, worktrees: TASK_WORKTREES, git: gone }).deps, {
    ...TEAM_INPUT,
    repoRoot: CHECKOUT,
    taskIds: CARD_TASKS,
    branch: 'orchestra/agent-a-ship',
    merged: true
  })
  assert.equal(removed.message, 'Closed 3 sessions of the task. Removed the worktree and deleted the branch orchestra/agent-a-ship, was abc1234 (merged into release/1.0).')
  assert.deepEqual(removed.result.sessions, { closed: 3, moved: 0, kept: [], error: null })
  assert.deepEqual([removed.result.worktree.state, removed.result.branch.state, removed.result.branch.reason], ['done', 'done', 'was abc1234, merged into release/1.0'])

  const kept = await cleanUpTaskResult(
    fakeCleanup({ workers: CARD_WORKERS, worktrees: TASK_WORKTREES, git: gone, release: { ctx_task_review: { state: 'retained', reason: 'identity_unproven' } }, failRelease: 'ctx_task_2' }).deps,
    { ...TEAM_INPUT, repoRoot: CHECKOUT, taskIds: CARD_TASKS, branch: 'orchestra/agent-a-ship', merged: true }
  )
  assert.deepEqual(kept.result.sessions, {
    closed: 1,
    moved: 0,
    kept: [
      { dispatchId: 'ctx_task_review', reason: 'retained, identity_unproven' },
      { dispatchId: 'ctx_task_2', reason: 'the worker has not settled' }
    ],
    error: null
  })
  assert.deepEqual(kept.result.worktree, { state: 'kept', reason: 'a session of the task may still be open in it', detail: kept.message.slice(kept.message.indexOf('Kept the worktree')) })
  assert.equal(kept.result.branch.state, 'kept')
  // The Cleanup step's lines name no dispatch ID; each line's tooltip has them.
  const lines = cleanupLines(kept.result)
  assert.deepEqual(lines.map((line) => [line.label, line.state, line.text]), [
    ['Sessions', 'kept', 'closed 1, 2 kept open (retained, identity_unproven; the worker has not settled)'],
    ['Worktree', 'kept', 'kept: a session of the task may still be open in it'],
    ['Branch', 'kept', 'kept: a session of the task may still be open in it']
  ])
  assert.ok(lines.every((line) => !/ctx_/.test(line.text)))
  assert.match(lines[0].title, /ctx_task_review: retained, identity_unproven\nctx_task_2: the worker has not settled/)

  // Another card's session in the worktree: its ID is in the tooltip only.
  const inShip = (row: WorkerRow): WorkerRow => ({ ...row, workspace: 'r::C:/wt/ship' })
  const busy = await cleanUpTaskResult(fakeCleanup({ workers: [inShip(workerRow('task_other', 'retained'))], worktrees: TASK_WORKTREES, git: gone }).deps, {
    ...TEAM_INPUT,
    repoRoot: CHECKOUT,
    taskIds: [],
    branch: 'orchestra/agent-a-ship',
    merged: true
  })
  assert.equal(busy.result.worktree.reason, "a session that is not this card's is open in it")
  assert.match(busy.result.worktree.detail, /ctx_task_other/)

  // Orca's list could not be read; Closed leaves the worktree and the branch alone.
  const unread = fakeCleanup({ workers: CARD_WORKERS })
  unread.deps.orca = async () => {
    throw new Error('orca is not running')
  }
  const closed = await cleanUpTaskResult(unread.deps, { ...TEAM_INPUT, repoRoot: CHECKOUT, taskIds: CARD_TASKS, branch: 'orchestra/agent-a-ship', merged: false })
  assert.deepEqual(closed.result, { sessions: { closed: 0, moved: 0, kept: [], error: 'orca is not running' }, worktree: { state: 'none', reason: '', detail: '' }, branch: { state: 'none', reason: '', detail: '' } })
  assert.deepEqual(cleanupLines(closed.result).map((line) => [line.state, line.text]), [['kept', "kept open: Orca's worker list could not be read"], ['none', 'none'], ['none', 'none']])

  // No worktree left, and the branch is gone too.
  const nothing = await cleanUpTaskResult(fakeCleanup({ worktrees: [TASK_WORKTREES[0]], git: gone }).deps, { ...TEAM_INPUT, repoRoot: CHECKOUT, taskIds: [], branch: 'orchestra/agent-a-ship', merged: true })
  assert.deepEqual([nothing.result.worktree.state, nothing.result.branch.state], ['none', 'none'])
  assert.deepEqual(cleanupLines(nothing.result).map((line) => line.text), ['none was open', 'none was left', 'none was left'])
})

test('a worktree with uncommitted changes is never removed, even when its branch is merged', async () => {
  const { deps, orcaCalls } = fakeCleanup({ worktrees: TASK_WORKTREES, git: (args) => (args[0] === 'status' ? ' M src/a.ts\u0000?? notes.txt\u0000' : gone(args)) })
  const message = await cleanUpTask(deps, { ...TEAM_INPUT, repoRoot: CHECKOUT, taskIds: ['task_2'], branch: 'orchestra/agent-a-ship', merged: true })
  assert.deepEqual(removes(orcaCalls), [])
  assert.equal(message, 'No session of the task was open. Kept the worktree and the branch orchestra/agent-a-ship: its worktree has uncommitted changes (src/a.ts (modified), notes.txt (untracked)).')
})

test('Clean up names an empty untracked file in the worktree as untracked and empty', () =>
  withTaskBranch(async ({ repo, team, wt, deps }) => {
    git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'merge', '-q', '--no-edit', 'orchestra/ship')
    writeFileSync(join(wt, 'Board'), '')
    const kept = await cleanUpTask(deps, { ...teamOf(team), repoRoot: repo, taskIds: [], branch: 'orchestra/ship', merged: true })
    assert.equal(kept, 'Kept the worktree and the branch orchestra/ship: its worktree has uncommitted changes (Board (untracked, empty file)).')
    assert.ok(hasBranch(repo) && existsSync(join(wt, 'Board')), 'the worktree and the empty file stay')
  }))

test('Clean up names five uncommitted files with their kinds, then counts the rest', async () => {
  const files = ['a.txt', 'b.txt', 'c.txt', 'd.txt', 'e.txt', 'f.txt']
  const { deps, orcaCalls } = fakeCleanup({
    worktrees: TASK_WORKTREES,
    git: (args) => (args[0] === 'status' ? files.map((file) => `?? ${file}\u0000`).join('') : gone(args))
  })
  assert.equal(
    await cleanUpTask(deps, SHIP_INPUT),
    'No session of the task was open. Kept the worktree and the branch orchestra/agent-a-ship: its worktree has uncommitted changes ' +
      '(a.txt (untracked), b.txt (untracked), c.txt (untracked), d.txt (untracked), e.txt (untracked) and 1 more).'
  )
  assert.deepEqual(removes(orcaCalls), [])
})

/**
 * The team folder of a test that needs a record in its state/, one per test: a cleanup that finds a session with no
 * terminal left writes it there, while every other cleanup test leaves a state/ as it is.
 */
function runInTeam(step: (folder: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'orchestra-no-terminal-'))
  return runWithCleanup(() => step(dir), () => removeTempFolder(dir))
}

const NO_TERMINAL = { ctx_task_1: { state: 'retained', reason: 'no_owned_resource' } }
const ONE_RETAINED = [onTerminal('task_1', 'term_work', 'retained')]

test('a session Orca holds no terminal for is closed: Merged removes the worktree and the branch, and Left over stops counting it', () =>
  runInTeam(async (dir) => {
    const fake = fakeCleanup({ workers: ONE_RETAINED, worktrees: TASK_WORKTREES, git: gone, release: NO_TERMINAL })
    const { message, result } = await cleanUpTaskResult(fake.deps, {
      repoRoot: CHECKOUT,
      teamFolder: dir,
      saveHistory: async () => undefined,
      taskIds: ['task_1'],
      branch: 'orchestra/agent-a-ship',
      merged: true
    })
    assert.equal(message, '1 session had no terminal left to close. Removed the worktree and deleted the branch orchestra/agent-a-ship, was abc1234 (merged into release/1.0).')
    assert.ok(!message.includes('kept open'), message)
    assert.deepEqual(removes(fake.orcaCalls), [['worktree', 'rm', '--worktree', 'id:r::C:/wt/ship', '--delete-branch']], 'the worktree is removed and its branch deleted')
    // The structured result counts it among the closed ones: its tick follows.
    assert.deepEqual(result.sessions, { closed: 1, moved: 0, kept: [], error: null })
    assert.deepEqual(cleanupLines(result)[0], { label: 'Sessions', state: 'done', text: 'closed 1', title: '' })
    // The board remembered Orca's answer for that Dispatch: Left over has nothing left to show.
    const sent = released(fake.orcaCalls).length
    assert.deepEqual(await cleanupLeft(fake.deps, { repoRoot: CHECKOUT, teamFolder: dir, taskIds: ['task_1'], branch: 'orchestra/agent-a-ship', merged: true }), null)
    assert.equal(released(fake.orcaCalls).length, sent, 'reading what is left releases nothing')
  }))

test("a retained session answered user_kept is still kept: the worktree and the branch stay and the message gives Orca's reason", () =>
  runInTeam(async (dir) => {
    const fake = fakeCleanup({ workers: ONE_RETAINED, worktrees: TASK_WORKTREES, git: gone, release: { ctx_task_1: { state: 'retained', reason: 'user_kept' } } })
    const { message, result } = await cleanUpTaskResult(fake.deps, {
      repoRoot: CHECKOUT,
      teamFolder: dir,
      saveHistory: async () => undefined,
      taskIds: ['task_1'],
      branch: 'orchestra/agent-a-ship',
      merged: true
    })
    assert.equal(message, 'Orca kept open: ctx_task_1 (retained, user_kept). Kept the worktree and the branch orchestra/agent-a-ship: a session of the task may still be open in it.')
    assert.deepEqual(removes(fake.orcaCalls), [])
    assert.deepEqual(result.sessions, { closed: 0, moved: 0, kept: [{ dispatchId: 'ctx_task_1', reason: 'retained, user_kept' }], error: null })
    // Left over still counts it, and nothing was recorded for it.
    assert.deepEqual(await cleanupLeft(fake.deps, { repoRoot: CHECKOUT, teamFolder: dir, taskIds: ['task_1'], branch: 'orchestra/agent-a-ship', merged: true }), {
      sessions: 1,
      worktree: 'C:/wt/ship',
      branch: null
    })
    assert.deepEqual([...(await readNoTerminalSessions(dir))], [])
  }))

test('reading what a card has left releases nothing and remembers nothing, whatever its rows read', () =>
  runInTeam(async (dir) => {
    const workers = [onTerminal('task_1', 'term_work', 'retained'), onTerminal('task_2', 'term_work', 'retained'), onTerminal('task_3', 'term_other', 'active')]
    const fake = fakeCleanup({ workers, worktrees: TASK_WORKTREES })
    assert.deepEqual(await cleanupLeft(fake.deps, { repoRoot: CHECKOUT, teamFolder: dir, taskIds: ['task_1', 'task_2', 'task_3'], branch: 'orchestra/agent-a-ship', merged: true }), {
      sessions: 2,
      worktree: 'C:/wt/ship',
      branch: null
    })
    assert.deepEqual(fake.orcaCalls.map((args) => args.slice(0, 2).join(' ')), ['orchestration worker-list', 'worktree list'], 'no worker-release, and no state/ file')
    assert.deepEqual([...(await readNoTerminalSessions(dir))], [])
  }))

test('the sessions with no terminal left are remembered, a Dispatch once, and two cleanups writing at once keep both', () =>
  runInTeam(async (dir) => {
    assert.deepEqual([...(await readNoTerminalSessions(dir))], [], 'no file reads as none')
    await Promise.all([recordNoTerminalSessions(dir, ['ctx_a']), recordNoTerminalSessions(dir, ['ctx_b'])])
    assert.deepEqual([...(await readNoTerminalSessions(dir))].sort(), ['ctx_a', 'ctx_b'])
    await recordNoTerminalSessions(dir, ['ctx_a'])
    assert.deepEqual([...(await readNoTerminalSessions(dir))].sort(), ['ctx_a', 'ctx_b'], 'a Dispatch is recorded once')
    writeFileSync(join(dir, 'state', 'no-terminal-sessions.json'), '{ broken')
    assert.deepEqual([...(await readNoTerminalSessions(dir))], [], 'a broken file reads as none')
  }))

/** Orca deleted the files of the task's worktree, but another program holds its folder open: Orca keeps it, with why. */
const HELD = 'C:/wt/ship is open in another program. Close that program and delete again.'
const HELD_WORKTREES: WorktreeRow[] = [TASK_WORKTREES[0], { ...TASK_WORKTREES[1], removalError: HELD }]
/** git cannot run in a folder whose `.git` link Orca deleted. */
const notARepo =
  (answer: (args: string[]) => GitAnswer) =>
  (args: string[], cwd: string): GitAnswer =>
    cwd === 'C:/wt/ship' ? { code: 128, stderr: 'fatal: not a git repository (or any of the parent directories): .git' } : answer(args)
/** A branch merged into its base that Orca kept: it is at abc1234 and still there. */
const keptBranch = (args: string[]): GitAnswer => (args[0] === 'rev-parse' && args.includes('--short') ? 'abc1234\n' : undefined)
/** A branch that is not in its base, whose change does not reverse-apply to the base's checkout (src/b.ts differs). */
const unlanded = (args: string[]): GitAnswer => {
  if (args[1] === '--is-ancestor') return { code: 1 }
  if (args[0] === 'merge-base') return 'fork\n'
  if (args[0] === 'diff') return 'diff --git a/src/b.ts b/src/b.ts\n'
  if (args[0] === 'apply') return { code: 1, stderr: 'error: src/b.ts: patch does not apply' }
  return keptBranch(args)
}
const SHIP_INPUT = { ...TEAM_INPUT, repoRoot: CHECKOUT, taskIds: ['task_2'], branch: 'orchestra/agent-a-ship', merged: true }
const inFolder = (calls: Array<{ args: string[]; cwd: string }>) => calls.filter((call) => call.cwd === 'C:/wt/ship')

test("a worktree whose folder another program holds open: Clean up runs no git in it, retries Orca's removal and gives Orca's reason", async () => {
  const { deps, orcaCalls, gitCalls } = fakeCleanup({ worktrees: HELD_WORKTREES, emptied: ['C:/wt/ship'], heldOpen: HELD, git: notARepo(keptBranch) })
  const { message, result } = await cleanUpTaskResult(deps, SHIP_INPUT)
  assert.deepEqual(inFolder(gitCalls), [], 'no git command in the emptied folder')
  assert.ok(gitCalls.some((call) => call.args.join(' ') === 'merge-base --is-ancestor orchestra/agent-a-ship release/1.0' && call.cwd === CHECKOUT), 'the landing check still runs')
  assert.deepEqual(removes(orcaCalls), [['worktree', 'rm', '--worktree', 'id:r::C:/wt/ship', '--delete-branch', '--force']])
  assert.ok(!gitCalls.some((call) => call.args[0] === 'branch'), 'the branch waits for its worktree')
  assert.equal(
    message,
    `No session of the task was open. The worktree of orchestra/agent-a-ship was not removed: its folder is held open by another program. Orca says: ${HELD} ` +
      'Clean up can be pressed again once that program is closed; it finishes the removal then. The branch orchestra/agent-a-ship waits for its worktree; it is at abc1234.'
  )
  assert.deepEqual(
    cleanupLines(result)
      .slice(1)
      .map((line) => [line.label, line.state, line.text]),
    [
      ['Worktree', 'kept', `kept: its folder is held open by another program (${HELD}); Clean up can be pressed again once that program is closed`],
      ['Branch', 'kept', 'kept: waits for its worktree; it is at abc1234']
    ]
  )
  assert.ok(!/not a git repository/.test(message + JSON.stringify(result)))

  // git no longer lists the worktree and its folder has no .git: the same.
  const listingWithout = (args: string[]) => (args[0] === 'worktree' ? 'worktree C:/repo\nHEAD 0000000\nbranch refs/heads/release/1.0\n' : keptBranch(args))
  const forgotten = fakeCleanup({ worktrees: HELD_WORKTREES, heldOpen: HELD, git: notARepo(listingWithout) })
  assert.match(await cleanUpTask(forgotten.deps, SHIP_INPUT), /its folder is held open by another program/)
  assert.deepEqual(inFolder(forgotten.gitCalls), [])
  assert.equal(removes(forgotten.orcaCalls).length, 1)

  // Orca's removal returns, but its list still holds the worktree with its reason: the same.
  const listed = fakeCleanup({ worktrees: HELD_WORKTREES, emptied: ['C:/wt/ship'], git: notARepo(keptBranch) })
  const orca = listed.deps.orca
  listed.deps.orca = async (args, timeoutMs) => (args[1] === 'rm' ? { removed: false } : orca(args, timeoutMs))
  const stays = await cleanUpTaskResult(listed.deps, SHIP_INPUT)
  assert.deepEqual([stays.result.worktree.state, stays.result.branch.reason], ['kept', 'waits for its worktree; it is at abc1234'])
  assert.ok(!listed.gitCalls.some((call) => call.args[0] === 'branch'))
})

test('Clean up once the held folder is free removes the worktree and deletes the landed branch', async () => {
  const { deps, orcaCalls, gitCalls } = fakeCleanup({ worktrees: HELD_WORKTREES, emptied: ['C:/wt/ship'], git: notARepo(keptBranch) })
  const { message, result } = await cleanUpTaskResult(deps, SHIP_INPUT)
  assert.deepEqual(inFolder(gitCalls), [])
  assert.deepEqual(removes(orcaCalls), [['worktree', 'rm', '--worktree', 'id:r::C:/wt/ship', '--delete-branch', '--force']])
  assert.ok(gitCalls.some((call) => call.args.join(' ') === 'branch -D orchestra/agent-a-ship' && call.cwd === CHECKOUT), 'Orca kept the branch; the board deletes it')
  assert.equal(message, 'No session of the task was open. Removed the worktree and deleted the branch orchestra/agent-a-ship, was abc1234 (merged into release/1.0).')
  assert.deepEqual(
    cleanupLines(result)
      .slice(1)
      .map((line) => [line.state, line.text]),
    [
      ['done', 'removed'],
      ['done', 'deleted, was abc1234, merged into release/1.0']
    ]
  )
})

test("a worktree that is still a git worktree is checked as before, also when Orca's last removal of it failed", async () => {
  return runWithCleanup(async () => {
    const changed = fakeCleanup({ worktrees: HELD_WORKTREES, git: (args) => (args[0] === 'status' ? ' M src/a.ts\u0000' : keptBranch(args)) })
    assert.equal(await cleanUpTask(changed.deps, SHIP_INPUT), 'No session of the task was open. Kept the worktree and the branch orchestra/agent-a-ship: its worktree has uncommitted changes (src/a.ts (modified)).')
    assert.ok(changed.gitCalls.some((call) => call.args[0] === 'status' && call.cwd === 'C:/wt/ship'))
    assert.deepEqual(removes(changed.orcaCalls), [])

    const open = fakeCleanup({ workers: [workerRow('task_2', 'retained')], worktrees: HELD_WORKTREES, git: keptBranch, release: { ctx_task_2: { state: 'retained', reason: 'user_kept' } } })
    assert.equal(
      await cleanUpTask(open.deps, SHIP_INPUT),
      'Orca kept open: ctx_task_2 (retained, user_kept). Kept the worktree and the branch orchestra/agent-a-ship: a session of the task may still be open in it.'
    )
    assert.deepEqual(removes(open.orcaCalls), [])

    const notMerged = fakeCleanup({ worktrees: HELD_WORKTREES, git: unlanded })
    const message = await cleanUpTask(notMerged.deps, SHIP_INPUT)
    assert.equal(message, "No session of the task was open. Kept the worktree and the branch orchestra/agent-a-ship: it is not merged into release/1.0 (src/b.ts differs in release/1.0's checkout).")
    assert.deepEqual(removes(notMerged.orcaCalls), [])
  }, () => removeTempFolder(TEAM))
})

test('a branch that did not land is never deleted, also when Orca already emptied its worktree', async () => {
  return runWithCleanup(async () => {
    const { deps, orcaCalls, gitCalls } = fakeCleanup({ worktrees: HELD_WORKTREES, emptied: ['C:/wt/ship'], git: notARepo(unlanded) })
    const { message, result } = await cleanUpTaskResult(deps, SHIP_INPUT)
    assert.deepEqual(inFolder(gitCalls), [])
    assert.deepEqual(removes(orcaCalls), [], 'the worktree stays')
    assert.ok(!gitCalls.some((call) => call.args[0] === 'branch'), 'the branch stays')
    assert.equal(message, "No session of the task was open. Kept the worktree and the branch orchestra/agent-a-ship: it is not merged into release/1.0 (src/b.ts differs in release/1.0's checkout).")
    assert.deepEqual([result.worktree.state, result.branch.state], ['kept', 'kept'])
  }, () => removeTempFolder(TEAM))
})

/** `git status` in the worktree only Orca's deletions (` D`), and the branch merged and kept at abc1234. */
const orcaDeletionsOnly = (args: string[]): GitAnswer => (args[0] === 'status' ? ' D src/a.ts\u0000 D src/b.ts\u0000' : keptBranch(args))

test("a worktree Orca half removed, holding only its own deletions, is removed with --force and its landed branch deleted", async () => {
  const { deps, orcaCalls, gitCalls } = fakeCleanup({ worktrees: HELD_WORKTREES, git: orcaDeletionsOnly })
  const { message, result } = await cleanUpTaskResult(deps, SHIP_INPUT)
  assert.deepEqual(inFolder(gitCalls), [{ args: ['status', '--porcelain', '-z', '--untracked-files=all'], cwd: 'C:/wt/ship' }], 'only its status is read')
  assert.deepEqual(removes(orcaCalls), [['worktree', 'rm', '--worktree', 'id:r::C:/wt/ship', '--delete-branch', '--force']])
  assert.ok(gitCalls.some((call) => call.args.join(' ') === 'branch -D orchestra/agent-a-ship' && call.cwd === CHECKOUT), 'the landed branch is deleted')
  assert.equal(message, 'No session of the task was open. Removed the worktree and deleted the branch orchestra/agent-a-ship, was abc1234 (merged into release/1.0).')
  assert.ok(!message.includes('uncommitted changes'), message)
  assert.deepEqual(
    cleanupLines(result)
      .slice(1)
      .map((line) => [line.state, line.text]),
    [
      ['done', 'removed'],
      ['done', 'deleted, was abc1234, merged into release/1.0']
    ]
  )
})

test("a worktree Orca half removed whose folder is still held gives the held-open text and the branch waits", async () => {
  const { deps, orcaCalls } = fakeCleanup({ worktrees: HELD_WORKTREES, git: orcaDeletionsOnly, heldOpen: HELD })
  const { message, result } = await cleanUpTaskResult(deps, SHIP_INPUT)
  assert.deepEqual(removes(orcaCalls), [['worktree', 'rm', '--worktree', 'id:r::C:/wt/ship', '--delete-branch', '--force']])
  assert.equal(
    message,
    `No session of the task was open. The worktree of orchestra/agent-a-ship was not removed: its folder is held open by another program. Orca says: ${HELD} ` +
      'Clean up can be pressed again once that program is closed; it finishes the removal then. The branch orchestra/agent-a-ship waits for its worktree; it is at abc1234.'
  )
  assert.deepEqual([result.worktree.state, result.branch.reason], ['kept', 'waits for its worktree; it is at abc1234'])
  assert.ok(!message.includes('uncommitted changes'), message)
})

test("with Orca's removal half done, a modified file, an untracked file and a deletion with a change staged each keep the worktree", async () => {
  for (const [status, file, kind] of [
    [' M', 'src/a.ts', 'modified'],
    ['??', 'notes.txt', 'untracked'],
    ['AD', 'src/gone.ts', 'deleted']
  ] as const) {
    const { deps, orcaCalls } = fakeCleanup({ worktrees: HELD_WORKTREES, git: (args) => (args[0] === 'status' ? `${status} ${file}\u0000` : keptBranch(args)) })
    assert.equal(await cleanUpTask(deps, SHIP_INPUT), `No session of the task was open. Kept the worktree and the branch orchestra/agent-a-ship: its worktree has uncommitted changes (${file} (${kind})).`)
    assert.deepEqual(removes(orcaCalls), [], `${status} keeps it`)
  }
})

test("without Orca's removal half done, a worktree holding only deletions is kept for uncommitted changes", async () => {
  const { deps, orcaCalls } = fakeCleanup({ worktrees: TASK_WORKTREES, git: orcaDeletionsOnly })
  assert.equal(await cleanUpTask(deps, SHIP_INPUT), 'No session of the task was open. Kept the worktree and the branch orchestra/agent-a-ship: its worktree has uncommitted changes (src/a.ts (deleted), src/b.ts (deleted)).')
  assert.deepEqual(removes(orcaCalls), [])
})

test("a branch that did not land is never deleted, also when Orca's removal left only its deletions", async () => {
  return runWithCleanup(async () => {
    const { deps, orcaCalls, gitCalls } = fakeCleanup({
      worktrees: HELD_WORKTREES,
      git: (args) => (args[0] === 'status' ? ' D src/a.ts\u0000' : unlanded(args))
    })
    const { message, result } = await cleanUpTaskResult(deps, SHIP_INPUT)
    assert.deepEqual(removes(orcaCalls), [], 'the worktree stays')
    assert.ok(!gitCalls.some((call) => call.args[0] === 'branch'), 'the branch stays')
    assert.equal(message, "No session of the task was open. Kept the worktree and the branch orchestra/agent-a-ship: it is not merged into release/1.0 (src/b.ts differs in release/1.0's checkout).")
    assert.deepEqual([result.worktree.state, result.branch.state], ['kept', 'kept'])
  }, () => removeTempFolder(TEAM))
})

test("Remove card's reading of a worktree Orca half removed leaves out the files Orca deleted", async () => {
  const rows: WorktreeRow[] = [TASK_WORKTREES[0], { ...TASK_WORKTREES[1], removalError: HELD }]
  const orca: OrcaCall = async () => ({ worktrees: rows })
  const calls: Array<{ args: string[]; cwd: string }> = []
  const git: GitCall = async (args, cwd) => {
    calls.push({ args, cwd })
    if (args[0] === 'rev-list') return '2\n'
    if (args[0] === 'worktree') return 'worktree C:/repo\nHEAD 0000000\nbranch refs/heads/release/1.0\n\nworktree C:/wt/ship\nHEAD 0000000\nbranch refs/heads/orchestra/agent-a-ship\n'
    if (args[0] === 'status') return ' D src/a.ts\u0000?? notes.txt\u0000'
    return ''
  }
  const found = await removalWorktree({ orca, git }, CHECKOUT, 'orchestra/agent-a-ship')
  assert.equal(found?.removalError, HELD)
  assert.deepEqual(found && (await removalLoss(git, CHECKOUT, found)), { commits: 2, uncommitted: ['notes.txt'] })
  assert.deepEqual(calls.filter((call) => call.args[0] === 'status').map((call) => call.cwd), ['C:/wt/ship'])
})

test("Remove card's reading of a worktree Orca half removed with only its deletions loses no uncommitted file", async () => {
  const rows: WorktreeRow[] = [TASK_WORKTREES[0], { ...TASK_WORKTREES[1], removalError: HELD }]
  const orca: OrcaCall = async () => ({ worktrees: rows })
  const git: GitCall = async (args) => {
    if (args[0] === 'rev-list') return '1\n'
    if (args[0] === 'worktree') return 'worktree C:/repo\nHEAD 0000000\nbranch refs/heads/release/1.0\n\nworktree C:/wt/ship\nHEAD 0000000\nbranch refs/heads/orchestra/agent-a-ship\n'
    if (args[0] === 'status') return ' D src/a.ts\u0000 D src/b.ts\u0000'
    return ''
  }
  const found = await removalWorktree({ orca, git }, CHECKOUT, 'orchestra/agent-a-ship')
  assert.deepEqual(found && (await removalLoss(git, CHECKOUT, found)), { commits: 1, uncommitted: [] })
})

test("Remove card's reading keeps the commits and says it could not list the files when git cannot list worktrees", async () => {
  const orca: OrcaCall = async () => ({ worktrees: TASK_WORKTREES })
  const git: GitCall = async (args) => {
    if (args[0] === 'rev-list') return '2\n'
    if (args[0] === 'worktree') throw Object.assign(new Error('fatal: cannot read the worktree list'), { code: 128 })
    return ''
  }
  const found = await removalWorktree({ orca, git }, CHECKOUT, 'orchestra/agent-a-ship')
  assert.deepEqual(found && (await removalLoss(git, CHECKOUT, found)), { commits: 2, uncommitted: null })
})

test("Remove card's reading of a worktree Orca already emptied runs no git in its folder", async () => {
  const rows: WorktreeRow[] = [TASK_WORKTREES[0], { ...TASK_WORKTREES[1] }]
  const orca: OrcaCall = async () => ({ worktrees: rows })
  const calls: Array<{ args: string[]; cwd: string }> = []
  const git: GitCall = async (args, cwd) => {
    calls.push({ args, cwd })
    if (args[0] === 'rev-list') return '1\n'
    if (args[0] === 'worktree') return 'worktree C:/repo\nHEAD 0000000\nbranch refs/heads/release/1.0\n\nworktree C:/wt/ship\nHEAD 0000000\nbranch refs/heads/orchestra/agent-a-ship\nprunable gitdir file points to non-existent location\n'
    if (args[0] === 'status') throw new Error('fatal: not a git repository')
    return ''
  }
  const found = await removalWorktree({ orca, git }, CHECKOUT, 'orchestra/agent-a-ship')
  assert.deepEqual(found && (await removalLoss(git, CHECKOUT, found)), { commits: 1, uncommitted: [] })
  assert.deepEqual(calls.filter((call) => call.cwd === 'C:/wt/ship'), [], 'no git command in the emptied folder')
})

test("Remove card's reading of a live worktree still lists a modified file", async () => {
  const orca: OrcaCall = async () => ({ worktrees: TASK_WORKTREES })
  const git: GitCall = async (args) => {
    if (args[0] === 'rev-list') return '1\n'
    if (args[0] === 'worktree') return 'worktree C:/repo\nHEAD 0000000\nbranch refs/heads/release/1.0\n\nworktree C:/wt/ship\nHEAD 0000000\nbranch refs/heads/orchestra/agent-a-ship\n'
    if (args[0] === 'status') return ' M src/a.ts\u0000'
    return ''
  }
  const found = await removalWorktree({ orca, git }, CHECKOUT, 'orchestra/agent-a-ship')
  assert.deepEqual(found && (await removalLoss(git, CHECKOUT, found)), { commits: 1, uncommitted: ['src/a.ts'] })
})

/** Every file under `dir` with its bytes: what a read must leave as it was. */
function treeOf(dir: string, prefix = ''): Record<string, string> {
  const found: Record<string, string> = {}
  for (const entry of readdirSync(join(dir, prefix), { withFileTypes: true })) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) Object.assign(found, treeOf(dir, path))
    else found[path] = readFileSync(join(dir, path)).toString('base64')
  }
  return found
}

/**
 * A real repository with a linked worktree of `orchestra/agent-a-ship`, left as a removal another program held open
 * leaves it: the tracked root `.gitignore`, a subfolder's `.gitignore` and `src.txt` deleted, and the files those rules
 * ignore still in it, as a development server's installed packages and build output would be.
 */
function withHalfRemovedWorktree(run: (repo: string, worktree: string, rows: WorktreeRow[]) => Promise<void>): Promise<void> {
  const base = mkdtempSync(join(tmpdir(), 'orchestra-half-removed-'))
  return runWithCleanup(async () => {
    const repo = join(base, 'repo')
    const worktree = join(base, 'ship')
    mkdirSync(repo)
    git(repo, 'init', '-q', '-b', 'main')
    git(repo, 'config', 'user.name', 'Test')
    git(repo, 'config', 'user.email', 'test@example.com')
    git(repo, 'config', 'core.autocrlf', 'false')
    writeFileSync(join(repo, '.gitignore'), 'node_modules/\n')
    mkdirSync(join(repo, 'sub'))
    writeFileSync(join(repo, 'sub', '.gitignore'), 'build/\n')
    writeFileSync(join(repo, 'sub', 'keep.txt'), 'keep\n')
    writeFileSync(join(repo, 'src.txt'), 'src\n')
    git(repo, 'add', '.')
    git(repo, 'commit', '-q', '-m', 'base')
    git(repo, 'worktree', 'add', '-q', '-b', 'orchestra/agent-a-ship', worktree)
    mkdirSync(join(worktree, 'node_modules', 'pkg'), { recursive: true })
    writeFileSync(join(worktree, 'node_modules', 'pkg', 'index.js'), 'installed\n')
    mkdirSync(join(worktree, 'sub', 'build'), { recursive: true })
    writeFileSync(join(worktree, 'sub', 'build', 'out.js'), 'built\n')
    // Orca's deletions, then it stopped at the folder another program holds: the ignored files are still there.
    rmSync(join(worktree, '.gitignore'))
    rmSync(join(worktree, 'sub', '.gitignore'))
    rmSync(join(worktree, 'src.txt'))
    const rows: WorktreeRow[] = [
      { id: `r::${repo}`, repoId: 'r', path: repo, branch: 'refs/heads/main' },
      { id: `r::${worktree}`, repoId: 'r', path: worktree, branch: 'refs/heads/orchestra/agent-a-ship', baseRef: 'main', removalError: HELD }
    ]
    await run(repo, worktree, rows)
  }, () => removeTempFolder(base))
}

/** Orca as a cleanup and Remove card's reading see a worktree it half removed: its row with the reason, and `worktree rm` removes it as Orca would. */
function heldCleanup(repo: string, worktree: string, rows: WorktreeRow[]) {
  let worktrees = rows
  const calls: string[][] = []
  const orca: OrcaCall = async (args) => {
    calls.push(args)
    const command = args.slice(0, 2).join(' ')
    if (command === 'orchestration worker-list') return { workers: [], scope: { source: 'all' } }
    if (command === 'terminal list') return { terminals: [] }
    if (command === 'worktree list') return { worktrees }
    if (command === 'worktree rm') {
      git(repo, 'worktree', 'remove', '--force', worktree)
      worktrees = worktrees.filter((row) => row.path !== worktree)
      return { removed: true }
    }
    throw new Error(`No answer for orca ${args.join(' ')}`)
  }
  return { orca, calls }
}

test("Remove card's reading of a worktree Orca half removed leaves out the files the branch's deleted .gitignore files ignore", () =>
  withHalfRemovedWorktree(async (repo, worktree, rows) => {
    assert.match(git(worktree, 'status', '--porcelain', '--untracked-files=all').toString(), /node_modules\/pkg\/index\.js/, 'git lists the ignored file as untracked without the rules')
    const orca: OrcaCall = async () => ({ worktrees: rows })
    const found = await removalWorktree({ orca, git: gitCall }, repo, 'orchestra/agent-a-ship')
    assert.equal(found?.removalError, HELD)
    assert.deepEqual(found && (await removalLoss(gitCall, repo, found)), { commits: 0, uncommitted: [] })
  }))

test("Remove card's reading of a half-removed worktree still lists the untracked file no rule ignores", () =>
  withHalfRemovedWorktree(async (repo, worktree, rows) => {
    writeFileSync(join(worktree, 'notes.txt'), 'mine\n')
    const orca: OrcaCall = async () => ({ worktrees: rows })
    const found = await removalWorktree({ orca, git: gitCall }, repo, 'orchestra/agent-a-ship')
    assert.deepEqual(found && (await removalLoss(gitCall, repo, found)), { commits: 0, uncommitted: ['notes.txt'] })
  }))

test('the read of a half-removed worktree writes nothing in it and leaves no temporary folder behind', () =>
  withHalfRemovedWorktree(async (repo, worktree, rows) => {
    writeFileSync(join(worktree, 'notes.txt'), 'mine\n')
    const gitDir = git(worktree, 'rev-parse', '--absolute-git-dir').toString().trim()
    const before = { index: readFileSync(join(gitDir, 'index')), files: treeOf(worktree) }
    const copies: string[] = []
    const recorded: GitCall = (args, cwd, env) => {
      if (env?.GIT_INDEX_FILE) copies.push(env.GIT_INDEX_FILE)
      return gitCall(args, cwd, env)
    }
    const orca: OrcaCall = async () => ({ worktrees: rows })
    const found = await removalWorktree({ orca, git: recorded }, repo, 'orchestra/agent-a-ship')
    assert.deepEqual(found && (await removalLoss(recorded, repo, found)), { commits: 0, uncommitted: ['notes.txt'] })
    assert.equal(new Set(copies.map(dirname)).size, 1, 'the rules are read through one copy of the index')
    assert.deepEqual(readFileSync(join(gitDir, 'index')), before.index, "the worktree's index is only read")
    assert.deepEqual(treeOf(worktree), before.files, 'the files in its folder are only read')
    assert.ok(!existsSync(dirname(copies[0])), 'the copy of the index is removed')
  }))

test("Clean up finishes a half-removed worktree when only the files the branch's .gitignore files ignore are left", () =>
  withHalfRemovedWorktree(async (repo, worktree, rows) => {
    const { orca, calls } = heldCleanup(repo, worktree, rows)
    const { message } = await cleanUpTaskResult({ orca, git: gitCall }, { ...TEAM_INPUT, repoRoot: repo, taskIds: ['task_2'], branch: 'orchestra/agent-a-ship', merged: true })
    assert.deepEqual(removes(calls), [['worktree', 'rm', '--worktree', `id:r::${worktree}`, '--delete-branch', '--force']])
    assert.ok(!message.includes('uncommitted changes'), message)
    assert.match(message, /^No session of the task was open\. Removed the worktree and deleted the branch orchestra\/agent-a-ship, was [0-9a-f]+ \(merged into main\)\.$/)
    assert.equal(git(repo, 'branch', '--list', 'orchestra/agent-a-ship').toString().trim(), '', 'the landed branch is deleted')
  }))

test('Clean up keeps a half-removed worktree for the untracked file no rule ignores, naming it and no ignored file', () =>
  withHalfRemovedWorktree(async (repo, worktree, rows) => {
    writeFileSync(join(worktree, 'notes.txt'), 'mine\n')
    const { orca, calls } = heldCleanup(repo, worktree, rows)
    const { message } = await cleanUpTaskResult({ orca, git: gitCall }, { ...TEAM_INPUT, repoRoot: repo, taskIds: ['task_2'], branch: 'orchestra/agent-a-ship', merged: true })
    assert.deepEqual(removes(calls), [])
    assert.equal(message, 'No session of the task was open. Kept the worktree and the branch orchestra/agent-a-ship: its worktree has uncommitted changes (notes.txt (untracked)).')
    assert.ok(!message.includes('node_modules') && !message.includes('sub/build'), message)
    assert.ok(existsSync(worktree), 'the worktree stays')
  }))

test("without Orca's removal half done, the same status keeps the worktree and names the untracked files and the deletions", () =>
  withHalfRemovedWorktree(async (repo, worktree, rows) => {
    const unheld = rows.map((row) => ({ ...row, removalError: null }))
    const { orca, calls } = heldCleanup(repo, worktree, unheld)
    const { message } = await cleanUpTaskResult({ orca, git: gitCall }, { ...TEAM_INPUT, repoRoot: repo, taskIds: ['task_2'], branch: 'orchestra/agent-a-ship', merged: true })
    assert.deepEqual(removes(calls), [])
    for (const file of ['.gitignore', 'src.txt', 'sub/.gitignore', 'node_modules/pkg/index.js', 'sub/build/out.js']) assert.ok(message.includes(file), `${file} is named: ${message}`)
  }))

test("when git fails while the ignore rules are read, Clean up keeps the worktree with its reason and Remove card's reading still gives the commits", () =>
  withHalfRemovedWorktree(async (repo, worktree, rows) => {
    writeFileSync(join(worktree, 'work.txt'), 'work\n')
    git(worktree, 'add', 'work.txt')
    git(worktree, 'commit', '-q', '-m', 'work')
    const copies: string[] = []
    const failing: GitCall = (args, cwd, env) => {
      if (env?.GIT_INDEX_FILE) copies.push(env.GIT_INDEX_FILE)
      return args[0] === 'update-index' ? Promise.reject(Object.assign(new Error('fatal: unable to write the index copy'), { code: 128 })) : gitCall(args, cwd, env)
    }
    const { orca, calls } = heldCleanup(repo, worktree, rows)
    const { message, result } = await cleanUpTaskResult({ orca, git: failing }, { ...TEAM_INPUT, repoRoot: repo, taskIds: ['task_2'], branch: 'orchestra/agent-a-ship', merged: true })
    assert.deepEqual(removes(calls), [])
    assert.equal(message, 'No session of the task was open. The worktree of orchestra/agent-a-ship was not removed: fatal: unable to write the index copy')
    assert.deepEqual([result.worktree.state, result.branch.state], ['kept', 'kept'])
    const found = await removalWorktree({ orca, git: failing }, repo, 'orchestra/agent-a-ship')
    assert.deepEqual(found && (await removalLoss(failing, repo, found)), { commits: 1, uncommitted: null })
    assert.ok(copies.length > 0 && copies.every((copy) => !existsSync(dirname(copy))), 'the copy of the index is removed after the failure')
  }))

test("a worktree whose git status fails is kept, and Clean up gives git's own reason", async () => {
  const { deps, orcaCalls, gitCalls } = fakeCleanup({
    worktrees: TASK_WORKTREES,
    git: (args) => (args[0] === 'status' ? { code: 128, stderr: 'fatal: bad object HEAD' } : keptBranch(args))
  })
  const { message, result } = await cleanUpTaskResult(deps, SHIP_INPUT)
  assert.ok(gitCalls.some((call) => call.args[0] === 'status' && call.cwd === 'C:/wt/ship'))
  assert.deepEqual(removes(orcaCalls), [], 'the worktree stays')
  assert.equal(message, 'No session of the task was open. The worktree of orchestra/agent-a-ship was not removed: fatal: bad object HEAD')
  assert.deepEqual([result.worktree.state, result.branch.state], ['kept', 'kept'])
})

test("another repository's worktree of a branch with the same name is never touched", async () => {
  const other: WorktreeRow = { id: 'other::C:/other/ship', repoId: 'other', path: 'C:/other/ship', branch: 'refs/heads/orchestra/agent-a-ship', baseRef: 'main' }
  const otherHome: WorktreeRow = { id: 'other::C:/other', repoId: 'other', path: 'C:/other', branch: 'refs/heads/main' }
  // The other repository's row comes first.
  const both = [otherHome, other, ...TASK_WORKTREES]
  assert.equal(findTaskWorktree(both, CHECKOUT, 'orchestra/agent-a-ship')?.id, 'r::C:/wt/ship')
  const onlyOther = [otherHome, other, TASK_WORKTREES[0]]
  assert.equal(findTaskWorktree(onlyOther, CHECKOUT, 'orchestra/agent-a-ship'), null)
  // Orca names no repository for the checkout: nothing is matched.
  assert.equal(findTaskWorktree([{ path: CHECKOUT, branch: 'refs/heads/release/1.0' }, other], CHECKOUT, 'orchestra/agent-a-ship'), null)

  const first = fakeCleanup({ worktrees: both, git: gone })
  await cleanUpTask(first.deps, { ...TEAM_INPUT, repoRoot: CHECKOUT, taskIds: [], branch: 'orchestra/agent-a-ship', merged: true })
  assert.deepEqual(removes(first.orcaCalls), [['worktree', 'rm', '--worktree', 'id:r::C:/wt/ship', '--delete-branch']])
  const second = fakeCleanup({ worktrees: onlyOther, git: gone })
  assert.equal(await cleanUpTask(second.deps, { ...TEAM_INPUT, repoRoot: CHECKOUT, taskIds: [], branch: 'orchestra/agent-a-ship', merged: true }), 'No worktree of orchestra/agent-a-ship is left to remove.')
  assert.deepEqual(removes(second.orcaCalls), [])
  assert.equal(await cleanupLeft(second.deps, { repoRoot: CHECKOUT, taskIds: [], branch: 'orchestra/agent-a-ship', merged: true }), null)
})

test("a worktree where a session that is not the card's is open is kept, and the message says whose", async () => {
  const inShip = (row: WorkerRow): WorkerRow => ({ ...row, workspace: 'r::C:/wt/ship' })
  // Another card's agent on the same branch, retained; and one whose terminal Orca released (does not count).
  const workers = [inShip(workerRow('task_2', 'retained')), inShip(workerRow('task_other', 'retained')), inShip(workerRow('task_done', 'released'))]
  const busy = fakeCleanup({ workers, worktrees: TASK_WORKTREES, git: gone })
  const message = await cleanUpTask(busy.deps, { ...TEAM_INPUT, repoRoot: CHECKOUT, taskIds: ['task_2'], branch: 'orchestra/agent-a-ship', merged: true })
  assert.equal(
    message,
    "Closed 1 session of the task. Kept the worktree and the branch orchestra/agent-a-ship: a session that is not this card's is open in it (task_other's worker ctx_task_other)."
  )
  assert.deepEqual(removes(busy.orcaCalls), [])
  assert.deepEqual(released(busy.orcaCalls), ['ctx_task_2'], "the other card's session is left alone")

  // An agent someone started in a terminal of the worktree blocks; Orca's idle shell and the card's own terminal do not.
  const terminals: TerminalRow[] = [
    { handle: 'term_idle', title: 'Terminal 1', worktreePath: 'C:\\wt\\ship', connected: true },
    { handle: 'term_task_2', title: 'Agent A', agentIdentity: 'claude', worktreePath: 'C:/wt/ship', connected: true },
    { handle: 'term_person', title: 'Fixing tests', agentIdentity: 'codex', worktreePath: 'C:/wt/ship/', connected: true },
    { handle: 'term_elsewhere', title: 'Other', agentIdentity: 'claude', worktreePath: 'C:/wt/other', connected: true }
  ]
  assert.deepEqual(otherSessionsIn([workerRow('task_2', 'released')], terminals, 'C:/wt/ship', ['task_2']), { sessions: ['codex in "Fixing tests"'], activeShells: [] })
  const person = fakeCleanup({ workers: [workerRow('task_2', 'released')], worktrees: TASK_WORKTREES, terminals, git: gone })
  assert.equal(
    await cleanUpTask(person.deps, { ...TEAM_INPUT, repoRoot: CHECKOUT, taskIds: ['task_2'], branch: 'orchestra/agent-a-ship', merged: true }),
    'No session of the task was open. Kept the worktree and the branch orchestra/agent-a-ship: a session that is not this card\'s is open in it (codex in "Fixing tests").'
  )
  assert.deepEqual(removes(person.orcaCalls), [])
  const idle = fakeCleanup({ worktrees: TASK_WORKTREES, terminals: terminals.slice(0, 1), git: gone })
  await cleanUpTask(idle.deps, { ...TEAM_INPUT, repoRoot: CHECKOUT, taskIds: [], branch: 'orchestra/agent-a-ship', merged: true })
  assert.equal(removes(idle.orcaCalls).length, 1, 'an idle shell does not keep the worktree')

  // Without Orca's worker list nothing is known about the worktree's sessions: kept.
  const blind = fakeCleanup({ worktrees: TASK_WORKTREES, git: gone })
  blind.deps.orca = async (args) => {
    if (args[1] === 'worker-list') throw new Error('Orca is not running')
    return fakeCleanup({ worktrees: TASK_WORKTREES }).deps.orca(args)
  }
  assert.equal(
    await cleanUpTask(blind.deps, { ...TEAM_INPUT, repoRoot: CHECKOUT, taskIds: [], branch: 'orchestra/agent-a-ship', merged: true }),
    "Kept the worktree and the branch orchestra/agent-a-ship: Orca's worker list could not be read, so a session may be open in it."
  )
})

test("the card's history is saved before the branch can be deleted; when it cannot be saved nothing is removed", async () => {
  const order: string[] = []
  const saved = fakeCleanup({ worktrees: TASK_WORKTREES, git: gone })
  const orca = saved.deps.orca
  saved.deps.orca = async (args, timeoutMs) => {
    if (args[1] === 'rm') order.push('rm')
    return orca(args, timeoutMs)
  }
  const saveHistory = async (branch: string) => {
    order.push(`save ${branch}`)
  }
  await cleanUpTask(saved.deps, { ...TEAM_INPUT, repoRoot: CHECKOUT, taskIds: [], branch: 'orchestra/agent-a-ship', merged: true, saveHistory })
  assert.deepEqual(order, ['save orchestra/agent-a-ship', 'rm'])

  const failed = fakeCleanup({ worktrees: TASK_WORKTREES, git: gone })
  const message = await cleanUpTask(failed.deps, {
    ...TEAM_INPUT,
    repoRoot: CHECKOUT,
    taskIds: [],
    branch: 'orchestra/agent-a-ship',
    merged: true,
    saveHistory: async () => {
      throw new Error('EACCES: state/history is read-only')
    }
  })
  assert.equal(message, "Kept the worktree and the branch orchestra/agent-a-ship: the card's commits could not be saved to its history first (EACCES: state/history is read-only).")
  assert.deepEqual(removes(failed.orcaCalls), [])
  assert.ok(!failed.gitCalls.some((call) => call.args[0] === 'branch'))
})

test('a branch that will not delete after its worktree is removed gets its own message, naming the commit it was at', async () => {
  const { deps, orcaCalls } = fakeCleanup({
    worktrees: TASK_WORKTREES,
    git: (args) => {
      if (args[0] === 'rev-parse') return args.includes('--short') ? 'abc1234\n' : ''
      if (args[0] === 'branch') return { code: 1, stderr: "error: cannot delete branch 'orchestra/agent-a-ship' used by worktree" }
      return undefined
    }
  })
  const message = await cleanUpTask(deps, { ...TEAM_INPUT, repoRoot: CHECKOUT, taskIds: [], branch: 'orchestra/agent-a-ship', merged: true })
  assert.equal(removes(orcaCalls).length, 1)
  assert.equal(
    message,
    "Removed the worktree of orchestra/agent-a-ship (merged into release/1.0), but the branch was not deleted: error: cannot delete branch 'orchestra/agent-a-ship' used by worktree. It is at abc1234; `git branch -D orchestra/agent-a-ship` deletes it."
  )
})

test('a session that will not close and a task that ran in the checkout are said as they are', async () => {
  const { deps, orcaCalls } = fakeCleanup({ workers: CARD_WORKERS, worktrees: TASK_WORKTREES, failRelease: 'ctx_task_review' })
  for (const branch of ['current', null, 'release/1.0']) {
    const message = await cleanUpTask(deps, { ...TEAM_INPUT, repoRoot: CHECKOUT, taskIds: CARD_TASKS, branch, merged: true })
    assert.equal(message, "Closed 2 sessions of the task. Not closed: ctx_task_review (the worker has not settled). It ran in the team's checkout, so there is no worktree to remove.")
  }
  assert.deepEqual(removes(orcaCalls), [])
  // A session that would not close may still have an agent working in the worktree.
  const busy = fakeCleanup({ workers: CARD_WORKERS, worktrees: TASK_WORKTREES, failRelease: 'ctx_task_review', git: gone })
  assert.equal(
    await cleanUpTask(busy.deps, { ...TEAM_INPUT, repoRoot: CHECKOUT, taskIds: CARD_TASKS, branch: 'orchestra/agent-a-ship', merged: true }),
    'Closed 2 sessions of the task. Not closed: ctx_task_review (the worker has not settled). Kept the worktree and the branch orchestra/agent-a-ship: a session of the task may still be open in it.'
  )
  assert.deepEqual(removes(busy.orcaCalls), [])
  // A branch the spec named that the board did not make (someone's own worktree) is never removed.
  const feature: WorktreeRow = { id: 'r::C:/wt/feature', repoId: 'r', path: 'C:/wt/feature', branch: 'refs/heads/feature/login', baseRef: 'release/1.0' }
  const named = fakeCleanup({ worktrees: [...TASK_WORKTREES, feature], git: gone })
  assert.equal(
    await cleanUpTask(named.deps, { ...TEAM_INPUT, repoRoot: CHECKOUT, taskIds: [], branch: 'feature/login', merged: true }),
    'It ran in feature/login, a branch the board did not make for it, so that worktree and branch stay.'
  )
  assert.equal(await cleanupLeft(named.deps, { repoRoot: CHECKOUT, taskIds: [], branch: 'feature/login', merged: true }), null)
  assert.deepEqual(removes(named.orcaCalls), [])
  const left = fakeCleanup({ worktrees: TASK_WORKTREES.slice(0, 1), git: gone })
  assert.equal(await cleanUpTask(left.deps, { ...TEAM_INPUT, repoRoot: CHECKOUT, taskIds: [], branch: 'orchestra/agent-a-ship', merged: true }), 'No worktree of orchestra/agent-a-ship is left to remove.')
})

test('what a Done card still holds: its open sessions, and on Merged its worktree, or nothing', async () => {
  const { deps, orcaCalls } = fakeCleanup({ workers: CARD_WORKERS, worktrees: TASK_WORKTREES })
  assert.deepEqual(await cleanupLeft(deps, { repoRoot: CHECKOUT, taskIds: CARD_TASKS, branch: 'orchestra/agent-a-ship', merged: true }), { sessions: 3, worktree: 'C:/wt/ship', branch: null })
  // Closed or Approved: only the sessions; the worktree is never offered for removal.
  assert.deepEqual(await cleanupLeft(deps, { repoRoot: CHECKOUT, taskIds: CARD_TASKS, branch: 'orchestra/agent-a-ship', merged: false }), { sessions: 3, worktree: null, branch: null })
  assert.equal(await cleanupLeft(deps, { repoRoot: CHECKOUT, taskIds: ['task_old_review'], branch: 'orchestra/agent-a-ship', merged: false }), null)
  assert.deepEqual(await cleanupLeft(deps, { repoRoot: CHECKOUT, taskIds: ['task_old_review'], branch: 'current', merged: true }), null)
  assert.ok(orcaCalls.every((args) => args[1] === 'worker-list' || args[1] === 'list'), 'it only reads')
})

test('a terminal with no agent that printed output in the last 10 minutes keeps the worktree; an older or silent one does not', async () => {
  const NOW = Date.parse('2026-11-09T16:30:00Z')
  const shell = (handle: string, title: string, minutesAgo: number | null): TerminalRow => ({
    handle,
    title,
    worktreePath: 'C:/wt/ship',
    connected: true,
    ...(minutesAgo === null ? {} : { lastOutputAt: NOW - minutesAgo * 60_000 })
  })
  const terminals = [shell('term_dev', 'bun run dev', 2), shell('term_default', 'Terminal 1', 45), shell('term_new', 'Terminal 2', null)]
  assert.deepEqual(otherSessionsIn([], terminals, 'C:/wt/ship', [], NOW), { sessions: [], activeShells: ['"bun run dev"'] })
  // Just past the 10 minutes: no longer active.
  assert.deepEqual(otherSessionsIn([], [shell('term_dev', 'bun run dev', 10.01)], 'C:/wt/ship', [], NOW).activeShells, [])

  const active = fakeCleanup({ worktrees: TASK_WORKTREES, terminals, git: gone })
  active.deps.now = () => NOW
  assert.equal(
    await cleanUpTask(active.deps, { ...TEAM_INPUT, repoRoot: CHECKOUT, taskIds: [], branch: 'orchestra/agent-a-ship', merged: true }),
    'Kept the worktree and the branch orchestra/agent-a-ship: a terminal in it printed output in the last 10 minutes ("bun run dev"), so a command may be running there; Clean up can be tried again later.'
  )
  assert.deepEqual(removes(active.orcaCalls), [])

  const later = fakeCleanup({ worktrees: TASK_WORKTREES, terminals, git: gone })
  later.deps.now = () => NOW + 15 * 60_000
  await cleanUpTask(later.deps, { ...TEAM_INPUT, repoRoot: CHECKOUT, taskIds: [], branch: 'orchestra/agent-a-ship', merged: true })
  assert.equal(removes(later.orcaCalls).length, 1, 'once the shells are quiet, Orca stops them with the worktree')
})

test('a worktree rm that fails after it was sent says Orca may still be removing it, and how to check', async () => {
  const slow = fakeCleanup({ worktrees: TASK_WORKTREES, git: gone })
  const orca = slow.deps.orca
  slow.deps.orca = async (args, timeoutMs) => {
    if (args[1] === 'rm') throw new Error('orca timed out after 60000 ms')
    return orca(args, timeoutMs)
  }
  assert.equal(
    await cleanUpTask(slow.deps, { ...TEAM_INPUT, repoRoot: CHECKOUT, taskIds: [], branch: 'orchestra/agent-a-ship', merged: true }),
    'The worktree of orchestra/agent-a-ship was not removed: orca timed out after 60000 ms. Orca may still be removing it; `orca worktree show --worktree id:r::C:/wt/ship` says whether it did. The branch is at abc1234.'
  )
  assert.ok(!slow.gitCalls.some((call) => call.args[0] === 'branch'), 'the branch is not deleted while the worktree may still be there')
})

test('with no worktree left, a landed branch the board made is deleted after its history is saved; one that has not landed stays', async () => {
  const order: string[] = []
  const exists = (args: string[]): GitAnswer => {
    if (args[0] === 'rev-parse') return args.includes('--short') ? 'abc1234\n' : ''
    if (args[0] === 'branch') order.push('branch -D')
    return undefined
  }
  const left = fakeCleanup({ worktrees: TASK_WORKTREES.slice(0, 1), git: exists })
  assert.deepEqual(await cleanupLeft(left.deps, { repoRoot: CHECKOUT, taskIds: [], branch: 'orchestra/agent-a-ship', merged: true }), { sessions: 0, worktree: null, branch: 'orchestra/agent-a-ship' })
  assert.equal(await cleanupLeft(left.deps, { repoRoot: CHECKOUT, taskIds: [], branch: 'orchestra/agent-a-ship', merged: false }), null, 'only a Merged card offers its branch')
  const saveHistory = async (branch: string) => {
    order.push(`save ${branch}`)
  }
  assert.equal(
    await cleanUpTask(left.deps, { ...TEAM_INPUT, saveHistory, repoRoot: CHECKOUT, taskIds: [], branch: 'orchestra/agent-a-ship', merged: true }),
    'No worktree of orchestra/agent-a-ship was left; deleted the branch orchestra/agent-a-ship, was abc1234 (merged into release/1.0).'
  )
  assert.deepEqual(order, ['save orchestra/agent-a-ship', 'branch -D'])
  assert.deepEqual(removes(left.orcaCalls), [])

  const notLanded = fakeCleanup({
    worktrees: TASK_WORKTREES.slice(0, 1),
    git: (args) => {
      if (args[1] === '--is-ancestor') return { code: 1 }
      if (args[0] === 'diff') return 'diff --git a/src/b.ts b/src/b.ts\n'
      if (args[0] === 'apply') return { code: 1, stderr: 'error: src/b.ts: patch does not apply' }
      return exists(args)
    }
  })
  await runWithCleanup(async () => {
    assert.equal(
      await cleanUpTask(notLanded.deps, { ...TEAM_INPUT, repoRoot: CHECKOUT, taskIds: [], branch: 'orchestra/agent-a-ship', merged: true }),
      "No worktree of orchestra/agent-a-ship is left; the branch stays: it is not merged into release/1.0 (src/b.ts differs in release/1.0's checkout)."
    )
    assert.ok(!notLanded.gitCalls.some((call) => call.args[0] === 'branch'))
  }, () => removeTempFolder(TEAM))

  const unsaved = fakeCleanup({ worktrees: TASK_WORKTREES.slice(0, 1), git: exists })
  const failing = async () => {
    throw new Error('EACCES')
  }
  assert.equal(
    await cleanUpTask(unsaved.deps, { ...TEAM_INPUT, saveHistory: failing, repoRoot: CHECKOUT, taskIds: [], branch: 'orchestra/agent-a-ship', merged: true }),
    "No worktree of orchestra/agent-a-ship is left; the branch stays: the card's commits could not be saved to its history first (EACCES)."
  )
  assert.ok(!unsaved.gitCalls.some((call) => call.args[0] === 'branch'))
})

const commitAll = (cwd: string, message: string) => {
  git(cwd, 'add', '-A')
  git(cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '-m', message)
}

/** Twelve numbered lines: two tasks can change lines far enough apart for their hunks not to touch. */
const TWELVE = Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join('\n') + '\n'

/**
 * A checkout on its base branch with a.txt, gone.txt and notes.txt, and a worktree for each of the branches named
 * (orchestra/<name>), made from it. `orchestra/ship`'s commit changes a.txt, adds c.txt and deletes gone.txt; other
 * branches change one line of notes.txt (`edits`). Orca's `worktree rm` removes the worktree and deletes the branch
 * only when git calls it merged, as Orca does.
 */
async function withTaskBranch(
  run: (ctx: { repo: string; team: string; wt: string; base: string; deps: CleanupDeps; worktrees: Record<string, string> }) => Promise<void>,
  options: { edits?: Record<string, number>; autocrlf?: boolean } = {}
): Promise<void> {
  await withRepo(async (repo, team) => {
    const worktrees: Record<string, string> = {}
    return runWithCleanup(async () => {
      if (options.autocrlf) git(repo, 'config', 'core.autocrlf', 'true')
      const base = String(git(repo, 'rev-parse', '--abbrev-ref', 'HEAD')).trim()
      writeFileSync(join(repo, 'a.txt'), 'a\n')
      writeFileSync(join(repo, 'gone.txt'), 'gone\n')
      writeFileSync(join(repo, 'notes.txt'), TWELVE)
      git(repo, 'add', 'a.txt', 'gone.txt', 'notes.txt')
      git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '-m', 'base')
      if (options.autocrlf) {
        // Checked out again under core.autocrlf: CRLF in the checkout, LF in git.
        for (const file of ['a.txt', 'gone.txt', 'notes.txt']) rmSync(join(repo, file))
        git(repo, 'checkout', '--', '.')
        assert.ok(readFileSync(join(repo, 'notes.txt'), 'utf8').includes('\r\n'), 'the checkout has CRLF')
      }
      for (const name of ['ship', ...Object.keys(options.edits ?? {})]) {
        const wt = `${repo}-${name}`
        worktrees[name] = wt
        git(repo, 'worktree', 'add', '-q', '-b', `orchestra/${name}`, wt)
        if (name === 'ship') {
          writeFileSync(join(wt, 'a.txt'), 'a, changed\n')
          writeFileSync(join(wt, 'c.txt'), 'new\n')
          rmSync(join(wt, 'gone.txt'))
        } else {
          const line = (options.edits as Record<string, number>)[name]
          writeFileSync(join(wt, 'notes.txt'), TWELVE.replace(`line ${line}\n`, `line ${line}, by ${name}\n`))
        }
        commitAll(wt, `the task ${name}`)
      }
      const rows: WorktreeRow[] = [
        { id: `r::${repo}`, repoId: 'r', path: repo, branch: `refs/heads/${base}` },
        ...Object.entries(worktrees).map(([name, wt]) => ({ id: `r::${wt}`, repoId: 'r', path: wt, branch: `refs/heads/orchestra/${name}`, baseRef: base }))
      ]
      const deps: CleanupDeps = {
        git: gitCall,
        orca: async (args) => {
          if (args[1] === 'worker-list') return { workers: [], scope: { source: 'all' } }
          if (args[0] === 'terminal' && args[1] === 'list') return { terminals: [] }
          if (args[1] === 'list') return { worktrees: rows }
          if (args[1] === 'rm') {
            const index = rows.findIndex((row) => `id:${row.id}` === args[3])
            const row = rows[index]
            git(repo, 'worktree', 'remove', row.path as string)
            rows.splice(index, 1)
            try {
              git(repo, 'branch', '-d', String(row.branch).replace(/^refs\/heads\//, ''))
            } catch {
              // Not merged as far as git can tell: Orca keeps the branch.
            }
            return { removed: true }
          }
          throw new Error(`No answer for orca ${args.join(' ')}`)
        }
      }
      await run({ repo, team, wt: worktrees.ship, base, deps, worktrees })
    }, () => runWithCleanup(() => {}, ...Object.values(worktrees).map((wt) => () => removeTempFolder(wt))))
  })
}

const hasBranch = (repo: string, name = 'orchestra/ship') => String(git(repo, 'branch', '--list', name)).trim() !== ''
const tipOf = (repo: string, name = 'orchestra/ship') => String(git(repo, 'rev-parse', '--short', `refs/heads/${name}`)).trim()
/** `git diff <base> <branch> | git apply` in the checkout: how a reviewed branch lands while the checkout is dirty. */
const applyBranch = (repo: string, base: string, branch: string) =>
  execFileSync('git', ['-C', repo, 'apply'], { input: git(repo, 'diff', base, branch), stdio: ['pipe', 'pipe', 'pipe'] })

test('a branch applied to the base checkout as a patch counts as landed: the worktree is removed and the branch deleted', () =>
  withTaskBranch(async ({ repo, team, wt, base, deps }) => {
    const landing = () => branchLanding(gitCall, { repoRoot: repo, branch: 'orchestra/ship', base, baseCheckout: repo, scratchDir: join(team, 'state') })
    assert.deepEqual(await landing(), { landed: false, differs: ['gone.txt', 'c.txt', 'a.txt'] }, 'gone.txt is still there, c.txt is missing, a.txt differs (as git lists them)')
    assert.deepEqual(await branchLanding(gitCall, { repoRoot: repo, branch: 'orchestra/ship', base, baseCheckout: null, scratchDir: join(team, 'state') }), { landed: false, differs: [] })
    applyBranch(repo, base, 'orchestra/ship')
    assert.deepEqual(await landing(), { landed: true, how: 'applied' })
    // A file the task changed that the checkout changed again since.
    writeFileSync(join(repo, 'c.txt'), 'new, and edited\n')
    const kept = await cleanUpTask(deps, { ...teamOf(team), repoRoot: repo, taskIds: [], branch: 'orchestra/ship', merged: true })
    assert.equal(kept, `Kept the worktree and the branch orchestra/ship: it is not merged into ${base} (c.txt differs in ${base}'s checkout).`)
    assert.ok(hasBranch(repo) && statSync(wt).isDirectory())
    writeFileSync(join(repo, 'c.txt'), 'new\n')
    // A file the task deleted that is back in the checkout.
    writeFileSync(join(repo, 'gone.txt'), 'gone\n')
    assert.deepEqual(await landing(), { landed: false, differs: ['gone.txt'] })
    rmSync(join(repo, 'gone.txt'))
    const tip = tipOf(repo)
    const removed = await cleanUpTask(deps, { ...teamOf(team), repoRoot: repo, taskIds: [], branch: 'orchestra/ship', merged: true })
    assert.equal(removed, `Removed the worktree and deleted the branch orchestra/ship, was ${tip} (applied to ${base}'s checkout).`)
    assert.ok(!hasBranch(repo), 'the board deletes the branch Orca kept')
    assert.deepEqual(readdirSync(join(repo, '..')).filter((name) => name === basename(wt)), [])
  }))

test('two branches that changed the same file, both applied to the checkout, each count as landed and are removed', () =>
  withTaskBranch(
    async ({ repo, team, base, deps, worktrees }) => {
      applyBranch(repo, base, 'orchestra/top')
      applyBranch(repo, base, 'orchestra/bottom')
      const landing = (name: string) => branchLanding(gitCall, { repoRoot: repo, branch: `orchestra/${name}`, base, baseCheckout: repo, scratchDir: join(team, 'state') })
      assert.deepEqual(await landing('top'), { landed: true, how: 'applied' })
      assert.deepEqual(await landing('bottom'), { landed: true, how: 'applied' })
      // The checkout changed one task's lines again: that one is kept, naming the file; the other is removed.
      writeFileSync(join(repo, 'notes.txt'), readFileSync(join(repo, 'notes.txt'), 'utf8').replace('line 2, by top', 'line 2, by top, then edited'))
      const kept = await cleanUpTask(deps, { ...teamOf(team), repoRoot: repo, taskIds: [], branch: 'orchestra/top', merged: true })
      assert.equal(kept, `Kept the worktree and the branch orchestra/top: it is not merged into ${base} (notes.txt differs in ${base}'s checkout).`)
      assert.ok(hasBranch(repo, 'orchestra/top') && existsSync(worktrees.top))
      const tip = tipOf(repo, 'orchestra/bottom')
      const removed = await cleanUpTask(deps, { ...teamOf(team), repoRoot: repo, taskIds: [], branch: 'orchestra/bottom', merged: true })
      assert.equal(removed, `Removed the worktree and deleted the branch orchestra/bottom, was ${tip} (applied to ${base}'s checkout).`)
      assert.ok(!hasBranch(repo, 'orchestra/bottom') && !existsSync(worktrees.bottom))
    },
    { edits: { top: 2, bottom: 11 } }
  ))

test('a CRLF checkout (core.autocrlf) of an applied branch counts as landed', () =>
  withTaskBranch(
    async ({ repo, team, base }) => {
      applyBranch(repo, base, 'orchestra/top')
      assert.deepEqual(await branchLanding(gitCall, { repoRoot: repo, branch: 'orchestra/top', base, baseCheckout: repo, scratchDir: join(team, 'state') }), { landed: true, how: 'applied' })
      assert.deepEqual(await branchLanding(gitCall, { repoRoot: repo, branch: 'orchestra/ship', base, baseCheckout: repo, scratchDir: join(team, 'state') }), {
        landed: false,
        differs: ['gone.txt', 'c.txt', 'a.txt']
      })
    },
    { edits: { top: 5 }, autocrlf: true }
  ))

test('a merged branch whose worktree holds uncommitted work is kept until that work is gone', () =>
  withTaskBranch(async ({ repo, team, wt, base, deps }) => {
    git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'merge', '-q', '--no-edit', 'orchestra/ship')
    writeFileSync(join(wt, 'notes.txt'), 'scratch\n')
    const kept = await cleanUpTask(deps, { ...teamOf(team), repoRoot: repo, taskIds: [], branch: 'orchestra/ship', merged: true })
    assert.equal(kept, 'Kept the worktree and the branch orchestra/ship: its worktree has uncommitted changes (notes.txt (modified)).')
    assert.ok(hasBranch(repo) && statSync(join(wt, 'notes.txt')).isFile())
    git(wt, 'checkout', '--', 'notes.txt')
    const tip = tipOf(repo)
    const removed = await cleanUpTask(deps, { ...teamOf(team), repoRoot: repo, taskIds: [], branch: 'orchestra/ship', merged: true })
    assert.equal(removed, `Removed the worktree and deleted the branch orchestra/ship, was ${tip} (merged into ${base}).`)
    assert.ok(!hasBranch(repo))
  }))

test('an applied branch whose worktree Orca removed after the board stopped waiting is deleted by the next Clean up', () =>
  withTaskBranch(async ({ repo, team, wt, base, deps }) => {
    applyBranch(repo, base, 'orchestra/ship')
    // Orca finished the removal on its own; it keeps a branch git does not call merged.
    git(repo, 'worktree', 'remove', wt)
    const orca = deps.orca
    const after: CleanupDeps = {
      ...deps,
      orca: async (args, timeoutMs) => (args[1] === 'list' ? { worktrees: [{ id: `r::${repo}`, repoId: 'r', path: repo, branch: `refs/heads/${base}` }] } : orca(args, timeoutMs))
    }
    assert.deepEqual(await cleanupLeft(after, { repoRoot: repo, taskIds: [], branch: 'orchestra/ship', merged: true }), { sessions: 0, worktree: null, branch: 'orchestra/ship' })
    const tip = tipOf(repo)
    const message = await cleanUpTask(after, { ...teamOf(team), repoRoot: repo, taskIds: [], branch: 'orchestra/ship', merged: true })
    assert.equal(message, `No worktree of orchestra/ship was left; deleted the branch orchestra/ship, was ${tip} (applied to ${base}'s checkout).`)
    assert.ok(!hasBranch(repo))
    assert.equal(await cleanupLeft(after, { repoRoot: repo, taskIds: [], branch: 'orchestra/ship', merged: true }), null)
    assert.deepEqual(readdirSync(join(team, 'state')), [], 'the landing patch is gone from state/')
  }))

test("a review names its card's round; after the implementer's rename its old file still reaches the card", () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchestra-reviews-'))
  return runWithCleanup(() => {
    mkdirSync(join(dir, 'tasks'))
    writeFileSync(join(dir, 'tasks', 'bagus-ship-it.md'), '# Task: Ship it\n')
    const review = '# Task: Review — Ship it\n\n**Reviews:** tasks/agent-a-ship-it.md (round 2)\n\n## Review\n**Reviews:** tasks/other.md\n'
    const linked = reviewLink(dir, { 'agent-a': 'bagus' })
    assert.ok(reviewsRound(review, 'tasks/bagus-ship-it.md', 2, linked))
    assert.ok(!reviewsRound(review, 'tasks/bagus-ship-it.md', 1, linked), 'another round')
    assert.ok(!reviewsRound(review, 'tasks/bagus-ship-it.md', 2), 'without the rename map, only the file it names')
    assert.ok(reviewsRound(review, 'tasks/agent-a-ship-it.md', 2))
    assert.ok(!reviewsRound(review, 'tasks/other.md', 1, linked), 'a line under ## Review is not read')
    assert.ok(!reviewsRound('# Task: Ship it\n', 'tasks/bagus-ship-it.md', 1, linked), 'not a review')
    // While the old file is there, the link is that file, as the reader resolves it.
    writeFileSync(join(dir, 'tasks', 'agent-a-ship-it.md'), '# Task: Ship it\n')
    assert.ok(!reviewsRound(review, 'tasks/bagus-ship-it.md', 2, linked))
  }, () => removeTempFolder(dir))
})

const mergeIn = (repo: string, ...args: string[]) => git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args)

test('a branch merged with --no-ff outside the board is recorded as Merged, naming the merge commit, and cleaned up', () =>
  withTaskBranch(async ({ repo, team, wt, base, deps }) => {
    const rows = (await deps.orca(['worktree', 'list'])) as { worktrees: WorktreeRow[] }
    assert.equal(taskBase(rows.worktrees, repo, 'orchestra/ship'), base, "the worktree's baseRef")
    const gitCalls: string[][] = []
    const counted: typeof gitCall = (args, cwd) => (gitCalls.push(args), gitCall(args, cwd))
    let asked = 0
    const notYet = await outsideMerge(counted, { repoRoot: repo, branch: 'orchestra/ship', base: () => (asked++, base) })
    assert.equal(notYet, null, 'not merged yet')
    assert.deepEqual([gitCalls.length, asked], [1, 0], 'one git call, and Orca is not asked for the base')
    mergeIn(repo, 'merge', '-q', '--no-ff', '-m', 'Merge orchestra/ship', 'orchestra/ship')
    const merge = String(git(repo, 'rev-parse', '--short', 'HEAD')).trim()
    const found = await outsideMerge(gitCall, { repoRoot: repo, branch: 'orchestra/ship', base: () => base })
    assert.deepEqual(found, { branch: 'orchestra/ship', base, merge })

    const line = await recordOutsideMerge(team, 'spec:agent-a-ship', found as NonNullable<typeof found>, new Date('2026-11-10T09:15:00Z'))
    assert.equal(line, `Merged — 2026-11-10 09:15 UTC (detected by Orchestra Board: orchestra/ship is in ${base} at ${merge}).`)
    assert.ok(readFileSync(join(team, 'tasks', 'agent-a-ship.md'), 'utf8').endsWith(`\n\n## Review\n${line}\n`))

    // The Merged cleanup, as the verdict runs it: the card's session closes, the worktree and the branch go.
    const releasedCalls: string[] = []
    const withSession: CleanupDeps = {
      ...deps,
      orca: async (args, timeoutMs) => {
        if (args[1] === 'worker-list') return { workers: [workerRow('task_ship', 'retained')], scope: { source: 'all' } }
        if (args[1] === 'worker-release') {
          releasedCalls.push(args[3])
          return { dispatchId: args[3], state: 'released' }
        }
        return deps.orca(args, timeoutMs)
      }
    }
    const tip = tipOf(repo)
    const message = await cleanUpTask(withSession, { ...teamOf(team), repoRoot: repo, taskIds: ['task_ship'], branch: 'orchestra/ship', merged: true })
    assert.equal(message, `Closed 1 session of the task. Removed the worktree and deleted the branch orchestra/ship, was ${tip} (merged into ${base}).`)
    assert.deepEqual(releasedCalls, ['ctx_task_ship'])
    assert.ok(!hasBranch(repo) && !existsSync(wt))
    assert.equal(await outsideMerge(gitCall, { repoRoot: repo, branch: 'orchestra/ship', base: () => base }), null, 'a branch that is gone is not merged again')
  }))

test('a branch with no commit of its own, a cherry-picked landing and a squashed landing are never recorded as Merged', () =>
  withTaskBranch(async ({ repo, base }) => {
    git(repo, 'branch', 'orchestra/idle')
    assert.equal(await outsideMerge(gitCall, { repoRoot: repo, branch: 'orchestra/idle', base: () => base }), null, 'still at its fork point')
    mergeIn(repo, 'cherry-pick', 'orchestra/ship')
    assert.equal(await outsideMerge(gitCall, { repoRoot: repo, branch: 'orchestra/ship', base: () => base }), null, 'cherry-picked')
    git(repo, 'reset', '-q', '--hard', 'HEAD~1')
    mergeIn(repo, 'merge', '-q', '--squash', 'orchestra/ship')
    mergeIn(repo, 'commit', '-q', '-m', 'Squashed')
    assert.equal(await outsideMerge(gitCall, { repoRoot: repo, branch: 'orchestra/ship', base: () => base }), null, 'squashed')
    // A base moved past the idle branch still holds no merge of it.
    assert.equal(await outsideMerge(gitCall, { repoRoot: repo, branch: 'orchestra/idle', base: () => base }), null)
    assert.equal(await outsideMerge(gitCall, { repoRoot: repo, branch: 'feature/x', base: () => base }), null, 'a branch the board did not make')
    assert.equal(await outsideMerge(gitCall, { repoRoot: repo, branch: 'orchestra/ship', base: () => 'no-such-base' }), null)
  }))

test('only an Under Review card with a branch the board made is checked for a merge outside the board', () => {
  const card = { column: 'Under Review', specFile: 'tasks/agent-a-ship.md', reviews: null, branch: 'orchestra/agent-a-ship' } as const
  assert.ok(checksOutsideMerge(card))
  for (const column of ['Backlog', 'In Progress', 'Done'] as const) assert.ok(!checksOutsideMerge({ ...card, column }), column)
  assert.ok(!checksOutsideMerge({ ...card, branch: 'current' }), 'ran in the checkout')
  assert.ok(!checksOutsideMerge({ ...card, branch: 'feature/x' }), 'a branch the spec named')
  assert.ok(!checksOutsideMerge({ ...card, reviews: 'tasks/agent-a-ship.md' }), 'a review card')
  assert.ok(!checksOutsideMerge({ ...card, specFile: null }), 'not a spec')
  const rows: WorktreeRow[] = [{ id: 'r::C:/repo', repoId: 'r', path: 'C:/repo', branch: 'refs/heads/release/1.0' }]
  assert.equal(taskBase(rows, 'C:/repo', 'orchestra/agent-a-ship'), 'release/1.0', "no worktree: the team checkout's branch")
})

test('withDependsOn rewrites the first Depends on line where it is, drops the others, adds one under Priority, and leaves the prompts and the Review lines alone', () => {
  const spec = '# Agent\n**Depends on:** prompt line\n\n---\n\n# Task: X\n\n**Priority:** P1\n**Depends on:** A\n**Branch:** new\n**Depends on:** B\n\nBody.\n\n## Review\n**Depends on:** review line\n'
  assert.equal(
    withDependsOn(spec, ['New A', 'B']),
    '# Agent\n**Depends on:** prompt line\n\n---\n\n# Task: X\n\n**Priority:** P1\n**Depends on:** New A; B\n**Branch:** new\n\nBody.\n\n## Review\n**Depends on:** review line\n'
  )
  assert.equal(withDependsOn('---\n\n# Task: X\n\n**Priority:** P1\n\nBody.\n', ['A']), '---\n\n# Task: X\n\n**Priority:** P1\n**Depends on:** A\n\nBody.\n')
  assert.equal(withDependsOn('---\r\n\r\n# Task: X\r\n\r\n**Priority:** P1\r\n**Depends on:** A\r\n\r\nBody.\r\n', []), '---\n\n# Task: X\n\n**Priority:** P1\n\nBody.\n', 'no entry: the line goes')
  assert.equal(withDependsOn('---\n\n# Task: X\n\nBody.\n', ['A']), '---\n\n# Task: X\n\n**Depends on:** A\n\nBody.\n', 'no Priority line: under the title')
  assert.equal(withDependsOn('---\n\nBody.\n', ['A']), '---\n\n**Depends on:** A\n\nBody.\n', 'no title either: at the top of the brief')
})
