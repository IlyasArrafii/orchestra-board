// scripts/dev-runtime.mjs for real, on Node, on a scratch repository (in a folder with a space in its name), against a
// stand-in `orca` that keeps Orca's dev folders in state.json. Like Orca, a load without --approve asks for approval and
// leaves the folder loaded but not running. A `plugin list` counts a reload only while the probe file exists in a team
// folder that a loaded folder holds, so a probe that writes nothing, or deletes its file before the count is read,
// cannot pass. It logs every call, so the tests check the calls and their order. Nothing here runs PowerShell.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, test } from 'orca/testing'
import { removeTempFolder, runWithCleanup } from './test-temp-folder'

const SCRIPT = fileURLToPath(new URL('../scripts/dev-runtime.mjs', import.meta.url))
const FINGERPRINT = 'sha256-standin'

const STAND_IN = String.raw`
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require('node:fs')
const { join, resolve } = require('node:path')
const statePath = join(__dirname, 'state.json')
const state = JSON.parse(readFileSync(statePath, 'utf8'))
const argv = process.argv.slice(2).filter((arg) => arg !== '--json')
appendFileSync(join(__dirname, 'calls.log'), argv.join(' ') + '\n')
const norm = (path) => resolve(path).replace(/[\\/]+$/, '').replace(/\\/g, '/').toLowerCase()
function answer(body, code) {
  writeFileSync(statePath, JSON.stringify(state))
  process.stdout.write(JSON.stringify(body))
  process.exit(code)
}
const loaded = state.loaded
switch (argv.slice(0, 3).join(' ')) {
  case 'plugin dev unload': {
    const target = norm(argv[3])
    if (!loaded.some((folder) => norm(folder) === target)) {
      answer({ ok: false, error: { code: 'plugin_not_found', message: 'That folder is not a loaded development folder.', data: { loaded } } }, 1)
    }
    state.loaded = loaded.filter((folder) => norm(folder) !== target)
    answer({ ok: true, result: { unloaded: argv[3] } }, 0)
  }
  case 'plugin dev load': {
    if (!loaded.some((folder) => norm(folder) === norm(argv[3]))) state.loaded = [...loaded, argv[3]]
    if (argv[4] !== '--approve' || argv[5] !== '${FINGERPRINT}') {
      answer({ ok: false, error: { code: 'approval_required', message: 'Approval required.', data: { pluginKey: 'local.orchestra-board', name: 'Orchestra Board', version: '0.4.0', approvalFingerprint: '${FINGERPRINT}', grants: { execution: 'trusted-worker', executionDescription: 'Runs its own code.', capabilities: [{ description: 'Start agents' }], contributions: [{ kind: 'commands', name: 'Open board' }] } } } }, 3)
    }
    answer({ ok: true, result: { loaded: argv[3] } }, 0)
  }
  case 'plugin list': {
    const team = norm(state.team) + '/'
    const probe = existsSync(join(state.team, '.dev-runtime-probe.tmp'))
    if (probe && loaded.some((folder) => team.startsWith(norm(folder) + '/'))) state.count += 1
    const plugins = loaded.length ? [{ pluginKey: 'local.orchestra-board', isDev: true, devChangeCount: state.count }] : []
    answer({ ok: true, result: { plugins } }, 0)
  }
  default:
    answer({ ok: false, error: { code: 'unexpected', message: 'unexpected call: ' + argv.join(' ') } }, 1)
}
`

