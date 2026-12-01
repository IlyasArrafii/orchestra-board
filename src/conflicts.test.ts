// View conflicts: the marker parser, the side numbering, the folded context, merge-tree's -z output, and the
// conflict read from a temporary repository.
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { removeTempFolder, runWithCleanup } from './test-temp-folder'
import { foldContext, gitVersion, lineMap, parseConflicts, parseMergeTree, readConflicts, renumber } from './conflicts'
import { LARGE_FILE_LINES } from './diff'
import { runGit, type GitRunner } from './git-history'
import type { ConflictPart } from './protocol'

type Conflict = Extract<ConflictPart, { kind: 'conflict' }>
const conflictsOf = (parts: ConflictPart[]) => parts.filter((part): part is Conflict => part.kind === 'conflict')

test('one conflict: the base side, the task side, the lines around it, each numbered on its own side', () => {
  const text = ['a', 'b', '<<<<<<< main', 'base 1', 'base 2', '=======', 'task 1', '>>>>>>> feature', 'c', ''].join('\n')
  const { parts, conflicts } = parseConflicts(text, 'main', 'feature')
  assert.equal(conflicts, 1)
  assert.deepEqual(parts, [
    { kind: 'context', lines: ['a', 'b'], base: [1, 2], task: [1, 2] },
    { kind: 'conflict', base: { lines: ['base 1', 'base 2'], numbers: [3, 4] }, task: { lines: ['task 1'], numbers: [3] }, original: null },
    { kind: 'context', lines: ['c'], base: [5], task: [4] }
  ])
})

test('several conflicts in one file, each side numbered as the file reads with that side taken', () => {
  const text = ['<<<<<<< main', 'b1', '=======', 't1', 't2', 't3', '>>>>>>> feature', 'same', '<<<<<<< main', 'b2', '=======', '>>>>>>> feature', 'end'].join('\n')
  const { parts, conflicts } = parseConflicts(text, 'main', 'feature')
  assert.equal(conflicts, 2)
  const [first, second] = conflictsOf(parts)
  assert.deepEqual([first.base, first.task], [{ lines: ['b1'], numbers: [1] }, { lines: ['t1', 't2', 't3'], numbers: [1, 2, 3] }])
  assert.deepEqual(parts[1], { kind: 'context', lines: ['same'], base: [2], task: [4] })
  assert.deepEqual([second.base, second.task], [{ lines: ['b2'], numbers: [3] }, { lines: [], numbers: [] }], 'a side may be empty')
  assert.deepEqual(parts[3], { kind: 'context', lines: ['end'], base: [4], task: [5] })
})

test('the original section between ||||||| and ======= is kept with its label and numbers', () => {
  const text = ['top', '<<<<<<< main', 'base', '||||||| 1a2b3c4', 'orig 1', 'orig 2', '=======', 'task', '>>>>>>> feature', 'after'].join('\n')
  const { parts } = parseConflicts(text, 'main', 'feature')
  const [hunk] = conflictsOf(parts)
  assert.deepEqual(hunk.original, { lines: ['orig 1', 'orig 2'], numbers: [2, 3], label: '1a2b3c4' })
  assert.deepEqual(hunk.base, { lines: ['base'], numbers: [2] })
  assert.deepEqual(parts.at(-1), { kind: 'context', lines: ['after'], base: [3], task: [3] })
})

test('marker labels that are branch names with slashes, and paths after a colon, are read whole', () => {
  const text = ['<<<<<<< team/base-branch', 'b', '||||||| merged common ancestors', 'o', '=======', 't', '>>>>>>> feature/some/task:src/old name.ts'].join('\n')
  const { parts, conflicts } = parseConflicts(text, 'team/base-branch', 'feature/some/task')
  assert.equal(conflicts, 1)
  assert.deepEqual(parts, [{ kind: 'conflict', base: { lines: ['b'], numbers: [1] }, task: { lines: ['t'], numbers: [1] }, original: { lines: ['o'], numbers: [1], label: 'merged common ancestors' } }])
})

