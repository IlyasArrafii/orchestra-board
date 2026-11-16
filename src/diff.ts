// A task's whole change as a diff, for View changes in a card's Report tab: from where its branch left the base to
// its tip (the range the Report tab's commits cover), or after the branch is gone, the merge that landed it.
// Read-only git (rev-parse, rev-list, merge-base, diff, log, show): nothing here writes to the repository. Node only.
import type { DiffCommit, DiffFile, DiffHunk, TaskDiff } from './protocol'
import { isAbsolute, relative, resolve } from 'node:path'
import { branchRange, runGit, safeBranch, type GitRunner } from './git-history'

/** A file with more changed lines than this comes back folded, with Load diff. */
export const LARGE_FILE_LINES = 3_000
/** …and so does one whose hunks take more than this, such as a minified file of a few very long lines. */
export const LARGE_FILE_BYTES = 512 * 1024
/** Orca passes at most 1 MiB to the editor: the answer (commits, every file's entry and the hunks) stops here, and files past it come back folded. */
export const DIFF_BUDGET_BYTES = 800_000
/** Load diff of one file stops here, leaving room for the envelope. */
export const ONE_FILE_LIMIT_BYTES = 900_000
/** Lines sent at once when unchanged lines are expanded; the view keeps a gap for the rest. */
export const MAX_LINES = 20_000
const MAX_COMMITS = 300
/** git's default context: a last hunk with fewer unchanged lines after its last change ends the file. */
const CONTEXT = 3
const RECORD = '\u001e'
const FIELD = '\u001f'

export type DiffRange = { base: string; head: string; source: 'branch' | 'merge' }

const HASH = /^[0-9a-f]{4,40}$/i

/** The range of a merge commit: its first parent's merge base with its second parent, to that second parent. */
export async function mergeRange(git: GitRunner, repoRoot: string, merge: string): Promise<DiffRange | null> {
  if (!HASH.test(merge)) return null
  const line = await git(['rev-list', '--parents', '-n', '1', `${merge}^{commit}`, '--'], repoRoot).catch(() => '')
  const [, first, second] = line.trim().split(' ')
  if (!first || !second) return null
  const base = (await git(['merge-base', first, second], repoRoot).catch(() => '')).trim()
  return base && base !== second ? { base, head: second, source: 'merge' } : null
}

/**
 * Which range a card's diff covers: its branch's own commits while the branch exists, else the merge commit its
 * Merged verdict or saved history names. A string says why there is none.
 */
export async function diffRange(repoRoot: string, input: { branch: string | null; merge: string | null }, git: GitRunner = runGit): Promise<DiffRange | string> {
  const branch = safeBranch(input.branch)
  if (!branch) return 'This card has no branch of its own, so there is no change to show.'
  const range = await branchRange(repoRoot, branch, git)
  if (range) return range.fork ? { base: range.fork, head: range.tip, source: 'branch' } : `${branch} has no commits of its own yet.`
  if (!input.merge) return `${branch} is gone and no merge commit of it is recorded, so its diff cannot be shown.`
  return (await mergeRange(git, repoRoot, input.merge)) ?? `${branch} is gone and its recorded merge ${input.merge} is not a merge git can read here, so its diff cannot be shown.`
}

type Entry = { status: DiffFile['status']; path: string; oldPath: string | null; added: number | null; removed: number | null }

/** `git diff --raw -z` and `git diff --numstat -z` of the same range → one entry per file, in git's order. */
export function parseEntries(raw: string, numstat: string): Entry[] {
  const entries: Entry[] = []
  const tokens = raw.split('\0')
  for (let n = 0; n < tokens.length; n += 1) {
    const meta = tokens[n]
    if (!meta.startsWith(':')) continue
    const letter = meta.trim().split(' ')[4]?.[0] ?? 'M'
    if (letter === 'R' || letter === 'C') {
      const oldPath = tokens[n + 1]
      const path = tokens[n + 2]
      n += 2
      entries.push({ status: letter === 'R' ? 'R' : 'A', path, oldPath: letter === 'R' ? oldPath : null, added: 0, removed: 0 })
    } else {
      const path = tokens[n + 1]
      n += 1
      entries.push({ status: letter === 'A' ? 'A' : letter === 'D' ? 'D' : 'M', path, oldPath: null, added: 0, removed: 0 })
    }
  }
  // numstat -z: "added<TAB>removed<TAB>path<NUL>", or for a rename "added<TAB>removed<TAB><NUL>old<NUL>new<NUL>".
  const counts = numstat.split('\0')
  let index = 0
  for (let n = 0; n < counts.length && index < entries.length; n += 1) {
    const match = /^(\d+|-)\t(\d+|-)\t(.*)$/s.exec(counts[n].replace(/^\n/, ''))
    if (!match) continue
    if (match[3] === '') n += 2
    const entry = entries[index]
    entry.added = match[1] === '-' ? null : Number(match[1])
    entry.removed = match[2] === '-' ? null : Number(match[2])
    index += 1
  }
  return entries
}

