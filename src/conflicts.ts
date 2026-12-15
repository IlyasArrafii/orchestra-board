// View conflicts: the conflict between a card's base and its branch as they are now, read with `git merge-tree
// --write-tree`, which merges in git's object store only: no ref, index or worktree changes (it adds objects, nothing
// else). Each conflicting file is read from the merge's result tree, its markers parsed into the base's side, the
// task's side and the original, and each side numbered by that side's own file. Node only.
import type { ConflictFile, ConflictPart, ConflictSide, TaskConflicts } from './protocol'
import { DIFF_BUDGET_BYTES, LARGE_FILE_BYTES, LARGE_FILE_LINES, ONE_FILE_LIMIT_BYTES } from './diff'
import type { GitRunner } from './git-history'
import { CONFLICT_CONTEXT } from './shared/model'

/** `merge-tree --write-tree` came with git 2.38. */
const MIN_GIT: [number, number] = [2, 38]
/** Files read at once: each takes a few git processes. */
const READS_AT_ONCE = 4

const START = /^<{7}(?: (.*))?$/
const ORIGINAL = /^\|{7}(?: (.*))?$/
const MIDDLE = /^={7}$/
const END = /^>{7}(?: (.*))?$/

type Hunk = { base: string[]; original: { label: string; lines: string[] } | null; task: string[]; next: number }

/** After a rename git appends the path on this side to the branch label. */
function matchesBranch(label: string | undefined, branch: string): boolean {
  return label !== undefined && (label === branch || label.startsWith(`${branch}:`))
}

/** Whether `line` opens a conflict for `branch`: a `<<<<<<<` marker labelled with it (after a rename, with its path). */
function opensConflict(line: string, branch: string): boolean {
  return matchesBranch(START.exec(line)?.[1], branch)
}

/** The conflict whose `<<<<<<<` line is `lines[at]`, or null when its markers do not close in order. */
function readHunk(lines: string[], at: number, baseBranch: string, taskBranch: string): Hunk | null {
  const base: string[] = []
  const task: string[] = []
  let original: Hunk['original'] = null
  let section: 'base' | 'original' | 'task' = 'base'
  for (let n = at + 1; n < lines.length; n += 1) {
    const line = lines[n]
    if (opensConflict(line, baseBranch)) return null
    if (section === 'base' && ORIGINAL.test(line)) {
      original = { label: ORIGINAL.exec(line)?.[1] ?? '', lines: [] }
      section = 'original'
    } else if (section !== 'task' && MIDDLE.test(line)) section = 'task'
    else if (section === 'task' && matchesBranch(END.exec(line)?.[1], taskBranch)) return { base, original, task, next: n + 1 }
    else (section === 'base' ? base : section === 'task' ? task : (original as NonNullable<Hunk['original']>).lines).push(line)
  }
  return null
}

const run = (from: number, count: number) => Array.from({ length: count }, (_, n) => from + n)

/**
 * A file with git's conflict markers (diff3 style: the original between `|||||||` and `=======`) → its parts in
 * order: the unchanged lines and each conflict's base side, task side and original. Each side is numbered as the
 * file reads with that side taken in every conflict (renumber then gives each side its own file's numbers); a line
 * ending's CR is dropped. A conflict's outer marker labels must match the two branches, in order; markers that do
 * not close in order are read as plain lines.
 */
