// Approve & merge: the landing-shape checks, the project's checks on the merged result in a temporary worktree of
// the base, the --no-ff merge into the team's checkout, and the brief of the agent that resolves a conflict. The
// worker (src/worker.ts) runs these under the card's lock and keeps what the Merge section shows. Node only.
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative } from 'node:path'
import type { ItemAttention, MergeCheckConfig, MergeCheckout, MergeStep, MergeTotals, MergeView } from './protocol'
import { CHECKOUT_FILES_IN_LINE, checkoutFiles, checkoutFilesInLine } from './checkout-files'
import { REPORT_FILE_RULE, STOP_PROCESSES_RULE } from './shared/brief-rules'
import { RESOLVE_NOTE_LIMIT } from './shared/model'
import { porcelainEntries, type GitCall, type UncommittedEntry } from './task-actions'

/** The folder name every temporary worktree of the checks starts with: the sweep at start removes only these. */
export const CHECK_PREFIX = 'orchestra-check-'

export const mergeTiming = {
  /** How long a retry can wait for the previous run to remove its temporary worktree. */
  cleanupWaitMs: 60_000,
  /** Lets tests shorten the timeout after observing the limit requested by the caller. */
  adjustCheckTimeout: null as ((timeoutMs: number) => number) | null
}

export function setMergeTiming(timing: Partial<typeof mergeTiming> | null): void {
  mergeTiming.cleanupWaitMs = timing?.cleanupWaitMs ?? 60_000
  mergeTiming.adjustCheckTimeout = timing?.adjustCheckTimeout ?? null
}

export let beforeCheckWorktreeRemoval: ((path: string) => Promise<void>) | null = null

export function setCheckWorktreeRemovalGate(gate: typeof beforeCheckWorktreeRemoval): void {
  beforeCheckWorktreeRemoval = gate
}

/** How much of a failed command's output the Merge section keeps: its end, where the error is. */
const OUTPUT_TAIL = 6000

/** The commit types a task's commit message starts with (`<type>: <summary>`, Conventional Commits). */
const COMMIT_TYPES = ['feat', 'fix', 'refactor', 'perf', 'docs', 'test', 'tests', 'build', 'ci', 'chore', 'style', 'revert']
const COMMIT_SUBJECT = new RegExp(`^(?:${COMMIT_TYPES.join('|')})(?:\\([^()\\s]+\\))?!?: \\S`)

/** Whether a commit subject has the form `<type>: <summary>`, such as "feat: merge from the board". */
export const conventionalSubject = (subject: string): boolean => COMMIT_SUBJECT.test(subject.trim())

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))

/** A git call that answers by its exit code: true on 0, false on 1, an error otherwise. */
async function gitAsks(git: GitCall, args: string[], cwd: string): Promise<boolean> {
  try {
    await git(args, cwd)
    return true
  } catch (error) {
    if ((error as { code?: unknown }).code === 1) return false
    throw error
  }
}

/** The task's commit as it would land: the branch tip, where it left the base, how many commits, the latest message. */
export type TaskCommit = { tip: string; fork: string; baseTip: string; count: number; subject: string; body: string; totals: MergeTotals }

/** `git diff --numstat` output summed: files, lines added and removed (a binary file counts as a file only). */
export function numstatTotals(output: string): MergeTotals {
  const totals: MergeTotals = { files: 0, added: 0, removed: 0 }
  for (const line of output.split('\n')) {
    const match = /^(\d+|-)\t(\d+|-)\t./.exec(line)
    if (!match) continue
    totals.files += 1
    totals.added += match[1] === '-' ? 0 : Number(match[1])
    totals.removed += match[2] === '-' ? 0 : Number(match[2])
  }
  return totals
}

/**
 * Reads the task branch against its base from git, as it is now: its tip, the fork point (merge base with the base),
 * the number of its own commits, the latest commit's message, and the totals of `git diff --numstat <base>...<branch>`.
 * Throws when git does not know the branch or the base.
 */
export async function readTaskCommit(git: GitCall, repoRoot: string, branch: string, base: string): Promise<TaskCommit> {
  const ref = async (name: string, what: string) => {
    const hash = (await git(['rev-parse', '--verify', '--quiet', `refs/heads/${name}^{commit}`], repoRoot).catch(() => '')).trim()
    if (!hash) throw new Error(`git has no ${what} ${name}.`)
    return hash
  }
  const tip = await ref(branch, 'branch')
  const baseTip = await ref(base, 'base branch')
  const fork = (await git(['merge-base', baseTip, tip], repoRoot)).trim()
  const count = Number((await git(['rev-list', '--count', `${fork}..${tip}`], repoRoot)).trim()) || 0
  const message = (await git(['log', '-1', '--format=%B', tip], repoRoot)).replace(/\r\n/g, '\n').trim()
  const [subject = '', ...rest] = message.split('\n')
  const totals = numstatTotals(await git(['diff', '--numstat', '--no-color', '--no-ext-diff', `${baseTip}...${tip}`, '--'], repoRoot))
  return { tip, fork, baseTip, count, subject: subject.trim(), body: rest.join('\n').trim(), totals }
}

export const step = (kind: MergeStep['kind'], name: string, command: string | null = null, worker = kind === 'check'): MergeStep => ({
  kind,
  name,
  command,
  state: 'pending',
  detail: '',
  output: '',
  ms: null,
  worker
})

const settle = (target: MergeStep, passed: boolean, detail: string): MergeStep => Object.assign(target, { state: passed ? 'passed' : 'failed', detail })

/** The branch a checkout is on; null for a detached HEAD or a branch git cannot read. */
export async function checkoutBranch(git: GitCall, root: string): Promise<string | null> {
  return (await git(['symbolic-ref', '--quiet', '--short', 'HEAD'], root).catch(() => '')).trim() || null
}

/** How many files a failed checkout step names; the rest are counted as "and N more". */
const CHECKOUT_FILES_SHOWN = 10

/** A failed team's-checkout check: the short detail and the structured checkout information. */
export type CheckoutProblem = { detail: string; checkout: MergeCheckout }

/**
 * What a team's-checkout check says when it fails: the files in the way with their kinds (up to ten, the rest
 * counted; an empty untracked file says so) and, when the checkout is on another branch, which. Null when the
 * checkout is on `base` and clean. `branch` is null for a detached HEAD. Only the files kept are read from disk.
 */
export async function checkoutProblem(root: string, base: string, branch: string | null, entries: UncommittedEntry[]): Promise<CheckoutProblem | null> {
  const files = await checkoutFiles(root, entries, CHECKOUT_FILES_SHOWN)
  const problems = [
    entries.length ? `${entries.length} uncommitted ${entries.length === 1 ? 'file' : 'files'}` : '',
    branch === base ? '' : `it is on ${branch ?? 'a detached HEAD'}, not ${base}`
  ].filter(Boolean)
  if (!problems.length) return null
  return { detail: `${problems.join('; ')}.`, checkout: { root, base, branch, files, more: entries.length - files.length } }
}

/**
 * The landing shape, checked without an agent: the branch holds commits of its own (more than one land as one), the
 * latest message reads `<type>: <summary>`, the task's worktree has no uncommitted change, and the team's checkout is
 * clean and on the base branch. `worktree` is the task's worktree (null when it has none); `checkout` reads the
 * checkout's uncommitted files (the board's own left out, each with its kind) and its branch.
 */