/** A path as git writes it in a `diff --git` line: quoted, with C escapes, when it holds a control character, `"` or `\`. */
export function gitQuote(path: string): string {
  if (!/[\u0000-\u001f"\\\u007f]/.test(path)) return path
  const escapes: Record<string, string> = { '\t': '\\t', '\n': '\\n', '\r': '\\r', '"': '\\"', '\\': '\\\\', '\u0007': '\\a', '\b': '\\b', '\f': '\\f', '\v': '\\v' }
  const body = [...path].map((char) => escapes[char] ?? (char < ' ' || char === '\u007f' ? `\\${char.charCodeAt(0).toString(8).padStart(3, '0')}` : char)).join('')
  return `"${body}"`
}

const headerOf = (entry: Entry) => `diff --git ${gitQuote(`a/${entry.oldPath ?? entry.path}`)} ${gitQuote(`b/${entry.path}`)}`

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/

/** The hunks of one file's section of `git diff` output (the lines after its `diff --git` line). */
export function parseHunks(lines: string[]): DiffHunk[] {
  const hunks: DiffHunk[] = []
  let hunk: DiffHunk | null = null
  for (const raw of lines) {
    const header = HUNK.exec(raw)
    if (header) {
      hunk = { oldStart: Number(header[1]), oldLines: header[2] === undefined ? 1 : Number(header[2]), newStart: Number(header[3]), newLines: header[4] === undefined ? 1 : Number(header[4]), section: header[5].trim(), lines: [] }
      hunks.push(hunk)
      continue
    }
    if (!hunk) continue
    const mark = raw[0]
    // "\ No newline at end of file" says nothing the view shows; a CR before the line end is the file's line ending.
    if (mark === ' ' || mark === '+' || mark === '-') hunk.lines.push(raw.replace(/\r$/, ''))
  }
  return hunks
}

/** Whether the last hunk reaches the file's end: git shows CONTEXT unchanged lines after a change unless the file ends first. */
function endsAtEnd(entry: Entry, hunks: DiffHunk[]): boolean {
  if (entry.status === 'A' || entry.status === 'D') return true
  const last = hunks.at(-1)
  if (!last) return true
  let trailing = 0
  for (let n = last.lines.length - 1; n >= 0 && last.lines[n][0] === ' '; n -= 1) trailing += 1
  return trailing < CONTEXT
}

const tooLarge = (entry: Entry) => (entry.added ?? 0) + (entry.removed ?? 0) > LARGE_FILE_LINES

/** The sections of a patch, by the `diff --git` line that starts each. */
function patchSections(patch: string): Map<string, string[]> {
  const sections = new Map<string, string[]>()
  let current: string[] | null = null
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) {
      current = []
      sections.set(line.replace(/\r$/, ''), current)
    } else current?.push(line)
  }
  return sections
}

const literal = (path: string) => `:(literal)${path}`

function fileOf(entry: Entry, hunks: DiffHunk[] | null): DiffFile {
  const binary = entry.added === null || entry.removed === null
  return { ...entry, binary, folded: !binary && hunks === null, hunks: hunks ?? [], endsAtEnd: hunks ? endsAtEnd(entry, hunks) : false }
}

async function rangeCommits(git: GitRunner, repoRoot: string, range: DiffRange): Promise<DiffCommit[]> {
  const out = await git(['log', '--no-show-signature', `--max-count=${MAX_COMMITS}`, `--format=${RECORD}%H${FIELD}%an${FIELD}%cI${FIELD}%s`, `${range.base}..${range.head}`, '--'], repoRoot)
  return out
    .split(RECORD)
    .map((record) => record.trim().split(FIELD))
    .filter(([hash, , committedAt]) => hash && committedAt)
    .map(([hash, author, committedAt, ...subject]) => ({ hash, author, committedAt, subject: subject.join(FIELD) }))
}

/**
 * For --raw and --numstat: no -U, which implies --patch and would print every file's lines after the list. Each
 * option the person's git config could change is set here, so the output is the same whatever their settings.
 */
export const LIST_ARGS = ['diff', '--find-renames', '--no-relative', '--no-color', '--no-ext-diff', '--no-textconv']
/** The patch, with the a/ b/ prefixes headerOf matches (diff.noprefix, diff.mnemonicPrefix) and an empty context line kept as " " (diff.suppressBlankEmpty). */
const PATCH = ['-c', 'diff.suppressBlankEmpty=false', ...LIST_ARGS, `-U${CONTEXT}`, '--inter-hunk-context=0', '--src-prefix=a/', '--dst-prefix=b/']

/** Whether git's output went past the runner's buffer: the patch is far larger than the view could show. */
const overflowed = (error: unknown) => {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown }
  return code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' || /maxBuffer/i.test(String(message ?? ''))
}

const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8')

/**
 * The range's files with their hunks. A large file, and every file once the hunks reach DIFF_BUDGET_BYTES, comes
 * back folded; a binary file has no lines.
 */
