import { assert, test } from 'orca/testing'
import type { CleanupResult, MergeStep, MergeView } from '../protocol'
import { interrupted } from '../merge'
import { cleanupGroup, cleanupLines, mergeGroups, shortCommand, stepGroups } from './merge-steps'

const step = (kind: MergeStep['kind'], name: string, state: MergeStep['state'], ms: number | null = null): MergeStep => ({
  kind,
  name,
  command: null,
  state,
  detail: '',
  output: '',
  ms,
  worker: kind !== 'land'
})

const shape = (state: MergeStep['state'] = 'passed') => ['One commit of its own', 'Message is <type>: <summary>', "Task's worktree is clean", "Team's checkout is clean and on main"].map((name) => step('shape', name, state))

test('after a merge whose steps all passed, Ready to land and Checks fold with "n of n" and the checks\' total time; the Merge group stays open', () => {
  const steps = [...shape(), step('trial', 'Merges cleanly with main', 'passed', 2000), step('check', 'typecheck', 'passed', 61_000), step('check', 'test', 'passed', 120_000), step('land', 'Merge into main', 'passed', 500)]
  const groups = mergeGroups(steps)
  assert.deepEqual(
    groups.map((group) => [group.id, group.name, group.state, group.passed, group.steps.length, group.ms, group.open, group.failed]),
    [
      ['ready', 'Ready to land', 'passed', 4, 4, null, false, null],
      ['checks', 'Checks on the merge result', 'passed', 3, 3, 183_000, false, null],
      ['merge', 'Merge', 'passed', 1, 1, 500, true, null]
    ]
  )
  assert.ok(!steps.some((entry) => entry.kind !== 'land' && entry.name.startsWith('Merge ')), 'only the merge is named Merge')
})

test('a failed check opens its group with the failed step marked; the steps after it are skipped and no Merge group shows', () => {
  const steps = [...shape(), step('trial', 'Merges cleanly with main', 'passed', 2000), step('check', 'typecheck', 'failed', 3000), step('check', 'test', 'skipped')]
  const groups = mergeGroups(steps)
  assert.deepEqual(groups.map((group) => [group.id, group.state, group.open, group.failed, group.passed]), [
    ['ready', 'passed', false, null, 4],
    ['checks', 'failed', true, 1, 1]
  ])
  // A failed landing shape opens Ready to land; the Checks never started.
  const shapeFailed = mergeGroups([...shape().slice(0, 3), step('shape', "Team's checkout is clean and on main", 'failed')])
  assert.deepEqual(shapeFailed.map((group) => [group.id, group.state, group.open, group.failed]), [['ready', 'failed', true, 3]])
})

test('while Approve & merge runs, the groups fill in order and the running one is open', () => {
  assert.deepEqual(mergeGroups([]), [], 'before the first click: no groups')
  const running = mergeGroups([...shape(), step('trial', 'Merges cleanly with main', 'passed', 1000), step('check', 'typecheck', 'running'), step('check', 'test', 'pending')])
  assert.deepEqual(running.map((group) => [group.id, group.state, group.open]), [
    ['ready', 'passed', false],
    ['checks', 'running', true]
  ])
  const between = mergeGroups([...shape(), step('trial', 'Merges cleanly with main', 'passed', 1000), step('check', 'typecheck', 'pending')])
  assert.equal(between[1].state, 'running', 'some passed and the next waits: still running')
  const landing = mergeGroups([...shape(), step('trial', 'Merges cleanly with main', 'passed'), step('land', 'Merge into main', 'running')])
  assert.deepEqual(landing.map((group) => [group.id, group.state]), [['ready', 'passed'], ['checks', 'passed'], ['merge', 'running']])
})

