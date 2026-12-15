// Approve & merge against a temporary git repository: the landing shape, the merge in a temporary worktree, the
// discovered checks and the --no-ff landing.
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { assert, test } from 'orca/testing'
import { removeTempFolder, removeTempFolderWithRetry, runWithCleanup } from './test-temp-folder'
import { testNodeCommand } from './test-node-command'
import { endHolder, processAlive } from './test-holder'
import { readCardHistory, saveCardHistory, writeLanding } from './card-detail'
import { REPORT_FILE_RULE, STOP_PROCESSES_RULE } from './shared/brief-rules'
import {
  CHECK_PREFIX,
  checkoutProblem,
  closeCheckWorktree,
  conventionalSubject,
  discoverChecks,
  failingDetail,
  failingTests,
  interrupted,
  killCheckTree,
  landBranch,
  mergeMessage,
  numstatTotals,
  openCheckWorktree,
  readTaskCommit,
  resolveBrief,
  resolveNote,
  restoreTaskWorktree,
  runCheck,
  setCheckTreeKill,
  shapeSteps,
  sweepCheckWorktrees,
  trialMerge,
  worktreeOperation
} from './merge'
import type { CheckResult } from './merge'
import type { BoardItem, MergeView } from './protocol'
import { approveWithChanges, RESOLVE_NOTE_LIMIT, mergeBlocker, recordedMerge, reportedFailedText, roundsHoldMergeText, roundsUsedHold } from './shared/model'
import { gitCall, uncommittedEntries } from './task-actions'
import { normalizeBoard, validateBoard } from './team-store'

const IDENTITY = ['-c', 'user.name=Test', '-c', 'user.email=test@example.com']
const git = (cwd: string, ...args: string[]) => String(execFileSync('git', ['-C', cwd, ...IDENTITY, ...args], { stdio: 'pipe', encoding: 'utf8' }))
const BRANCH = 'orchestra/agent-a-ship-it'

/**
 * A repository on main (README.md, notes.md) inside its own parent folder, with the task branch's worktree next to
 * it: `commits` commits there, the last one `feat: ship it`, changing README.md.
 */
function repoWithTask(commits = 1, author = IDENTITY): { parent: string; repo: string; wt: string; cleanup: () => void } {
  const parent = mkdtempSync(join(tmpdir(), 'orchestra-merge-'))
  const repo = join(parent, 'repo')
  mkdirSync(repo)
  git(repo, 'init', '-q', '-b', 'main')
  writeFileSync(join(repo, 'README.md'), '# Repo\n')
  writeFileSync(join(repo, 'notes.md'), 'one\n')
  writeFileSync(join(repo, '.gitignore'), 'node_modules/\n')
  git(repo, 'add', '.')
  git(repo, 'commit', '-q', '-m', 'first')
  const wt = join(parent, 'ship-it')
  git(repo, 'worktree', 'add', '-q', '-b', BRANCH, wt)
  for (let n = 1; n <= commits; n += 1) {
    writeFileSync(join(wt, 'README.md'), `# Repo, shipped ${n}\n`)
    execFileSync('git', ['-C', wt, ...author, 'commit', '-q', '-am', n === commits ? 'feat: ship it\n\nWhy it ships.' : `wip ${n}`], { stdio: 'pipe' })
  }
  return { parent, repo, wt, cleanup: () => removeTempFolder(parent) }
}

test('a task commit message reads <type>: <summary>', () => {
  for (const good of ['feat: merge from the board', 'fix(ui): the header', 'refactor!: drop the old flow']) assert.ok(conventionalSubject(good), good)
  for (const bad of ['Ship it', 'feat:no space', 'wip: later', 'Feat: capital', ': nothing', 'fix review round 2']) assert.ok(!conventionalSubject(bad), bad)
})

test('numstat totals count files and lines; a binary file counts as a file', () => {
  assert.deepEqual(numstatTotals('10\t2\tsrc/a.ts\n-\t-\tlogo.png\n3\t0\tREADME.md\n'), { files: 3, added: 13, removed: 2 })
  assert.deepEqual(numstatTotals(''), { files: 0, added: 0, removed: 0 })
})

test('the task commit is read against its base: tip, fork, its own commits, the latest message and the totals', async () => {
  const { repo, cleanup } = repoWithTask(3)
  return runWithCleanup(async () => {
    const commit = await readTaskCommit(gitCall, repo, BRANCH, 'main')
    assert.equal(commit.count, 3)
    assert.equal(commit.subject, 'feat: ship it')
    assert.equal(commit.body, 'Why it ships.')
    assert.equal(commit.fork, git(repo, 'rev-parse', 'main').trim())
    assert.equal(commit.baseTip, commit.fork)
    assert.deepEqual(commit.totals, { files: 1, added: 1, removed: 1 })
    await assert.rejects(() => readTaskCommit(gitCall, repo, 'orchestra/none', 'main'), /git has no branch orchestra\/none/)
  }, () => cleanup())
})

test('the landing shape passes on a clean task and checkout, and says which check fails otherwise', async () => {
  const { repo, wt, cleanup } = repoWithTask(1)
  return runWithCleanup(async () => {
    const team = join(repo, '.orca-team')
    const shape = async () =>
      shapeSteps(gitCall, { commit: await readTaskCommit(gitCall, repo, BRANCH, 'main'), base: 'main', worktree: wt, checkout: { root: repo, uncommitted: () => uncommittedEntries(repo, team) } })
    assert.deepEqual((await shape()).map((entry) => entry.state), ['passed', 'passed', 'passed', 'passed'])
    assert.deepEqual((await shape()).map((entry) => entry.worker), [true, true, true, false], "Send back only for the task's own shape, not the team's checkout")

    // An uncommitted change in the task's worktree.
    writeFileSync(join(wt, 'stray.txt'), 'x')
    const dirty = await shape()
    assert.equal(dirty[2].state, 'failed')
    assert.equal(dirty[2].detail, `Uncommitted in ${wt}: stray.txt (untracked).`)
    rmSync(join(wt, 'stray.txt'))

    // A message that is not <type>: <summary>.
    git(wt, 'commit', '-q', '--amend', '-m', 'Ship it')
    const message = await shape()
    assert.equal(message[1].state, 'failed')
    assert.match(message[1].detail, /"Ship it" does not start with a type/)

    // The team's checkout on another branch, with a modified, a deleted and a renamed file.
    writeFileSync(join(repo, 'odd.txt'), 'one\n')
    git(repo, 'add', 'odd.txt')
    git(repo, 'commit', '-q', '-m', 'add odd')
    writeFileSync(join(repo, 'odd.txt'), 'two\n')
    rmSync(join(repo, 'notes.md'))
    git(repo, 'mv', '.gitignore', 'ignore.txt')
    git(repo, 'checkout', '-q', '-b', 'other')
    const elsewhere = await shape()
    assert.equal(elsewhere[3].state, 'failed')
    assert.equal(elsewhere[3].detail, '3 uncommitted files; it is on other, not main.')
    assert.deepEqual(elsewhere[3].checkout, {
      root: repo,
      base: 'main',
      branch: 'other',
      files: [
        { path: 'ignore.txt', kind: 'renamed', empty: false },
        { path: 'notes.md', kind: 'deleted', empty: false },
        { path: 'odd.txt', kind: 'modified', empty: false }
      ],
      more: 0
    })
  }, () => cleanup())
})

test("the task's worktree check names each file with its kind, an empty untracked one too", async () => {
  const { repo, wt, cleanup } = repoWithTask(1)
  return runWithCleanup(async () => {
    writeFileSync(join(wt, 'Board'), '')
    writeFileSync(join(wt, 'notes.md'), 'changed\n')
    const steps = await shapeSteps(gitCall, { commit: await readTaskCommit(gitCall, repo, BRANCH, 'main'), base: 'main', worktree: wt, checkout: { root: repo, uncommitted: async () => [] } })
    assert.equal(steps[2].state, 'failed')
    assert.equal(steps[2].detail, `Uncommitted in ${wt}: notes.md (modified), Board (untracked, empty file).`)
  }, () => cleanup())
})

test("the task's worktree check names five files with their kinds, then counts the rest", async () => {
  const { repo, wt, cleanup } = repoWithTask(1)
  return runWithCleanup(async () => {
    for (const name of ['a.txt', 'b.txt', 'c.txt', 'd.txt', 'e.txt', 'f.txt']) writeFileSync(join(wt, name), 'x\n')
    const steps = await shapeSteps(gitCall, { commit: await readTaskCommit(gitCall, repo, BRANCH, 'main'), base: 'main', worktree: wt, checkout: { root: repo, uncommitted: async () => [] } })
    assert.equal(
      steps[2].detail,
      `Uncommitted in ${wt}: a.txt (untracked), b.txt (untracked), c.txt (untracked), d.txt (untracked), e.txt (untracked) and 1 more.`
    )
  }, () => cleanup())
})

test('a branch with no commits of its own fails the shape', async () => {
  const { repo, wt, cleanup } = repoWithTask(1)
  return runWithCleanup(async () => {
    git(repo, 'merge', '-q', '--ff-only', BRANCH)
    const steps = await shapeSteps(gitCall, { commit: await readTaskCommit(gitCall, repo, BRANCH, 'main'), base: 'main', worktree: wt, checkout: { root: repo, uncommitted: async () => [] } })
    assert.equal(steps[0].state, 'failed')
  }, () => cleanup())
})

test('a failed checkout check names each file with its kind, an empty untracked one, and ten at most', async () => {
  const root = mkdtempSync(join(tmpdir(), 'orchestra-checkout-'))
  return runWithCleanup(async () => {
    writeFileSync(join(root, 'Board'), '')
    const problem = await checkoutProblem(root, 'main', 'main', [
      { path: 'Board', kind: 'untracked' },
      { path: 'src/a.ts', kind: 'modified' },
      { path: 'gone.ts', kind: 'deleted' },
      { path: 'new name.ts', kind: 'renamed' },
      { path: 'conflict.ts', kind: 'conflicted' },
      { path: 'added.ts', kind: 'added' }
    ])
    assert.equal(problem?.detail, '6 uncommitted files.')
    assert.deepEqual(problem?.checkout.files, [
      { path: 'Board', kind: 'untracked', empty: true },
      { path: 'src/a.ts', kind: 'modified', empty: false },
      { path: 'gone.ts', kind: 'deleted', empty: false },
      { path: 'new name.ts', kind: 'renamed', empty: false },
      { path: 'conflict.ts', kind: 'conflicted', empty: false },
      { path: 'added.ts', kind: 'added', empty: false }
    ])
    assert.equal(problem?.checkout.more, 0)

    // A file git removed between status and the read counts as not empty, and never throws.
    const gone = await checkoutProblem(root, 'main', 'main', [{ path: 'vanished.txt', kind: 'untracked' }])
    assert.equal(gone?.checkout.files[0].empty, false)

    const many = Array.from({ length: 11 }, (_, index) => ({ path: `file-${index}.txt`, kind: 'modified' as const }))
    const capped = await checkoutProblem(root, 'main', 'main', many)
    assert.equal(capped?.checkout.files.length, 10)
    assert.equal(capped?.checkout.more, 1)
    assert.equal(capped?.detail, '11 uncommitted files.')
  }, () => removeTempFolder(root))
})

test('a checkout on another branch, or a detached HEAD, says which apart from the files', async () => {
  const root = mkdtempSync(join(tmpdir(), 'orchestra-checkout-'))
  return runWithCleanup(async () => {
    const detached = await checkoutProblem(root, 'main', null, [])
    assert.equal(detached?.detail, 'it is on a detached HEAD, not main.')
    assert.deepEqual(detached?.checkout, { root, base: 'main', branch: null, files: [], more: 0 })
    const other = await checkoutProblem(root, 'main', 'other', [])
    assert.equal(other?.detail, 'it is on other, not main.')
    assert.deepEqual(other?.checkout.files, [])
    assert.equal(await checkoutProblem(root, 'main', 'main', []), null)
  }, () => removeTempFolder(root))
})

test('a file left in a conflict is named as conflicted', async () => {
  const { repo, wt, cleanup } = repoWithTask(1)
  return runWithCleanup(async () => {
    // Both branches change the same line, so merging them leaves it conflicted in the checkout.
    git(repo, 'checkout', '-q', '-b', 'side')
    writeFileSync(join(repo, 'README.md'), '# Repo, side\n')
    git(repo, 'commit', '-q', '-am', 'feat: side change')
    git(repo, 'checkout', '-q', 'main')
    writeFileSync(join(repo, 'README.md'), '# Repo, main\n')
    git(repo, 'commit', '-q', '-am', 'feat: main change')
    assert.throws(() => git(repo, 'merge', '-q', 'side'))
    const shape = await shapeSteps(gitCall, {
      commit: await readTaskCommit(gitCall, repo, BRANCH, 'main'),
      base: 'main',
      worktree: wt,
      checkout: { root: repo, uncommitted: () => uncommittedEntries(repo, join(repo, '.orca-team')) }
    })
    assert.deepEqual(shape[3].checkout?.files, [{ path: 'README.md', kind: 'conflicted', empty: false }])
  }, () => cleanup())
})