export async function shapeSteps(
  git: GitCall,
  input: { commit: TaskCommit; base: string; worktree: string | null; checkout: { root: string; uncommitted: () => Promise<UncommittedEntry[]> } }
): Promise<MergeStep[]> {
  const { commit, base } = input
  const own = step('shape', 'One commit of its own', null, true)
  if (commit.count === 0) settle(own, false, `The branch has no commit that ${base} does not have.`)
  else settle(own, true, commit.count === 1 ? `1 commit: ${commit.tip.slice(0, 7)}.` : `${commit.count} commits: they land as one, with the latest commit's message.`)
  const message = step('shape', 'Message is <type>: <summary>', null, true)
  settle(
    message,
    conventionalSubject(commit.subject),
    conventionalSubject(commit.subject) ? `"${commit.subject}"` : `"${commit.subject}" does not start with a type such as feat:, fix: or refactor:.`
  )
  const worktree = step('shape', "Task's worktree is clean", null, true)
  if (!input.worktree) settle(worktree, true, 'The task has no worktree left.')
  else {
    try {
      const entries = porcelainEntries(await git(['status', '--porcelain', '-z', '--untracked-files=all'], input.worktree))
      const files = await checkoutFiles(input.worktree, entries, CHECKOUT_FILES_IN_LINE)
      settle(worktree, !entries.length, entries.length ? `Uncommitted in ${input.worktree}: ${checkoutFilesInLine(files, entries.length - files.length)}.` : 'Nothing uncommitted.')
    } catch (error) {
      settle(worktree, false, `git could not read the task's worktree: ${errorText(error)}`)
    }
  }
  const checkoutStep = step('shape', `Team's checkout is clean and on ${base}`)
  try {
    const current = await checkoutBranch(git, input.checkout.root)
    const entries = await input.checkout.uncommitted()
    const problem = await checkoutProblem(input.checkout.root, base, current, entries)
    settle(checkoutStep, !problem, problem?.detail ?? `On ${base}, nothing uncommitted.`)
    if (problem) checkoutStep.checkout = problem.checkout
  } catch (error) {
    settle(checkoutStep, false, errorText(error))
  }
  return [own, message, worktree, checkoutStep]
}

/** A command the checks run, from `cwd` (relative to the worktree root, '' for the root). */
/** `worker: false`: a step the task's worker cannot fix (Plugin types), so its failure offers no Send back. */
export type CheckCommand = { name: string; command: string; cwd: string; worker?: false }

/** The package.json scripts the checks run, in this order. */
const SCRIPTS = ['typecheck', 'lint', 'build', 'test']

/** The package manager a lockfile names, looked for in the package's folder and then each folder above it up to the root. */
export function packageManager(root: string, dir: string): string {
  const locks: Array<[string, string]> = [
    ['bun.lock', 'bun'],
    ['bun.lockb', 'bun'],
    ['pnpm-lock.yaml', 'pnpm'],
    ['yarn.lock', 'yarn'],
    ['package-lock.json', 'npm'],
    ['npm-shrinkwrap.json', 'npm']
  ]
  for (let at = dir; ; at = at.includes('/') ? at.slice(0, at.lastIndexOf('/')) : '') {
    const found = locks.find(([file]) => existsSync(join(root, at, file)))
    if (found) return found[1]
    if (!at) return 'npm'
  }
}