type Bench = { root: string; repo: string; runtime: string; team: string; bin: string; env: NodeJS.ProcessEnv }

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' })
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`)
  return result.stdout.trim()
}

function bench(): Bench {
  const root = mkdtempSync(join(tmpdir(), 'orchestra dev-runtime-'))
  const repo = join(root, 'board')
  const runtime = join(root, 'board-runtime')
  const team = join(repo, '.orca-team')
  const bin = join(root, 'bin')
  for (const dir of [team, bin]) mkdirSync(dir, { recursive: true })
  // The script and the stand-in run on the Node running the tests: Orca's executable as Node under `orca plugin test`.
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`, ELECTRON_RUN_AS_NODE: '1', GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' }
  // Windows names it Path; a second, differently cased copy would leave the child's PATH to chance.
  delete env.Path
  git(root, 'init', '-q', '-b', 'main', repo)
  writeFileSync(join(repo, '.gitignore'), '.orca-team/\n')
  writeFileSync(join(team, 'team.json'), '{}')
  spawnSync('git', ['add', '.'], { cwd: repo, env })
  spawnSync('git', ['commit', '-q', '-m', 'first'], { cwd: repo, env })
  writeFileSync(join(bin, 'orca.cjs'), STAND_IN)
  // The script drops ELECTRON_RUN_AS_NODE for the orca it starts, so the stand-in sets it again for itself.
  if (process.platform === 'win32') {
    writeFileSync(join(bin, 'orca.cmd'), `@echo off\r\nset ELECTRON_RUN_AS_NODE=1\r\n"${process.execPath}" "%~dp0orca.cjs" %*\r\n`)
  } else {
    writeFileSync(join(bin, 'orca'), `#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec '${process.execPath.replace(/'/g, `'\\''`)}' "$(dirname "$0")/orca.cjs" "$@"\n`)
    chmodSync(join(bin, 'orca'), 0o755)
  }
  writeFileSync(join(bin, 'state.json'), JSON.stringify({ loaded: [repo], team, count: 0 }))
  return { root, repo, runtime, team, bin, env }
}

function script(b: Bench, args: string[], input = ''): { status: number | null; out: string; calls: string[] } {
  writeFileSync(join(b.bin, 'calls.log'), '')
  const result = spawnSync(process.execPath, [SCRIPT, ...args], { env: b.env, input, encoding: 'utf8', timeout: 120_000, windowsHide: true })
  assert.ok(!result.error, `node ran: ${result.error?.message}`)
  // Paths in the log, with the scratch folder as <root> and forward slashes, so the order reads the same everywhere.
  const tidy = (text: string) => text.split(b.root).join('<root>').replace(/\\/g, '/')
  const calls = readFileSync(join(b.bin, 'calls.log'), 'utf8').split(/\r?\n/).filter(Boolean).map(tidy)
  return { status: result.status, out: tidy(`${result.stdout}${result.stderr}`), calls }
}

function run(b: Bench, action: string, input = '') {
  return script(b, [action, '--repo', b.repo, '--runtime', b.runtime, '--probe-seconds', '0'], input)
}

function loaded(b: Bench): string[] {
  return (JSON.parse(readFileSync(join(b.bin, 'state.json'), 'utf8')) as { loaded: string[] }).loaded
}

function withBench(body: (b: Bench) => void): Promise<void> {
  const b = bench()
  return runWithCleanup(() => {
    body(b)
  }, () => removeTempFolder(b.root))
}

test('setup creates the runtime, unloads the checkout, loads the runtime after a yes, and probes the reload count', () =>
  withBench((b) => {
    const result = run(b, 'setup', 'y\n')
    assert.equal(result.status, 0, result.out)
    assert.deepEqual(result.calls, [
      'plugin dev unload <root>/board-runtime/.dev-runtime-query',
      'plugin dev unload <root>/board',
      'plugin dev load <root>/board-runtime',
      `plugin dev load <root>/board-runtime --approve ${FINGERPRINT}`,
      'plugin list',
      'plugin list'
    ])
    assert.equal(git(b.runtime, 'rev-parse', 'HEAD'), git(b.repo, 'rev-parse', 'main'))
    assert.match(result.out, /Runtime <root>\/board-runtime created at main\./)
    assert.match(result.out, /Orchestra Board 0\.4\.0 needs your approval before Orca runs it\. Approving grants:\n {2}- Runs its own code\.\n {2}- Start agents\n {2}- commands: Open board\nApprove and load\? \[y\/N\]/)
    assert.match(result.out, /Approved and loaded <root>\/board-runtime\./)
    assert.match(result.out, /Runtime: [0-9a-f]{7}, the commit of main\./)
    assert.match(result.out, /the reload count stayed at 0/)
    assert.ok(!existsSync(join(b.team, '.dev-runtime-probe.tmp')), 'the probe file is deleted')
    assert.deepEqual(loaded(b), [b.runtime])
    assert.deepEqual(readFileSync(join(b.team, 'team.json'), 'utf8'), '{}', 'the team folder is left as it was')
  }))

test('setup never approves without a yes, says no board runs, and approves on the next setup', () =>
  withBench((b) => {
    const result = run(b, 'setup', 'n\n')
    assert.equal(result.status, 3, result.out)
    assert.ok(!result.calls.some((call) => call.includes('--approve')), result.calls.join('\n'))
    assert.match(result.out, /Not approved: .* stays loaded, but nothing in it runs\. No board runs now: the checkout is unloaded\. Run setup again to approve, or remove/)
    assert.deepEqual(loaded(b), [b.runtime], 'the declined runtime stays loaded, as in Orca')

    const again = run(b, 'setup', 'y\n')
    assert.equal(again.status, 0, again.out)
    assert.match(again.out, /Runtime <root>\/board-runtime moved to main\./)
    assert.deepEqual(again.calls, [
      'plugin dev unload <root>/board-runtime/.dev-runtime-query',
      'plugin dev load <root>/board-runtime',
      `plugin dev load <root>/board-runtime --approve ${FINGERPRINT}`,
      'plugin list',
      'plugin list'
    ])
    assert.deepEqual(loaded(b), [b.runtime])
  }))

test('setup with no answer at all (the input ends) does not approve', () =>
  withBench((b) => {
    const result = run(b, 'setup')
    assert.equal(result.status, 3, result.out)
    assert.ok(!result.calls.some((call) => call.includes('--approve')), result.calls.join('\n'))
  }))

test('update moves the runtime to the ref, status names the loaded folder, the commit and the probe, remove restores the checkout after asking', () =>
  withBench((b) => {
    assert.equal(run(b, 'setup', 'y\n').status, 0)
    writeFileSync(join(b.repo, 'next.txt'), 'next')
    spawnSync('git', ['add', '.'], { cwd: b.repo, env: b.env })
    spawnSync('git', ['commit', '-q', '-m', 'second'], { cwd: b.repo, env: b.env })
    const head = git(b.repo, 'rev-parse', 'main')

    const behind = run(b, 'status')
    assert.equal(behind.status, 0, behind.out)
    assert.match(behind.out, /Dev-loaded: <root>\/board-runtime \(the runtime\)/)
    assert.match(behind.out, /main is at [0-9a-f]{7}, 1 commit\(s\) ahead\. Run update\./)
    assert.match(behind.out, /the reload count stayed at 0/)

    const update = run(b, 'update')
    assert.equal(update.status, 0, update.out)
    assert.deepEqual(update.calls, [], 'update only moves the worktree: Orca reloads the runtime by itself')
    assert.equal(git(b.runtime, 'rev-parse', 'HEAD'), head)
    assert.match(update.out, new RegExp(`Runtime: ${head.slice(0, 7)}, the commit of main\\.`))

    const remove = run(b, 'remove', 'y\ny\n')
    assert.equal(remove.status, 0, remove.out)
    assert.deepEqual(remove.calls, [
      'plugin dev unload <root>/board-runtime/.dev-runtime-query',
      'plugin dev unload <root>/board-runtime',
      'plugin dev load <root>/board',
      `plugin dev load <root>/board --approve ${FINGERPRINT}`
    ])
    assert.match(remove.out, /Load the checkout .* back into Orca's dev mode\? \[y\/N\]/)
    assert.match(remove.out, /Removed <root>\/board-runtime\./)
    assert.ok(!existsSync(b.runtime), 'the runtime worktree is removed')
    assert.equal(loaded(b).length, 1)

    // With the checkout dev-loaded again, the probe sees the team folder write reload the board.
    const status = run(b, 'status')
    assert.equal(status.status, 1, status.out)
    assert.match(status.out, /Dev-loaded: <root>\/board \(the checkout/)
    assert.match(status.out, /Runtime: <root>\/board-runtime does not exist\. Run setup\./)
    assert.match(status.out, /the reload count moved from 0 to 1/)
    assert.ok(!existsSync(join(b.team, '.dev-runtime-probe.tmp')), 'the probe file is deleted after a reload too')
  }))

test('remove keeps the checkout unloaded when the answer is no', () =>
  withBench((b) => {
    assert.equal(run(b, 'setup', 'y\n').status, 0)
    const remove = run(b, 'remove', 'n\n')
    assert.equal(remove.status, 0, remove.out)
    assert.ok(!remove.calls.some((call) => call.startsWith('plugin dev load')), remove.calls.join('\n'))
    assert.ok(!existsSync(b.runtime))
    assert.deepEqual(loaded(b), [])
  }))

test('setup unloads another loaded runtime of the same board and leaves other plugins loaded', () =>
  withBench((b) => {
    const other = join(b.root, 'other-runtime')
    const plugin = join(b.root, 'another-plugin')
    mkdirSync(plugin)
    git(b.repo, 'worktree', 'add', '-q', '--detach', other, 'main')
    writeFileSync(join(b.bin, 'state.json'), JSON.stringify({ loaded: [plugin, other], team: b.team, count: 0 }))

    const result = run(b, 'setup', 'y\n')
    assert.equal(result.status, 0, result.out)
    assert.deepEqual(result.calls, [
      'plugin dev unload <root>/board-runtime/.dev-runtime-query',
      'plugin dev unload <root>/other-runtime',
      'plugin dev load <root>/board-runtime',
      `plugin dev load <root>/board-runtime --approve ${FINGERPRINT}`,
      'plugin list',
      'plugin list'
    ])
    assert.deepEqual(loaded(b), [plugin, b.runtime])
    assert.ok(existsSync(other), 'the other runtime is unloaded, not removed')
  }))

test('update and remove refuse before setup, and nothing is asked of Orca for update', () =>
  withBench((b) => {
    const update = run(b, 'update')
    assert.equal(update.status, 1, update.out)
    assert.match(update.out, /<root>\/board-runtime is not a worktree of <root>\/board\. Run setup first\./)
    assert.deepEqual(update.calls, [])
    const remove = run(b, 'remove', 'y\n')
    assert.equal(remove.status, 1, remove.out)
    assert.deepEqual(remove.calls, [])
    assert.deepEqual(loaded(b), [b.repo], 'the checkout stays loaded')
  }))

test('setup refuses a runtime folder that exists and is no worktree of the checkout', () =>
  withBench((b) => {
    mkdirSync(b.runtime)
    const result = run(b, 'setup', 'y\n')
    assert.equal(result.status, 1, result.out)
    assert.match(result.out, /<root>\/board-runtime exists and is not a worktree of <root>\/board\. Pass another --runtime\./)
    assert.deepEqual(result.calls, [])
  }))

test('the options are checked before anything runs: the action, the probe time, the runtime and the team folder', () =>
  withBench((b) => {
    const usage = script(b, ['start'])
    assert.equal(usage.status, 1)
    assert.match(usage.out, /Usage: node scripts\/dev-runtime\.mjs <action>/)
    assert.match(script(b, ['setup', '--nope', 'x']).out, /There is no option --nope\./)
    const missing = script(b, ['setup', '--repo'])
    assert.equal(missing.status, 1)
    assert.match(missing.out, /--repo needs a value\./)
    const old = script(b, ['setup', '-Repo', b.repo])
    assert.equal(old.status, 1, 'the PowerShell spelling is refused, never misread')
    assert.match(old.out, /Usage: node scripts\/dev-runtime\.mjs <action>/)
    assert.deepEqual(old.calls, [])
    assert.match(script(b, ['setup', '--repo', b.repo, '--probe-seconds', '61']).out, /--probe-seconds needs a whole number of seconds from 0 to 60\./)
    assert.match(script(b, ['setup', '--repo', b.repo, '--runtime', b.repo]).out, /--runtime must be another folder than the checkout <root>\/board\./)
    const inside = script(b, ['setup', '--repo', b.repo, '--runtime', b.runtime, `--team-folder=${join(b.runtime, '.orca-team')}`])
    assert.equal(inside.status, 1)
    assert.match(inside.out, /The team folder <root>\/board-runtime\/\.orca-team is inside the runtime <root>\/board-runtime: every board write would reload the board\./)
    assert.deepEqual(inside.calls, [], 'nothing is asked of Orca')
    assert.ok(!existsSync(b.runtime), 'and nothing is created')
  }))

test('the runtime defaults to <repo>-runtime and the ref to the checkout branch', () =>
  withBench((b) => {
    const result = script(b, ['setup', '--repo', b.repo, '--probe-seconds', '0'], 'y\n')
    assert.equal(result.status, 0, result.out)
    assert.ok(existsSync(join(b.runtime, '.gitignore')), 'the runtime is <repo>-runtime')
    assert.match(result.out, /the commit of main\./)
  }))