test('the merge in a temporary worktree finds the conflicting files, links the dependencies and is removed after, sparing node_modules', async () => {
  const { parent, repo, cleanup } = repoWithTask(1)
  return runWithCleanup(async () => {
    mkdirSync(join(repo, 'node_modules', 'dep'), { recursive: true })
    writeFileSync(join(repo, 'node_modules', 'dep', 'index.js'), 'module.exports = 1\n')
    const commit = await readTaskCommit(gitCall, repo, BRANCH, 'main')
    const clean = await openCheckWorktree(gitCall, { repoRoot: repo, specName: 'agent-a-ship-it', baseTip: commit.baseTip })
    assert.ok(basename(clean.path).startsWith(`${CHECK_PREFIX}agent-a-ship-it-`))
    assert.equal(join(clean.path, '..'), parent, 'next to the checkout')
    assert.ok(existsSync(join(clean.path, 'node_modules', 'dep', 'index.js')), "the checkout's dependencies are linked in")
    assert.deepEqual(await trialMerge(gitCall, clean.path, commit.tip), { conflicts: [] })
    assert.equal(readFileSync(join(clean.path, 'README.md'), 'utf8').replace(/\r\n/g, '\n'), '# Repo, shipped 1\n', 'the merged result is in the worktree')
    assert.equal(await closeCheckWorktree(gitCall, repo, clean), null)
    assert.ok(!existsSync(clean.path))
    assert.ok(existsSync(join(repo, 'node_modules', 'dep', 'index.js')), "removing the worktree never removes the checkout's node_modules")

    // main moves with a change to the same line: a conflict.
    writeFileSync(join(repo, 'README.md'), '# Repo, elsewhere\n')
    git(repo, 'commit', '-q', '-am', 'feat: elsewhere')
    const moved = await readTaskCommit(gitCall, repo, BRANCH, 'main')
    const conflicted = await openCheckWorktree(gitCall, { repoRoot: repo, specName: 'agent-a-ship-it', baseTip: moved.baseTip })
    assert.deepEqual(await trialMerge(gitCall, conflicted.path, moved.tip), { conflicts: ['README.md'] })
    assert.equal(await closeCheckWorktree(gitCall, repo, conflicted), null)
    assert.ok(!git(repo, 'worktree', 'list').includes(CHECK_PREFIX), 'git forgets the temporary worktrees')
  }, () => cleanup())
})

test('the sweep removes the temporary worktrees a stopped board left, and no other', async () => {
  const { repo, wt, cleanup } = repoWithTask(1)
  return runWithCleanup(async () => {
    const commit = await readTaskCommit(gitCall, repo, BRANCH, 'main')
    const left = await openCheckWorktree(gitCall, { repoRoot: repo, specName: 'agent-a-ship-it', baseTip: commit.baseTip })
    const running = await openCheckWorktree(gitCall, { repoRoot: repo, specName: 'agent-a-other', baseTip: commit.baseTip })
    // A package deep in the tree gets its dependencies linked too; the sweep finds that link and spares the target.
    const deep = join('packages', 'a', 'b', 'c')
    mkdirSync(join(repo, deep, 'node_modules', 'dep'), { recursive: true })
    writeFileSync(join(repo, deep, 'node_modules', 'dep', 'index.js'), 'module.exports = 1\n')
    mkdirSync(join(left.path, deep), { recursive: true })
    writeFileSync(join(left.path, deep, 'package.json'), '{}')
    git(left.path, 'add', 'packages/a/b/c/package.json')
    symlinkSync(join(repo, deep, 'node_modules'), join(left.path, deep, 'node_modules'), 'junction')
    const removed = await sweepCheckWorktrees(gitCall, repo, new Set([running.path]))
    assert.equal(removed.length, 1)
    assert.ok(existsSync(join(repo, deep, 'node_modules', 'dep', 'index.js')), "the sweep never removes the checkout's node_modules through a deep link")
    assert.ok(!existsSync(left.path))
    assert.ok(existsSync(running.path), 'checks running now keep theirs')
    assert.ok(existsSync(wt), "the task's own worktree stays")
    await closeCheckWorktree(gitCall, repo, running)
  }, () => cleanup())
})

test('the checks come from the repository: package.json scripts with their package manager, the plugin tests, then the team', async () => {
  const root = mkdtempSync(join(tmpdir(), 'orchestra-checks-'))
  return runWithCleanup(async () => {
    execFileSync('git', ['-C', root, 'init', '-q'])
    writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node t.js', build: 'x', dev: 'serve' } }))
    writeFileSync(join(root, 'package-lock.json'), '{}')
    mkdirSync(join(root, 'ui'))
    writeFileSync(join(root, 'ui', 'package.json'), JSON.stringify({ scripts: { typecheck: 'tsc', lint: 'eslint' } }))
    writeFileSync(join(root, 'ui', 'bun.lock'), '')
    mkdirSync(join(root, 'node_modules', 'x'), { recursive: true })
    writeFileSync(join(root, 'node_modules', 'x', 'package.json'), JSON.stringify({ scripts: { test: 'no' } }))
    writeFileSync(join(root, 'orca-plugin.json'), '{}')
    execFileSync('git', ['-C', root, 'add', 'package.json', 'ui/package.json', 'orca-plugin.json'])
    const checks = await discoverChecks(gitCall, root, [{ name: 'Worker typecheck', command: 'tsc -p .orca/tsconfig.worker.json' }], 'C:\\Program Files\\Orca\\orca.exe')
    assert.deepEqual(checks, [
      { name: 'Plugin types', command: '"C:\\Program Files\\Orca\\orca.exe" plugin types .', cwd: '', worker: false },
      { name: 'build', command: 'npm run build', cwd: '' },
      { name: 'test', command: 'npm run test', cwd: '' },
      { name: 'ui: typecheck', command: 'bun run typecheck', cwd: 'ui' },
      { name: 'ui: lint', command: 'bun run lint', cwd: 'ui' },
      { name: 'Plugin tests', command: '"C:\\Program Files\\Orca\\orca.exe" plugin test .', cwd: '' },
      { name: 'Worker typecheck', command: 'tsc -p .orca/tsconfig.worker.json', cwd: '' }
    ])
  }, () => removeTempFolder(root))
})

test("a plugin's repository writes its gitignored types before the first check, which a fresh worktree lacks", async () => {
  const root = mkdtempSync(join(tmpdir(), 'orchestra-checks-'))
  return runWithCleanup(async () => {
    execFileSync('git', ['-C', root, 'init', '-q'])
    writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { typecheck: 'tsc' } }))
    writeFileSync(join(root, 'bun.lock'), '')
    execFileSync('git', ['-C', root, 'add', 'package.json'])
    const without = await discoverChecks(gitCall, root, [], 'orca')
    assert.deepEqual(without.map((check) => check.name), ['typecheck'], 'no orca-plugin.json: no types step')
    writeFileSync(join(root, 'orca-plugin.json'), '{}')
    const checks = await discoverChecks(gitCall, root, [{ name: 'Worker typecheck', command: 'tsc -p .orca/tsconfig.worker.json' }], 'orca')
    assert.deepEqual(checks[0], { name: 'Plugin types', command: 'orca plugin types .', cwd: '', worker: false })
    assert.deepEqual(checks.map((check) => check.name), ['Plugin types', 'typecheck', 'Plugin tests', 'Worker typecheck'])
  }, () => removeTempFolder(root))
})

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** Waits for a file the check's holder writes, up to `ms`; true when it is there. */
async function waitForFile(path: string, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (existsSync(path)) return true
    await sleep(25)
  }
  return existsSync(path)
}

test('a check runs through the shell: its exit code and the end of its output', async () => {
  const cwd = tmpdir()
  const passed = await runCheck(`${testNodeCommand()} -e "console.log(42)"`, cwd, process.env, 30_000)
  assert.equal(passed.code, 0)
  assert.match(passed.output, /42/)
  assert.equal(passed.failing, null)
  assert.equal(passed.timedOut, false)
  assert.equal(passed.held, false, 'the output closed before the limit: the check settled on close as before')
  const failed = await runCheck(`${testNodeCommand()} -e "console.error('broken'); process.exit(3)"`, cwd, process.env, 30_000)
  assert.equal(failed.code, 3)
  assert.match(failed.output, /broken/)
  assert.equal(failed.failing, null, 'no failing-tests block: the tail alone, as before')
  assert.equal(failed.timedOut, false)
  assert.equal(failed.held, false)
  const slow = await runCheck(`${testNodeCommand()} -e "setTimeout(() => {}, 20000)"`, cwd, process.env, 300)
  assert.ok(slow.timedOut)
  assert.notEqual(slow.code, 0)
})

test('a check whose shell still runs at its time limit is stopped by that shell’s process ID', async () => {
  const stops: Array<{ pid: number | undefined; exitCode: number | null }> = []
  setCheckTreeKill((child) => {
    stops.push({ pid: child.pid, exitCode: child.exitCode })
    killCheckTree(child)
  })
  return runWithCleanup(
    async () => {
      const result = await runCheck(`${testNodeCommand()} -e "setTimeout(() => {}, 20000)"`, tmpdir(), process.env, 300)
      assert.equal(stops.length, 1, 'the stop ran once, by the shell’s process ID')
      assert.ok(Number.isInteger(stops[0].pid) && (stops[0].pid as number) > 0, `the shell's process ID: ${stops[0].pid}`)
      assert.equal(stops[0].exitCode, null, 'the shell was still running when the stop ran')
      assert.equal(result.timedOut, true)
      assert.notEqual(result.code, 0, 'the stop ended the check')
    },
    () => setCheckTreeKill(null)
  )
})

test('a check past its time limit settles within two seconds when its shell has exited and a process it started holds the output open', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchestra-check-exited-'))
  return runWithCleanup(
    async () => {
      // Started by the shell and outliving it: it keeps the shell's stdout and stderr open, so the check cannot wait
      // for `close`. The shell's process ID is the one passed on the shell line ($$), or on Windows its PID as this
      // process's parent; the holder writes "shell gone" only when it saw that process exit, then holds the output
      // for longer than the time limit (1 s) plus five seconds.
      writeFileSync(
        join(dir, 'hold.mjs'),
        [
          "import { writeFileSync } from 'node:fs'",
          "writeFileSync(new URL('./holder.pid', import.meta.url), String(process.pid))",
          'const shellPid = Number(process.argv[2]) || process.ppid',
          'const alive = () => { try { process.kill(shellPid, 0); return true } catch { return false } }',
          'const until = Date.now() + 10_000',
          'while (alive() && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 20))',
          'if (alive()) process.exit(1)',
          "writeFileSync(new URL('./shell-gone.txt', import.meta.url), String(shellPid))",
          "writeFileSync(new URL('./holding.txt', import.meta.url), String(Date.now()))",
          'const hold = Date.now() + 6_500',
          'while (Date.now() < hold) await new Promise((resolve) => setTimeout(resolve, 25))',
          "writeFileSync(new URL('./ended.txt', import.meta.url), String(Date.now()))",
          ''
        ].join('\n')
      )
      const node = `"${process.execPath}"`
      // The shell starts the holder and exits at once; the holder inherits the shell's output and holds it open.
      const command = process.platform === 'win32' ? `start "" /b ${node} hold.mjs` : `${node} hold.mjs $$ &`
      const stops: number[] = []
      setCheckTreeKill((child) => {
        stops.push(child.pid ?? -1)
      })
      const env: NodeJS.ProcessEnv = { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
      delete env.NODE_TEST_CONTEXT
      const started = Date.now()
      const result = await runCheck(command, dir, env, 1_000)
      const elapsed = Date.now() - started
      assert.ok(existsSync(join(dir, 'shell-gone.txt')), 'the holder saw the shell exit, not its own wait run out')
      assert.ok(existsSync(join(dir, 'holding.txt')), 'the holder held the shell’s output after the shell exited')
      assert.ok(!existsSync(join(dir, 'ended.txt')), 'the holder still held the output when the check settled')
      const holderPid = Number(readFileSync(join(dir, 'holder.pid'), 'utf8'))
      assert.ok(processAlive(holderPid), 'the holder was still running when the check settled')
      assert.ok(elapsed > 1_000, `the check settled at ${elapsed} ms, after the time limit`)
      assert.ok(elapsed <= 3_500, `the check settled at ${elapsed} ms, more than 2.5 seconds after the 1 second time limit`)
      assert.deepEqual(stops, [], 'no stop ran by the shell’s process ID')
      assert.equal(result.timedOut, true, 'the time limit passed')
      assert.equal(result.code, 0, "the shell's own exit code")
      assert.equal(result.held, true, 'the output was still held open when the check settled')
      assert.equal(result.stopped, false, 'the stop did not run: the shell had exited')
    },
    async () => {
      setCheckTreeKill(null)
      await endHolder(dir)
      await removeTempFolderWithRetry(dir)
    }
  )
})