test('CRLF line endings: the markers are found and the CRs dropped', () => {
  const text = ['x', '<<<<<<< main', 'base', '||||||| abc', 'orig', '=======', 'task', '>>>>>>> feature/x', 'y', ''].join('\r\n')
  const { parts, conflicts } = parseConflicts(text, 'main', 'feature/x')
  assert.equal(conflicts, 1)
  assert.deepEqual(parts, [
    { kind: 'context', lines: ['x'], base: [1], task: [1] },
    { kind: 'conflict', base: { lines: ['base'], numbers: [2] }, task: { lines: ['task'], numbers: [2] }, original: { lines: ['orig'], numbers: [2], label: 'abc' } },
    { kind: 'context', lines: ['y'], base: [3], task: [3] }
  ])
})

test('a file with no markers is all context; markers that never close, or longer runs, are plain lines', () => {
  assert.deepEqual(parseConflicts('one\ntwo\n', 'main', 'feature'), { parts: [{ kind: 'context', lines: ['one', 'two'], base: [1, 2], task: [1, 2] }], conflicts: 0 })
  assert.deepEqual(parseConflicts('', 'main', 'feature'), { parts: [], conflicts: 0 })
  assert.equal(parseConflicts(['<<<<<<< main', 'a', '=======', 'b'].join('\n'), 'main', 'feature').conflicts, 0, 'no closing >>>>>>>')
  assert.equal(parseConflicts(['<<<<<<<< not a marker', '========', '>>>>>>>> nor this'].join('\n'), 'main', 'feature').conflicts, 0)
})

test('a marker example beside a real conflict keeps its context line numbers', () => {
  const example = ['<<<<<<< example/base', 'before', '=======', 'after', '>>>>>>> example/task']
  const text = ['<<<<<<< <base>', 'base 1', 'base 2', '=======', 'task', '>>>>>>> <task branch>', ...example].join('\n')
  const { parts, conflicts } = parseConflicts(text, '<base>', '<task branch>')
  assert.equal(conflicts, 1)
  assert.deepEqual(parts[1], { kind: 'context', lines: example, base: [3, 4, 5, 6, 7], task: [2, 3, 4, 5, 6] })
})

test('example outer markers inside a conflict stay on their own sides', () => {
  const base = ['base', '<<<<<<< example/base', 'example opening marker']
  const task = ['task', '>>>>>>> example/task', 'example closing marker']
  const text = ['<<<<<<< <base>', ...base, '||||||| abc', 'original', '=======', ...task, '>>>>>>> <task branch>'].join('\n')
  assert.deepEqual(parseConflicts(text, '<base>', '<task branch>'), {
    parts: [{ kind: 'conflict', base: { lines: base, numbers: [1, 2, 3] }, task: { lines: task, numbers: [1, 2, 3] }, original: { lines: ['original'], numbers: [1], label: 'abc' } }],
    conflicts: 1
  })
})

test('rename labels accept a different path on each side', () => {
  const text = ['<<<<<<< <base>:old/name.txt', 'base', '||||||| abc:old/name.txt', 'original', '=======', 'task', '>>>>>>> <task branch>:new/name.txt'].join('\n')
  const { parts, conflicts } = parseConflicts(text, '<base>', '<task branch>')
  assert.equal(conflicts, 1)
  assert.deepEqual(parts, [{ kind: 'conflict', base: { lines: ['base'], numbers: [1] }, task: { lines: ['task'], numbers: [1] }, original: { lines: ['original'], numbers: [1], label: 'abc:old/name.txt' } }])
})

test('unlabelled marker examples are context', () => {
  const lines = ['<<<<<<<', 'before', '=======', 'after', '>>>>>>>']
  assert.deepEqual(parseConflicts(lines.join('\n'), '<base>', '<task branch>'), {
    parts: [{ kind: 'context', lines, base: [1, 2, 3, 4, 5], task: [1, 2, 3, 4, 5] }],
    conflicts: 0
  })
})

test('a longer branch name with the expected prefix does not match either marker', () => {
  const numbers = [1, 2, 3, 4, 5]
  for (const [start, end] of [['<base>-next', '<task branch>'], ['<base>', '<task branch>-next']]) {
    const lines = [`<<<<<<< ${start}`, 'before', '=======', 'after', `>>>>>>> ${end}`]
    assert.deepEqual(parseConflicts(lines.join('\n'), '<base>', '<task branch>'), {
      parts: [{ kind: 'context', lines, base: numbers, task: numbers }],
      conflicts: 0
    })
  }
})

