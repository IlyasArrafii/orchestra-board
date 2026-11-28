import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { removeTempFolder, runWithCleanup } from './test-temp-folder'
import { readCardHistory, saveCardHistory } from './card-detail'
import { diffRange, gitQuote, insideFolder, LARGE_FILE_LINES, parseEntries, parseHunks, readDiff, readDiffFile, readLines, safeTreePath, sameRange, type DiffRange } from './diff'
import type { GitRunner } from './git-history'
import { runGit } from './git-history'
import type { BoardItem } from './protocol'
import { recordedMerge } from './shared/model'

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8' }).trim()
}

const numbered = (count: number, word = 'line') => Array.from({ length: count }, (_, n) => `${word} ${n + 1}`).join('\n') + '\n'

/** A repository whose task branch modifies, adds, deletes, renames, adds a binary and a large file; main moves on after it forks. */
function taskRepo(): string {
  const repo = mkdtempSync(join(tmpdir(), 'orchestra-diff-'))
  git(repo, ['init', '-q', '-b', 'main'])
  writeFileSync(join(repo, 'edit.ts'), numbered(30))
  writeFileSync(join(repo, 'gone.txt'), 'bye\n')
  mkdirSync(join(repo, 'old'))
  writeFileSync(join(repo, 'old', 'moved.ts'), numbered(20, 'moved'))
  git(repo, ['add', '.'])
  git(repo, ['commit', '-q', '-m', 'Base'])
  git(repo, ['checkout', '-q', '-b', 'task/x'])
  const edit = numbered(30).split('\n')
  edit[1] = 'line 2 changed'
  edit[24] = 'line 25 changed'
  writeFileSync(join(repo, 'edit.ts'), edit.join('\n'))
  writeFileSync(join(repo, 'added.md'), '# New\n\ntext\n')
  rmSync(join(repo, 'gone.txt'))
  mkdirSync(join(repo, 'new'))
  git(repo, ['mv', 'old/moved.ts', 'new/moved.ts'])
  writeFileSync(join(repo, 'new', 'moved.ts'), numbered(20, 'moved').replace('moved 10\n', 'moved ten\n'))
  writeFileSync(join(repo, 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 1, 2, 3, 0, 255]))
  writeFileSync(join(repo, 'big.txt'), numbered(LARGE_FILE_LINES + 5))
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-q', '-m', 'feat: the task'])
  git(repo, ['checkout', '-q', 'main'])
  writeFileSync(join(repo, 'main.txt'), 'main moves on\n')
  git(repo, ['add', '.'])
  git(repo, ['commit', '-q', '-m', 'Main moves on'])
  return repo
}

test('a task branch\'s diff: modified, added, deleted, renamed, binary and a large file folded', async () => {
  const repo = taskRepo()
  return runWithCleanup(async () => {
    const range = await diffRange(repo, { branch: 'task/x', merge: null })
    assert.ok(typeof range !== 'string', String(range))
    const { base, head } = range as DiffRange
    assert.equal(base, git(repo, ['rev-parse', 'main~1']), 'from the fork point, not main\'s tip')
    assert.equal(head, git(repo, ['rev-parse', 'task/x']))
    const diff = await readDiff(runGit, repo, range as DiffRange)
    assert.deepEqual(diff.commits.map((commit) => [commit.subject, commit.author]), [['feat: the task', 'Test']])
    const byPath = new Map(diff.files.map((file) => [file.path, file]))
    assert.deepEqual([...byPath.keys()].sort(), ['added.md', 'big.txt', 'edit.ts', 'gone.txt', 'logo.png', 'new/moved.ts'], 'main.txt is not the task\'s')

    const edit = byPath.get('edit.ts')!
    assert.deepEqual([edit.status, edit.added, edit.removed, edit.folded, edit.binary], ['M', 2, 2, false, false])
    assert.equal(edit.hunks.length, 2, 'two changes far apart are two hunks')
    assert.deepEqual(edit.hunks[0], { oldStart: 1, oldLines: 5, newStart: 1, newLines: 5, section: '', lines: [' line 1', '-line 2', '+line 2 changed', ' line 3', ' line 4', ' line 5'] })
    assert.equal(edit.endsAtEnd, false, 'lines 29 and 30 follow the last hunk')

    const moved = byPath.get('new/moved.ts')!
    assert.deepEqual([moved.status, moved.oldPath, moved.added, moved.removed], ['R', 'old/moved.ts', 1, 1])
    assert.deepEqual([byPath.get('added.md')!.status, byPath.get('added.md')!.added, byPath.get('added.md')!.endsAtEnd], ['A', 3, true])
    assert.deepEqual([byPath.get('gone.txt')!.status, byPath.get('gone.txt')!.removed, byPath.get('gone.txt')!.hunks[0].lines], ['D', 1, ['-bye']])

    const logo = byPath.get('logo.png')!
    assert.deepEqual([logo.binary, logo.added, logo.hunks.length, logo.folded], [true, null, 0, false], 'a binary file says so and has no lines')

    const big = byPath.get('big.txt')!
    assert.deepEqual([big.folded, big.added, big.hunks.length], [true, LARGE_FILE_LINES + 5, 0], 'a large file comes back folded with its counts')
    const loaded = await readDiffFile(runGit, repo, range as DiffRange, 'big.txt', null)
    assert.equal(loaded.folded, false)
    assert.equal(loaded.hunks[0].lines.length, LARGE_FILE_LINES + 5, 'Load diff sends that file alone, whole')
    const renamed = await readDiffFile(runGit, repo, range as DiffRange, 'new/moved.ts', 'old/moved.ts')
    assert.deepEqual([renamed.status, renamed.oldPath], ['R', 'old/moved.ts'], 'a renamed file loads as a rename')
    await assert.rejects(() => readDiffFile(runGit, repo, range as DiffRange, 'main.txt', null), /not changed/)

    // Folded unchanged lines come from the head commit, never the working tree (main is checked out here).
    assert.deepEqual(await readLines(runGit, repo, head, 'edit.ts', 6, 8), { lines: ['line 6', 'line 7', 'line 8'], total: 30 })
    assert.deepEqual((await readLines(runGit, repo, head, 'edit.ts', 29, 99)).lines, ['line 29', 'line 30'])
    await assert.rejects(() => readLines(runGit, repo, head, '../outside', 1, 2))
  }, () => removeTempFolder(repo))
})