test('an aborted merge settles within two seconds when its check’s shell has exited and a process it started holds the output open', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchestra-check-abort-'))
  return runWithCleanup(
    async () => {
      // The shell exits at once and the holder keeps its output open until the test's cleanup writes stop.txt.
      writeFileSync(
        join(dir, 'hold.mjs'),
        [
          "import { existsSync, writeFileSync } from 'node:fs'",
          "writeFileSync(new URL('./holder.pid', import.meta.url), String(process.pid))",
          'const shellPid = Number(process.argv[2]) || process.ppid',
          'const alive = () => { try { process.kill(shellPid, 0); return true } catch { return false } }',
          'const stop = () => existsSync(new URL("./stop.txt", import.meta.url))',
          'const until = Date.now() + 10_000',
          'while (alive() && Date.now() < until && !stop()) await new Promise((resolve) => setTimeout(resolve, 20))',
          'if (alive()) process.exit(1)',
          "writeFileSync(new URL('./shell-gone.txt', import.meta.url), String(shellPid))",
          "writeFileSync(new URL('./holding.txt', import.meta.url), String(Date.now()))",
          'const end = Date.now() + 20_000',
          'while (Date.now() < end && !stop()) await new Promise((resolve) => setTimeout(resolve, 25))',
          "writeFileSync(new URL('./ended.txt', import.meta.url), String(Date.now()))",
          ''
        ].join('\n')
      )
      const node = `"${process.execPath}"`
      const command = process.platform === 'win32' ? `start "" /b ${node} hold.mjs` : `${node} hold.mjs $$ &`
      const stops: number[] = []
      setCheckTreeKill((child) => {
        stops.push(child.pid ?? -1)
      })
      const env: NodeJS.ProcessEnv = { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
      delete env.NODE_TEST_CONTEXT
      const controller = new AbortController()
      const pending = runCheck(command, dir, env, 60_000, controller.signal)
      assert.ok(await waitForFile(join(dir, 'holding.txt'), 10_000), 'the holder held the shell’s output when the abort came')
      assert.ok(existsSync(join(dir, 'shell-gone.txt')), 'the holder saw the shell exit before the abort')
      const abortedAt = Date.now()
      controller.abort()
      const result = await pending
      const elapsed = Date.now() - abortedAt
      assert.ok(elapsed <= 2_500, `the check settled ${elapsed} ms after the abort, past the 2.5 second test bound`)
      assert.deepEqual(stops, [], 'no stop ran by the shell’s process ID')
      assert.equal(result.timedOut, false, 'the abort is not the time limit')
      assert.equal(result.code, 0, "the shell's own exit code")
      assert.equal(result.held, true, 'the output was still held open when the check settled')
      assert.equal(result.stopped, false, 'the stop did not run: the shell had exited')
    },
    async () => {
      setCheckTreeKill(null)
      writeFileSync(join(dir, 'stop.txt'), '')
      await endHolder(dir)
      await removeTempFolderWithRetry(dir)
    }
  )
})

test('a stopped check settles even when a grandchild outside the stopped tree still holds its output', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchestra-check-grandchild-'))
  return runWithCleanup(async () => {
    writeFileSync(join(dir, 'launch.cjs'), [
      "const { spawn } = require('node:child_process')",
      "const { writeFileSync } = require('node:fs')",
      "const holder = spawn(process.execPath, ['hold.cjs'], { detached: true, stdio: ['ignore', 'inherit', 'inherit'] })",
      "writeFileSync('holder.pid', String(holder.pid))",
      'holder.unref()'
    ].join('\n'))
    writeFileSync(join(dir, 'hold.cjs'), [
      "const { existsSync, writeFileSync } = require('node:fs')",
      "writeFileSync('holding.txt', '')",
      'const end = Date.now() + 10_000',
      'const wait = new Int32Array(new SharedArrayBuffer(4))',
      "while (Date.now() < end && !existsSync('stop.txt')) Atomics.wait(wait, 0, 0, 25)",
      "writeFileSync('ended.txt', '')"
    ].join('\n'))
    const node = `"${process.execPath}"`
    // The launcher exits before the shell waits on stdin, leaving the holder outside the tree a stop can reach.
    const command = process.platform === 'win32' ? `${node} launch.cjs && set /p wait=` : `${node} launch.cjs && read -r wait`
    const env: NodeJS.ProcessEnv = { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
    delete env.NODE_TEST_CONTEXT
    let stopped = false
    setCheckTreeKill((child) => { stopped = child.kill('SIGKILL') })
    const started = Date.now()
    const result = await runCheck(command, dir, env, 1_500)
    assert.ok(stopped, 'the test stopped its own shell')
    assert.ok(existsSync(join(dir, 'holding.txt')), 'the grandchild started')
    assert.ok(!existsSync(join(dir, 'ended.txt')), 'the grandchild was still holding output when the check settled')
    assert.ok(Date.now() - started <= 4_000, 'the check settled within 2.5 seconds after the limit')
    assert.equal(result.timedOut, true)
    assert.equal(result.held, true)
    assert.equal(result.stopped, true)
  }, async () => {
    setCheckTreeKill(null)
    writeFileSync(join(dir, 'stop.txt'), '')
    await endHolder(dir)
    await removeTempFolderWithRetry(dir)
  })
})

/** `orca plugin test .` with one failing test, as the node test runner prints it piped on Windows (Node 24). */
const ONE_FAILING = [
  '✔ adds one and one (0.5917ms)',
  '✖ a triage keeps the commit (1.0646ms)',
  'ℹ tests 2',
  'ℹ suites 0',
  'ℹ pass 1',
  'ℹ fail 1',
  'ℹ cancelled 0',
  'ℹ skipped 0',
  'ℹ todo 0',
  'ℹ duration_ms 234.1821',
  '',
  '✖ failing tests:',
  '',
  'test at src\\a.test.ts:5:1',
  '✖ a triage keeps the commit (1.0646ms)',
  '  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:',
  '  + actual - expected',
  '  ',
  '  + undefined',
  "  - 'abc1234'",
  '  ',
  '      at TestContext.<anonymous> (C:\\work\\plugin\\src\\a.test.ts:7:10)',
  '      at Test.runInAsyncScope (node:async_hooks:228:14)',
  '      at async startSubtestAfterBootstrap (node:internal/test_runner/harness:358:3) {',
  '    generatedMessage: true,',
  "    code: 'ERR_ASSERTION',",
  '    actual: undefined,',
  "    expected: 'abc1234',",
  "    operator: 'strictEqual',",
  "    diff: 'simple'",
  '  }',
  'Plugin tests failed (node exited with 1).',
  ''
].join('\r\n')

/** The same failing file as ONE_FAILING, as the spec reporter prints it piped with FORCE_COLOR=1. */
const ONE_FAILING_COLOURED = [
  '\u001b[32m✔ adds one and one \u001b[90m(0.4181ms)\u001b[39m\u001b[39m',
  '\u001b[31m✖ a triage keeps the commit \u001b[90m(0.4346ms)\u001b[39m\u001b[39m',
  '\u001b[34mℹ tests 2\u001b[39m',
  '\u001b[34mℹ fail 1\u001b[39m',
  '',
  '\u001b[31m✖ failing tests:\u001b[39m',
  '',
  'test at one.test.mjs:8:1',
  '\u001b[31m✖ a triage keeps the commit \u001b[90m(0.4346ms)\u001b[39m\u001b[39m',
  "  AssertionError [ERR_ASSERTION]: undefined == 'abc1234'",
  '      at TestContext.<anonymous> \u001b[90m(file:///C:/work/plugin/\u001b[39mone.test.mjs:9:10\u001b[90m)\u001b[39m',
  '  \u001b[90m    at Test.runInAsyncScope (node:async_hooks:228:14)\u001b[39m',
  "    code: \u001b[32m'ERR_ASSERTION'\u001b[39m,",
  '    actual: \u001b[90mundefined\u001b[39m,'
].join('\r\n')

/** The same failing test file, as node's spec reporter prints it (the end of the output, where the block is). */
const ONE_FAILING_PLAIN = [
  '✖ failing tests:',
  '',
  'test at one.test.mjs:8:1',
  '✖ a triage keeps the commit (0.4346ms)',
  "  AssertionError [ERR_ASSERTION]: undefined == 'abc1234'",
  '      at TestContext.<anonymous> (file:///C:/work/plugin/one.test.mjs:9:10)',
  '      at Test.runInAsyncScope (node:async_hooks:228:14) {',
  "    code: 'ERR_ASSERTION',",
  '    actual: undefined,'
].join('\n')

/** Where the captured checks ran: TAP gives absolute paths, which are named relative to it as the spec block does. */
const CHECK_CWD = 'C:\\work\\plugin'

/** The same failing test file, as node's TAP reporter prints it (Node 24): no `failing tests` block, one YAML block per test. */
const ONE_FAILING_TAP = [
  'TAP version 13',
  '# Subtest: adds one and one',
  'ok 1 - adds one and one',
  '  ---',
  '  duration_ms: 0.3722',
  "  type: 'test'",
  '  ...',
  '# Subtest: a triage keeps the commit',
  'not ok 2 - a triage keeps the commit',
  '  ---',
  '  duration_ms: 0.3671',
  "  type: 'test'",
  String.raw`  location: 'C:\\work\\plugin\\one.test.mjs:8:1'`,
  "  failureType: 'testCodeFailure'",
  '  error: "undefined == \'abc1234\'"',
  "  code: 'ERR_ASSERTION'",
  "  name: 'AssertionError'",
  "  expected: 'abc1234'",
  "  operator: '=='",
  '  stack: |-',
  '    TestContext.<anonymous> (file:///C:/work/plugin/one.test.mjs:9:10)',
  '    Test.runInAsyncScope (node:async_hooks:228:14)',
  '  ...',
  '1..2',
  '# tests 2',
  '# fail 1',
  ''
].join('\n')

/** A file whose nested subtest fails: the spec block names the subtest alone, not the parent that failed with it. */
const SUBTEST_FAILING_PLAIN = [
  '✖ failing tests:',
  '',
  'test at sub.test.mjs:6:13',
  '✖ inner fails (0.6007ms)',
  '  AssertionError [ERR_ASSERTION]: 1 == 2',
  '      at TestContext.<anonymous> (file:///C:/work/plugin/sub.test.mjs:7:14) {',
  '    code: \'ERR_ASSERTION\',',
  '    actual: 1,'
].join('\n')

/** The same file from the TAP reporter: the inner test, its parent (`subtestsFailed`) and its suite are all `not ok`. */
const SUBTEST_FAILING_TAP = [
  'TAP version 13',
  '# Subtest: group of cases',
  '    # Subtest: parent that holds a failing subtest',
  '        # Subtest: inner fails',
  '        not ok 1 - inner fails',
  '          ---',
  '          duration_ms: 0.5879',
  "          type: 'test'",
  String.raw`          location: 'C:\\work\\plugin\\sub.test.mjs:6:13'`,
  "          failureType: 'testCodeFailure'",
  "          error: '1 == 2'",
  "          code: 'ERR_ASSERTION'",
  '          stack: |-',
  '            TestContext.<anonymous> (file:///C:/work/plugin/sub.test.mjs:7:14)',
  '            Test.runInAsyncScope (node:async_hooks:228:14)',
  '          ...',
  '        1..1',
  '    not ok 1 - parent that holds a failing subtest',
  '      ---',
  '      duration_ms: 0.9443',
  "      type: 'test'",
  String.raw`      location: 'C:\\work\\plugin\\sub.test.mjs:5:3'`,
  "      failureType: 'subtestsFailed'",
  "      error: '1 subtest failed'",
  "      code: 'ERR_TEST_FAILURE'",
  '      ...',
  '    1..1',
  'not ok 1 - group of cases',
  '  ---',
  '  duration_ms: 1.2473',
  "  type: 'suite'",
  String.raw`  location: 'C:\\work\\plugin\\sub.test.mjs:4:1'`,
  "  failureType: 'subtestsFailed'",
  "  error: '1 subtest failed'",
  "  code: 'ERR_TEST_FAILURE'",
  '  ...',
  '# Subtest: a passing sibling',
  'ok 2 - a passing sibling',
  '1..2',
  ''
].join('\n')

/** A test file with one failing test, run through the shell by the tests below. */
const FAILING_SOURCE = [
  "import { test } from 'node:test'",
  "import assert from 'node:assert'",
  '',
  "test('adds one and one', () => {",
  '  assert.equal(1 + 1, 2)',
  '})',
  '',
  "test('a triage keeps the commit', () => {",
  "  assert.equal(undefined, 'abc1234')",
  '})',
  ''
].join('\n')

/** Five failing tests, the fourth a failing todo test: node's spec block writes it with a `⚠` line. */
const FIVE_FAILING_SOURCE = [
  "import { test } from 'node:test'",
  "import assert from 'node:assert'",
  '',
  "test('first fails', () => { assert.equal(1, 2) })",
  "test('second fails', () => { throw new Error('second broke') })",
  "test('third fails', () => { assert.deepEqual([1], [2]) })",
  "test('fourth is todo and fails', { todo: 'not finished yet' }, () => { assert.equal('a', 'b') })",
  "test('fifth fails', () => { assert.deepEqual({ a: 1 }, { a: 2 }) })",
  ''
].join('\n')

/** A failing test, a failing todo test whose reason passes the line cap, then a failing test after it. */
const CUT_TODO_SOURCE = [
  "import { test } from 'node:test'",
  "import assert from 'node:assert'",
  '',
  "test('first fails', () => { assert.equal(1, 2) })",
  `test('fourth is todo and fails', { todo: ${JSON.stringify('not finished yet '.repeat(1200))} }, () => { assert.equal('a', 'b') })`,
  "test('fifth fails', () => { assert.equal(3, 4) })",
  ''
].join('\n')

/** Two tests whose multi-line errors put the spec block more than 200 KB back from the end of the output. */
const BIG_BLOCK_SOURCE = [
  "import { test } from 'node:test'",
  "const blob = (tag) => Array.from({ length: 3000 }, (_, i) => `${tag} line ${i} ${'x'.repeat(40)}`).join('\\n')",
  "test('huge error one', () => { throw new Error(blob('one')) })",
  "test('huge error two', () => { throw new Error(blob('two')) })",
  ''
].join('\n')

