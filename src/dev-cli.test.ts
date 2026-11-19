// `orchestra-board dev` on a scratch repository: a checkout on main with the team folder in it, a runtime worktree next
// to it, the CLI as the board writes it for a board that runs from that runtime, and a state/events.ndjson the test
// appends to while `dev` runs. The update is the real scripts/dev-runtime.mjs (it only runs git for `update`), except
// where a stand-in records the folder it runs in.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, test } from 'orca/testing'
import { CLI_SCRIPT, cliScriptText } from './board-cli'
import type { LogLine } from './event-log'

const WAIT_MS = 30_000
const DEV_RUNTIME = fileURLToPath(new URL('../scripts/dev-runtime.mjs', import.meta.url))
const GIT_ENV = { GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' }

async function waitFor<T>(read: () => T | undefined | false, what: string, ms = WAIT_MS): Promise<T> {
  const end = Date.now() + ms
  for (;;) {
    const value = read()
    if (value) return value
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`)
    await new Promise((done) => setTimeout(done, 25))
  }
}
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...GIT_ENV } })
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`)
  return result.stdout.trim()
}

type Bench = { root: string; repo: string; runtime: string; team: string; append: (...entries: LogLine[]) => void; alive: (at: Date) => void; commit: (subject: string) => string }

/** `runtime`: the CLI is written for a board run from the runtime; `team`: the team folder's name (default .orca-team). */
type BenchOptions = { runtime: boolean; team?: string }

/** A checkout on main holding scripts/dev-runtime.mjs and its team folder, and a runtime worktree at main. */
function bench(cli: BenchOptions = { runtime: true }): Bench {
  const root = mkdtempSync(join(tmpdir(), 'dev-cli-'))
  const repo = join(root, 'board')
  const runtime = join(root, 'board-runtime')
  const teamName = cli.team ?? '.orca-team'
  const team = join(repo, teamName)
  git(root, 'init', '-q', '-b', 'main', repo)
  mkdirSync(join(repo, 'scripts'), { recursive: true })
  copyFileSync(DEV_RUNTIME, join(repo, 'scripts', 'dev-runtime.mjs'))
  writeFileSync(join(repo, '.gitignore'), `${teamName}/\n`)
  git(repo, 'add', '.')
  git(repo, 'commit', '-q', '-m', 'chore: start')
  git(repo, 'worktree', 'add', '-q', '--detach', runtime, 'main')
  mkdirSync(join(team, 'state'), { recursive: true })
  writeFileSync(join(team, CLI_SCRIPT), cliScriptText(cli.runtime ? runtime : null), 'utf8')
  writeFileSync(join(team, 'state', 'events.ndjson'), '', 'utf8')
  return {
    root,
    repo,
    runtime,
    team,
    append: (...entries) => appendFileSync(join(team, 'state', 'events.ndjson'), entries.map((entry) => `${JSON.stringify(entry)}\n`).join(''), 'utf8'),
    alive: (at) => writeFileSync(join(team, 'state', 'alive'), `${at.toISOString()}\n`, 'utf8'),
    commit: (subject) => {
      git(repo, 'commit', '-q', '--allow-empty', '-m', subject)
      return git(repo, 'rev-parse', 'HEAD')
    }
  }
}

let serial = 0
function event(type: LogLine['type'], card: string, title: string, text: string, patch: Partial<LogLine> = {}): LogLine {
  serial += 1
  return { id: `e${serial}`, time: new Date().toISOString(), type, card, title, spec: null, round: 1, column: null, label: null, agents: { worker: 'agent-a' }, text, ...patch }
}

type Dev = { lines: string[]; errors: () => string; exit: Promise<number>; stop: () => void; child: ChildProcess }

function dev(b: Bench, env: Record<string, string> = {}): Dev {
  const child = spawn(process.execPath, [join(b.team, CLI_SCRIPT), 'dev'], {
    env: { ...process.env, ...GIT_ENV, ELECTRON_RUN_AS_NODE: '1', ORCHESTRA_DEV_POLL_MS: '40', ORCHESTRA_DEV_GIT_MS: '40', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  })
  const lines: string[] = []
  let rest = ''
  let errors = ''
  child.stdout?.on('data', (chunk: Buffer) => {
    rest += chunk.toString('utf8')
    const parts = rest.split('\n')
    rest = parts.pop() ?? ''
    lines.push(...parts.map((part) => part.replace(/\r$/, '')))
  })
  child.stderr?.on('data', (chunk: Buffer) => (errors += chunk.toString('utf8')))
  const exit = new Promise<number>((done) => child.on('exit', (code) => done(code ?? -1)))
  return { lines, errors: () => errors, exit, stop: () => child.kill(), child }
}

/** The text after "[HH:MM:SS] Dev · " of each line. */
const shown = (d: Dev) => d.lines.map((text) => text.replace(/^\[\d\d:\d\d:\d\d\] Dev · /, ''))
const line = (d: Dev, match: (text: string) => boolean) => shown(d).find(match)
const head = (b: Bench) => git(b.runtime, 'rev-parse', 'HEAD')
const samePath = (a: string, b: string) => resolve(a).toLowerCase() === resolve(b).toLowerCase()

/**
 * Removes a test's temporary folder. On Windows a git or an update that `dev` started a moment before it was killed can
 * still work in the folder, and the removal is refused (EPERM, EBUSY) until it ends. Node tries again on those errors,
 * waiting a little longer each time (100 ms, then 200 ms, … about 3.6 s in all). A folder that is still held after that
 * throws: it is a leak. It is `rm`, not `rmSync`: on Node 24.14 for Windows `rmSync` ignores its retries for this error.
 */
async function removeFolder(folder: string): Promise<void> {
  await rm(folder, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
}

async function withBench(run: (b: Bench, started: Dev[]) => Promise<void>, cli?: BenchOptions): Promise<void> {
  const b = bench(cli)
  const started: Dev[] = []
  try {
    await run(b, started)
  } finally {
    for (const d of started) d.stop()
    await Promise.all(started.map((d) => Promise.race([d.exit, sleep(2000)])))
    await removeFolder(b.root)
  }
}

test('removing a test folder waits for a process that still works in it and ends within a second', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'dev-cli-'))
  // Stands for a git or an update that `dev` started: its working directory is the folder, and it ends by itself.
  // It says when it runs: a new process holds its working directory only a moment after spawn returns.
  const holder = spawn(process.execPath, ['-e', "console.log('running'); setTimeout(() => {}, 800)"], {
    cwd: folder,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true
  })
  let said = ''
  holder.stdout?.on('data', (chunk: Buffer) => (said += chunk.toString('utf8')))
  const exit = new Promise<void>((done) => holder.on('exit', () => done()))
  try {
    await waitFor(() => said.includes('running'), 'the process in the folder')
    assert.equal(holder.exitCode, null, 'the process still works in the folder when the removal starts')
    await removeFolder(folder)
    assert.ok(!existsSync(folder), 'the folder is gone')
  } finally {
    holder.kill()
    await Promise.race([exit, sleep(2000)])
    await removeFolder(folder)
  }
})