test('a run the board stopped mid-checks leaves its group skipped and open, never running', () => {
  const view = { key: 'k', phase: 'checking', steps: [...shape(), step('trial', 'Merges cleanly with main', 'passed', 1000), step('check', 'typecheck', 'running'), step('check', 'test', 'pending')] } as MergeView
  const saved = interrupted({ folder: { k: view } }).views.folder.k
  assert.equal(saved.phase, 'failed')
  assert.deepEqual(mergeGroups(saved.steps).map((group) => [group.id, group.state, group.open, group.passed]), [
    ['ready', 'passed', false, 4],
    ['checks', 'skipped', true, 1]
  ])
  assert.equal(mergeGroups([step('check', 'test', 'skipped')])[0].state, 'skipped')
})

test('a conflict shows in the open Checks group, and nothing merged', () => {
  const groups = mergeGroups([...shape(), step('trial', 'Conflicts with main', 'failed', 900)])
  assert.deepEqual(groups.map((group) => [group.id, group.state, group.open, group.steps[group.failed ?? 0]?.name]), [
    ['ready', 'passed', false, 'One commit of its own'],
    ['checks', 'failed', true, 'Conflicts with main']
  ])
  assert.ok(!groups.some((group) => group.id === 'merge'))
})

test('steps saved before they had kinds of their own: the first merge step is the trial merge, a later one the merge', () => {
  const saved = [...shape(), step('merge', 'Merge into main', 'passed'), step('check', 'test', 'passed'), step('merge', 'Merge --no-ff into main', 'passed')]
  assert.deepEqual(stepGroups(saved), ['ready', 'ready', 'ready', 'ready', 'checks', 'checks', 'merge'])
  assert.deepEqual(mergeGroups(saved).map((group) => group.steps.map((entry) => entry.name)).at(-1), ['Merge --no-ff into main'], 'the saved names stay')
  // A conflict saved then: one merge step, the trial.
  assert.deepEqual(stepGroups([...shape(), step('merge', 'Merge into main', 'failed')]).at(-1), 'checks')
  // No project checks: the trial and the merge back to back.
  assert.deepEqual(stepGroups([step('merge', 'Merge into main', 'passed'), step('merge', 'Merge --no-ff into main', 'passed')]), ['checks', 'merge'])
})

const cleanup = (worktree: CleanupResult['worktree'], branch: CleanupResult['branch'] = { state: 'done', reason: '', detail: '' }): CleanupResult => ({
  sessions: { closed: 2, moved: 0, kept: [], error: null },
  worktree,
  branch
})

test('a cleanup that removed everything folds the Cleanup group with "3 of 3"', () => {
  const done = cleanup({ state: 'done', reason: '', detail: '' })
  assert.deepEqual(cleanupGroup(done, { left: false }), { state: 'passed', passed: 3, total: 3, open: false })
  // A part with nothing to do counts as passed (a cleanup that keeps neither a worktree nor a branch).
  const none = cleanup({ state: 'none', reason: '', detail: '' }, { state: 'none', reason: '', detail: '' })
  assert.deepEqual(cleanupGroup(none, { left: false }), { state: 'passed', passed: 3, total: 3, open: false })
})

test('a cleanup that kept a part opens the Cleanup group with its count, and the part is not passed', () => {
  assert.deepEqual(cleanupGroup(cleanup({ state: 'kept', reason: 'a program holds the folder open', detail: '' }), { left: false }), { state: 'kept', passed: 2, total: 3, open: true })
  // Orca could not read its worker list: the sessions part is kept.
  const unreadable: CleanupResult = { ...cleanup({ state: 'done', reason: '', detail: '' }), sessions: { closed: 0, moved: 0, kept: [], error: 'unreachable' } }
  assert.deepEqual(cleanupGroup(unreadable, { left: false }), { state: 'kept', passed: 2, total: 3, open: true })
})

test('a card that still holds something keeps the Cleanup group open, even when its cleanup removed everything', () => {
  assert.deepEqual(cleanupGroup(cleanup({ state: 'done', reason: '', detail: '' }), { left: true }), { state: 'kept', passed: 3, total: 3, open: true })
  assert.deepEqual(cleanupGroup(null, { left: true }), { state: 'kept', passed: null, total: null, open: true })
})