/** A deepStrictEqual whose diff passes the cap, with the blank line node writes before its stack frame. */
const DEEP_EQUAL_SOURCE = [
  "import { test } from 'node:test'",
  "import assert from 'node:assert'",
  '',
  "test('a deep equal', () => {",
  "  const actual = Array.from({ length: 300 }, (_, i) => ({ id: i, name: `actual ${i}`, tags: ['a', 'b', `t${i}`] }))",
  "  const expected = Array.from({ length: 300 }, (_, i) => ({ id: i, name: `expected ${i}`, tags: ['a', 'c', `t${i}`] }))",
  '  assert.deepStrictEqual(actual, expected)',
  '})',
  ''
].join('\n')

/**
 * Two failures: p's first error line is about 5,867 characters, under the 6,000 line cap, and leaves its test 80
 * characters or fewer of room, so the block shows none of p's second error line and keeps u's one-line error after it.
 */
const EARLY_CUT_SOURCE = [
  "import { test } from 'node:test'",
  "test('p', () => { throw new Error('x'.repeat(5860) + '\\n' + 'y'.repeat(200)) })",
  "test('u', () => { throw new Error('small') })",
  ''
].join('\n')

/** EARLY_CUT_SOURCE's p, with u's error as two short lines, so the crossing line meets 80 characters or fewer of room. */
const BAND_CUT_SOURCE = [
  "import { test } from 'node:test'",
  "test('p', () => { throw new Error('x'.repeat(5860) + '\\n' + 'y'.repeat(200)) })",
  "test('u', () => { throw new Error('a'.repeat(50) + '\\n' + 'b'.repeat(20)) })",
  ''
].join('\n')

/** Several hundred failing tests: the spec block passes 200 KB, as when a shared helper breaks. */
const MANY_FAILING_SOURCE = [
  "import { test } from 'node:test'",
  "import assert from 'node:assert'",
  'for (let index = 1; index <= 400; index += 1) {',
  '  test(`case number ${index}`, () => { assert.equal(index, -index) })',
  '}',
  ''
].join('\n')

test('a coloured spec failure names the same test and block as the plain one', () => {
  const plain = failingTests(ONE_FAILING_PLAIN)
  const coloured = failingTests(ONE_FAILING_COLOURED)
  assert.ok(plain && coloured)
  assert.deepEqual(coloured.tests, plain.tests)
  assert.equal(failingDetail(coloured), '1 failing test: one.test.mjs:8 a triage keeps the commit')
  assert.equal(coloured.block, plain.block)
  assert.ok(!coloured.block.includes('\u001b'), 'the block holds no escape character')
})

test("node's TAP reporter: the failing test's file, line, name and error, as the spec block gives them", () => {
  const tap = failingTests(ONE_FAILING_TAP, CHECK_CWD)
  assert.ok(tap)
  assert.deepEqual(tap.tests, [{ file: 'one.test.mjs', line: 8, name: 'a triage keeps the commit' }])
  assert.equal(failingDetail(tap), '1 failing test: one.test.mjs:8 a triage keeps the commit')
  assert.equal(tap.block, "one.test.mjs:8 a triage keeps the commit\n  undefined == 'abc1234'")
})

test('TAP names the failing subtest alone, as the spec block does, not its parent', () => {
  const spec = failingTests(SUBTEST_FAILING_PLAIN)
  const tap = failingTests(SUBTEST_FAILING_TAP, CHECK_CWD)
  assert.ok(spec && tap)
  assert.deepEqual(tap.tests, spec.tests)
  assert.deepEqual(tap.tests, [{ file: 'sub.test.mjs', line: 6, name: 'inner fails' }])
  assert.equal(tap.block, 'sub.test.mjs:6 inner fails\n  1 == 2')
})

/** A file whose describe callback throws: the spec block names the suite, and its TAP block says `type: 'suite'`. */
const SUITE_FAILING_PLAIN = [
  '✖ failing tests:',
  '',
  'test at suite.test.mjs:3:1',
  '✖ settings load (0.4609ms)',
  '  Error: boom in suite',
  '      at SuiteContext.<anonymous> (file:///C:/work/plugin/suite.test.mjs:4:9)'
].join('\n')

const SUITE_FAILING_TAP = [
  'TAP version 13',
  '# Subtest: settings load',
  'not ok 1 - settings load',
  '  ---',
  '  duration_ms: 0.3326',
  "  type: 'suite'",
  String.raw`  location: 'C:\\work\\plugin\\suite.test.mjs:3:1'`,
  "  failureType: 'testCodeFailure'",
  "  error: 'boom in suite'",
  "  code: 'ERR_TEST_FAILURE'",
  '  stack: |-',
  '    SuiteContext.<anonymous> (file:///C:/work/plugin/suite.test.mjs:4:9)',
  '  ...',
  '1..1',
  ''
].join('\n')

/** A file whose before hook fails: the spec block names the cancelled test and the suite, TAP marks them both `not ok`. */
const HOOK_FAILING_PLAIN = [
  '✖ failing tests:',
  '',
  'test at hook.test.mjs:7:3',
  '✖ reads settings',
  "  'test did not finish before its parent and was cancelled'",
  '',
  'test at hook.test.mjs:3:1',
  '✖ settings load (0.8843ms)',
  '  Error: hook broke',
  '      at SuiteContext.<anonymous> (file:///C:/work/plugin/hook.test.mjs:5:11)'
].join('\n')

const HOOK_FAILING_TAP = [
  'TAP version 13',
  '# Subtest: settings load',
  '    # Subtest: reads settings',
  '    not ok 1 - reads settings',
  '      ---',
  '      duration_ms: 0',
  "      type: 'test'",
  String.raw`      location: 'C:\\work\\plugin\\hook.test.mjs:7:3'`,
  "      failureType: 'cancelledByParent'",
  "      error: 'test did not finish before its parent and was cancelled'",
  "      code: 'ERR_TEST_FAILURE'",
  '      ...',
  '    1..1',
  'not ok 1 - settings load',
  '  ---',
  '  duration_ms: 0.544',
  "  type: 'suite'",
  String.raw`  location: 'C:\\work\\plugin\\hook.test.mjs:3:1'`,
  "  failureType: 'hookFailed'",
  "  error: 'hook broke'",
  "  code: 'ERR_TEST_FAILURE'",
  '  stack: |-',
  '    SuiteContext.<anonymous> (file:///C:/work/plugin/hook.test.mjs:5:11)',
  '  ...',
  '1..1',
  ''
].join('\n')

/** A deep-equal diff: node writes a bare `...` inside `error: |-`, deeper than the block's own closing line. */
const DIFF_FAILING_TAP = [
  'TAP version 13',
  '# Subtest: compares a long list',
  'not ok 1 - compares a long list',
  '  ---',
  '  duration_ms: 2.3345',
  "  type: 'test'",
  String.raw`  location: 'C:\\work\\plugin\\diff.test.mjs:7:1'`,
  "  failureType: 'testCodeFailure'",
  '  error: |-',
  '    Expected values to be strictly deep-equal:',
  '    + actual - expected',
  '    ... Skipped lines',
  '',
  '      [',
  '        {',
  '          id: 1',
  '        },',
  '        {',
  '    ...',
  '        {',
  '    +     id: -1',
  '    -     id: 30',
  '        },',
  '        {',
  '          id: 31',
  '        },',
  '        {',
  "  code: 'ERR_ASSERTION'",
  "  name: 'AssertionError'",
  '  ...',
  '1..1',
  ''
].join('\n')

/** A message with both quote kinds: utils.inspect writes it in backticks. */
const QUOTE_FAILING_TAP = [
  'TAP version 13',
  '# Subtest: throws both quotes',
  'not ok 1 - throws both quotes',
  '  ---',
  '  duration_ms: 0.4359',
  "  type: 'test'",
  String.raw`  location: 'C:\\work\\plugin\\quote.test.mjs:3:1'`,
  "  failureType: 'testCodeFailure'",
  '  error: `it\'s "quoted"`',
  "  code: 'ERR_TEST_FAILURE'",
  '  ...',
  '1..1',
  ''
].join('\n')

test('a failing suite is named from TAP, as the spec block names it', () => {
  const spec = failingTests(SUITE_FAILING_PLAIN)
  const tap = failingTests(SUITE_FAILING_TAP, CHECK_CWD)
  assert.ok(spec && tap)
  assert.deepEqual(tap.tests, spec.tests)
  assert.equal(failingDetail(tap), '1 failing test: suite.test.mjs:3 settings load')
  assert.equal(tap.block, 'suite.test.mjs:3 settings load\n  boom in suite')
})

test('a failing before hook names its cancelled test and the suite from TAP, as the spec block does', () => {
  const spec = failingTests(HOOK_FAILING_PLAIN)
  const tap = failingTests(HOOK_FAILING_TAP, CHECK_CWD)
  assert.ok(spec && tap)
  assert.deepEqual(tap.tests, spec.tests)
  assert.equal(failingDetail(tap), '2 failing tests: hook.test.mjs:7 reads settings; hook.test.mjs:3 settings load')
  assert.equal(tap.block, "hook.test.mjs:7 reads settings\n  test did not finish before its parent and was cancelled\n\nhook.test.mjs:3 settings load\n  hook broke")
})

test("a bare '...' inside an assertion diff stays in TAP's error block, which ends at its '---' indent", () => {
  const tap = failingTests(DIFF_FAILING_TAP, CHECK_CWD)
  assert.ok(tap)
  assert.deepEqual(tap.tests, [{ file: 'diff.test.mjs', line: 7, name: 'compares a long list' }])
  assert.match(tap.block, /^\s{2}\+ {5}id: -1$/m)
  assert.match(tap.block, /^\s{2}- {5}id: 30$/m)
  assert.ok(tap.block.includes('... Skipped lines'))
})

test('a backticked TAP error message loses its quotes and escapes', () => {
  const tap = failingTests(QUOTE_FAILING_TAP, CHECK_CWD)
  assert.ok(tap)
  assert.equal(failingDetail(tap), '1 failing test: quote.test.mjs:3 throws both quotes')
  assert.equal(tap.block, 'quote.test.mjs:3 throws both quotes\n  it\'s "quoted"')
})

/** Runs the node test runner on a file, returning its stdout as it was written (the spec reporter, or TAP with `--test-reporter=tap`). */
function captureRun(dir: string, args: string[], extra: NodeJS.ProcessEnv = {}): string {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra }
  delete env.NODE_TEST_CONTEXT
  const run = spawnSync(`${testNodeCommand()} ${args.join(' ')}`, { cwd: dir, env, shell: true, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  assert.equal(run.status, 1, String(run.stderr))
  return run.stdout
}

/** Runs a check that prints a captured spec output and exits 1, as a failing check would, through runCheck. */
function runCaptured(dir: string, output: string, extra: NodeJS.ProcessEnv = {}): Promise<CheckResult> {
  writeFileSync(join(dir, 'spec.txt'), output)
  writeFileSync(join(dir, 'emit.mjs'), "import { readFileSync } from 'node:fs'\nprocess.stdout.write(readFileSync(new URL('./spec.txt', import.meta.url), 'utf8'))\nprocess.exit(1)\n")
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra }
  delete env.NODE_TEST_CONTEXT
  return runCheck(`${testNodeCommand()} emit.mjs`, dir, env, 60_000)
}

test('TAP with a giant expected/actual field is read without throwing, by the parser and in the board', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchestra-tap-huge-'))
  writeFileSync(
    join(dir, 'huge.test.mjs'),
    ["import { test } from 'node:test'", "import assert from 'node:assert'", '', "test('compares huge strings', () => {", "  assert.strictEqual('a\\n'.repeat(160_000), 'b\\n'.repeat(160_000))", '})', ''].join('\n')
  )
  return runWithCleanup(
    async () => {
      const tap = captureRun(dir, ['--test', '--test-reporter=tap', 'huge.test.mjs'])
      assert.ok(tap.length > 1_000_000, `${tap.length} characters`)
      assert.ok(tap.includes('expected: |-'), 'node writes the expected as a block scalar')
      const failing = failingTests(tap, dir)
      assert.ok(failing)
      assert.deepEqual(failing.tests, [{ file: 'huge.test.mjs', line: 4, name: 'compares huge strings' }])
      assert.match(failing.block, /Expected values to be strictly equal/)
      // The board streams the same output through TapReader: a throw there would end the worker.
      writeFileSync(join(dir, 'tap.txt'), tap)
      writeFileSync(join(dir, 'emit.mjs'), "import { readFileSync } from 'node:fs'\nprocess.stdout.write(readFileSync(new URL('./tap.txt', import.meta.url), 'utf8'))\nprocess.exit(1)\n")
      const env: NodeJS.ProcessEnv = { ...process.env }
      delete env.NODE_TEST_CONTEXT
      const result = await runCheck(`${testNodeCommand()} emit.mjs`, dir, env, 60_000)
      assert.equal(result.code, 1)
      assert.deepEqual(result.failing?.tests, [{ file: 'huge.test.mjs', line: 4, name: 'compares huge strings' }])
    },
    () => removeTempFolder(dir)
  )
})