export function parseConflicts(text: string, baseBranch: string, taskBranch: string): { parts: ConflictPart[]; conflicts: number } {
  const lines = text.split('\n').map((line) => line.replace(/\r$/, ''))
  if (lines.at(-1) === '') lines.pop()
  const parts: ConflictPart[] = []
  const at = { base: 1, task: 1, original: 1 }
  let context: string[] = []
  let conflicts = 0
  const side = (key: keyof typeof at, texts: string[]): ConflictSide => {
    const numbers = run(at[key], texts.length)
    at[key] += texts.length
    return { lines: texts, numbers }
  }
  const flush = () => {
    if (!context.length) return
    parts.push({ kind: 'context', lines: context, base: run(at.base, context.length), task: run(at.task, context.length) })
    at.base += context.length
    at.task += context.length
    at.original += context.length
    context = []
  }
  for (let n = 0; n < lines.length; ) {
    const hunk = opensConflict(lines[n], baseBranch) ? readHunk(lines, n, baseBranch, taskBranch) : null
    if (!hunk) {
      context.push(lines[n])
      n += 1
      continue
    }
    flush()
    parts.push({ kind: 'conflict', base: side('base', hunk.base), task: side('task', hunk.task), original: hunk.original && { ...side('original', hunk.original.lines), label: hunk.original.label } })
    conflicts += 1
    n = hunk.next
  }
  flush()
  return { parts, conflicts }
}

/**
 * How much work one lineMap may do: the shortest edit script's edits times the two lists' lengths, after the common
 * head and tail are trimmed. About 100 million keeps the longest call near 200 ms: the files a busy file's branch
 * waits behind (thousands of lines, a thousand changed) still match, and one call cannot hold up the board for long.
 */
const LINE_MAP_BUDGET = 100_000_000

type Range = { a0: number; a1: number; b0: number; b1: number }

/**
 * Where an optimal edit script of `a[a0..a1]` against `b[b0..b1]` meets, found with the linear-space Myers search:
 * the middle snake's divide and conquer, two frontiers of one furthest x per diagonal (forward from the start and
 * backward from the end) until they overlap. Null once the edits found times `length`, the two whole trimmed lists'
 * lengths, passes `budget`; the caller keeps its own numbers then. The frontiers are the search's only per-step
 * memory, so it grows with the lists' lengths, not edits × length.
 */
function splitPoint(a: Int32Array, b: Int32Array, a0: number, a1: number, b0: number, b1: number, length: number, budget: number): { x: number; y: number } | null {
  const n = a1 - a0
  const m = b1 - b0
  const max = Math.ceil((n + m) / 2)
  const offset = max + 1
  const size = 2 * max + 3
  const forward = new Int32Array(size).fill(-1)
  const backward = new Int32Array(size).fill(-1)
  forward[offset + 1] = 0
  backward[offset + 1] = 0
  const delta = n - m
  const odd = (delta & 1) !== 0
  for (let d = 0; d <= max; d += 1) {
    if (2 * d * length > budget) return null
    for (let k = -d; k <= d; k += 2) {
      const at = k + offset
      let x = k === -d || (k !== d && forward[at - 1] < forward[at + 1]) ? forward[at + 1] : forward[at - 1] + 1
      let y = x - k
      while (x < n && y < m && a[a0 + x] === b[b0 + y]) {
        x += 1
        y += 1
      }
      forward[at] = x
      if (!odd || x > n || y > m) continue
      const mirror = delta - k + offset
      if (mirror >= 0 && mirror < size && backward[mirror] !== -1 && x >= n - backward[mirror]) return { x: a0 + x, y: b0 + y }
    }
    for (let k = -d; k <= d; k += 2) {
      const at = k + offset
      let x = k === -d || (k !== d && backward[at - 1] < backward[at + 1]) ? backward[at + 1] : backward[at - 1] + 1
      let y = x - k
      while (x < n && y < m && a[a1 - x - 1] === b[b1 - y - 1]) {
        x += 1
        y += 1
      }
      backward[at] = x
      if (odd || x > n || y > m) continue
      const mirror = delta - k + offset
      if (mirror < 0 || mirror >= size || forward[mirror] === -1) continue
      const x1 = forward[mirror]
      if (x1 < n - x) continue
      return { x: a0 + x1, y: b0 + x1 - (delta - k) }
    }
  }
  return null
}

/**
 * For each line of `from`, its 1-based line in `to` when a shortest edit script (Myers) keeps it, else null. Null
 * overall when the two differ by more than `budget` allows (the edits times both lists' trimmed lengths): the
 * caller keeps its own numbers then.
 */