test('after the merge and the cleanup, the diff comes from the recorded merge commit; without one it says why not', async () => {
  const repo = taskRepo()
  return runWithCleanup(async () => {
    git(repo, ['merge', '-q', '--no-ff', '-m', 'Merge task/x', 'task/x'])
    const before = await diffRange(repo, { branch: 'task/x', merge: null })
    const card = { key: 'spec:x', title: 'X', rounds: [{ round: 1, taskId: 't1', title: null, status: 'completed', createdAt: '2020-01-01T00:00:00Z', completedAt: null, report: null }] } as unknown as BoardItem
    const team = join(repo, '.orca-team')
    mkdirSync(team)
    await saveCardHistory(team, card, { repoRoot: repo, branch: 'task/x' })
    const merge = git(repo, ['rev-parse', 'HEAD'])
    assert.equal((await readCardHistory(team, 'spec:x'))?.merge, merge, 'the saved history names the merge that landed the branch')
    git(repo, ['branch', '-D', 'task/x'])

    const after = await diffRange(repo, { branch: 'task/x', merge })
    assert.deepEqual(after, { ...(before as DiffRange), source: 'merge' }, 'the same range as while the branch was there')
    const files = (await readDiff(runGit, repo, after as DiffRange)).files.map((file) => file.path).sort()
    assert.deepEqual(files, ['added.md', 'big.txt', 'edit.ts', 'gone.txt', 'logo.png', 'new/moved.ts'])
    const short = git(repo, ['rev-parse', '--short', 'HEAD'])
    assert.equal(recordedMerge([`Merged — 2026-11-10 10:00 UTC (detected by Orchestra Board: task/x is in main at ${short}).`]), short)
    assert.ok(typeof (await diffRange(repo, { branch: 'task/x', merge: short })) !== 'string', 'a short hash from the Merged verdict works too')

    assert.match(String(await diffRange(repo, { branch: 'task/x', merge: null })), /gone and no merge commit/)
    assert.match(String(await diffRange(repo, { branch: 'task/x', merge: git(repo, ['rev-parse', 'HEAD~1']) })), /not a merge/)
    assert.match(String(await diffRange(repo, { branch: 'current', merge: null })), /no branch of its own/)
    git(repo, ['branch', 'task/empty'])
    assert.match(String(await diffRange(repo, { branch: 'task/empty', merge: null })), /no commits of its own/)
  }, () => removeTempFolder(repo))
})