test("TAP test names lose the reporter's escapes, as the spec reporter names them", () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchestra-tap-name-'))
  writeFileSync(
    join(dir, 'name.test.mjs'),
    [
      "import { test } from 'node:test'",
      "import assert from 'node:assert'",
      "test('issue #12 keeps a path', () => { assert.equal(1, 2) })",
      'test(\'a \\\\ backslash\', () => { assert.equal(1, 2) })',
      ''
    ].join('\n')
  )
  return runWithCleanup(
    async () => {
      const spec = failingTests(captureRun(dir, ['--test', 'name.test.mjs']), dir)
      const tap = failingTests(captureRun(dir, ['--test', '--test-reporter=tap', 'name.test.mjs']), dir)
      assert.ok(spec && tap)
      assert.deepEqual(tap.tests, spec.tests)
      assert.equal(failingDetail(tap), '2 failing tests: name.test.mjs:3 issue #12 keeps a path; name.test.mjs:4 a \\ backslash')
    },
    () => removeTempFolder(dir)
  )
})

test("TAP reads location and error at the block's own keys, not a diff's nested ones", () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchestra-tap-nested-'))
  writeFileSync(
    join(dir, 'obj.test.mjs'),
    [
      "import { test } from 'node:test'",
      "import assert from 'node:assert'",
      "test('redirects to login', () => {",
      "  assert.deepStrictEqual({ status: 302, location: '/home' }, { status: 302, location: '/login' })",
      '})',
      "test('reports the error', () => {",
      "  assert.deepStrictEqual({ ok: false, error: 'not found' }, { ok: false, error: 'gone' })",
      '})',
      "test('a list of names', () => {",
      "  assert.deepStrictEqual([{ name: 'a', location: 'x' }], [{ name: 'b', location: 'y' }])",
      '})',
      ''
    ].join('\n')
  )
  return runWithCleanup(
    async () => {
      const spec = failingTests(captureRun(dir, ['--test', 'obj.test.mjs']), dir)
      const tap = failingTests(captureRun(dir, ['--test', '--test-reporter=tap', 'obj.test.mjs']), dir)
      assert.ok(spec && tap)
      assert.deepEqual(tap.tests, spec.tests)
      assert.equal(
        failingDetail(tap),
        '3 failing tests: obj.test.mjs:3 redirects to login; obj.test.mjs:6 reports the error; obj.test.mjs:9 a list of names'
      )
      assert.ok(tap.block.includes("  +   location: '/home'"), tap.block)
      assert.ok(tap.block.includes("  +   error: 'not found'"), tap.block)
    },
    () => removeTempFolder(dir)
  )
})

test("TAP unquotes util.inspect's cut one-line message instead of keeping its stray quote", () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchestra-tap-cut-'))
  writeFileSync(
    join(dir, 'cut.test.mjs'),
    ["import { test } from 'node:test'", "test('a huge message', () => { throw new Error('x'.repeat(150_000)) })", ''].join('\n')
  )
  return runWithCleanup(
    async () => {
      const tap = failingTests(captureRun(dir, ['--test', '--test-reporter=tap', 'cut.test.mjs']), dir)
      assert.ok(tap)
      assert.equal(failingDetail(tap), '1 failing test: cut.test.mjs:2 a huge message')
      assert.ok(tap.block.startsWith('cut.test.mjs:2 a huge message\n  xxxx'), tap.block.slice(0, 40))
      assert.ok(tap.block.length <= 6000, `${tap.block.length} characters`)
    },
    () => removeTempFolder(dir)
  )
})

test('a TAP one-line error of many backslashes, cut by the line cap, keeps its backslashes and loses its opening quote', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchestra-tap-line-'))
  writeFileSync(
    join(dir, 'slash.test.mjs'),
    [
      "import { test } from 'node:test'",
      "test('a long slash and control message', () => { throw new Error('q' + String.fromCharCode(92).repeat(5993) + String.fromCharCode(1)) })",
      ''
    ].join('\n')
  )
  return runWithCleanup(
    async () => {
      const tap = captureRun(dir, ['--test', '--test-reporter=tap', 'slash.test.mjs'])
      const line = tap.split('\n').find((text) => text.startsWith('  error:'))
      assert.ok(line && line.length > 12_000, `${line?.length} characters`)
      const failing = failingTests(tap, dir)
      assert.ok(failing)
      assert.equal(failingDetail(failing), '1 failing test: slash.test.mjs:2 a long slash and control message')
      const [, error] = failing.block.split('\n')
      // The block's own cap cuts the value here, so the line ends in one "…": every backslash before it is whole text.
      assert.match(error, /^ {2}q\\+…$/)
      assert.ok(!failing.block.includes("'"), 'no quote reaches the block')
    },
    () => removeTempFolder(dir)
  )
})

test('a TAP one-line error the line cap cut right after an escaped quote keeps the quote and ends in one ellipsis', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchestra-tap-quote-cut-'))
  writeFileSync(
    join(dir, 'quotecut.test.mjs'),
    [
      "import { test } from 'node:test'",
      "test('a cut after an escaped quote', () => {",
      "  const all = String.fromCharCode(39) + String.fromCharCode(34) + String.fromCharCode(96)",
      "  throw new Error(all + 'ab' + String.fromCharCode(1).repeat(2995) + 'xx' + String.fromCharCode(39) + 'more')",
      '})',
      ''
    ].join('\n')
  )
  return runWithCleanup(
    async () => {
      const tap = captureRun(dir, ['--test', '--test-reporter=tap', 'quotecut.test.mjs'])
      const line = tap.split('\n').find((text) => text.startsWith('  error:'))
      // util.inspect picks single quotes and writes the message's own `'` as `\'`, which is where the cap cuts here.
      assert.ok(line && line.length > 12_000, `${line?.length} characters`)
      assert.ok(line.slice(0, 12_000).endsWith(String.fromCharCode(92, 39)), JSON.stringify(line.slice(11_994, 12_000)))
      const failing = failingTests(tap, dir)
      assert.ok(failing)
      assert.equal(failingDetail(failing), '1 failing test: quotecut.test.mjs:2 a cut after an escaped quote')
      const [, error] = failing.block.split('\n')
      // The escaped quote is whole text: it stays, the value is still read as cut, and the cut is marked once.
      assert.equal(error, '  ' + String.fromCharCode(39, 34, 96) + 'ab' + String.fromCharCode(1).repeat(2995) + "xx'…")
      assert.ok(!error.includes('……'), 'one ellipsis, not two')
    },
    () => removeTempFolder(dir)
  )
})

test('a TAP one-line error whose message holds colour codes reaches the block without them', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchestra-tap-colour-'))
  writeFileSync(
    join(dir, 'colour.test.mjs'),
    [
      "import { test } from 'node:test'",
      "test('a coloured message', () => {",
      "  const esc = String.fromCharCode(27)",
      "  throw new Error(esc + '[31mbuild failed' + esc + '[39m')",
      '})',
      ''
    ].join('\n')
  )
  return runWithCleanup(
    async () => {
      const tap = captureRun(dir, ['--test', '--test-reporter=tap', 'colour.test.mjs'])
      // util.inspect writes the ESC as the text `\x1B`, which the strip on the line cannot see: only the decoded value can.
      assert.ok(tap.includes('\\x1B[31mbuild failed'), tap.split('\n').find((text) => text.startsWith('  error:')))
      const failing = failingTests(tap, dir)
      assert.ok(failing)
      assert.equal(failingDetail(failing), '1 failing test: colour.test.mjs:2 a coloured message')
      assert.ok(!failing.block.includes('\u001b'), 'the block holds no escape character')
      const [, error] = failing.block.split('\n')
      assert.equal(error, '  build failed')
      // The spec block of the same failure reads the same, where the line's own strip already removed the codes.
      const spec = failingTests(captureRun(dir, ['--test', 'colour.test.mjs']), dir)
      assert.ok(spec)
      assert.equal(spec.block.split('\n')[1], '  Error: build failed')
    },
    () => removeTempFolder(dir)
  )
})

test('a TAP one-line error the line cap cut right after an escaped backslash keeps the literal text after it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchestra-tap-line-'))
  writeFileSync(
    join(dir, 'line.test.mjs'),
    [
      "import { test } from 'node:test'",
      "test('a slash and literal x', () => { throw new Error(String.fromCharCode(1).repeat(2996) + 'aaa' + String.fromCharCode(92) + 'x more text after') })",
      ''
    ].join('\n')
  )
  return runWithCleanup(
    async () => {
      const tap = captureRun(dir, ['--test', '--test-reporter=tap', 'line.test.mjs'])
      const line = tap.split('\n').find((text) => text.startsWith('  error:'))
      // The reader keeps 12,000 characters of a line; here the cut lands right after `aaa`, the escaped backslash and
      // the literal `x` that follows it.
      assert.ok(line && line.length > 12_000, `${line?.length} characters`)
      assert.ok(line.slice(0, 12_000).endsWith('aaa' + String.fromCharCode(92, 92, 120)), JSON.stringify(line.slice(11_994, 12_000)))
      const failing = failingTests(tap, dir)
      assert.ok(failing)
      assert.equal(failingDetail(failing), '1 failing test: line.test.mjs:2 a slash and literal x')
      const [, error] = failing.block.split('\n')
      // The escaped backslash and the literal `x` are whole text: only an escape the cut left half written is dropped.
      assert.ok(error.endsWith('aaa' + String.fromCharCode(92) + 'x…'), JSON.stringify(error.slice(-12)))
      assert.equal(error, '  ' + String.fromCharCode(1).repeat(2996) + 'aaa' + String.fromCharCode(92) + 'x…')
    },
    () => removeTempFolder(dir)
  )
})

test('a TAP one-line error of control characters, cut inside an escape, loses the quote, keeps the characters and ends in one ellipsis', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchestra-tap-cut-line-'))
  writeFileSync(
    join(dir, 'cutline.test.mjs'),
    [
      "import { test } from 'node:test'",
      "test('mostly control characters', () => { throw new Error('S' + String.fromCharCode(1).repeat(3010) + 'END') })",
      ''
    ].join('\n')
  )
  return runWithCleanup(
    async () => {
      const tap = captureRun(dir, ['--test', '--test-reporter=tap', 'cutline.test.mjs'])
      const line = tap.split('\n').find((text) => text.startsWith('  error:'))
      // The reader keeps 12,000 characters of a line: `S`, 2,997 whole escapes, and the backslash of the next one.
      assert.ok(line && line.length > 12_000, `${line?.length} characters`)
      assert.ok(line.slice(0, 12_000).endsWith(String.fromCharCode(92)), JSON.stringify(line.slice(11_994, 12_000)))
      const failing = failingTests(tap, dir)
      assert.ok(failing)
      assert.equal(failingDetail(failing), '1 failing test: cutline.test.mjs:2 mostly control characters')
      const [, error] = failing.block.split('\n')
      // Under the block's cap for one test: the cut is marked by the ellipsis alone, not by a dropped line.
      assert.ok(error.length < 5900, `${error.length} characters`)
      assert.ok(!failing.block.includes('more line'), failing.block.slice(-40))
      // The dropped quote, the undone escapes, the dropped half escape and the cut's ellipsis, all at once.
      assert.equal(error, '  S' + String.fromCharCode(1).repeat(2997) + '…')
      assert.ok(!error.includes('\\'), 'no escape text is left')
      assert.ok(!error.includes('……'), 'one ellipsis, not two')
    },
    () => removeTempFolder(dir)
  )
})

test('a TAP one-line error cut inside a colour code keeps no fragment of it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchestra-tap-cut-csi-'))
  writeFileSync(
    join(dir, 'csicut.test.mjs'),
    [
      "import { test } from 'node:test'",
      "test('a cut inside a colour code', () => {",
      "  const esc = String.fromCharCode(27)",
      "  throw new Error('abcdefgh' + String.fromCharCode(1).repeat(2994) + esc + '[31mred')",
      '})',
      ''
    ].join('\n')
  )
  return runWithCleanup(
    async () => {
      const tap = captureRun(dir, ['--test', '--test-reporter=tap', 'csicut.test.mjs'])
      const line = tap.split('\n').find((text) => text.startsWith('  error:'))
      // The line cap keeps `\x1B[3`, the start of a colour code with no final byte.
      assert.ok(line && line.length > 12_000, `${line?.length} characters`)
      assert.ok(line.slice(0, 12_000).endsWith('\\x1B[3'), JSON.stringify(line.slice(11_994, 12_000)))
      const failing = failingTests(tap, dir)
      assert.ok(failing)
      assert.equal(failingDetail(failing), '1 failing test: csicut.test.mjs:2 a cut inside a colour code')
      const [, error] = failing.block.split('\n')
      // No fragment of the unfinished code reaches the block, and the cut is still marked once.
      assert.equal(error, '  abcdefgh' + String.fromCharCode(1).repeat(2994) + '…')
    },
    () => removeTempFolder(dir)
  )
})

test("TAP error messages undo util.inspect's escapes in single quotes, as the spec block shows them", () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchestra-tap-scalar-'))
  writeFileSync(
    join(dir, 'scalar.test.mjs'),
    [
      "import { test } from 'node:test'",
      "test('a windows path', () => { throw new Error('missing C:\\\\temp\\\\y.json') })",
      'test(\'three quote kinds\', () => { throw new Error("it\'s \\"quoted\\" " + String.fromCharCode(96) + "tick" + String.fromCharCode(96)) })',
      "test('a tab', () => { throw new Error('a\\tb') })",
      ''
    ].join('\n')
  )
  return runWithCleanup(
    async () => {
      const tap = failingTests(captureRun(dir, ['--test', '--test-reporter=tap', 'scalar.test.mjs']), dir)
      assert.ok(tap)
      assert.equal(failingDetail(tap), '3 failing tests: scalar.test.mjs:2 a windows path; scalar.test.mjs:3 three quote kinds; scalar.test.mjs:4 a tab')
      assert.ok(tap.block.includes('missing C:\\temp\\y.json'), tap.block)
      assert.ok(tap.block.includes('it\'s "quoted" `tick`'), tap.block)
      assert.ok(tap.block.includes('a\tb'), tap.block)
    },
    () => removeTempFolder(dir)
  )
})