test('lineMap keeps a side\'s numbers when the other file changes a thousand lines of a five-thousand-line file', () => {
  const base = Array.from({ length: 5000 }, (_, n) => `line ${n + 1}`)
  const other: string[] = []
  const expected: (number | null)[] = new Array(base.length).fill(null)
  let at = 0
  for (let block = 0; block < 10; block += 1) {
    const from = block * 400 + 300
    for (; at < from; at += 1) {
      other.push(base[at])
      expected[at] = other.length
    }
    for (let n = 0; n < 100; n += 1) other.push(`inserted ${block} ${n}`)
    at += 100
  }
  for (; at < base.length; at += 1) {
    other.push(base[at])
    expected[at] = other.length
  }
  assert.equal(other.length, base.length, 'a thousand inserted and a thousand removed')
  assert.deepEqual(lineMap(base, other), expected)
  assert.equal(lineMap(base, other, 1_000_000), null, 'past the work budget')
})

test('lineMap matches each line to its line in the other file; inserted lines have none; too many edits give up', () => {
  assert.deepEqual(lineMap(['a', 'b', 'c'], ['a', 'b', 'c']), [1, 2, 3])
  assert.deepEqual(lineMap(['x', 'y', 'a', 'b'], ['a', 'b']), [null, null, 1, 2], 'lines the other file lacks')
  assert.deepEqual(lineMap(['a', 'b', 'c', 'd'], ['a', 'new', 'b', 'd']), [1, 3, null, 4])
  assert.deepEqual(lineMap([], ['a']), [])
  assert.equal(lineMap(['a', 'b', 'c', 'd'], ['w', 'x', 'y', 'z'], 3), null)
})

test("renumber gives a side its own file's numbers, and none at all without that file or when it differs too much", () => {
  const { parts } = parseConflicts(['new', 'a', '<<<<<<< main', 'base', '||||||| abc', 'orig', '=======', 'task', '>>>>>>> feature', 'z'].join('\n'), 'main', 'feature')
  const base = renumber(parts, 'base', ['a', 'base', 'z'])
  assert.deepEqual(base[0], { kind: 'context', lines: ['new', 'a'], base: [null, 1], task: [1, 2] }, "a line merged in from the task has no base number")
  assert.deepEqual(conflictsOf(base)[0].base.numbers, [2])
  assert.deepEqual(base.at(-1), { kind: 'context', lines: ['z'], base: [3], task: [4] })
  const original = renumber(parts, 'original', ['a', 'orig', 'z'])
  assert.deepEqual(conflictsOf(original)[0].original?.numbers, [2])
  const without = renumber(parts, 'task', null)
  assert.deepEqual([without[0].kind === 'context' && without[0].task, conflictsOf(without)[0].task.numbers], [[null, null], [null]], 'no file at this path: no numbers')
  assert.deepEqual(without[0].kind === 'context' && without[0].base, [1, 2], 'the other side keeps its numbers')
  const unrelated = Array.from({ length: 12_000 }, (_, n) => `other ${n}`)
  assert.deepEqual(conflictsOf(renumber(parts, 'base', unrelated))[0].base.numbers, [null], 'past what lineMap matches: no numbers, not the merged count')
})

test('foldContext keeps CONTEXT lines next to each conflict and turns the rest into gaps', () => {
  const lines = (from: number, count: number) => Array.from({ length: count }, (_, n) => `l${from + n}`)
  const text = [...lines(1, 10), '<<<<<<< main', 'b', '=======', 't', '>>>>>>> feature', ...lines(11, 10), '<<<<<<< main', 'b', '=======', 't', '>>>>>>> feature', ...lines(21, 2)].join('\n')
  const folded = foldContext(parseConflicts(text, 'main', 'feature').parts)
  assert.deepEqual(
    folded.map((part) => (part.kind === 'gap' ? `gap ${part.count}` : part.kind === 'context' ? part.lines.join(',') : 'conflict')),
    ['gap 7', 'l8,l9,l10', 'conflict', 'l11,l12,l13', 'gap 4', 'l18,l19,l20', 'conflict', 'l21,l22']
  )
  const kept = folded[1]
  assert.ok(kept.kind === 'context')
  assert.deepEqual([kept.base, kept.task], [[8, 9, 10], [8, 9, 10]], 'the kept lines keep their numbers')
})