export function lineMap(from: string[], to: string[], budget = LINE_MAP_BUDGET): (number | null)[] | null {
  const map: (number | null)[] = new Array(from.length).fill(null)
  // Comparing integers keeps the search's inner loop cheap: each distinct line is numbered once, in both lists.
  const ids = new Map<string, number>()
  const id = (line: string): number => {
    let known = ids.get(line)
    if (known === undefined) {
      known = ids.size
      ids.set(line, known)
    }
    return known
  }
  const a = Int32Array.from(from, id)
  const b = Int32Array.from(to, id)
  let head = 0
  while (head < from.length && head < to.length && a[head] === b[head]) {
    map[head] = head + 1
    head += 1
  }
  let tail = 0
  while (tail < from.length - head && tail < to.length - head && a[from.length - 1 - tail] === b[to.length - 1 - tail]) {
    map[from.length - 1 - tail] = to.length - tail
    tail += 1
  }
  const length = from.length + to.length - 2 * head - 2 * tail
  const stack: Range[] = [{ a0: head, a1: from.length - tail, b0: head, b1: to.length - tail }]
  while (stack.length) {
    let { a0, a1, b0, b1 } = stack.pop() as Range
    while (a0 < a1 && b0 < b1 && a[a0] === b[b0]) {
      map[a0] = b0 + 1
      a0 += 1
      b0 += 1
    }
    while (a0 < a1 && b0 < b1 && a[a1 - 1] === b[b1 - 1]) {
      a1 -= 1
      b1 -= 1
      map[a1] = b1 + 1
    }
    if (a0 >= a1 || b0 >= b1) continue
    const split = splitPoint(a, b, a0, a1, b0, b1, length, budget)
    if (!split) return null
    stack.push({ a0, a1: split.x, b0, b1: split.y })
    stack.push({ a0: split.x, a1, b0: split.y, b1 })
  }
  return map
}

type Side = 'base' | 'task' | 'original'

/**
 * The parts with one side numbered by that side's own file (`real`, its lines): the file as merge-tree left it with
 * that side taken is matched line by line against it, so a line git merged in from the other branch has no number
 * there. When `real` is null (the side has no file at this path, such as after a rename) or the two differ by more
 * than lineMap matches, the side has no numbers at all: the merged file's own count would be wrong.
 */
export function renumber(parts: ConflictPart[], side: Side, real: string[] | null): ConflictPart[] {
  const taken = parts.flatMap((part) => (part.kind === 'context' ? part.lines : part.kind === 'conflict' ? ((side === 'original' ? part.original?.lines : part[side].lines) ?? []) : []))
  const map = (real && lineMap(taken, real)) ?? taken.map(() => null)
  let at = 0
  const take = (count: number) => map.slice(at, (at += count))
  return parts.map((part): ConflictPart => {
    if (part.kind === 'gap') return part
    if (part.kind === 'context') {
      const numbers = take(part.lines.length)
      return side === 'original' ? part : { ...part, [side]: numbers }
    }
    if (side === 'original') return part.original ? { ...part, original: { ...part.original, numbers: take(part.original.lines.length) } } : part
    return { ...part, [side]: { ...part[side], numbers: take(part[side].lines.length) } }
  })
}

/** The parts with each run of unchanged lines cut to `context` lines next to a conflict, the rest a gap. */
export function foldContext(parts: ConflictPart[], context = CONFLICT_CONTEXT): ConflictPart[] {
  return parts.flatMap((part, index): ConflictPart[] => {
    if (part.kind !== 'context') return [part]
    const head = index > 0 ? context : 0
    const tail = index < parts.length - 1 ? context : 0
    const length = part.lines.length
    if (head + tail >= length) return [part]
    const slice = (from: number, to: number): ConflictPart => ({ kind: 'context', lines: part.lines.slice(from, to), base: part.base.slice(from, to), task: part.task.slice(from, to) })
    return [...(head ? [slice(0, head)] : []), { kind: 'gap', count: length - head - tail }, ...(tail ? [slice(length - tail, length)] : [])]
  })
}