test('a TAP path outside the check folder is named relatively, as the spec reporter names it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchestra-tap-relative-'))
  mkdirSync(join(dir, 'shared'))
  mkdirSync(join(dir, 'sub'))
  writeFileSync(
    join(dir, 'shared', 'x.test.mjs'),
    ["import { test } from 'node:test'", "import assert from 'node:assert'", "test('outside the folder', () => {", '  assert.equal(1, 2)', '})', ''].join('\n')
  )
  return runWithCleanup(
    async () => {
      const spec = failingTests(captureRun(join(dir, 'sub'), ['--test', '../shared/x.test.mjs']), join(dir, 'sub'))
      const tap = failingTests(captureRun(join(dir, 'sub'), ['--test', '--test-reporter=tap', '../shared/x.test.mjs']), join(dir, 'sub'))
      assert.ok(spec && tap)
      assert.deepEqual(tap.tests, spec.tests)
      assert.deepEqual(tap.tests, [{ file: '../shared/x.test.mjs', line: 3, name: 'outside the folder' }])
    },
    () => removeTempFolder(dir)
  )
})

test('a TAP failure early in a long run is kept while the output streams', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchestra-tap-long-'))
  const passes = Array.from({ length: 4000 }, (_, index) => [`# Subtest: case ${index}`, `ok ${index + 3} - case ${index}`, '  ---', "  type: 'test'", '  ...'].join('\n'))
  const tap = [ONE_FAILING_TAP, ...passes].join('\n')
  assert.ok(tap.length > 200_000, `${tap.length} characters`)
  writeFileSync(join(dir, 'tap.txt'), tap)
  writeFileSync(join(dir, 'emit.mjs'), "import { readFileSync } from 'node:fs'\nprocess.stdout.write(readFileSync(new URL('./tap.txt', import.meta.url), 'utf8'))\nprocess.exit(1)\n")
  return runWithCleanup(
    async () => {
      const env: NodeJS.ProcessEnv = { ...process.env }
      delete env.NODE_TEST_CONTEXT
      const result = await runCheck(`${testNodeCommand()} emit.mjs`, dir, env, 60_000)
      assert.equal(result.code, 1)
      assert.ok(result.failing, 'the early TAP failure is kept')
      assert.equal(result.failing.tests.length, 1)
      assert.equal(result.failing.tests[0].name, 'a triage keeps the commit')
      assert.ok(result.output.length <= 6000)
    },
    () => removeTempFolder(dir)
  )
})

test("a TAP failure's very long error message is capped like the spec block", () => {
  // A message of many lines, which node writes whole as `error: |-` (only a one-line one is cut at about 10 KB).
  const lines = Array.from({ length: 3000 }, (_, index) => `    Error line ${index}: ${'y'.repeat(40)}`)
  const tap = ONE_FAILING_TAP.replace('  error: "undefined == \'abc1234\'"', ['  error: |-', ...lines].join('\n'))
  assert.ok(tap.length > 150_000, `${tap.length} characters`)
  const failing = failingTests(tap, CHECK_CWD)
  assert.ok(failing)
  assert.equal(failingDetail(failing), '1 failing test: one.test.mjs:8 a triage keeps the commit')
  assert.ok(failing.block.length <= 6000, `${failing.block.length} characters`)
  assert.ok(failing.block.startsWith('one.test.mjs:8 a triage keeps the commit\n  Error line 0: yyy'))
  assert.match(failing.block, /\n {2}… \d+ more lines$/)
})

test('a coloured check failure keeps a tail without escape codes and names its failing test', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchestra-colour-'))
  writeFileSync(join(dir, 'a.test.mjs'), FAILING_SOURCE)
  return runWithCleanup(
    async () => {
      const env: NodeJS.ProcessEnv = { ...process.env, FORCE_COLOR: '1' }
      // The runner sets these in a test child: node --test would inherit one and run nothing, and NO_COLOR loses to FORCE_COLOR.
      delete env.NODE_TEST_CONTEXT
      delete env.NO_COLOR
      const coloured = await runCheck(`${testNodeCommand()} --test a.test.mjs`, dir, env, 60_000)
      assert.equal(coloured.code, 1)
      assert.ok(coloured.failing)
      assert.equal(failingDetail(coloured.failing), '1 failing test: a.test.mjs:8 a triage keeps the commit')
      assert.ok(coloured.output.length > 0)
      assert.ok(!coloured.output.includes('\u001b'), 'the tail kept holds no escape character')
      assert.ok(!coloured.failing.block.includes('\u001b'), 'the block holds no escape character')
    },
    () => removeTempFolder(dir)
  )
})

test("the node test runner's failing-tests block: each test's file, line, name and assertion lines, without its stack", () => {
  const failing = failingTests(ONE_FAILING)
  assert.ok(failing)
  assert.deepEqual(failing.tests, [{ file: 'src/a.test.ts', line: 5, name: 'a triage keeps the commit' }])
  assert.equal(failingDetail(failing), '1 failing test: src/a.test.ts:5 a triage keeps the commit')
  assert.equal(
    failing.block,
    "src/a.test.ts:5 a triage keeps the commit\n  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:\n  + actual - expected\n\n  + undefined\n  - 'abc1234'"
  )
  assert.ok(!failing.block.includes('Plugin tests failed'), "Orca's own line ends the block")
  assert.equal(failingTests('TAP version 13\nnot ok 1 - a triage keeps the commit\n'), null, 'another reporter: no block')
  assert.equal(failingTests('ℹ tests 2\nℹ pass 2\n'), null)
})

test('many failing tests: the detail names the first three, and the block stops at a test boundary and says how many it leaves out', () => {
  const one = (n: number) => [`test at src/b.test.ts:${n}:1`, `✖ case ${n} (2ms)`, `  AssertionError: ${'x'.repeat(400)}`, '      at frame'].join('\n')
  const output = ['✖ failing tests:', '', ...Array.from({ length: 40 }, (_, index) => one(index + 1)), 'Plugin tests failed (node exited with 1).'].join('\n')
  const failing = failingTests(output)
  assert.ok(failing)
  assert.equal(failing.tests.length, 40)
  assert.equal(failingDetail(failing), '40 failing tests: src/b.test.ts:1 case 1; src/b.test.ts:2 case 2; src/b.test.ts:3 case 3 and 37 more')
  assert.ok(failing.block.length <= 6100, `${failing.block.length} characters`)
  assert.match(failing.block, /\n\nand \d+ more$/)
  assert.ok(!failing.block.includes('at frame'))
})

test("one failing test's long assertion message is capped, the first test's too: the block stays the size of the tail", () => {
  const long = ['✖ failing tests:', '', 'test at src/c.test.ts:9:1', '✖ compares a big object (3ms)', `  AssertionError: ${'y'.repeat(150_000)}`, ...Array.from({ length: 2000 }, (_, n) => `  + line ${n}`), '      at frame', 'Plugin tests failed (node exited with 1).'].join('\n')
  const failing = failingTests(long)
  assert.ok(failing)
  assert.equal(failingDetail(failing), '1 failing test: src/c.test.ts:9 compares a big object')
  assert.ok(failing.block.length <= 6000, `${failing.block.length} characters`)
  assert.ok(failing.block.startsWith('src/c.test.ts:9 compares a big object\n  AssertionError: yyy'))
  assert.match(failing.block, /…\n {2}… 2001 more lines$/)

  const lines = ['✖ failing tests:', '', 'test at src/c.test.ts:9:1', '✖ first (1ms)', `  Error: ${'z'.repeat(80)}`, ...Array.from({ length: 1000 }, (_, n) => `  + line ${n}`)].join('\n')
  const many = failingTests(lines)
  assert.ok(many && many.block.length <= 6000, `${many?.block.length} characters`)
  assert.match(many.block, /\n {2}… \d+ more lines$/, 'cut at a line when the lines are short')
})

test('a failure the runner names without a `test at` line counts, by its name alone', () => {
  const output = ['✖ failing tests:', '', 'test at src/a.test.ts:5:1', '✖ adds one (1ms)', '  AssertionError: 1 !== 2', '✖ src/broken.test.ts (12ms)', "  SyntaxError: Unexpected token '}'", 'Plugin tests failed (node exited with 1).'].join('\n')
  const failing = failingTests(output)
  assert.ok(failing)
  assert.equal(failingDetail(failing), '2 failing tests: src/a.test.ts:5 adds one; src/broken.test.ts')
  assert.equal(failing.block, "src/a.test.ts:5 adds one\n  AssertionError: 1 !== 2\n\nsrc/broken.test.ts\n  SyntaxError: Unexpected token '}'")
})

test('a failing todo test is named with the tests after it, in the spec block and from TAP', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchestra-todo-'))
  writeFileSync(join(dir, 'five.test.mjs'), FIVE_FAILING_SOURCE)
  return runWithCleanup(
    async () => {
      const captured = captureRun(dir, ['--test', 'five.test.mjs'])
      const spec = failingTests(captured, dir)
      const tap = failingTests(captureRun(dir, ['--test', '--test-reporter=tap', 'five.test.mjs']), dir)
      const expected = [
        { file: 'five.test.mjs', line: 4, name: 'first fails' },
        { file: 'five.test.mjs', line: 5, name: 'second fails' },
        { file: 'five.test.mjs', line: 6, name: 'third fails' },
        { file: 'five.test.mjs', line: 7, name: 'fourth is todo and fails' },
        { file: 'five.test.mjs', line: 8, name: 'fifth fails' }
      ]
      assert.ok(spec && tap)
      assert.deepEqual(spec.tests, expected)
      assert.deepEqual(tap.tests, expected)
      assert.equal(failingDetail(spec), '5 failing tests: five.test.mjs:4 first fails; five.test.mjs:5 second fails; five.test.mjs:6 third fails and 2 more')
      assert.ok(spec.block.includes('five.test.mjs:7 fourth is todo and fails\n'), 'the todo test is named without its duration or reason')
      assert.ok(!spec.block.includes('not finished yet'))
    },
    () => removeTempFolder(dir)
  )
})

test('a failing todo test whose line the cap cut is still named, with the tests after it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchestra-todo-cut-'))
  writeFileSync(join(dir, 'cut.test.mjs'), CUT_TODO_SOURCE)
  return runWithCleanup(
    async () => {
      const captured = captureRun(dir, ['--test', 'cut.test.mjs'])
      const todoLine = captured.split('\n').find((text) => text.startsWith('⚠ fourth'))
      assert.ok(todoLine && todoLine.length > 6000, `${todoLine?.length} characters: the todo line passes the cap`)
      const spec = failingTests(captured, dir)
      assert.ok(spec)
      assert.deepEqual(spec.tests, [
        { file: 'cut.test.mjs', line: 4, name: 'first fails' },
        { file: 'cut.test.mjs', line: 5, name: 'fourth is todo and fails' },
        { file: 'cut.test.mjs', line: 6, name: 'fifth fails' }
      ])
      assert.equal(failingDetail(spec), '3 failing tests: cut.test.mjs:4 first fails; cut.test.mjs:5 fourth is todo and fails; cut.test.mjs:6 fifth fails')
      assert.ok(spec.block.includes('cut.test.mjs:5 fourth is todo and fails\n'), 'the cut line still names its test')
      assert.ok(spec.block.includes('cut.test.mjs:6 fifth fails'), 'the tests after it are named too')
    },
    () => removeTempFolder(dir)
  )
})

test('a failing-tests block that starts more than 200 KB back is read whole by runCheck, and capped as before', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchestra-big-block-'))
  writeFileSync(join(dir, 'big.test.mjs'), BIG_BLOCK_SOURCE)
  return runWithCleanup(
    async () => {
      const spec = captureRun(dir, ['--test', 'big.test.mjs'])
      assert.ok(spec.lastIndexOf('✖ failing tests:') < spec.length - 200_000, `${spec.length} characters, block at ${spec.lastIndexOf('✖ failing tests:')}`)
      const result = await runCaptured(dir, spec)
      assert.equal(result.code, 1)
      assert.ok(result.failing, 'the block is found without the tail window')
      assert.deepEqual(result.failing.tests, [
        { file: 'big.test.mjs', line: 3, name: 'huge error one' },
        { file: 'big.test.mjs', line: 4, name: 'huge error two' }
      ])
      assert.equal(failingDetail(result.failing), '2 failing tests: big.test.mjs:3 huge error one; big.test.mjs:4 huge error two')
      assert.ok(result.failing.block.length <= 6000, `${result.failing.block.length} characters`)
      assert.ok(result.failing.block.startsWith('big.test.mjs:3 huge error one\n  Error: one line 0'), result.failing.block.slice(0, 80))
      assert.match(result.failing.block, /… \d+ more lines\n\nand 1 more$/)
    },
    () => removeTempFolder(dir)
  )
})