test("merge-tree's -z output: the tree, the conflicting paths, and each message with its paths and kind", () => {
  const tree = 'a'.repeat(40)
  const out = [tree, 'f.txt', 'gone.txt', '', '1', 'f.txt', 'Auto-merging', 'Auto-merging f.txt\n', '1', 'f.txt', 'CONFLICT (contents)', 'CONFLICT (content): Merge conflict in f.txt\n', '2', 'new.txt', 'old.txt', 'CONFLICT (rename/delete)', 'CONFLICT (rename/delete): old.txt renamed to new.txt in feature, but deleted in main.\n', ''].join('\0')
  const parsed = parseMergeTree(out)
  assert.equal(parsed.tree, tree)
  assert.deepEqual(parsed.paths, ['f.txt', 'gone.txt'])
  assert.deepEqual(parsed.messages.map((message) => [message.paths, message.type]), [[['f.txt'], 'Auto-merging'], [['f.txt'], 'CONFLICT (contents)'], [['new.txt', 'old.txt'], 'CONFLICT (rename/delete)']])
  assert.equal(parsed.messages[1].text, 'CONFLICT (content): Merge conflict in f.txt')
  assert.deepEqual(gitVersion('git version 2.50.0.windows.1\n'), [2, 50])
  assert.equal(gitVersion('something else'), null)
})

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8' }).trim()
}

const numbered = (count: number, word = 'line') => Array.from({ length: count }, (_, n) => `${word} ${n + 1}`)

/**
 * A repository where feature/task conflicts with main: a content conflict, modify/delete, rename/delete, a binary
 * file, a rename into another folder whose same line both sides changed, a file whose many conflicting lines pass the
 * limit, a long file with one small conflict, and a file where the task adds lines at the top that merge in cleanly
 * above a conflict.
 */
function conflictRepo(): string {
  const repo = mkdtempSync(join(tmpdir(), 'orchestra-conflicts-'))
  git(repo, 'init', '-q', '-b', 'main')
  const big = numbered(LARGE_FILE_LINES + 10)
  const long = numbered(LARGE_FILE_LINES * 2)
  const shifted = numbered(20)
  writeFileSync(join(repo, 'app.ts'), 'const a = 1\nconst b = 2\nconst c = 3\n')
  writeFileSync(join(repo, 'kept.md'), 'kept\n')
  writeFileSync(join(repo, 'moved.txt'), 'moved\n')
  writeFileSync(join(repo, 'logo.bin'), Buffer.from([1, 0, 2]))
  writeFileSync(join(repo, 'big.txt'), big.join('\n') + '\n')
  writeFileSync(join(repo, 'long.txt'), long.join('\n') + '\n')
  writeFileSync(join(repo, 'shifted.txt'), shifted.join('\n') + '\n')
  writeFileSync(join(repo, 'calm.txt'), 'calm\n')
  mkdirSync(join(repo, 'old'), { recursive: true })
  writeFileSync(join(repo, 'old/name.txt'), 'rename 1\nrename 2\nrename 3\n')
  git(repo, 'add', '.')
  git(repo, 'commit', '-q', '-m', 'base')
  git(repo, 'checkout', '-q', '-b', 'feature/task')
  writeFileSync(join(repo, 'app.ts'), 'const a = 1\nconst b = 20\nconst c = 3\n')
  writeFileSync(join(repo, 'kept.md'), 'kept by the task\n')
  git(repo, 'mv', 'moved.txt', 'moved-here.txt')
  mkdirSync(join(repo, 'new'), { recursive: true })
  git(repo, 'mv', 'old/name.txt', 'new/name.txt')
  writeFileSync(join(repo, 'new/name.txt'), 'rename 1\nrename 2 task\nrename 3\n')
  writeFileSync(join(repo, 'logo.bin'), Buffer.from([1, 0, 3]))
  writeFileSync(join(repo, 'big.txt'), big.map((line, n) => (n % 2 ? `${line} task` : line)).join('\n') + '\n')
  writeFileSync(join(repo, 'long.txt'), long.map((line, n) => (n === 4000 ? `${line} task` : line)).join('\n') + '\n')
  writeFileSync(join(repo, 'shifted.txt'), ['added 1', 'added 2', ...shifted.map((line, n) => (n === 14 ? 'task 15' : line))].join('\n') + '\n')
  git(repo, 'add', '-A')
  git(repo, 'commit', '-q', '-m', 'feat: the task')
  git(repo, 'checkout', '-q', 'main')
  writeFileSync(join(repo, 'app.ts'), 'const a = 1\nconst b = 200\nconst c = 3\n')
  git(repo, 'rm', '-q', 'kept.md', 'moved.txt')
  writeFileSync(join(repo, 'logo.bin'), Buffer.from([1, 0, 4]))
  writeFileSync(join(repo, 'big.txt'), big.map((line, n) => (n % 2 ? `${line} base` : line)).join('\n') + '\n')
  writeFileSync(join(repo, 'long.txt'), long.map((line, n) => (n === 4000 ? `${line} base` : line)).join('\n') + '\n')
  writeFileSync(join(repo, 'shifted.txt'), shifted.map((line, n) => (n === 14 ? 'base 15' : line)).join('\n') + '\n')
  writeFileSync(join(repo, 'old/name.txt'), 'rename 1\nrename 2 main\nrename 3\n')
  git(repo, 'add', '-A')
  git(repo, 'commit', '-q', '-m', 'main moves on')
  return repo
}

