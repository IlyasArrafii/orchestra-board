import { assert, test } from 'orca/testing'
import type { MergeStep, MergeView } from '../protocol'
import { interrupted } from '../merge'
import { mergeGroups, shortCommand, stepGroups } from './merge-steps'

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
  const saved = interrupted({ folder: { k: view } }).folder.k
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