test('diff output parsing: renames in -z output, hunk headers without counts, quoted paths and tree paths', () => {
  const raw = ':100644 100644 aaa bbb M\0a.ts\0:100644 100644 ccc ddd R090\0old.ts\0new.ts\0:000000 100644 000 eee A\0b.bin\0'
  const numstat = '1\t2\ta.ts\0' + '3\t4\t\0old.ts\0new.ts\0' + '-\t-\tb.bin\0'
  assert.deepEqual(parseEntries(raw, numstat), [
    { status: 'M', path: 'a.ts', oldPath: null, added: 1, removed: 2 },
    { status: 'R', path: 'new.ts', oldPath: 'old.ts', added: 3, removed: 4 },
    { status: 'A', path: 'b.bin', oldPath: null, added: null, removed: null }
  ])
  assert.deepEqual(parseHunks(['index 1..2', '--- a/x', '+++ b/x', '@@ -1 +1 @@ function f()', '-a\r', '+b', '\\ No newline at end of file']), [
    { oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, section: 'function f()', lines: ['-a', '+b'] }
  ])
  assert.equal(gitQuote('a/plain name.ts'), 'a/plain name.ts')
  assert.equal(gitQuote('a/say "hi".ts'), '"a/say \\"hi\\".ts"')
  for (const bad of ['', '../x', 'a/../b', '/etc/passwd', 'C:/x', './x', 'a//b', 'a\0b']) assert.equal(safeTreePath(bad), null, bad)
  assert.equal(safeTreePath('src/a.ts'), 'src/a.ts')
  assert.equal(safeTreePath('src/a\\b.txt'), 'src/a\\b.txt', 'a legal file name in git\'s tree')
  const folder = join(tmpdir(), 'worktree')
  assert.equal(insideFolder(folder, 'src/a.ts'), join(folder, 'src', 'a.ts'))
  for (const bad of ['../x', '..\\..\\x', '', '.']) assert.equal(insideFolder(folder, bad), null, bad)
})

test('the file list and the counts are read without the patch, so a huge file never fills the buffer', async () => {
  const repo = taskRepo()
  return runWithCleanup(async () => {
    const lists: { args: string[]; out: string }[] = []
    const recording: GitRunner = async (args, cwd) => {
      const out = await runGit(args, cwd)
      if (args.includes('--raw') || args.includes('--numstat')) lists.push({ args, out })
      return out
    }
    const range = (await diffRange(repo, { branch: 'task/x', merge: null })) as DiffRange
    await readDiff(recording, repo, range)
    await readDiffFile(recording, repo, range, 'big.txt', null)
    assert.equal(lists.length, 4)
    for (const { args, out } of lists) {
      assert.equal(args.some((arg) => /^-U/.test(arg) || arg === '-p' || arg === '--patch'), false, args.join(' '))
      assert.equal(out.includes('diff --git'), false, args.join(' '))
    }
  }, () => removeTempFolder(repo))
})

test('the whole answer stays under 1 MiB, counting every file\'s entry and the commits, not only the hunks', async () => {
  const count = 4_000
  const paths = Array.from({ length: count }, (_, n) => `packages/some-library/src/generated/module-${String(n).padStart(5, '0')}.ts`)
  const fake: GitRunner = async (args) => {
    if (args.includes('--raw')) return paths.map((path) => `:100644 100644 aaaaaaa bbbbbbb M\0${path}\0`).join('')
    if (args.includes('--numstat')) return paths.map((path) => `1\t1\t${path}\0`).join('')
    if (args[0] === 'log') return Array.from({ length: 300 }, (_, n) => `\u001e${'f'.repeat(40)}\u001fSomeone\u001f2026-11-11T10:00:00Z\u001fCommit number ${n} with a subject of some length`).join('\n')
    return paths.map((path) => `diff --git a/${path} b/${path}\nindex 1..2 100644\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-export const value = 'old'\n+export const value = 'new'\n`).join('')
  }
  const diff = await readDiff(fake, '.', { base: 'a'.repeat(40), head: 'b'.repeat(40), source: 'branch' })
  assert.equal(diff.files.length, count)
  assert.equal(diff.commits.length, 300)
  assert.ok(Buffer.byteLength(JSON.stringify({ diff, reason: null }), 'utf8') < 1024 * 1024)
  assert.ok(diff.files.some((file) => file.folded))
  assert.ok(diff.files.some((file) => file.hunks.length))
})

test('lines and Load diff answer only for the range the open view was drawn from', () => {
  const range: DiffRange = { base: 'a1', head: 'b2', source: 'branch' }
  assert.equal(sameRange(range, { base: 'a1', head: 'b2' }), true)
  assert.equal(sameRange(range, { base: 'a1', head: 'c3' }), false)
  assert.equal(sameRange(range, { base: 'z9', head: 'b2' }), false)
  assert.equal(sameRange(range, undefined), false)
})