test("the conflict read from git: content conflicts with lines, other kinds with git's message, folding by conflicting lines, nothing changed", async () => {
  const repo = conflictRepo()
  return runWithCleanup(async () => {
    const before = [git(repo, 'status', '--porcelain=v1', '--branch'), git(repo, 'for-each-ref', '--format=%(refname) %(objectname)'), git(repo, 'rev-parse', 'HEAD')]
    const answer = await readConflicts(runGit, repo, 'main', 'feature/task')
    assert.equal(answer.state, 'conflicts', JSON.stringify(answer).slice(0, 500))
    if (answer.state !== 'conflicts') return
    const byPath = new Map(answer.files.map((file) => [file.path, file]))
    assert.deepEqual([...byPath.keys()].sort(), ['app.ts', 'big.txt', 'kept.md', 'logo.bin', 'long.txt', 'moved-here.txt', 'new/name.txt', 'shifted.txt'])

    const app = byPath.get('app.ts')!
    assert.deepEqual([app.conflicts, app.folded, app.binary], [1, false, false])
    const [hunk] = conflictsOf(app.parts)
    assert.deepEqual([hunk.base, hunk.task], [{ lines: ['const b = 200'], numbers: [2] }, { lines: ['const b = 20'], numbers: [2] }])
    assert.deepEqual(hunk.original?.lines, ['const b = 2'], 'diff3: the original is there')
    assert.ok(app.messages.some((message) => message.includes('Merge conflict in app.ts')))
    assert.ok(!app.messages.some((message) => message.startsWith('Auto-merging')), 'only the conflict messages')

    const renamed = byPath.get('new/name.txt')!
    assert.equal(renamed.conflicts, 1)
    const [change] = conflictsOf(renamed.parts)
    assert.deepEqual([change.base.lines, change.task.lines], [['rename 2 main'], ['rename 2 task']], "each side's line where git renamed the file")
    assert.ok(change.original?.label.endsWith(':old/name.txt'), `git labels the renamed side with its old path: ${change.original?.label}`)

    const kept = byPath.get('kept.md')!
    assert.deepEqual([kept.parts.length, kept.conflicts], [0, 0], 'modify/delete: no lines')
    assert.match(kept.messages.join('\n'), /CONFLICT \(modify\/delete\): kept\.md deleted in main and modified in feature\/task/)
    assert.match(byPath.get('moved-here.txt')!.messages.join('\n'), /CONFLICT \(rename\/delete\)/)
    assert.deepEqual([byPath.get('logo.bin')!.binary, byPath.get('logo.bin')!.parts.length], [true, 0])

    const big = byPath.get('big.txt')!
    assert.deepEqual([big.folded, big.parts.length, big.lines > LARGE_FILE_LINES], [true, 0, true], 'many conflicting lines: folded, with their count')
    const alone = await readConflicts(runGit, repo, 'main', 'feature/task', 'big.txt')
    assert.ok(alone.state === 'conflicts' && alone.files.length === 1 && alone.files[0].parts.length > 0 && !alone.files[0].folded, 'Load reads the file alone')

    const long = byPath.get('long.txt')!
    assert.deepEqual([long.folded, long.conflicts, long.lines], [false, 1, 3], 'a long file with one small conflict opens: only its conflicting lines count')
    assert.deepEqual(long.parts.map((part) => part.kind), ['gap', 'context', 'conflict', 'context', 'gap'], 'the unchanged lines around it are cut to gaps')
    const wholeLong = await readConflicts(runGit, repo, 'main', 'feature/task', 'long.txt')
    assert.ok(wholeLong.state === 'conflicts' && !wholeLong.files[0].parts.some((part) => part.kind === 'gap'), 'loaded alone, the file comes whole')

    const [moved] = conflictsOf(byPath.get('shifted.txt')!.parts)
    assert.deepEqual([moved.base.numbers, moved.task.numbers, moved.original?.numbers], [[15], [17], [15]], "each side numbered by its own file, though the task's lines at the top merged in")
    const wholeShifted = await readConflicts(runGit, repo, 'main', 'feature/task', 'shifted.txt')
    const top = wholeShifted.state === 'conflicts' ? wholeShifted.files[0].parts[0] : null
    assert.deepEqual(top?.kind === 'context' && [top.lines.slice(0, 3), top.base.slice(0, 3), top.task.slice(0, 3)], [['added 1', 'added 2', 'line 1'], [null, null, 1], [1, 2, 3]], 'lines merged in from the task have no base number')

    const gone = await readConflicts(runGit, repo, 'main', 'feature/task', 'calm.txt')
    assert.deepEqual(gone.state === 'failed' && gone.message, 'calm.txt no longer conflicts with main.')

    const after = [git(repo, 'status', '--porcelain=v1', '--branch'), git(repo, 'for-each-ref', '--format=%(refname) %(objectname)'), git(repo, 'rev-parse', 'HEAD')]
    assert.deepEqual(after, before, 'no ref, index or worktree changed')
  }, () => removeTempFolder(repo))
})