/** One of merge-tree's messages: the paths it is about, its kind ("CONFLICT (contents)", "Auto-merging") and its text. */
export type MergeMessage = { paths: string[]; type: string; text: string }

/**
 * `git merge-tree --write-tree --name-only -z` output: the result tree, the conflicting paths, then each message as
 * `<count> NUL <path>… NUL <type> NUL <text> NUL`.
 */
export function parseMergeTree(stdout: string): { tree: string; paths: string[]; messages: MergeMessage[] } {
  const tokens = stdout.split('\0')
  const tree = tokens[0].trim()
  const paths: string[] = []
  let n = 1
  for (; n < tokens.length && tokens[n] !== ''; n += 1) if (!paths.includes(tokens[n])) paths.push(tokens[n])
  n += 1
  const messages: MergeMessage[] = []
  while (n < tokens.length) {
    const count = Number(tokens[n])
    if (!tokens[n] || !Number.isInteger(count) || count < 0) break
    const about = tokens.slice(n + 1, n + 1 + count)
    const type = tokens[n + 1 + count] ?? ''
    const text = (tokens[n + 2 + count] ?? '').trim()
    messages.push({ paths: about, type, text })
    n += 3 + count
  }
  return { tree, paths, messages }
}

/** "git version 2.50.0.windows.1" → [2, 50], or null when it reads otherwise. */
export function gitVersion(output: string): [number, number] | null {
  const match = /git version (\d+)\.(\d+)/.exec(output)
  return match ? [Number(match[1]), Number(match[2])] : null
}

const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8')
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))
const splitLines = (text: string) => {
  const lines = text.split('\n').map((line) => line.replace(/\r$/, ''))
  if (lines.at(-1) === '') lines.pop()
  return lines
}

/** How many lines a file's conflicts hold, both sides and the original: what View changes' limit counts as changed. */
export const conflictLines = (parts: ConflictPart[]) => parts.reduce((sum, part) => sum + (part.kind === 'conflict' ? part.base.lines.length + part.task.lines.length + (part.original?.lines.length ?? 0) : 0), 0)

/** `items` through `step`, at most `limit` at a time, in their order. */
async function inTurns<T, R>(items: T[], limit: number, step: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length)
  let next = 0
  const lane = async () => {
    while (next < items.length) {
      const index = next
      next += 1
      out[index] = await step(items[index])
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane))
  return out
}

type Revs = { tree: string; base: string; branch: string; mergeBase: string | null }

/** A conflicting file as merge-tree left it: its entry, and its parts in full (empty when it has none to show). */
async function readFile(git: GitRunner, repoRoot: string, revs: Revs, path: string, messages: MergeMessage[]): Promise<{ file: ConflictFile; full: ConflictPart[] }> {
  const own = messages.filter((message) => message.paths.includes(path))
  const texts = own.filter((message) => message.type !== 'Auto-merging').map((message) => message.text)
  const binary = own.some((message) => message.type === 'CONFLICT (binary)')
  const file: ConflictFile = { path, messages: texts, conflicts: 0, lines: 0, binary, folded: false, parts: [] }
  // Only a content conflict leaves markers; modify/delete, renames and binary files show git's messages instead.
  if (binary || !own.some((message) => message.type === 'CONFLICT (contents)')) return { file, full: [] }
  let blob: string
  try {
    blob = await git(['cat-file', 'blob', `${revs.tree}:${path}`], repoRoot)
  } catch (error) {
    // Over the runner's buffer: far larger than the view could show.
    if (/maxBuffer/i.test(errorText(error))) return { file: { ...file, folded: true }, full: [] }
    return { file, full: [] }
  }
  if (blob.includes('\0')) return { file: { ...file, binary: true }, full: [] }
  const parsed = parseConflicts(blob, revs.base, revs.branch)
  if (!parsed.conflicts) return { file, full: [] }
  // Each side's own file, for its line numbers; a side without the file at this path (a rename) keeps its own count.
  const real = (rev: string | null): Promise<string[] | null> => (rev ? git(['cat-file', 'blob', `${rev}:${path}`], repoRoot).then(splitLines, () => null) : Promise.resolve(null))
  const [base, task, original] = await Promise.all([real(revs.base), real(revs.branch), real(revs.mergeBase)])
  const full = renumber(renumber(renumber(parsed.parts, 'base', base), 'task', task), 'original', original)
  return { file: { ...file, conflicts: parsed.conflicts, lines: conflictLines(full) }, full }
}