test('the Sessions line names the Dispatches of the sessions that moved to a later round in its tooltip only, next to the kept ones', () => {
  const moved: CleanupResult = { ...cleanup({ state: 'done', reason: '', detail: '' }), sessions: { closed: 1, moved: 1, movedIds: ['ctx_r1'], kept: [], error: null } }
  assert.deepEqual(cleanupLines(moved)[0], { label: 'Sessions', state: 'done', text: 'closed 1, 1 moved to a later round', title: 'ctx_r1: moved to a later round' })
  const both: CleanupResult = { ...moved, sessions: { closed: 1, moved: 1, movedIds: ['ctx_r1'], kept: [{ dispatchId: 'ctx_r2', reason: 'retained, user_kept' }], error: null } }
  assert.deepEqual(cleanupLines(both)[0], { label: 'Sessions', state: 'kept', text: 'closed 1, 1 moved to a later round, 1 kept open (retained, user_kept)', title: 'ctx_r1: moved to a later round\nctx_r2: retained, user_kept' })
})

test('a cleanup saved before the moved Dispatches were taken down shows the same Sessions line and tooltip as it did', () => {
  const saved: CleanupResult = { ...cleanup({ state: 'done', reason: '', detail: '' }), sessions: { closed: 1, moved: 1, kept: [], error: null } }
  assert.deepEqual(cleanupLines(saved)[0], { label: 'Sessions', state: 'done', text: 'closed 1, 1 moved to a later round', title: '' })
  const savedKept: CleanupResult = { ...saved, sessions: { closed: 0, moved: 0, kept: [{ dispatchId: 'ctx_old', reason: 'busy' }], error: null } }
  assert.deepEqual(cleanupLines(savedKept)[0], { label: 'Sessions', state: 'kept', text: '1 kept open (busy)', title: 'ctx_old: busy' })
})

test('a cleanup that waits for the lead is open with no count and is not passed', () => {
  assert.deepEqual(cleanupGroup(cleanup({ state: 'done', reason: '', detail: '' }), { left: false, waiting: true }), { state: 'waiting', passed: null, total: null, open: true })
  assert.deepEqual(cleanupGroup(null, { left: true, waiting: true }), { state: 'waiting', passed: null, total: null, open: true })
})

test('a card merged before the cleanup was kept part by part has no parts to count: its sentence shows, open', () => {
  assert.deepEqual(cleanupGroup(null, { left: false }), { state: 'passed', passed: null, total: null, open: true })
  assert.deepEqual(cleanupGroup(undefined, { left: false }), { state: 'passed', passed: null, total: null, open: true })
})

test('a command that starts with an absolute path to a program shows the program\'s name and its arguments', () => {
  assert.equal(shortCommand('C:\\Users\\someone\\AppData\\Local\\Programs\\orca\\orca.exe plugin types .'), 'orca plugin types .')
  assert.equal(shortCommand('"C:\\Program Files\\Orca\\Orca.EXE" plugin test .'), 'Orca plugin test .')
  assert.equal(shortCommand('C:/tools/node/npm.cmd run lint'), 'npm run lint')
  assert.equal(shortCommand('/usr/local/bin/orca plugin test .'), 'orca plugin test .')
  assert.equal(shortCommand('"/opt/my tools/orca" plugin types .'), 'orca plugin types .')
  assert.equal(shortCommand('/usr/bin/python3.12 -m pytest'), 'python3.12 -m pytest', 'only a program extension is dropped')
  assert.equal(shortCommand('\\\\server\\share\\check.bat --all'), 'check --all')
  assert.equal(shortCommand('/usr/local/bin/make'), 'make')
  // Anything else shows as it is.
  for (const command of ['bun run typecheck', 'npm run test', './scripts/check.sh', 'node_modules/.bin/tsc.exe -p .', '"unterminated', '']) assert.equal(shortCommand(command), command)
})