export async function readDiff(git: GitRunner, repoRoot: string, range: DiffRange, canOpen = false): Promise<TaskDiff> {
  const [raw, numstat, commits] = await Promise.all([
    git([...LIST_ARGS, '--raw', '-z', range.base, range.head, '--'], repoRoot),
    git([...LIST_ARGS, '--numstat', '-z', range.base, range.head, '--'], repoRoot),
    rangeCommits(git, repoRoot, range)
  ])
  const entries = parseEntries(raw, numstat)
  // Large files stay out of the patch, so git never prints their lines.
  const left = entries.filter(tooLarge).flatMap((entry) => [entry.path, ...(entry.oldPath ? [entry.oldPath] : [])])
  // A patch too large for the buffer (files of few but very long lines) leaves every file folded, each loading alone.
  const patch = entries.some((entry) => !tooLarge(entry))
    ? await git([...PATCH, range.base, range.head, '--', ...left.map((path) => `:(exclude,literal)${path}`)], repoRoot).catch((error: unknown) => {
        if (overflowed(error)) return ''
        throw error
      })
    : ''
  const sections = patchSections(patch)
  // Every file's entry and the commits are sent whatever happens, so they come off the budget first; hunks share the rest.
  let budget = DIFF_BUDGET_BYTES - jsonBytes(commits) - entries.reduce((sum, entry) => sum + jsonBytes(fileOf(entry, null)), 0)
  const files = entries.map((entry) => {
    const section = tooLarge(entry) ? undefined : sections.get(headerOf(entry))
    // A file with no section of its own (excluded with a large file at the same path) is folded and loads alone.
    if (!section) return fileOf(entry, null)
    const hunks = parseHunks(section)
    const bytes = jsonBytes(hunks)
    if (bytes > LARGE_FILE_BYTES || bytes > budget) return fileOf(entry, null)
    budget -= bytes
    return fileOf(entry, hunks)
  })
  return { base: range.base, head: range.head, source: range.source, commits, files, canOpen }
}

/** One file of the range, with its hunks however many lines it has; throws when it is not in the range or too large to send. */
export async function readDiffFile(git: GitRunner, repoRoot: string, range: DiffRange, path: string, oldPath: string | null): Promise<DiffFile> {
  const paths = [literal(path), ...(oldPath && oldPath !== path ? [literal(oldPath)] : [])]
  const [raw, numstat] = await Promise.all([
    git([...LIST_ARGS, '--raw', '-z', range.base, range.head, '--', ...paths], repoRoot),
    git([...LIST_ARGS, '--numstat', '-z', range.base, range.head, '--', ...paths], repoRoot)
  ])
  const entry = parseEntries(raw, numstat).find((candidate) => candidate.path === path)
  if (!entry) throw new Error(`${path} is not changed in this task.`)
  const tooLargeHere = new Error(`The diff of ${path} is too large to show here. Open the file, or read it with git diff.`)
  const patch = await git([...PATCH, range.base, range.head, '--', ...paths], repoRoot).catch((error: unknown) => {
    throw overflowed(error) ? tooLargeHere : error
  })
  const section = patchSections(patch).get(headerOf(entry))
  const hunks = section ? parseHunks(section) : []
  if (jsonBytes(hunks) > ONE_FILE_LIMIT_BYTES) throw tooLargeHere
  return fileOf(entry, hunks)
}

/**
 * A path of the repository's tree: relative, with no `.` or `..` part and no NUL. A `\` is a legal file name character
 * in git's tree, so it passes here; where a path meets the file system, openChanged and insideFolder guard it.
 */
export function safeTreePath(path: string): string | null {
  if (!path || path.includes('\0') || path.startsWith('/') || /^[a-z]:/i.test(path)) return null
  return path.split('/').some((part) => part === '' || part === '.' || part === '..') ? null : path
}

/** `path` resolved under `folder`, or null when it would land outside it. */
export function insideFolder(folder: string, path: string): string | null {
  const file = resolve(folder, path)
  const rest = relative(resolve(folder), file)
  return rest && !rest.startsWith('..') && !isAbsolute(rest) ? file : null
}

/** Whether a request names the range the card has now: the view it came from was drawn from that base and head. */
export function sameRange(range: DiffRange, input: { base?: unknown; head?: unknown } | undefined): boolean {
  return input?.base === range.base && input?.head === range.head
}

/** Lines `start`..`end` (1-based, inclusive) of `path` at `rev`, from git's objects, never the working tree. */
export async function readLines(git: GitRunner, repoRoot: string, rev: string, path: string, start: number, end: number): Promise<{ lines: string[]; total: number }> {
  const tree = safeTreePath(path)
  if (!tree || !HASH.test(rev)) throw new Error(`${path} cannot be read.`)
  const text = await git(['show', `${rev}:${tree}`], repoRoot)
  const all = text.split('\n')
  if (all.at(-1) === '') all.pop()
  const from = Math.max(1, Math.floor(start))
  const to = Math.min(all.length, Math.floor(end), from + MAX_LINES - 1)
  return { lines: all.slice(from - 1, to).map((line) => line.replace(/\r$/, '')), total: all.length }
}