test("branches that merge cleanly now say so; an unknown branch gives git's message; an old git names its version", async () => {
  const repo = conflictRepo()
  await runWithCleanup(async () => {
    git(repo, 'branch', 'feature/calm', 'main')
    git(repo, 'checkout', '-q', 'feature/calm')
    writeFileSync(join(repo, 'calm.txt'), 'calmer\n')
    git(repo, 'commit', '-q', '-am', 'feat: calm')
    assert.deepEqual(await readConflicts(runGit, repo, 'main', 'feature/calm'), { state: 'clean', base: 'main', branch: 'feature/calm' })
    const missing = await readConflicts(runGit, repo, 'main', 'feature/none')
    assert.ok(missing.state === 'failed' && /feature\/none/.test(missing.message), JSON.stringify(missing))
  }, () => removeTempFolder(repo))
  const old: GitRunner = async (args) => {
    if (args[0] === 'version') return 'git version 2.37.1\n'
    throw new Error('merge-tree must not run on an old git')
  }
  assert.deepEqual(await readConflicts(old, '.', 'main', 'feature/x'), { state: 'failed', base: 'main', branch: 'feature/x', message: 'View conflicts needs git 2.38 or later; this git is 2.37.1.' })
  const broken: GitRunner = async () => {
    throw new Error('spawn git ENOENT')
  }
  const failed = await readConflicts(broken, '.', 'main', 'feature/x')
  assert.ok(failed.state === 'failed' && failed.message.includes('spawn git ENOENT'), 'never throws past the dialog')
})