const quoted = (path: string) => (/[\s"]/.test(path) ? `"${path.replace(/"/g, '\\"')}"` : path)

/**
 * The project's checks, discovered from the worktree at `root`: each `typecheck`, `lint`, `build` and `test` script of
 * every package.json git tracks (the root first, node_modules left out), run with the package manager its lockfile
 * names; `orca plugin test .` when the root holds orca-plugin.json; then the team's own checks (Settings → Board).
 * A plugin's root first gets `orca plugin types .`: its .orca/types is gitignored, so a fresh worktree has none, and
 * the typechecks read it.
 */
export async function discoverChecks(git: GitCall, root: string, team: MergeCheckConfig[], orcaBin: string): Promise<CheckCommand[]> {
  const tracked = (await git(['ls-files', '-z', '--', 'package.json', ':(glob)**/package.json'], root))
    .split('\0')
    .filter((path) => path && !path.split('/').includes('node_modules'))
    .sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b))
  const plugin = existsSync(join(root, 'orca-plugin.json'))
  const checks: CheckCommand[] = plugin ? [{ name: 'Plugin types', command: `${quoted(orcaBin)} plugin types .`, cwd: '', worker: false }] : []
  for (const file of tracked) {
    let scripts: Record<string, unknown> = {}
    try {
      const parsed = JSON.parse(await readFile(join(root, file), 'utf8')) as { scripts?: unknown }
      if (parsed.scripts && typeof parsed.scripts === 'object') scripts = parsed.scripts as Record<string, unknown>
    } catch {
      continue
    }
    const dir = file.includes('/') ? file.slice(0, file.lastIndexOf('/')) : ''
    const manager = packageManager(root, dir)
    for (const script of SCRIPTS) {
      if (typeof scripts[script] !== 'string') continue
      checks.push({ name: dir ? `${dir}: ${script}` : script, command: `${manager} run ${script}`, cwd: dir })
    }
  }
  if (plugin) checks.push({ name: 'Plugin tests', command: `${quoted(orcaBin)} plugin test .`, cwd: '' })
  for (const check of team) checks.push({ name: check.name, command: check.command, cwd: '' })
  return checks
}

/** One test the node test runner's "failing tests" block names: where test() is called (file '' when it names none), and its name. */
export type FailingTest = { file: string; line: number; name: string }

/** The failing-tests block of a check's output: its tests, and the block cut down to what the Merge section shows. */
export type FailingTests = { tests: FailingTest[]; block: string }

/** The longest failing-tests block kept: it is saved with the step on every publish and in the card's history. */
const FAILING_LIMIT = OUTPUT_TAIL

/**
 * How much raw output runCheck keeps while it streams. A dot reporter colours every dot (about one escape code in
 * every five characters), so a window a few times the tail strips to less than the 6,000 plain characters the Merge
 * section shows; 200,000 leaves the whole tail, while the block itself is read from the stream, not this window.
 */
const TAIL_WINDOW = 200_000

/** How much of one line the spec reader keeps: enough for the room a capped failure's line can show. */
const SPEC_LINE_LIMIT = FAILING_LIMIT

/** How much of one TAP block the reader keeps while it streams: enough for the block the Merge section shows, not its megabytes. */
const TAP_BLOCK_LIMIT = FAILING_LIMIT * 2

/** How much of one TAP field the reader keeps: beyond the block cap, so a long error still says how many lines are left out. */
const TAP_FIELD_LIMIT = FAILING_LIMIT * 1.5

const FAILING_HEADER = /^\s*✖ failing tests:\s*$/
const TEST_AT = /^test at (?:file:\/\/\/?)?(.+?):(\d+)(?::\d+)?\s*$/
const TEST_NAME = /^✖ (.+?)(?: \([\d.]+m?s\))?\s*$/
/** A failing todo test: the spec reporter writes `⚠ <name> (<duration>) # <reason>` after its `test at` line. */
const TODO_NAME = /^⚠ (.+?)(?: \([\d.]+m?s\)(?: # .*)?)?\s*$/
/** A failing todo test whose line the cap cut: the name ends at its duration, and the reason past it may be cut off. */
const TODO_NAME_CUT = /^⚠ (.+?)(?= \([\d.]+m?s\)(?: #|$))/
const STACK_FRAME = /^\s+at /
const TAP_NOT_OK = /^(\s*)not ok(?:\s+\d+)?\s+-\s+(.*?)\s*$/
const TAP_BLOCK_START = /^\s*---\s*$/
const TAP_BLOCK_END = /^\s*\.\.\.\s*$/
const TAP_FIELD = /^(\s*)([A-Za-z][\w-]*):(?:\s+(.*))?$/
const TAP_BLOCK_SCALAR = /^[|>][+-]?$/
const TAP_DIRECTIVE = /\s+#\s*(?:SKIP|TODO)\b.*$/i

/** An ANSI escape sequence: colour, a cursor move or a terminal title, which a terminal acts on and a reader cannot use. */
const ANSI_SEQUENCE = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-Z\\-_])/g

/**
 * Removes the ANSI escape sequences from a check's output. A check runs with FORCE_COLOR in its environment, so node's
 * spec reporter colours its lines even into a pipe: the codes break the failing-tests parse and the tail a person reads.
 */
function stripAnsi(output: string): string {
  return output.replace(ANSI_SEQUENCE, '').replace(/\u001b/g, '')
}

/** One error line a failure's block can show: its text (cut to the cap) and its whole length, for the line count. */
type ErrorLine = { text: string; length: number }

/** One failure the output names, with the error lines the block shows below its label, and the lines it leaves out. */
type Failure = FailingTest & { lines: ErrorLine[]; more: number; dropped: boolean }

/** One failure as the streaming spec reader keeps it: its error lines up to the cap, and the blank lines held back. */
type SpecFailure = Failure & { inStack: boolean; blanks: number }

/** A kept string's own copy: a slice of a chunk would keep the whole 64 KB chunk alive for every test that names it. */
const copy = (text: string, encoding: BufferEncoding = 'utf8') => Buffer.from(text, encoding).toString(encoding)

/** Interns the copy, so a path used for the lookup can be released with its chunk. */
function copyFile(files: Map<string, string>, raw: string, encoding?: BufferEncoding): string {
  const path = files.get(raw)
  if (path !== undefined) return path
  const kept = copy(raw, encoding)
  files.set(kept, kept)
  return kept
}

/** Counts the lines past each test's cap and stops keeping lines once the whole block is full. */
class ErrorBudget {
  private kept = 0
  private room = true
  private size = 0
  private full = true

  constructor(private readonly labelLimit = Infinity, private readonly encoding: BufferEncoding = 'utf8') {}

  reset(): void {
    this.kept = 0
    this.room = true
    this.start()
  }

  start(): void {
    this.size = 0
    this.full = true
  }

  keep(current: Failure, text: string, length: number): void {
    if (!this.full || !this.room) {
      current.more += 1
      if (!this.room) current.dropped = true
      return
    }
    // Keep the line's start and its whole length so cappedPart can count a crossing line.
    current.lines.push({ text: copy(text, this.encoding), length })
    const part = text ? length + 3 : 1
    // A crossing line contributes only the start cappedPart will show, with room for its ellipsis and newline.
    const labelSize = Math.min(this.labelLimit, testLabel(current).length)
    const room = FAILING_LIMIT - 40 - labelSize - this.size
    this.kept += part <= room ? part : room - 2 > 80 ? room - 2 : 0
    this.size += part
    if (this.size > FAILING_LIMIT - 40) this.full = false
    if (this.kept > FAILING_LIMIT) this.room = false
  }
}

/**
 * Splits a check's output into lines as it streams, keeping only the start of each line up to `limit` characters and
 * its whole length, so a block or a line of megabytes does not grow memory. The reader sees each line as its newline
 * arrives, and the last one once the output ends.
 */
class LineSplitter {
  private readonly limit: number
  private pending = ''
  private length = 0
  private truncated = false

  constructor(limit: number) {
    this.limit = limit
  }

  push(chunk: string, line: (raw: string, length: number, truncated: boolean) => void): void {
    // Only the new chunk is scanned: an unbroken line of many chunks must not be re-read and re-sliced each time.
    let start = 0
    for (;;) {
      const end = chunk.indexOf('\n', start)
      if (end < 0) break
      this.append(chunk.slice(start, end))
      line(this.pending, this.length, this.truncated)
      this.pending = ''
      this.length = 0
      this.truncated = false
      start = end + 1
    }
    this.append(chunk.slice(start))
  }

  end(line: (raw: string, length: number, truncated: boolean) => void): void {
    if (this.length) line(this.pending, this.length, this.truncated)
    this.pending = ''
    this.length = 0
    this.truncated = false
  }

  /** Keeps the start of a line and its length: past the cap only the line count needs the rest. */
  private append(text: string): void {
    this.length += text.length
    const room = this.limit - this.pending.length
    if (room > 0) this.pending += text.length > room ? text.slice(0, room) : text
    if (this.length > this.limit) this.truncated = true
  }
}

/**
 * Reads the node test runner's "failing tests" block (its spec reporter, which prints it last) as the output streams,
 * so a block that starts far back is read whole while memory stays bounded. Each test keeps its `test at` line (the
 * path with forward slashes, no column), its name and its error lines up to the first stack frame, and only the error
 * lines the capped block can show: a line longer than the cap keeps its start and its length, the lines after the cap
 * are counted, and no test's lines are kept once the block's own room is used up. Blank lines are held back until a
 * non-blank line follows, since the blank before a stack frame is not an error line. The block ends at the first line
 * with no indent that is no `test at` or `✖ <name>` line (Orca's "Plugin tests failed" line); the next `failing tests`
 * header starts it again.
 */
class SpecReader {
  private readonly entries: Failure[] = []
  private readonly lines = new LineSplitter(SPEC_LINE_LIMIT)
  /** One copy per distinct file path: a slice of a chunk would keep its 64 KB alive for every test that names it. */
  private readonly files = new Map<string, string>()
  private readonly errors = new ErrorBudget()
  private current: SpecFailure | null = null
  private started = false
  private ended = false

  push(chunk: string): void {
    this.lines.push(chunk, (raw, length, truncated) => this.line(raw, length, truncated))
  }

  /** The failures read so far, once the output ended. */
  end(): Failure[] {
    this.lines.end((raw, length, truncated) => this.line(raw, length, truncated))
    return this.entries
  }

  private line(raw: string, length: number, truncated: boolean): void {
    // Colour is stripped per line: an escape sequence never spans one, so a coloured reporter parses the same.
    const line = stripAnsi(raw.replace(/\r$/, ''))
    if (FAILING_HEADER.test(line)) {
      this.entries.length = 0
      this.current = null
      this.started = true
      this.ended = false
      this.errors.reset()
      return
    }
    if (!this.started || this.ended) return
    const at = TEST_AT.exec(line)
    if (at) {
      this.current = { file: copyFile(this.files, at[1].replace(/\\/g, '/')), line: Number(at[2]), name: '', lines: [], more: 0, dropped: false, inStack: false, blanks: 0 }
      this.errors.start()
      this.entries.push(this.current)
      return
    }
    // A todo test's line can pass the cap, its long reason cut off: the name ends at its duration, which is kept.
    const named = TEST_NAME.exec(line) ?? (truncated ? TODO_NAME_CUT.exec(line) : TODO_NAME.exec(line))
    if (named) {
      if (this.current && !this.current.name) this.current.name = copy(named[1])
      else {
        // A failure the runner names without a `test at` line before it: it counts all the same.
        this.current = { file: '', line: 0, name: copy(named[1]), lines: [], more: 0, dropped: false, inStack: false, blanks: 0 }
        this.errors.start()
        this.entries.push(this.current)
      }
      return
    }
    // A blank line inside an error keeps its place (the assertion diff has one under "+ actual - expected"), but the
    // blank before a stack frame ends the error: hold blanks back until a non-blank line follows.
    if (!line.trim()) {
      if (this.current?.name && !this.current.inStack && (this.current.lines.length || this.current.more)) this.current.blanks += 1
      return
    }
    if (!/^\s/.test(line)) {
      this.ended = true
      return
    }
    const current = this.current
    if (!current || current.inStack) return
    if (STACK_FRAME.test(line)) {
      current.inStack = true
      // The blanks held back sit between error lines, not after the last one: the stack frame drops them instead.
      current.blanks = 0
      return
    }
    const text = line.replace(/^ {2}/, '')
    // Colour is stripped before the length is taken; a line cut at the cap already passes any room the block has.
    const indent = line.length - text.length
    const visible = (truncated ? Math.max(length, line.length) : line.length) - indent
    const blanks = current.blanks
    current.blanks = 0
    for (let held = 0; held < blanks; held += 1) this.errors.keep(current, '', 0)
    this.errors.keep(current, text, visible)
  }
}

/** The node test runner's "failing tests" block in `text`, read from output without escape codes. */
function specFailures(text: string): Failure[] {
  const reader = new SpecReader()
  reader.push(text)
  return reader.end()
}

/** An escape the line cap cut in half: nothing of it can be undone, so the kept start of it is dropped. */
const TAP_CUT_ESCAPE = /\\(?:u\{[0-9a-fA-F]*|u[0-9a-fA-F]{0,3}|x[0-9a-fA-F]?)?$/

/** An ANSI control sequence the line cap cut before its final byte: no terminal would act on it, so it is dropped. */
const TAP_CUT_CSI = /\u001b\[[0-?]*[ -/]*$/

/**
 * Whether the quote at the end of `text` closes the value. An escaped quote is written `\'`, so only an even count of
 * backslashes precedes a closing one: a cut that lands right after `\'` ends in the quote without closing the value.
 */
function tapCloses(text: string, quote: string): boolean {
  let at = text.length - 1
  if (at < 0 || text[at] !== quote) return false
  let before = 0
  for (at -= 1; at >= 0 && text[at] === '\\'; at -= 1) before += 1
  return before % 2 === 0
}

/**
 * The kept start of a quoted value the line cap cut. Only an escape the cut left half written is dropped: a backslash
 * opens one only when an even count of backslashes precedes it. An escaped backslash followed by literal text is whole,
 * so it stays (an odd count means the matched backslash is itself escaped).
 */
function tapCutBody(body: string): string {
  const cut = TAP_CUT_ESCAPE.exec(body)
  if (!cut) return body
  let before = 0
  for (let at = cut.index; at > 0 && body[at - 1] === '\\'; at -= 1) before += 1
  return before % 2 === 0 ? body.slice(0, cut.index) : body
}

/**
 * A string as node's TAP reporter writes an inspected one: single quotes, double quotes or backticks, its JS escapes
 * undone. util.inspect picks the quote kind itself, so all three go through the same escape rules. A value the line cap
 * cut ends in "…", since the block marks every cut it shows; the escape codes it decoded to are stripped, as the line
 * the value came from held only their `\x1B` text, and an ANSI sequence the cut left unfinished goes with them.
 */
function tapScalar(value: string): string {
  if (value.length < 2 || !/^['"`]/.test(value[0])) return value
  const quote = value[0]
  let body: string
  let cut = false
  if (tapCloses(value, quote)) {
    body = value.slice(1, -1)
  } else {
    // util.inspect cuts a one-line value past 10,000 characters as `'start…'... 140000 more characters`.
    const inspected = /^([\s\S]*)\.\.\. \d+ more characters$/.exec(value.slice(1))
    if (inspected && tapCloses(inspected[1], quote)) {
      body = inspected[1].slice(0, -1)
    } else {
      // A quoted value with no closing quote was cut by the line cap: the text kept is still its start.
      body = tapCutBody(value.slice(1))
      cut = true
    }
  }
  const decoded = body.replace(/\\(u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|.)/g, (_, code: string) => {
    if (code.startsWith('u{')) return String.fromCodePoint(parseInt(code.slice(2, -1), 16))
    if (code.startsWith('u') || code.startsWith('x')) return String.fromCharCode(parseInt(code.slice(1), 16))
    return code === 'n' ? '\n' : code === 'r' ? '\r' : code === 't' ? '\t' : code === 'b' ? '\b' : code === 'f' ? '\f' : code === 'v' ? '\v' : code === '0' ? '\0' : code
  })
  const text = stripAnsi(cut ? decoded.replace(TAP_CUT_CSI, '') : decoded)
  return cut ? `${text}…` : text
}

/** The fields the reader uses. node writes a whole expected/actual too, which is never read and never kept. */
const TAP_READ_FIELDS: Record<string, true> = { location: true, failureType: true, error: true }

/**
 * The `key: value` fields of one `not ok` YAML block that the reader uses, block scalars (`error: |-`) read as their
 * lines joined, no more of one than the failing-tests block can show. Other fields are skipped with their scalar's lines.
 */
function tapFields(lines: string[], from: number, to: number, keyIndent: number): Record<string, string> {
  const fields: Record<string, string> = {}
  for (let index = from; index < to; index += 1) {
    const field = TAP_FIELD.exec(lines[index])
    // A nested mapping under expected/actual can hold a `location:` or `error:` key of its own: only the block's
    // own keys describe the test.
    if (!field || field[1].length !== keyIndent) continue
    const value = (field[3] ?? '').trim()
    const scalar = TAP_BLOCK_SCALAR.test(value)
    const indent = field[1].length
    let next = index + 1
    if (scalar) {
      for (; next < to; next += 1) {
        const line = lines[next]
        if (line.trim() && line.match(/^\s*/)![0].length <= indent) break
      }
    }
    if (!TAP_READ_FIELDS[field[2]]) {
      index = next - 1
      continue
    }
    if (!scalar) {
      fields[field[2]] = tapScalar(value)
      continue
    }
    const content: string[] = []
    let size = 0
    for (let at = index + 1; at < next && size <= TAP_FIELD_LIMIT; at += 1) {
      content.push(lines[at])
      size += lines[at].length + 1
    }
    while (content.length && !content[content.length - 1].trim()) content.pop()
    // The block's own indent, found without spreading a field of 160,000 lines over Math.min.
    let inner = Infinity
    for (const line of content) {
      if (!line.trim()) continue
      const own = line.match(/^\s*/)![0].length
      if (own < inner) inner = own
    }
    if (inner === Infinity) inner = 0
    fields[field[2]] = content.map((line) => line.slice(inner)).join('\n')
    index = next - 1
  }
  return fields
}

/**
 * The file and line of a TAP test's `location`, whose inspected string is already unescaped. The Merge section names
 * it as the spec reporter does: relative to the check's folder, with forward slashes, and absolute only across a drive.
 */
function tapLocation(location: string, cwd?: string): Pick<FailingTest, 'file' | 'line'> | null {
  // The path can hold a colon of its own (a drive): the last one or two groups of digits are the line and column.
  const at = /^(.*):(\d+):\d+$/.exec(location) ?? /^(.*):(\d+)$/.exec(location)
  if (!at) return null
  let file = at[1]
  if (cwd) {
    const inside = relative(cwd, file)
    if (inside && !isAbsolute(inside)) file = inside
  }
  return { file: file.replace(/\\/g, '/'), line: Number(at[2]) }
}

/**
 * Reads the `not ok` blocks of node's TAP reporter, from output that may arrive in chunks, and keeps each failure as
 * its block closes. runCheck feeds it every chunk so a failure early in a long run is kept, while only the end of the
 * output is kept for the tail.
 */
class TapReader {
  private readonly cwd: string | undefined
  private readonly failures: Failure[] = []
  private readonly lines = new LineSplitter(TAP_BLOCK_LIMIT)
  private readonly files = new Map<string, string>()
  // TAP can decode an escaped lone surrogate. Copy its UTF-16 code units as written.
  private readonly errors = new ErrorBudget(FAILING_LIMIT / 2, 'utf16le')
  private header: { line: string; name: string; indent: number } | null = null
  private block: string[] = []
  private blockIndent = 0
  private blockSize = 0

  constructor(cwd?: string) {
    this.cwd = cwd
  }

  push(chunk: string): void {
    this.lines.push(chunk, (raw) => this.line(raw))
  }

  /** The failures read so far, once the output ended: an unclosed block is dropped, as the reporter always closes one. */
  end(): Failure[] {
    this.lines.end((raw) => this.line(raw))
    this.header = null
    this.block = []
    this.blockSize = 0
    return this.failures
  }

  private line(raw: string): void {
    // Colour is stripped per line: an escape sequence never spans one, so a coloured reporter parses the same.
    const line = stripAnsi(raw.replace(/\r$/, ''))
    if (!this.header) {
      const header = TAP_NOT_OK.exec(line)
      if (header) this.header = { line, name: header[2], indent: header[1].length }
      return
    }
    if (!this.block.length) {
      // The YAML block starts one indent deeper than the `not ok` line; a line without one is no node test failure.
      const indent = line.match(/^\s*/)![0].length
      if (TAP_BLOCK_START.test(line) && indent > this.header.indent) {
        this.block = [this.header.line, line]
        this.blockIndent = indent
        this.blockSize = this.header.line.length + line.length + 2
        return
      }
      this.header = null
      this.line(line)
      return
    }
    // A whole expected/actual can be megabytes: past the cap a line is still read to find the block's end, not kept.
    if (this.blockSize < TAP_BLOCK_LIMIT) {
      this.block.push(line)
      this.blockSize += line.length + 1
    }
    // An assertion diff writes a bare `...` deeper in its `error: |-`; only the block's own closing line, at the
    // indent of its `---`, ends it.
    if (TAP_BLOCK_END.test(line) && line.match(/^\s*/)![0].length === this.blockIndent) this.close()
  }

  private close(): void {
    const header = this.header
    const block = this.block
    this.header = null
    this.block = []
    this.blockSize = 0
    if (!header) return
    // A block cut at the cap has no closing line: read the lines kept, not the last one as if it were `...`.
    const last = block[block.length - 1]
    const closed = last !== undefined && TAP_BLOCK_END.test(last) && last.match(/^\s*/)![0].length === this.blockIndent
    const fields = tapFields(block, 2, closed ? block.length - 1 : block.length, this.blockIndent)
    // The spec block names a failing suite (a describe callback or a hook that throws) and the tests a hook cancelled;
    // only a parent or suite that reports a failed subtest is left out, since the spec block names the subtest alone.
    if (fields.failureType === 'subtestsFailed') return
    const name = header.name.replace(TAP_DIRECTIVE, '').trim().replace(/\\([\\#])/g, '$1')
    if (!name || !fields.location) return
    const at = tapLocation(fields.location, this.cwd)
    if (!at) return
    const failure: Failure = {
      file: copyFile(this.files, at.file, 'utf16le'),
      line: at.line,
      name: copy(name, 'utf16le'),
      lines: [],
      more: 0,
      dropped: false
    }
    this.errors.start()
    if (fields.error) {
      for (const text of fields.error.split('\n')) this.errors.keep(failure, text, text.length)
    }
    this.failures.push(failure)
  }
}

/** The failing tests of node's TAP reporter in `text`, each `not ok` line with the YAML block under it. */
function tapFailures(text: string, cwd?: string): Failure[] {
  const reader = new TapReader(cwd)
  reader.push(text)
  return reader.end()
}

/**
 * The failing tests a failed check's output names: node's spec reporter block (coloured or not), else node's TAP
 * reporter. The block is cut at a test boundary once it would pass FAILING_LIMIT, saying how many tests it leaves out;
 * a test whose own lines pass the limit (a long assertion message) keeps its first lines up to it. Null when the
 * output marks no node test failure (another runner, no test failed), and the step then shows the tail alone.
 */
export function failingTests(output: string, cwd?: string): FailingTests | null {
  const text = stripAnsi(output)
  return failingOf(specFailures(text), tapFailures(text, cwd))
}

/** The spec reporter's failures when any is named, else the TAP reader's: the one choice of format. */
function failingOf(spec: Failure[], tap: Failure[]): FailingTests | null {
  return failingFrom(spec) ?? failingFrom(tap)
}

/** The capped block of the named failures, or null when none has a name. */
function failingFrom(failures: Failure[]): FailingTests | null {
  const tests = failures.filter((entry) => entry.name)
  if (!tests.length) return null
  const parts: string[] = []
  let size = 0
  for (const [index, entry] of tests.entries()) {
    const part = cappedPart(testLabel(entry), entry.lines, entry.more)
    // No test's lines are kept once the block's room is used up: the block cuts at the first such test instead of
    // naming it with a part the reader dropped, since its part would have passed the block's cap.
    if (parts.length && (entry.dropped || size + part.length > FAILING_LIMIT)) {
      parts.push(`and ${tests.length - index} more`)
      break
    }
    parts.push(part)
    size += part.length + 2
  }
  return { tests: tests.map(({ file, line, name }) => ({ file, line, name })), block: parts.join('\n\n') }
}

/** A failing test as the Merge section names it: "src/a.test.ts:5 <name>", or the name alone when no file is known. */
const testLabel = (entry: FailingTest) => (entry.file ? `${entry.file}:${entry.line} ${entry.name}` : entry.name)

/** One test's part of the block: its label and error lines up to FAILING_LIMIT, then how many lines are left out. */
function cappedPart(label: string, lines: ErrorLine[], more = 0): string {
  const kept = [label.slice(0, FAILING_LIMIT / 2)]
  let size = kept[0].length
  // Room kept for the closing "… N more lines".
  const limit = FAILING_LIMIT - 40
  const total = lines.length + more
  let cut = false
  for (const [index, line] of lines.entries()) {
    const text = line.text ? `  ${line.text}` : ''
    // The line's whole length, not the start kept past the cap, says whether it fits.
    const length = line.text ? line.length + 2 : 0
    if (size + length + 1 > limit) {
      // One line longer than the room left (a long assertion message) keeps its start.
      const room = limit - size - 2
      if (room > 80) kept.push(`${text.slice(0, room)}…`)
      kept.push(`  … ${total - index} more line${total - index === 1 ? '' : 's'}`)
      cut = true
      break
    }
    kept.push(text)
    size += length + 1
  }
  // The reader dropped this test's lines once the block's room was used up: they are still counted here.
  if (!cut && more) kept.push(`  … ${more} more line${more === 1 ? '' : 's'}`)
  return kept.join('\n')
}

/** A step's detail for its failing tests: "1 failing test: src/a.test.ts:5 <name>", the first three, then how many more. */
export function failingDetail(failing: FailingTests): string {
  const { tests } = failing
  const named = tests.slice(0, 3).map(testLabel)
  const more = tests.length > 3 ? ` and ${tests.length - 3} more` : ''
  return `${tests.length} failing test${tests.length === 1 ? '' : 's'}: ${named.join('; ')}${more}`
}

/**
 * What a check command did: its exit code (null when it did not run or was stopped), the end of its output, and the
 * failing-tests block read from more of the output than the tail (null when it failed otherwise, or passed). `held`
 * says a process the check started still held its output open when the check settled; `stopped` says the stop ran by
 * the shell's process ID, so the shell was still running at the limit or the abort.
 */
export type CheckResult = { code: number | null; output: string; timedOut: boolean; held: boolean; stopped: boolean; failing: FailingTests | null }
export type CheckRunner = (command: string, cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number, signal?: AbortSignal) => Promise<CheckResult>

/** Allows final output and EOF to arrive after both the shell's exit and the time limit. */
const CHECK_OUTPUT_DRAIN_MS = 500

/**
 * Ends a check's tree: on Windows `taskkill` on the shell's process ID and every process listed under it, since the
 * shell's children outlive a plain kill; elsewhere the child's own `SIGKILL`.
 */
export function killCheckTree(child: ChildProcess): void {
  if (process.platform === 'win32' && child.pid) execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }, () => undefined)
  else child.kill('SIGKILL')
}

let treeKill = killCheckTree

/** Tests replace the tree kill to see whether a stop ran by the shell's process ID; null goes back to `killCheckTree`. */
export function setCheckTreeKill(kill: typeof killCheckTree | null): void {
  treeKill = kill ?? killCheckTree
}

/** Runs a check command through the system shell (cmd.exe on Windows), keeping the end of its output. */
export const runCheck: CheckRunner = (command, cwd, env, timeoutMs, signal) =>
  new Promise((resolve) => {
    // Only the end of the output is kept, for the tail: the failing tests are read as the output streams.
    let output = ''
    let timedOut = false
    let exited = false
    let exitCode: number | null = null
    let closed = false
    let settled = false
    let stopped = false
    let drainTimer: NodeJS.Timeout | undefined
    // TAP prints a failure where it happens, and the spec reporter prints its block last, however far back it starts:
    // both keep what they need as the output streams, not what a window of the end holds.
    const tap = new TapReader(cwd)
    const spec = new SpecReader()
    const add = (chunk: unknown) => {
      if (settled) return
      const text = String(chunk)
      output += text
      if (output.length > TAIL_WINDOW * 2) output = output.slice(-TAIL_WINDOW)
      tap.push(text)
      spec.push(text)
    }
    const child = spawn(command, { cwd, env, shell: true, windowsHide: true })
    // Decoded as a stream: a chunk can end inside a multi-byte character such as the runner's ✖.
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    // The check settles once, with the output read until then. Closing the board's ends of its output pipes here is
    // all a stop past the shell's exit does: the process that holds them is not in the shell's tree any more.
    const settle = (code: number | null, extra = '') => {
      if (settled) return
      settled = true
      clearTimeout(limitTimer)
      clearTimeout(drainTimer)
      signal?.removeEventListener('abort', abort)
      // Colour is stripped here, before the tail is kept: the Merge section shows plain text.
      const all = stripAnsi(output + extra)
      const failing = code === 0 ? null : failingOf(spec.end(), tap.end())
      child.stdout?.destroy()
      child.stderr?.destroy()
      resolve({ code, output: all.slice(-OUTPUT_TAIL), timedOut, held: !closed, stopped, failing })
    }
    const settleAfterExit = () => {
      if (!exited || settled) return
      if (signal?.aborted) settle(exitCode)
      // The exit event can arrive just before the last output or EOF, even for a check with no holder.
      else if (timedOut) drainTimer ??= setTimeout(() => settle(exitCode), CHECK_OUTPUT_DRAIN_MS)
    }
    const stop = () => {
      // A shell that has exited is left alone: Windows may have given its process ID to another process by now, and
      // `taskkill /T` would end that one with everything listed under it (src/run-watch.ts's killTree guards alike).
      if (stopped || child.exitCode !== null || child.signalCode !== null) return
      stopped = true
      treeKill(child)
    }
    const abort = () => {
      stop()
      settleAfterExit()
    }
    const limitTimer = setTimeout(() => {
      timedOut = true
      stop()
      settleAfterExit()
    }, mergeTiming.adjustCheckTimeout?.(timeoutMs) ?? timeoutMs)
    child.stdout?.on('data', add)
    child.stderr?.on('data', add)
    child.on('exit', (code) => {
      exited = true
      exitCode = code
      settleAfterExit()
    })
    child.on('error', (error) => {
      closed = true
      settle(null, `\n${error.message}`)
    })
    child.on('close', (code) => {
      closed = true
      settle(code)
    })
    if (signal?.aborted) abort()
    else signal?.addEventListener('abort', abort, { once: true })
  })

/** The folders of each package.json git tracks in a worktree (node_modules left out), the root first: where dependencies are linked. */
async function packageDirs(git: GitCall, path: string): Promise<string[]> {
  const packages = (await git(['ls-files', '-z', '--', 'package.json', ':(glob)**/package.json'], path))
    .split('\0')
    .filter((file) => file && !file.split('/').includes('node_modules'))
    .map((file) => (file.includes('/') ? file.slice(0, file.lastIndexOf('/')) : ''))
  return [...new Set(['', ...packages])]
}

/** A temporary worktree of the base for the checks, and the dependency folders linked into it from the checkout. */
export type CheckWorktree = { path: string; links: string[] }

/**
 * A detached worktree of `baseTip`, next to the team's checkout (so tools that look for dependencies in the folders
 * above find the same ones), named CHECK_PREFIX + the spec. Each package's node_modules the checkout has is linked
 * into it, so the checks run without an install.
 */
export async function openCheckWorktree(git: GitCall, input: { repoRoot: string; specName: string; baseTip: string }): Promise<CheckWorktree> {
  const parent = dirname(input.repoRoot)
  const path = await mkdtemp(join(parent, `${CHECK_PREFIX}${input.specName.slice(0, 40)}-`))
  // git refuses to add a worktree into a folder that exists unless it is empty, which mkdtemp's is.
  await git(['worktree', 'add', '--detach', path, input.baseTip], input.repoRoot)
  const links: string[] = []
  for (const dir of await packageDirs(git, path).catch(() => [''])) {
    const source = join(input.repoRoot, dir, 'node_modules')
    const target = join(path, dir, 'node_modules')
    if (!existsSync(source) || existsSync(target)) continue
    try {
      await symlink(source, target, 'junction')
      links.push(target)
    } catch {
      // A check that needs these dependencies says so itself.
    }
  }
  return { path, links }
}

/** Unlinks the dependency links first, so nothing below removes the checkout's own node_modules through them. */
async function unlinkAll(links: string[]): Promise<boolean> {
  let all = true
  for (const link of links) {
    try {
      if ((await lstat(link)).isSymbolicLink()) await unlink(link)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') all = false
    }
  }
  return all
}

/** Removes a temporary worktree of the checks. Never throws: what it could not remove, it says. */
export async function closeCheckWorktree(git: GitCall, repoRoot: string, worktree: CheckWorktree): Promise<string | null> {
  if (!(await unlinkAll(worktree.links))) return `The temporary worktree ${worktree.path} stays: a dependency link in it could not be removed.`
  try {
    await git(['worktree', 'remove', '--force', worktree.path], repoRoot)
  } catch {
    // git refuses a folder with a file another program holds open; the folder goes, and git forgets it.
    await rm(worktree.path, { recursive: true, force: true }).catch(() => undefined)
    await git(['worktree', 'prune'], repoRoot).catch(() => undefined)
  }
  return existsSync(worktree.path) ? `The temporary worktree ${worktree.path} could not be removed.` : null
}

/**
 * The node_modules links in a worktree of the checks, found where openCheckWorktree makes them: next to each
 * package.json git tracks there. When git cannot read the worktree, every node_modules link below it.
 */
async function linksIn(git: GitCall, path: string): Promise<string[]> {
  const isLink = async (full: string) => (await lstat(full).catch(() => null))?.isSymbolicLink() ?? false
  const found: string[] = []
  const dirs = await packageDirs(git, path).catch(() => null)
  if (dirs) {
    for (const dir of dirs) if (await isLink(join(path, dir, 'node_modules'))) found.push(join(path, dir, 'node_modules'))
    return found
  }
  const walk = async (dir: string) => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isSymbolicLink()) {
        if (entry.name === 'node_modules') found.push(full)
      } else if (entry.isDirectory() && entry.name !== '.git' && entry.name !== 'node_modules') await walk(full)
    }
  }
  await walk(path)
  return found
}

/**
 * Removes the temporary worktrees of checks that a stopped board left (named CHECK_PREFIX…, next to the checkout),
 * except `keep` (checks running now). Returns the paths removed.
 */
export async function sweepCheckWorktrees(git: GitCall, repoRoot: string, keep: ReadonlySet<string> = new Set()): Promise<string[]> {
  const listed = await git(['worktree', 'list', '--porcelain'], repoRoot)
  // git prints forward slashes on Windows too.
  const norm = (path: string) => path.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  const running = new Set([...keep].map(norm))
  const paths = listed
    .split('\n')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => line.slice('worktree '.length).trim())
    .filter((path) => basename(path).startsWith(CHECK_PREFIX) && !running.has(norm(path)))
  const removed: string[] = []
  for (const path of paths) {
    const left = await closeCheckWorktree(git, repoRoot, { path, links: await linksIn(git, path) })
    if (!left) removed.push(path)
  }
  await git(['worktree', 'prune'], repoRoot).catch(() => undefined)
  return removed
}

/** git as the board for a merge in a temporary worktree: it commits nothing, but git asks for a name all the same. */
const BOARD_IDENTITY = ['-c', 'user.name=Orchestra Board', '-c', 'user.email=orchestra-board@localhost']

/**
 * Merges `tip` into the temporary worktree with --no-ff --no-commit: the files conflicting with the base, empty when
 * it merged cleanly (the merged result is then in that worktree, uncommitted, for the checks).
 */
export async function trialMerge(git: GitCall, path: string, tip: string): Promise<{ conflicts: string[] }> {
  try {
    await git([...BOARD_IDENTITY, 'merge', '--no-ff', '--no-commit', tip], path)
    return { conflicts: [] }
  } catch (error) {
    if (typeof (error as { code?: unknown }).code !== 'number') throw error
    const conflicts = (await git(['diff', '--name-only', '-z', '--diff-filter=U'], path)).split('\0').filter(Boolean)
    if (conflicts.length) return { conflicts }
    throw error
  }
}

/**
 * The report and review a merge commit's body quotes, and, for a held rework (roundsUsedHold), the hold's own line.
 * `review.round` names the round the review stands for when it is not the merged card's round: a held card's body
 * quotes the review of the round it reworked, so a reader sees that review was not of the merged round.
 */
export type MergeReason = {
  title: string
  report: { subject: string | null; body: string } | null
  review: { verdict: string; reviewer: string; subject: string | null; round?: number } | null
  hold?: string | null
}

/** How many lines of the worker's report the merge commit keeps. */
const REPORT_LINES = 8

/**
 * The merge commit's message: `Merge branch '<branch>'`, then the task's title, the first lines of the latest worker
 * report (what changed and why) and the review's verdict, so git keeps the reason where the team folder is not. A
 * held card's body names the review with its round and says the hold (`Review of round 1: …` and the hold's line) in
 * place of the usual one, since the board did not review the merged round again.
 */
export function mergeMessage(branch: string, reason: MergeReason): string {
  const report = [reason.report?.subject ?? '', ...(reason.report?.body ?? '').replace(/\r\n/g, '\n').split('\n')]
    .map((line) => line.replace(/^#+\s*/, '').trimEnd())
    .filter((line) => line.trim())
    .slice(0, REPORT_LINES)
  const review = reason.review
    ? `Review${reason.review.round ? ` of round ${reason.review.round}` : ''}: ${reason.review.verdict} by ${reason.review.reviewer}${reason.review.subject ? `: ${reason.review.subject}` : ''}`
    : ''
  const hold = reason.hold?.trim() ?? ''
  return [`Merge branch '${branch}'`, '', `Task: ${reason.title}`, ...(report.length ? ['', ...report] : []), ...(review ? ['', review] : []), ...(hold ? ['', hold] : [])].join('\n') + '\n'
}

/**
 * The merge into the team's checkout, once every check passed: refuses unless the checkout is on `base` at
 * `baseTip` and the branch is still at `tip` (the checks ran on those). A branch with more than one commit of its own
 * first becomes one commit with the same tree and the latest message (`commit-tree`, then `update-ref` with the old
 * value checked; no file changes, so the task's worktree stays clean). Then `git merge --no-ff`. Never pushes.
 * Returns the merge commit and the commit that landed.
 */
export async function landBranch(
  git: GitCall,
  input: { repoRoot: string; scratchDir: string; branch: string; base: string; commit: TaskCommit; message: string }
): Promise<{ merge: string; landed: string }> {
  const { repoRoot, branch, base, commit } = input
  const current = await checkoutBranch(git, repoRoot)
  if (current !== base) throw new Error(`The team's checkout is on ${current ?? 'a detached HEAD'}, not ${base}, so nothing was merged.`)
  const head = (await git(['rev-parse', 'HEAD'], repoRoot)).trim()
  if (head !== commit.baseTip) throw new Error(`${base} moved while the checks ran (now ${head.slice(0, 7)}), so nothing was merged. Approve & merge checks the new ${base}.`)
  const tip = (await git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`], repoRoot).catch(() => '')).trim()
  if (tip !== commit.tip) throw new Error(`${branch} moved while the checks ran, so nothing was merged. Approve & merge checks it again.`)
  await mkdir(input.scratchDir, { recursive: true })
  const dir = await mkdtemp(join(input.scratchDir, 'merge-'))
  try {
    let landed = commit.tip
    if (commit.count > 1) {
      const latest = join(dir, 'commit.txt')
      await writeFile(latest, await git(['log', '-1', '--format=%B', commit.tip], repoRoot), 'utf8')
      // The one commit keeps the author of the latest one; the checkout's identity only commits it.
      const [name, email, date] = (await git(['log', '-1', '--format=%an%x00%ae%x00%aI', commit.tip], repoRoot)).trim().split('\0')
      const author = { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_AUTHOR_DATE: date }
      landed = (await git(['commit-tree', `${commit.tip}^{tree}`, '-p', commit.fork, '-F', latest], repoRoot, author)).trim()
      await git(['update-ref', '-m', 'Orchestra Board: one commit for the merge', `refs/heads/${branch}`, landed, commit.tip], repoRoot)
    }
    const file = join(dir, 'merge.txt')
    await writeFile(file, input.message, 'utf8')
    try {
      await git(['merge', '--no-ff', '--no-edit', '-F', file, `refs/heads/${branch}`], repoRoot)
    } catch (error) {
      // The checks merged it cleanly, so this is something else (a hook, a lock): the checkout goes back as it was.
      await git(['merge', '--abort'], repoRoot).catch(() => undefined)
      throw new Error(`git merge failed in the team's checkout, and was aborted: ${errorText(error)}`)
    }
    return { merge: (await git(['rev-parse', 'HEAD'], repoRoot)).trim(), landed }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/** Whether `git merge-base --is-ancestor`: the branch is in the base (for a test of the landing). */
export const isAncestor = (git: GitCall, repoRoot: string, commit: string, base: string) => gitAsks(git, ['merge-base', '--is-ancestor', commit, base], repoRoot)

/** The resolve brief's line that ties it to its card; the reader (board-read.ts) shows no card for a task with it (src/worker.ts starts it). */
export const RESOLVES_LINE = '**Resolves:**'

/** The git operations a worktree can be left in the middle of, by the file or folder git keeps for each. */
const OPERATIONS: Array<{ name: string; marker: string; abort: string[] }> = [
  { name: 'a rebase', marker: 'rebase-merge', abort: ['rebase', '--abort'] },
  { name: 'a rebase', marker: 'rebase-apply', abort: ['rebase', '--abort'] },
  { name: 'a merge', marker: 'MERGE_HEAD', abort: ['merge', '--abort'] },
  { name: 'a cherry-pick', marker: 'CHERRY_PICK_HEAD', abort: ['cherry-pick', '--abort'] },
  { name: 'a revert', marker: 'REVERT_HEAD', abort: ['revert', '--abort'] }
]

async function operationIn(git: GitCall, path: string): Promise<(typeof OPERATIONS)[number] | null> {
  for (const operation of OPERATIONS) {
    // --git-path finds the marker in a linked worktree's own git folder too.
    const marker = (await git(['rev-parse', '--git-path', operation.marker], path)).trim()
    if (existsSync(isAbsolute(marker) ? marker : join(path, marker))) return operation
  }
  return null
}

/** The operation a worktree is in the middle of ("a rebase", "a merge", "a cherry-pick", "a revert"), or null. */
export async function worktreeOperation(git: GitCall, path: string): Promise<string | null> {
  return (await operationIn(git, path))?.name ?? null
}

/**
 * Aborts a rebase, merge, cherry-pick or revert a resolver left in the middle in the task's worktree, so the worktree
 * is back at the branch's commit. Returns what it undid, null when there was nothing. Throws when the abort fails. The
 * caller makes sure no resolver works there any more.
 */
export async function restoreTaskWorktree(git: GitCall, path: string): Promise<string | null> {
  const operation = await operationIn(git, path)
  if (!operation) return null
  await git(operation.abort, path)
  if (await operationIn(git, path)) throw new Error(`git could not abort ${operation.name} in ${path}.`)
  return operation.name
}

/**
 * The mark a card gets while its conflict resolver waits for the person (no activity for 15 minutes after it ended a
 * turn without reporting): "Needs you", as a paused worker's. Null otherwise.
 */
export function resolverMark(view: MergeView): ItemAttention | null {
  const resolver = view.resolver
  if (view.phase !== 'resolving' || !resolver?.waiting) return null
  const at = resolver.activeAt ?? resolver.pausedAt ?? resolver.startedAt
  return { kind: 'escalation', agent: resolver.name, text: `${resolver.name} paused without reporting while resolving the conflicts, and has shown no activity since. Continue or Stop it in the Merge section.`, at }
}

/** The note Continue sends a resolver that ended a turn without reporting, on its dispatch. */
export const RESOLVE_CONTINUE_NOTE = {
  subject: 'Continue',
  body: 'You ended your turn without reporting. Finish the rebase in the task\'s worktree (wait for any check that runs in the background), keep the task one commit, and finish with worker_done (outcome failed, saying why, if you cannot).'
}

/** The person's note for the resolver: trimmed, null when empty; a string over RESOLVE_NOTE_LIMIT is refused with why. */
export function resolveNote(value: unknown): { note: string | null } | { refused: string } {
  const note = typeof value === 'string' ? value.trim() : ''
  if (note.length > RESOLVE_NOTE_LIMIT) {
    return { refused: `The note for the resolver is ${note.length.toLocaleString('en-US')} characters; keep it to ${RESOLVE_NOTE_LIMIT.toLocaleString('en-US')} or fewer.` }
  }
  return { note: note || null }
}

/**
 * The brief of the agent that resolves a conflict, in the task's worktree. It embeds the procedure, since other
 * people and other agent CLIs do not have the skill it comes from. Its heading is not `# Task:`, so the reader never
 * takes it for a round of the card.
 */
export function resolveBrief(input: {
  title: string
  specFile: string
  specPath: string
  branch: string
  base: string
  conflicts: string[]
  checks: CheckCommand[]
  reviewSpecs: string[]
  checkout: string
  /** The person's note from View conflicts, already trimmed (resolveNote); null or absent writes the brief without it. */
  note?: string | null
}): string {
  const note = input.note
    ? [
        '## Note from the person merging',
        'The person who merges this task wrote this for you after looking at the conflicts, as they wrote it:',
        '',
        ...input.note.split(/\r?\n/).map((line) => (line ? `> ${line}` : '>')),
        ''
      ]
    : []
  const checks = input.checks.length
    ? input.checks.map((check) => `   - ${check.name}: \`${check.command}\`${check.cwd ? ` (from ${check.cwd}/)` : ''}`)
    : ['   - The board found no checks in this repository.']
  return [
    `# Resolve merge conflicts: ${input.title}`,
    '',
    `${RESOLVES_LINE} ${input.specFile}`,
    `**Branch:** ${input.branch}`,
    `**Base:** ${input.base}`,
    '',
    '## Goal',
    `Approve & merge found that ${input.branch} conflicts with ${input.base}. Rebase the task onto ${input.base} in this worktree and resolve the conflicts, so the board can merge it.`,
    '',
    '## Context',
    `- Work only in the current folder, this task's worktree. Do not edit the team's checkout (${input.checkout}).`,
    `- The task spec, read-only: \`${input.specPath}\`.`,
    ...input.reviewSpecs.map((path) => `- A review of the task, read-only: \`${path}\`.`),
    `- Files that conflict: ${input.conflicts.map((file) => `\`${file}\``).join(', ')}.`,
    '',
    ...note,
    '## Procedure',
    `1. Rebase the task branch onto ${input.base} (\`git rebase ${input.base}\`). See the state: \`git status\`, the history of both sides and the conflicting files.`,
    `2. For each conflict, find the primary sources: the commit messages of both sides (\`git log ${input.base} -- <file>\`), the task specs and reviews of both sides. Understand why each change was made.`,
    `3. Resolve each hunk, preserving both intents where possible. Where they are incompatible, keep the one that matches the task and note the trade-off. Never invent new behaviour, and never abort.${input.note ? ' Where the note from the person merging says how to resolve a file, follow it.' : ''}`,
    '4. Run the same checks the board runs, and fix anything the rebase broke. If a check runs in the background, wait for it to finish before you go on:',
    ...checks,
    '5. Finish the rebase. The task stays one commit (amend if the rebase left more), with no commit about the conflict.',
    '',
    STOP_PROCESSES_RULE,
    '',
    '## Report',
    '- Finish the rebase and report with worker_done before you end a turn: a turn that ends without a report shows as paused on the board.',
    `- ${REPORT_FILE_RULE}`,
    '- Report with outcome succeeded, the new commit hash and what you resolved (each file, and any trade-off). Do not push and do not merge: the person merges from the board.',
    `- If you cannot resolve it, finish with outcome failed and say why. Do not leave the rebase half done: \`git rebase --abort\` only then.`,
    ''
  ].join('\n')
}

type Storage = { get(key: string): Promise<unknown>; set(key: string, value: never): Promise<void> }

const VIEWS_KEY = 'mergeViews'

/**
 * Each card's last Approve & merge (steps, conflict, resolver), by team folder and card key, in the plugin's storage
 * so a reload keeps it. A run the board stopped in the middle reads as failed: its temporary worktree is swept at start.
 */
export class MergeViews {
  private byFolder: Record<string, Record<string, MergeView>> = {}
  private stopped: Record<string, MergeView[]> = {}
  private readonly loaded: Promise<void>
  private saving: Promise<void> = Promise.resolve()

  constructor(
    private readonly storage: Storage,
    private readonly log: (message: string) => void
  ) {
    this.loaded = storage.get(VIEWS_KEY).then(
      (stored) => {
        if (!stored || typeof stored !== 'object') return
        const read = interrupted(stored as Record<string, Record<string, MergeView>>)
        this.byFolder = read.views
        this.stopped = read.stopped
      },
      (error: unknown) => log(`The cards' merge checks could not be read: ${errorText(error)}`)
    )
  }

  /** The views this start turned failed because the board stopped while their checks ran (interrupted), by folder. */
  async stoppedChecks(folder: string): Promise<MergeView[]> {
    await this.loaded
    return this.stopped[folder] ?? []
  }

  async get(folder: string, key: string): Promise<MergeView | null> {
    await this.loaded
    return this.byFolder[folder]?.[key] ?? null
  }

  async all(folder: string): Promise<MergeView[]> {
    await this.loaded
    return Object.values(this.byFolder[folder] ?? {})
  }

  /** The views as they are now, without waiting for the first read (none until it is done). */
  current(folder: string): MergeView[] {
    return Object.values(this.byFolder[folder] ?? {})
  }

  async set(folder: string, view: MergeView): Promise<void> {
    await this.loaded
    this.byFolder = { ...this.byFolder, [folder]: { ...(this.byFolder[folder] ?? {}), [view.key]: view } }
    await this.save()
  }

  async delete(folder: string, key: string): Promise<void> {
    await this.loaded
    if (!this.byFolder[folder]?.[key]) return
    const next = { ...this.byFolder[folder] }
    delete next[key]
    this.byFolder = { ...this.byFolder, [folder]: next }
    await this.save()
  }

  async rename(folder: string, from: string, to: string): Promise<void> {
    await this.loaded
    const views = this.byFolder[folder] ?? {}
    if (from === to || !views[from]) return
    const { [from]: view, ...rest } = views
    this.byFolder = { ...this.byFolder, [folder]: { ...rest, [to]: { ...view, key: to } } }
    await this.save()
  }

  private save(): Promise<void> {
    const snapshot = this.byFolder
    this.saving = this.saving.then(() => this.storage.set(VIEWS_KEY, snapshot as never)).catch((error: unknown) => this.log(`The cards' merge checks were not kept: ${errorText(error)}`))
    return this.saving
  }
}

/** Views saved while their checks ran: the board stopped, so those checks ended with it. */
export type InterruptedViews = { views: Record<string, Record<string, MergeView>>; stopped: Record<string, MergeView[]> }

export function interrupted(stored: Record<string, Record<string, MergeView>>): InterruptedViews {
  const views: Record<string, Record<string, MergeView>> = {}
  const stopped: Record<string, MergeView[]> = {}
  for (const [folder, saved] of Object.entries(stored)) {
    if (!saved || typeof saved !== 'object') continue
    views[folder] = {}
    for (const [key, view] of Object.entries(saved)) {
      if (!view || typeof view !== 'object' || !Array.isArray(view.steps)) continue
      const next =
        view.phase === 'checking'
          ? {
              ...view,
              phase: 'failed' as const,
              message: 'The board stopped while the checks ran, so nothing was merged. Approve & merge runs them again.',
              steps: view.steps.map((entry) => (entry.state === 'running' || entry.state === 'pending' ? { ...entry, state: 'skipped' as const } : entry))
            }
          : view
      views[folder][key] = next
      if (view.phase === 'checking') (stopped[folder] ??= []).push(next)
    }
  }
  return { views, stopped }
}