test('a spec block with several hundred failures names their full count, past the old window', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchestra-many-failures-'))
  writeFileSync(join(dir, 'many.test.mjs'), MANY_FAILING_SOURCE)
  return runWithCleanup(
    async () => {
      const spec = captureRun(dir, ['--test', 'many.test.mjs'])
      const start = spec.lastIndexOf('✖ failing tests:')
      assert.ok(start >= 0 && spec.length - start > 200_000, `${spec.length - start} characters of block`)
      const result = await runCaptured(dir, spec)
      assert.equal(result.code, 1)
      assert.ok(result.failing)
      assert.equal(result.failing.tests.length, 400)
      assert.equal(failingDetail(result.failing), '400 failing tests: many.test.mjs:4 case number 1; many.test.mjs:4 case number 2; many.test.mjs:4 case number 3 and 397 more')
      assert.ok(result.failing.block.length <= 6000, `${result.failing.block.length} characters`)
      assert.match(result.failing.block, /\n\nand \d+ more$/)
    },
    () => removeTempFolder(dir)
  )
})

test('a capped TAP block retains the full failure count and the visible error lines', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orca-many-tap-failures-'))
  const errorLines = Array.from({ length: 220 }, (_, index) => `line ${String(index).padStart(3, '0')} ${'x'.repeat(24)}`)
  const source = MANY_FAILING_SOURCE.replace(
    'assert.equal(index, -index)',
    `if (index === 1) throw new Error(${JSON.stringify(errorLines.join('\n'))}); if (index === 2) throw new Error('x'.repeat(100)); assert.equal(index, -index)`
  )
  writeFileSync(join(dir, 'many.test.mjs'), source)
  return runWithCleanup(
    async () => {
      const tap = captureRun(dir, ['--test', '--test-reporter=tap', 'many.test.mjs'], { FORCE_COLOR: '0' })
      const result = await runCaptured(dir, tap)
      assert.equal(result.code, 1)
      assert.ok(result.failing)
      assert.equal(result.failing.tests.length, 400)
      assert.equal(failingDetail(result.failing), '400 failing tests: many.test.mjs:4 case number 1; many.test.mjs:4 case number 2; many.test.mjs:4 case number 3 and 397 more')
      assert.equal(result.failing.block, [
        'many.test.mjs:4 case number 1',
        ...errorLines.slice(0, 164).map((line) => `  ${line}`),
        '  … 56 more lines',
        '',
        'and 399 more'
      ].join('\n'))
      assert.ok(result.failing.block.length <= 6000, `${result.failing.block.length} characters`)
    },
    () => removeTempFolder(dir)
  )
})

test("a capped deep-equal diff's blank line before its stack is not one of its more lines", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchestra-deep-equal-'))
  writeFileSync(join(dir, 'deep.test.mjs'), DEEP_EQUAL_SOURCE)
  return runWithCleanup(
    async () => {
      const failing = failingTests(captureRun(dir, ['--test', 'deep.test.mjs']), dir)
      assert.ok(failing)
      assert.equal(failingDetail(failing), '1 failing test: deep.test.mjs:4 a deep equal')
      assert.match(failing.block, /\n {2}… 2935 more lines$/)
      assert.ok(failing.block.length <= 6000, `${failing.block.length} characters`)
    },
    () => removeTempFolder(dir)
  )
})

test("a line that passes a test's room leaves the next test in the block: u with a one-line error", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchestra-early-cut-'))
  writeFileSync(join(dir, 'p.test.mjs'), EARLY_CUT_SOURCE)
  return runWithCleanup(
    async () => {
      const result = await runCaptured(dir, captureRun(dir, ['--test', 'p.test.mjs']))
      assert.equal(result.code, 1)
      assert.ok(result.failing)
      assert.equal(failingDetail(result.failing), '2 failing tests: p.test.mjs:2 p; p.test.mjs:3 u')
      assert.match(result.failing.block, /… 1 more line\n\np\.test\.mjs:3 u\n {2}Error: small$/)
      assert.ok(result.failing.block.length <= 6000, `${result.failing.block.length} characters`)
    },
    () => removeTempFolder(dir)
  )
})

test("a crossing line that meets 80 characters or fewer of room keeps the next test in the block: u with a two-line error", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchestra-band-cut-'))
  writeFileSync(join(dir, 'p.test.mjs'), BAND_CUT_SOURCE)
  return runWithCleanup(
    async () => {
      const result = await runCaptured(dir, captureRun(dir, ['--test', 'p.test.mjs']))
      assert.equal(result.code, 1)
      assert.ok(result.failing)
      assert.equal(failingDetail(result.failing), '2 failing tests: p.test.mjs:2 p; p.test.mjs:3 u')
      assert.match(result.failing.block, / {2}… 1 more line\n\np\.test\.mjs:3 u\n {2}Error: a{50}\n {2}b{20}$/)
      assert.ok(result.failing.block.length <= 6000, `${result.failing.block.length} characters`)
    },
    () => removeTempFolder(dir)
  )
})

test("a coloured check's tail keeps the plain 6,000 characters however dense the colour", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchestra-colour-tail-'))
  // The dot reporter colours every dot: 20,000 passing tests give about 40,000 escape codes in about 200 KB.
  writeFileSync(
    join(dir, 'many.test.mjs'),
    ["import { test } from 'node:test'", 'for (let index = 1; index <= 20000; index += 1) {', '  test(`passes ${index}`, () => {})', '}', "test('fails', () => { throw new Error('boom') })", ''].join('\n')
  )
  return runWithCleanup(
    async () => {
      const spec = captureRun(dir, ['--test', '--test-reporter=dot', 'many.test.mjs'], { FORCE_COLOR: '1' })
      assert.ok(spec.includes('\u001b'), 'the capture is coloured')
      const result = await runCaptured(dir, spec, { FORCE_COLOR: '1' })
      assert.equal(result.code, 1)
      assert.ok(!result.output.includes('\u001b'), 'the tail holds no escape character')
      assert.equal(result.output.length, 6000, `${result.output.length} characters`)
    },
    () => removeTempFolder(dir)
  )
})

test('three commits land as one with the latest message and author, and --no-ff keeps one merge commit with the why', async () => {
  const { repo, wt, cleanup } = repoWithTask(3, ['-c', 'user.name=Agent A', '-c', 'user.email=agent-a@example.com'])
  return runWithCleanup(async () => {
    const scratchDir = join(repo, '.scratch')
    const commit = await readTaskCommit(gitCall, repo, BRANCH, 'main')
    const message = mergeMessage(BRANCH, {
      title: 'Ship it',
      report: { subject: 'Shipped it', body: '## Summary\nShips the thing.\n\nBecause it was asked.' },
      review: { verdict: 'Approve', reviewer: 'Agent B', subject: 'Approve: looks good' }
    })
    assert.equal(message, "Merge branch 'orchestra/agent-a-ship-it'\n\nTask: Ship it\n\nShipped it\nSummary\nShips the thing.\nBecause it was asked.\n\nReview: Approve by Agent B: Approve: looks good\n")
    const landed = await landBranch(gitCall, { repoRoot: repo, scratchDir, branch: BRANCH, base: 'main', commit, message })
    const graph = git(repo, 'log', '--graph', '--format=%s', 'main')
    assert.equal(graph.replace(/\s+$/gm, ''), "*   Merge branch 'orchestra/agent-a-ship-it'\n|\\\n| * feat: ship it\n|/\n* first")
    assert.equal(git(repo, 'rev-parse', BRANCH).trim(), landed.landed, 'the branch moved to the one commit')
    assert.equal(git(repo, 'log', '-1', '--format=%B', landed.landed).trim(), 'feat: ship it\n\nWhy it ships.')
    assert.equal(git(repo, 'log', '-1', '--format=%an <%ae> %aI', landed.landed), git(repo, 'log', '-1', '--format=%an <%ae> %aI', commit.tip), "the latest commit's author and date")
    const committer = String(execFileSync('git', ['-C', repo, 'var', 'GIT_COMMITTER_IDENT'], { encoding: 'utf8' })).replace(/ <.*$/s, '')
    assert.equal(git(repo, 'log', '-1', '--format=%cn', landed.landed).trim(), committer, "the checkout's identity commits it")
    assert.equal(git(repo, 'rev-parse', `${landed.landed}^{tree}`).trim(), git(repo, 'rev-parse', `${commit.tip}^{tree}`).trim(), 'the same files')
    assert.match(git(repo, 'log', '-1', '--format=%B', 'main'), /Task: Ship it[\s\S]*Review: Approve by Agent B/)
    assert.equal(git(wt, 'status', '--porcelain'), '', "the task's worktree stays clean")
    git(repo, 'merge-base', '--is-ancestor', BRANCH, 'main')
    assert.ok(!existsSync(join(scratchDir, 'merge-')), 'the message files are removed')
  }, () => cleanup())
})

test("a held card's merge commit names the review it reworked, with its round, and says it was not reviewed again", () => {
  // The rework of the last review round (roundsUsedHold): the review that asked for it is round 1's, by Agent B.
  const asked = (round: number) => [
    `Changes requested — 2026-11-09 10:0${round} UTC (Agent B via Orchestra Board). Agent B's review of round ${round}:`,
    '  Request changes: the header wraps',
    `Rework — 2026-11-09 10:0${round} UTC (Agent B via Orchestra Board). Agent A continues with the changes above: amend the task's commit, add no commit.`
  ]
  const held = {
    column: 'Under Review',
    state: 'not-reviewed',
    specFile: 'tasks/agent-a-ship-it.md',
    branch: BRANCH,
    status: 'completed',
    taskId: 'task_2',
    olderTaskIds: ['task_1'],
    review: { verdict: null, lines: asked(1) }
  } as unknown as BoardItem
  const hold = roundsUsedHold(held, 1)
  assert.ok(hold)
  const message = mergeMessage(BRANCH, {
    title: 'Ship it',
    report: { subject: 'Reworked it', body: '## Summary\nWraps the header.' },
    review: { verdict: 'Request changes', reviewer: 'Agent B', subject: 'Request changes: the header wraps', round: hold.reviewed },
    hold: roundsHoldMergeText(hold)
  })
  assert.equal(
    message,
    `Merge branch '${BRANCH}'\n\nTask: Ship it\n\nReworked it\nSummary\nWraps the header.\n\n` +
      `Review of round 1: Request changes by Agent B: Request changes: the header wraps\n\n` +
      "Round 2 reworked Agent B's review of round 1 and was not reviewed again (Review rounds: 1)\n"
  )
})