test('a merged card moves the runtime only once its cleanup is logged, and the output names the card; the merge events make dev ask git at once', () =>
  withBench(async (b, started) => {
    b.alive(new Date())
    // git is asked only after the merge's events: its own interval is longer than the test.
    const d = dev(b, { ORCHESTRA_DEV_GIT_MS: '600000' })
    started.push(d)
    const start = head(b)
    await waitFor(() => line(d, (text) => text === `runtime ${b.runtime} at ${start.slice(0, 7)}, up to date with main.`), 'the start line')

    // Approve & merge: started, the card's branch lands with git merge --no-ff, merged; the cleanup has not run yet.
    b.append(event('merge-started', 'spec:ship', 'Ship it', 'Approve & merge started into main'))
    // The card's commit on its own branch, made without leaving main, as the board's checkout stays on its branch.
    git(b.repo, 'branch', 'ship', git(b.repo, 'commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'feat: ship it'))
    git(b.repo, 'merge', '-q', '--no-ff', '-m', "Merge branch 'ship'", 'ship')
    const merge = git(b.repo, 'rev-parse', 'HEAD')
    b.append(event('merged', 'spec:ship', 'Ship it', `merged into main at ${merge.slice(0, 7)}`, { commit: merge, column: 'Done', label: 'Merged' }))
    await waitFor(() => line(d, (text) => text.startsWith(`merge seen: Ship it at ${merge.slice(0, 7)}`)), 'the merge seen')
    await waitFor(() => line(d, (text) => text === 'waits for the merge of Ship it to finish.'), 'the wait for the cleanup')
    assert.equal(head(b), start, 'no update before the cleanup')

    b.append(event('cleanup', 'spec:ship', 'Ship it', 'cleanup: Removed the worktree'))
    await waitFor(() => line(d, (text) => text === `live: Ship it (${merge.slice(0, 7)})`), 'the live card')
    assert.equal(head(b), merge)
    assert.ok(line(d, (text) => text === `runtime updated from ${start.slice(0, 7)} to ${merge.slice(0, 7)}; the board reloads.`), 'the old and the new commit')
    assert.ok(!line(d, (text) => text.includes('feat: ship it')), "the card's own commit is not listed apart from its merge")

    b.alive(new Date(Date.now() + 1000))
    await waitFor(() => line(d, (text) => text === `the board is back, on ${merge.slice(0, 7)}.`), 'the board back')
  }))

test('a branch moved outside the board, with no merge running, moves the runtime and names the commit subject', () =>
  withBench(async (b, started) => {
    b.alive(new Date())
    // A merge that ended (its cleanup logged) before dev started does not hold it back.
    b.append(event('merge-started', 'spec:old', 'Old work', 'Approve & merge started into main'), event('cleanup', 'spec:old', 'Old work', 'cleanup: done'))
    const d = dev(b)
    started.push(d)
    await waitFor(() => line(d, (text) => text.endsWith('up to date with main.')), 'the start line')
    const moved = b.commit('fix: a commit made outside the board')
    await waitFor(() => line(d, (text) => text === `live: fix: a commit made outside the board (${moved.slice(0, 7)})`), 'the live commit')
    assert.equal(head(b), moved)
  }))

test('a board with no sign of life after the update gets one line naming update --ref <previous commit>; the runtime stays on the new commit', () =>
  withBench(async (b, started) => {
    b.alive(new Date(Date.now() - 60_000))
    const d = dev(b, { ORCHESTRA_DEV_BACK_SECONDS: '1' })
    started.push(d)
    const previous = head(b)
    await waitFor(() => line(d, (text) => text.endsWith('up to date with main.')), 'the start line')
    const moved = b.commit('feat: breaks the board')
    const quiet = await waitFor(() => line(d, (text) => text.startsWith('the board has given no sign of life for 1 seconds')), 'the not-back line')
    assert.ok(quiet.includes(`update --ref ${previous}`), quiet)
    assert.ok(quiet.includes('orca plugin list') && quiet.includes(' setup --repo '), quiet)
    assert.equal(shown(d).filter((text) => text.startsWith('the board has given no sign of life')).length, 1, 'one line')
    assert.equal(head(b), moved, 'never rolled back on its own')
  }))

test('a removed runtime folder prints one line with the setup command, and dev keeps running until it is back', () =>
  withBench(async (b, started) => {
    b.alive(new Date())
    const d = dev(b)
    started.push(d)
    await waitFor(() => line(d, (text) => text.endsWith('up to date with main.')), 'the start line')
    git(b.repo, 'worktree', 'remove', '--force', b.runtime)
    const gone = await waitFor(() => line(d, (text) => text.startsWith(`the runtime folder ${b.runtime} is gone`)), 'the gone line')
    assert.ok(gone.includes(`dev-runtime.mjs" setup --repo "${b.repo}" --runtime "${b.runtime}"`), gone)
    assert.equal(d.child.exitCode, null, 'still running')
    git(b.repo, 'worktree', 'add', '-q', '--detach', b.runtime, 'main')
    await waitFor(() => line(d, (text) => text.startsWith(`the runtime folder ${b.runtime} is back`)), 'the back line')
    assert.equal(shown(d).filter((text) => text.startsWith(`the runtime folder ${b.runtime} is gone`)).length, 1, 'one line')
  }))

test("a runtime behind at the start is updated at once with the checkout's dev-runtime.mjs, run from the checkout; a failed update names its exit code and message", () =>
  withBench(async (b, started) => {
    b.alive(new Date())
    const start = head(b)
    b.commit('feat: one')
    b.commit('feat: two')
    // A stand-in for the checkout's script: it records where it runs and fails.
    const record = join(b.root, 'update-call.json')
    writeFileSync(
      join(b.repo, 'scripts', 'dev-runtime.mjs'),
      `import { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(record)}, JSON.stringify({ cwd: process.cwd(), script: process.argv[1], args: process.argv.slice(2) }))\nprocess.stderr.write('main is locked.\\n')\nprocess.exit(1)\n`
    )
    const d = dev(b)
    started.push(d)
    await waitFor(() => line(d, (text) => text === `runtime ${b.runtime} at ${start.slice(0, 7)}, behind main (${git(b.repo, 'rev-parse', '--short=7', 'HEAD')}) by 2 commit(s).`), 'the behind line')
    await waitFor(() => line(d, (text) => text.startsWith('the update to main failed: dev-runtime.mjs exited 1: main is locked. The next move of main tries again; to try now, run node ') && text.endsWith(` update --repo "${b.repo}" --runtime "${b.runtime}"`)), 'the failure line')
    const call = JSON.parse(readFileSync(record, 'utf8')) as { cwd: string; script: string; args: string[] }
    assert.ok(samePath(call.cwd, b.repo), `runs in the checkout, not ${call.cwd}`)
    assert.ok(samePath(call.script, join(b.repo, 'scripts', 'dev-runtime.mjs')), "the checkout's copy")
    assert.deepEqual(call.args.slice(0, 1), ['update'])
    assert.ok(samePath(call.args[call.args.indexOf('--runtime') + 1], b.runtime) && samePath(call.args[call.args.indexOf('--repo') + 1], b.repo))
    assert.equal(head(b), start)
  }))

test('a runtime ahead of the branch at the start is left where it is until the branch moves', () =>
  withBench(async (b, started) => {
    b.alive(new Date())
    git(b.runtime, 'commit', '-q', '--allow-empty', '-m', 'wip: tried in the runtime')
    const ahead = head(b)
    const d = dev(b)
    started.push(d)
    await waitFor(() => line(d, (text) => text === `runtime ${b.runtime} at ${ahead.slice(0, 7)}, ahead of or apart from main (${git(b.repo, 'rev-parse', '--short=7', 'HEAD')}): left as it is until main moves.`), 'the ahead line')
    const moved = b.commit('feat: the branch moves')
    await waitFor(() => line(d, (text) => text === `live: feat: the branch moves (${moved.slice(0, 7)})`), 'the update once the branch moved')
    assert.equal(shown(d).filter((text) => text.startsWith('runtime updated from')).length, 1, 'no update before the branch moved')
    assert.equal(head(b), moved)
  }))

test('a team folder with another name than .orca-team is named in the setup command', () =>
  withBench(
    async (b, started) => {
      b.alive(new Date())
      const d = dev(b)
      started.push(d)
      await waitFor(() => line(d, (text) => text.endsWith('up to date with main.')), 'the start line')
      git(b.repo, 'worktree', 'remove', '--force', b.runtime)
      const gone = await waitFor(() => line(d, (text) => text.startsWith(`the runtime folder ${b.runtime} is gone`)), 'the gone line')
      assert.ok(gone.endsWith(` setup --repo "${b.repo}" --runtime "${b.runtime}" --team-folder "${b.team}"`), gone)
    },
    { runtime: true, team: 'team' }
  ))

test('dev on a board that does not run from a runtime folder exits 1 and names "Developing the board"', () =>
  withBench(
    async (b, started) => {
      const d = dev(b)
      started.push(d)
      assert.equal(await Promise.race([d.exit, sleep(WAIT_MS).then(() => -2)]), 1)
      assert.match(d.errors(), /orchestra-board dev is for developing the board from a runtime folder \(README, "Developing the board"\)/)
    },
    { runtime: false }
  ))