test('a quoted path still finds its hunks', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'orchestra-diff-'))
  return runWithCleanup(async () => {
    git(repo, ['init', '-q', '-b', 'main'])
    writeFileSync(join(repo, 'a.txt'), 'a\n')
    git(repo, ['add', '.'])
    git(repo, ['commit', '-q', '-m', 'Base'])
    git(repo, ['checkout', '-q', '-b', 'task/q'])
    // Windows allows no `"` in a file name, so there the name only has a space, which git leaves unquoted.
    const name = process.platform === 'win32' ? 'with space.txt' : 'say "hi".txt'
    writeFileSync(join(repo, name), 'one\ntwo\n')
    git(repo, ['add', '.'])
    git(repo, ['commit', '-q', '-m', 'Quoted'])
    const range = (await diffRange(repo, { branch: 'task/q', merge: null })) as DiffRange
    const [file] = (await readDiff(runGit, repo, range)).files
    assert.deepEqual([file.path, file.hunks[0]?.lines], [name, ['+one', '+two']])
  }, () => removeTempFolder(repo))
})

test('the diff is the same whatever the person\'s git diff settings: prefixes, blank context lines, hunk joining', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'orchestra-diff-'))
  return runWithCleanup(async () => {
    git(repo, ['init', '-q', '-b', 'main'])
    const lines = Array.from({ length: 40 }, (_, n) => (n % 3 === 1 ? '' : `line ${n + 1}`))
    writeFileSync(join(repo, 'a.txt'), lines.join('\n') + '\n')
    git(repo, ['add', '.'])
    git(repo, ['commit', '-q', '-m', 'Base'])
    git(repo, ['checkout', '-q', '-b', 'task/c'])
    const changed = [...lines]
    changed[2] = 'line 3 changed'
    changed[14] = 'line 15 changed'
    changed[32] = 'line 33 changed'
    writeFileSync(join(repo, 'a.txt'), changed.join('\n') + '\n')
    git(repo, ['commit', '-q', '-am', 'feat: change'])
    const settings = ['diff.noprefix=true', 'diff.mnemonicPrefix=true', 'diff.suppressBlankEmpty=true', 'diff.interHunkContext=20', 'diff.relative=true', 'diff.context=10']
    const configured: GitRunner = (args, cwd) => runGit([...settings.flatMap((setting) => ['-c', setting]), ...args], cwd)
    const range = (await diffRange(repo, { branch: 'task/c', merge: null })) as DiffRange
    const plain = await readDiff(runGit, repo, range)
    const file = plain.files[0]
    assert.equal(file.folded, false)
    assert.deepEqual(file.hunks.map((hunk) => [hunk.oldStart, hunk.oldLines, hunk.newStart, hunk.newLines]), [[1, 6, 1, 6], [12, 7, 12, 7], [30, 7, 30, 7]])
    assert.ok(file.hunks[0].lines.includes(' '), 'an empty context line stays a line')
    assert.deepEqual(await readDiff(configured, repo, range), plain)
    assert.deepEqual(await readDiffFile(configured, repo, range, 'a.txt', null), await readDiffFile(runGit, repo, range, 'a.txt', null))
  }, () => removeTempFolder(repo))
})

test('a patch past the buffer folds the files, and Load diff of it says the file is too large', async () => {
  const path = 'dist/huge.min.js'
  const overflowing: GitRunner = async (args) => {
    if (args.includes('--raw')) return `:100644 100644 aaaaaaa bbbbbbb M\0${path}\0`
    if (args.includes('--numstat')) return `1\t1\t${path}\0`
    if (args[0] === 'log') return `\u001e${'f'.repeat(40)}\u001fSomeone\u001f2026-11-11T10:00:00Z\u001ffeat: build`
    throw Object.assign(new Error('stdout maxBuffer length exceeded'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' })
  }
  const range: DiffRange = { base: 'a'.repeat(40), head: 'b'.repeat(40), source: 'branch' }
  const diff = await readDiff(overflowing, '.', range)
  assert.deepEqual(diff.files.map((file) => [file.path, file.folded]), [[path, true]])
  await assert.rejects(() => readDiffFile(overflowing, '.', range, path, null), /too large to show here/)
  const failing: GitRunner = async (args) => (args.includes('--raw') || args.includes('--numstat') ? overflowing(args, '.') : Promise.reject(new Error('fatal: bad object')))
  await assert.rejects(() => readDiffFile(failing, '.', range, path, null), /bad object/)
})