test('the landing refuses when the checkout is elsewhere, the base or the branch moved since the checks', async () => {
  const { repo, wt, cleanup } = repoWithTask(1)
  return runWithCleanup(async () => {
    const scratchDir = join(repo, '.scratch')
    const commit = await readTaskCommit(gitCall, repo, BRANCH, 'main')
    const land = () => landBranch(gitCall, { repoRoot: repo, scratchDir, branch: BRANCH, base: 'main', commit, message: "Merge branch 'x'\n" })
    git(repo, 'checkout', '-q', '-b', 'other')
    await assert.rejects(land, /The team's checkout is on other, not main/)
    git(repo, 'checkout', '-q', 'main')
    writeFileSync(join(repo, 'notes.md'), 'two\n')
    git(repo, 'commit', '-q', '-am', 'feat: notes')
    await assert.rejects(land, /main moved while the checks ran/)
    const now = await readTaskCommit(gitCall, repo, BRANCH, 'main')
    writeFileSync(join(wt, 'README.md'), 'again\n')
    git(wt, 'commit', '-q', '-am', 'feat: again')
    await assert.rejects(() => landBranch(gitCall, { repoRoot: repo, scratchDir, branch: BRANCH, base: 'main', commit: now, message: 'm\n' }), /orchestra\/agent-a-ship-it moved while the checks ran/)
    assert.equal(git(repo, 'log', '--merges', '--format=%s', 'main'), '', 'nothing was merged')
  }, () => cleanup())
})

test("the resolve brief embeds the procedure, names the conflict and the checks, and is never taken for the card's round", () => {
  const brief = resolveBrief({
    title: 'Ship it',
    specFile: 'tasks/agent-a-ship-it.md',
    specPath: 'C:\\team\\tasks\\agent-a-ship-it.md',
    branch: BRANCH,
    base: 'main',
    conflicts: ['README.md'],
    checks: [{ name: 'ui: typecheck', command: 'bun run typecheck', cwd: 'ui' }],
    reviewSpecs: ['C:\\team\\tasks\\agent-b-review-ship-it.md'],
    checkout: 'C:\\repo'
  })
  assert.match(brief, /^# Resolve merge conflicts: Ship it$/m)
  assert.ok(!/^# Task:/m.test(brief))
  assert.match(brief, /^\*\*Resolves:\*\* tasks\/agent-a-ship-it\.md$/m)
  assert.equal(brief.split(REPORT_FILE_RULE).length - 1, 1, 'the resolver brief carries the shared rule on the report file once')
  assert.equal(brief.split(STOP_PROCESSES_RULE).length - 1, 1, 'the resolver brief carries the shared rule on stopping processes once')
  for (const part of [
    'git rebase main',
    'primary sources',
    'never abort',
    '`bun run typecheck` (from ui/)',
    'If a check runs in the background, wait for it to finish',
    'The task stays one commit (amend if the rebase left more)',
    'Finish the rebase and report with worker_done before you end a turn',
    '`README.md`',
    'agent-b-review-ship-it.md'
  ]) {
    assert.ok(brief.includes(part), part)
  }
})

const NOTE_BRIEF = {
  title: 'A task',
  specFile: 'tasks/a-task.md',
  specPath: 'C:\\team\\tasks\\a-task.md',
  branch: 'feature/a-task',
  base: 'main',
  conflicts: ['src/app.ts'],
  checks: [],
  reviewSpecs: [],
  checkout: 'C:\\repo'
}

test("the person's note goes into the resolve brief under its own heading, before the procedure, quoted as written", () => {
  const brief = resolveBrief({ ...NOTE_BRIEF, note: 'Keep both sides in src/app.ts.\n\nTake the base\'s version of README.md.' })
  const heading = brief.indexOf('## Note from the person merging')
  assert.ok(heading > 0, 'the note has its own heading')
  assert.ok(heading < brief.indexOf('## Procedure'), 'before the procedure')
  assert.ok(brief.includes('> Keep both sides in src/app.ts.\n>\n> Take the base\'s version of README.md.'), 'quoted line by line, as written')
  assert.match(brief, /^3\. .*Where the note from the person merging says how to resolve a file, follow it\.$/m)
})

test('an empty note writes the same resolve brief as none, and a note over 4,000 characters is refused', () => {
  const plain = resolveBrief(NOTE_BRIEF)
  assert.equal(resolveBrief({ ...NOTE_BRIEF, note: null }), plain)
  assert.ok(!plain.includes('## Note from the person merging'))
  assert.ok(!plain.includes('follow it.'), 'the procedure does not mention a note')
  assert.deepEqual(resolveNote('   \n '), { note: null }, 'blank is none')
  assert.deepEqual(resolveNote(undefined), { note: null })
  assert.deepEqual(resolveNote('  keep both  '), { note: 'keep both' }, 'trimmed')
  assert.deepEqual(resolveNote('x'.repeat(RESOLVE_NOTE_LIMIT)), { note: 'x'.repeat(RESOLVE_NOTE_LIMIT) }, 'exactly the limit passes')
  const refused = resolveNote('x'.repeat(RESOLVE_NOTE_LIMIT + 1))
  assert.ok('refused' in refused && /4,001 characters; keep it to 4,000 or fewer/.test(refused.refused), JSON.stringify(refused))
})

test("a rebase or merge left half done in the task's worktree is found and aborted, back at the branch's commit; a clean worktree is left alone", async () => {
  const { repo, wt, cleanup } = repoWithTask()
  return runWithCleanup(async () => {
    const reviewed = git(wt, 'rev-parse', 'HEAD').trim()
    writeFileSync(join(repo, 'README.md'), '# Repo, elsewhere\n')
    git(repo, 'commit', '-q', '-am', 'feat: elsewhere')
    assert.equal(await worktreeOperation(gitCall, wt), null)
    assert.equal(await restoreTaskWorktree(gitCall, wt), null)

    assert.throws(() => git(wt, 'rebase', 'main'))
    assert.equal(await worktreeOperation(gitCall, wt), 'a rebase')
    assert.equal(await restoreTaskWorktree(gitCall, wt), 'a rebase')
    assert.equal(git(wt, 'rev-parse', 'HEAD').trim(), reviewed)
    assert.equal(git(repo, 'rev-parse', BRANCH).trim(), reviewed)
    assert.equal(git(wt, 'status', '--porcelain'), '')

    assert.throws(() => git(wt, 'merge', 'main'))
    assert.equal(await restoreTaskWorktree(gitCall, wt), 'a merge')
    assert.equal(git(wt, 'rev-parse', 'HEAD').trim(), reviewed)
    assert.equal(git(wt, 'status', '--porcelain'), '')
    assert.equal(await worktreeOperation(gitCall, wt), null)
  }, () => cleanup())
})

test('a run the board stopped while its checks ran reads as failed after a reload', () => {
  const view = { key: 'spec:x', phase: 'checking', steps: [{ kind: 'check', name: 'a', command: 'a', state: 'running', detail: '', output: '', ms: null }] } as unknown as MergeView
  const next = interrupted({ folder: { 'spec:x': view } }).views.folder['spec:x']
  assert.equal(next.phase, 'failed')
  assert.equal(next.steps[0].state, 'skipped')
  assert.match(next.message ?? '', /The board stopped while the checks ran/)
})

test('the Merge section shows only on a final card: its own branch, the latest round reported, its review approves', () => {
  const card = {
    column: 'Under Review',
    specFile: 'tasks/agent-a-ship-it.md',
    reviews: null,
    branch: BRANCH,
    status: 'completed',
    taskId: 'task_2',
    olderTaskIds: ['task_1'],
    reviewer: { key: 'spec:agent-b-review', persona: 'agent-b', round: 2, status: 'completed' }
  } as unknown as BoardItem
  const review = (subject: string) => ({ report: { outcome: 'succeeded', subject, body: '', filesModified: [] } })
  assert.equal(mergeBlocker(card, review('Approve'), 1), null)
  assert.equal(mergeBlocker(card, review('Approve with changes: two nits'), 1), null)
  assert.match(mergeBlocker(card, review('Request changes: the typecheck fails'), 1) ?? '', /asks for changes/)
  assert.match(mergeBlocker(card, review('Looks fine'), 1) ?? '', /gave no verdict/)
  assert.match(mergeBlocker({ ...card, reviewer: { ...card.reviewer!, status: 'dispatched' } }, review('Approve'), 1) ?? '', /has not finished/)
  assert.match(mergeBlocker({ ...card, reviewer: { ...card.reviewer!, round: 1 } }, review('Approve'), 1) ?? '', /Round 2 has no review yet/, "an earlier round's review does not count")
  assert.match(mergeBlocker({ ...card, branch: 'main' }, review('Approve'), 1) ?? '', /branch of its own/)
  assert.match(mergeBlocker({ ...card, column: 'In Progress' }, review('Approve'), 1) ?? '', /Under Review/)
})

test('a round its worker reported as failed merges once its review approves; one that failed with no report never does', () => {
  const reported = { outcome: 'failed', subject: 'The typecheck fails outside the change', body: '', filesModified: [] }
  const card = {
    column: 'Under Review',
    specFile: 'tasks/agent-a-ship-it.md',
    reviews: null,
    branch: BRANCH,
    status: 'failed',
    taskId: 'task_2',
    olderTaskIds: ['task_1'],
    report: reported,
    reviewer: { key: 'spec:agent-b-review', persona: 'agent-b', round: 2, status: 'completed' }
  } as unknown as BoardItem
  const review = (subject: string) => ({ report: { outcome: 'succeeded', subject, body: '', filesModified: [] } })
  assert.equal(mergeBlocker(card, review('Approve'), 1), null)
  assert.equal(mergeBlocker(card, review('Approve with changes: one nit'), 1), null)
  assert.equal(mergeBlocker({ ...card, status: 'blocked', workerEnded: true } as BoardItem, review('Approve'), 1), null, 'a blocked worker that ended counts as failed')
  assert.match(mergeBlocker(card, review('Request changes: fix the check'), 1) ?? '', /asks for changes/)
  assert.match(mergeBlocker({ ...card, reviewer: { ...card.reviewer!, status: 'dispatched' } }, review('Approve'), 1) ?? '', /has not finished/)
  assert.match(mergeBlocker({ ...card, reviewer: { ...card.reviewer!, status: 'failed' } }, review('Approve'), 1) ?? '', /has not finished/, 'a stopped review')
  assert.match(mergeBlocker({ ...card, reviewer: null }, review('Approve'), 1) ?? '', /Round 2 has no review yet/)
  assert.equal(mergeBlocker({ ...card, report: null }, review('Approve'), 1), 'The latest round failed without a report.')
  assert.equal(mergeBlocker({ ...card, status: 'blocked', workerEnded: true, report: null } as BoardItem, review('Approve'), 1), 'The latest round failed without a report.')
  assert.equal(mergeBlocker({ ...card, status: 'dispatched' }, review('Approve'), 1), 'The latest round has not reported.')
  assert.equal(reportedFailedText('Agent A', 2, reported.subject), 'Agent A reported round 2 as failed: The typecheck fails outside the change')
})

test('Approve & merge runs on a rework the board does not review again, and the Merge section says so', () => {
  const asked = (n: number) => [
    `Changes requested — 2026-11-09 10:0${n} UTC (Agent B via Orchestra Board). Agent B's review of round ${n}:`,
    '  Request changes: fix it',
    `Rework — 2026-11-09 10:0${n} UTC (Agent B via Orchestra Board). Agent A continues with the changes above: amend the task's commit, add no commit.`
  ]
  const held = {
    column: 'Under Review',
    state: 'not-reviewed',
    specFile: 'tasks/agent-a-ship-it.md',
    reviews: null,
    consults: null,
    branch: BRANCH,
    status: 'completed',
    taskId: 'task_3',
    olderTaskIds: ['task_1'],
    review: { verdict: null, lines: asked(1) },
    // The review of round 1, which asked for the rework of round 2.
    reviewer: { key: 'spec:agent-b-review', persona: 'agent-b', round: 1, status: 'completed' }
  } as unknown as BoardItem
  const changes = { report: { outcome: 'succeeded', subject: 'Request changes: fix it', body: '', filesModified: [] } } as Pick<BoardItem, 'report'>
  assert.equal(mergeBlocker(held, changes, 1), null, 'the rounds are used: the person may merge')
  assert.match(mergeBlocker(held, changes, 2) ?? '', /Round 2 has no review yet/, 'a round is left: the board reviews it')
  assert.match(mergeBlocker({ ...held, status: 'dispatched' } as BoardItem, changes, 1) ?? '', /has not reported/)
  assert.match(mergeBlocker({ ...held, branch: 'main' } as BoardItem, changes, 1) ?? '', /branch of its own/)
  const hold = roundsUsedHold(held, 1)
  assert.ok(hold)
  assert.equal(roundsHoldMergeText(hold), "Round 2 reworked Agent B's review of round 1 and was not reviewed again (Review rounds: 1)")
})

test('"Approve with changes" shows its subject and first findings from the card details; the snapshot has no body', () => {
  const report = (subject: string, body: string) => ({ outcome: 'succeeded', subject, body, filesModified: [] })
  // The snapshot's review card: lightItem blanked its body.
  const light = { key: 'spec:agent-b-review', report: report('Approve with changes: one left', '') } as unknown as BoardItem
  const body = '1. Read the findings from the details.\n\n2. Drop the spinner.\n3. Fix the README.\n4. Plugin types.\n5. Not shown.'
  const detail = [{ ...light, report: report('Approve with changes: one left', body) }] as unknown as BoardItem[]
  assert.deepEqual(approveWithChanges(light, detail), {
    subject: 'Approve with changes: one left',
    findings: ['1. Read the findings from the details.', '2. Drop the spinner.', '3. Fix the README.', '4. Plugin types.']
  })
  // The details moved the body to the review's latest round (the report shows once): read it there.
  const moved = [{ ...light, report: report('Approve with changes: one left', ''), rounds: [{ report: report('Approve with changes: one left', body) }] }] as unknown as BoardItem[]
  assert.equal(approveWithChanges(light, moved)?.findings.length, 4)
  // Before the details load: the subject alone.
  assert.deepEqual(approveWithChanges(light, undefined), { subject: 'Approve with changes: one left', findings: [] })
  assert.equal(approveWithChanges({ ...light, report: report('Approve', '') }, detail), null, 'a plain Approve shows no line')
  assert.equal(approveWithChanges(undefined, detail), null)
})

test("the board's own Merged line names its merge commit, as one found outside the board does", () => {
  assert.equal(recordedMerge(['Merged — 2026-11-11 10:00 UTC (merged by Orchestra Board: orchestra/x is in main at abc1234).']), 'abc1234')
  assert.equal(recordedMerge(['Merged — 2026-11-11 10:00 UTC (detected by Orchestra Board: orchestra/x is in main at def5678).']), 'def5678')
})

test('Settings keeps the merge checks and the conflict resolver; an unknown resolver is refused', () => {
  const board = normalizeBoard({ checks: [{ name: '', command: 'tsc -p .\n' }, { name: 'empty', command: '  ' }, 'junk'], resolver: 'Agent-B' })
  assert.deepEqual(board.checks, [{ name: 'tsc -p .', command: 'tsc -p .' }])
  assert.equal(board.resolver, 'agent-b')
  assert.deepEqual(normalizeBoard({}).checks, [])
  assert.equal(normalizeBoard({}).resolver, null)
  const config = { version: 1 as const, roles: [], teams: [], renamed: {}, board, agents: [{ id: 'agent-b', name: 'Agent B', role: 'R', team: null, agent: null, model: null, effort: null, active: true, color: '#000000', note: '' }] }
  assert.match(validateBoard(board, config).join(' '), /Agent B is the lead, with no agent CLI/)
  assert.match(validateBoard({ ...board, resolver: 'nobody' }, config).join(' '), /There is no agent "nobody"/)
})

test("the Merge section saved with the card's history stays when the cleanup saves the commits", async () => {
  const { repo, cleanup } = repoWithTask(1)
  return runWithCleanup(async () => {
    const folder = join(repo, '.orca-team')
    const item = { key: 'spec:agent-a-ship-it', title: 'Ship it', rounds: [] } as unknown as BoardItem
    const landing = { key: item.key, phase: 'merged' } as MergeView
    await writeLanding(folder, item, BRANCH, landing)
    await saveCardHistory(folder, item, { repoRoot: repo, branch: BRANCH })
    assert.deepEqual((await readCardHistory(folder, item.key))?.landing, landing)
  }, () => cleanup())
})