/**
 * The conflict between `base` and `branch` as they are now. Each file comes with its conflicts and CONFLICT_CONTEXT unchanged
 * lines around them (the rest as gaps), unless its conflicts pass View changes' limits (LARGE_FILE_LINES lines,
 * LARGE_FILE_BYTES) or the answer's budget: those come back folded. With `only`, just that file, whole and unfolded up
 * to ONE_FILE_LIMIT_BYTES. Never throws for git's sake: a failure is `failed`.
 */
export async function readConflicts(git: GitRunner, repoRoot: string, base: string, branch: string, only: string | null = null): Promise<TaskConflicts> {
  const failed = (message: string): TaskConflicts => ({ state: 'failed', base, branch, message })
  try {
    const version = await git(['version'], repoRoot)
    const found = gitVersion(version)
    if (found && (found[0] < MIN_GIT[0] || (found[0] === MIN_GIT[0] && found[1] < MIN_GIT[1]))) {
      return failed(`View conflicts needs git ${MIN_GIT.join('.')} or later; this git is ${version.replace(/^git version /, '').trim()}.`)
    }
    let stdout: string
    try {
      await git(['-c', 'merge.conflictStyle=diff3', 'merge-tree', '--write-tree', '--name-only', '-z', base, branch], repoRoot)
      return { state: 'clean', base, branch }
    } catch (error) {
      const { code, stdout: out, stderr } = error as { code?: unknown; stdout?: unknown; stderr?: unknown }
      // Exit 1 is a conflict only when a result tree comes first; "not something we can merge" exits 1 too.
      if (code !== 1 || typeof out !== 'string' || !/^[0-9a-f]{40,64}\0/.test(out)) return failed(String(stderr ?? '').trim() || errorText(error))
      stdout = out
    }
    const { tree, paths, messages } = parseMergeTree(stdout)
    const mergeBase = (await git(['merge-base', base, branch], repoRoot).catch(() => '')).trim()
    const revs: Revs = { tree, base, branch, mergeBase: /^[0-9a-f]{40,64}$/.test(mergeBase) ? mergeBase : null }
    const notes = messages.filter((message) => message.type.startsWith('CONFLICT') && !message.paths.some((path) => paths.includes(path))).map((message) => message.text)
    if (only !== null) {
      if (!paths.includes(only)) return failed(`${only} no longer conflicts with ${base}.`)
      const { file, full } = await readFile(git, repoRoot, revs, only, messages)
      if (file.folded || jsonBytes(full) > ONE_FILE_LIMIT_BYTES) return failed(`The conflicts of ${only} are too large to show here. Read them with git merge-tree.`)
      return { state: 'conflicts', base, branch, files: [{ ...file, parts: full }], notes }
    }
    const read = await inTurns(paths, READS_AT_ONCE, (path) => readFile(git, repoRoot, revs, path, messages))
    // Every file's entry is sent whatever happens, so it comes off the budget first; parts share the rest.
    let budget = DIFF_BUDGET_BYTES - jsonBytes(notes) - read.reduce((sum, entry) => sum + jsonBytes(entry.file), 0)
    const files = read.map(({ file, full }) => {
      if (!full.length) return file
      const parts = foldContext(full)
      const bytes = jsonBytes(parts)
      if (file.lines > LARGE_FILE_LINES || bytes > LARGE_FILE_BYTES || bytes > budget) return { ...file, folded: true }
      budget -= bytes
      return { ...file, parts }
    })
    return { state: 'conflicts', base, branch, files, notes }
  } catch (error) {
    return failed(`git could not read the conflict: ${errorText(error)}`)
  }
}
