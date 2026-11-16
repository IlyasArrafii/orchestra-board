// The commits of a task's branch, for the Report tab of a card's details. Read-only git (rev-parse, merge-base,
// rev-list, reflog, log): nothing here writes to the repository. Node only.
import { execFile } from 'node:child_process'
import type { ChangedFile, RoundCommit, TaskRound } from './protocol'

const GIT_TIMEOUT_MS = 15_000
const MAX_COMMITS = 300
const RECORD = '\u001e'
const FIELD = '\u001f'

export type GitRunner = (args: string[], cwd: string) => Promise<string>

/**
 * git with no pager, no optional locks and paths printed as they are. A non-zero exit rejects with execFile's error,
 * which carries the exit `code`, and here also what git printed (`stdout`, `stderr`), for commands whose exit 1 is an
 * answer (merge-tree's conflict). Those two are not enumerable, so an error passed on whole never carries git's
 * output with it.
 */
export const runGit: GitRunner = (args, cwd) =>
  new Promise((resolve, reject) => {
    execFile(
      'git',
      ['-c', 'core.quotepath=off', '--no-pager', ...args],
      { cwd, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' }, timeout: GIT_TIMEOUT_MS, windowsHide: true, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8' },
      (error, stdout, stderr) =>
        error ? reject(Object.defineProperties(error, { stdout: { value: String(stdout), enumerable: false }, stderr: { value: String(stderr), enumerable: false } })) : resolve(String(stdout))
    )
  })

/** A branch name the board may pass to git: no option-like start, no range or revision syntax. */
export function safeBranch(branch: string | null | undefined): string | null {
  const name = (branch ?? '').trim()
  if (!name || name === 'new' || name === 'current') return null
  if (name.startsWith('-') || /\.\.|[\s~^:?*[\\]|@\{/.test(name)) return null
  return name
}

/** `git log --numstat --format=<RS>%H<US>%cI<US>%s` output → commits, newest first as git prints them. */
export function parseNumstatLog(text: string): RoundCommit[] {
  const commits: RoundCommit[] = []
  for (const record of text.split(RECORD)) {
    if (!record.trim()) continue
    const [header, ...rest] = record.split('\n')
    const [hash, committedAt, ...subject] = header.split(FIELD)
    if (!hash || !committedAt) continue
    const files: ChangedFile[] = []
    for (const line of rest) {
      const match = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(line.trimEnd())
      if (!match) continue
      files.push({ path: match[3], added: match[1] === '-' ? null : Number(match[1]), removed: match[2] === '-' ? null : Number(match[2]) })
    }
    commits.push({ hash: hash.trim(), subject: subject.join(FIELD).trim(), committedAt: committedAt.trim(), files })
  }
  return commits
}

/**
 * The merge that landed `tip` in `base`: the oldest merge commit there whose second parent is the tip (git merge
 * --no-ff of the branch), and the branch's fork, the merge base of the tip and that merge's first parent. Null when
 * no merge took the tip in as its second parent (not merged, fast-forwarded, cherry-picked or squashed). Reads only.
 */
export async function landingMerge(git: GitRunner, repoRoot: string, tip: string, base: string): Promise<{ merge: string; fork: string } | null> {
  const out = await git(['rev-list', '--merges', '--ancestry-path', '--parents', '--reverse', `${tip}..${base}`, '--'], repoRoot)
  for (const line of out.split('\n')) {
    const [merge, first, second] = line.trim().split(' ')
    if (!merge || !first || second !== tip) continue
    const fork = (await git(['merge-base', tip, first], repoRoot)).trim()
    return fork ? { merge, fork } : null
  }
  return null
}

/**
 * Where the branch left its base: the merge base with `base` (the team checkout's HEAD) while the branch is not
 * merged; once it is merged (the merge base is the branch itself), the fork of the merge that landed it
 * (landingMerge). Without such a merge, the commit the branch was created at, from its reflog, which is stale after
 * a rebase onto a moved base.
 */
async function forkPoint(git: GitRunner, repoRoot: string, branch: string, tip: string, base: string): Promise<string | null> {
  const mergeBase = await git(['merge-base', base, tip], repoRoot).then((out) => out.trim(), () => '')
  if (mergeBase && mergeBase !== tip) return mergeBase
  const landed = mergeBase ? await landingMerge(git, repoRoot, tip, base).catch(() => null) : null
  if (landed) return landed.fork !== tip ? landed.fork : null
  const reflog = await git(['reflog', 'show', '--format=%H', `refs/heads/${branch}`, '--'], repoRoot).then((out) => out.trim().split('\n').filter(Boolean), () => [] as string[])
  const created = reflog[reflog.length - 1]
  return created && created !== tip ? created : null
}

/**
 * The task's own range of `branch`: its tip and where it left the team checkout's HEAD (forkPoint), fork null when
 * the branch has no commits of its own. Null when the branch does not exist; throws when git fails.
 */
export async function branchRange(repoRoot: string, branchName: string | null, git: GitRunner = runGit): Promise<{ fork: string | null; tip: string } | null> {
  const branch = safeBranch(branchName)
  if (!branch) return null
  const tip = (await git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`], repoRoot).catch(() => '')).trim()
  if (!tip) return null
  return { fork: await forkPoint(git, repoRoot, branch, tip, 'HEAD'), tip }
}

/** The commits of `branch` since it left its base, newest first; null when the branch does not exist or git fails. */
export async function branchCommits(repoRoot: string, branchName: string | null, git: GitRunner = runGit): Promise<RoundCommit[] | null> {
  try {
    const range = await branchRange(repoRoot, branchName, git)
    if (!range) return null
    const { fork, tip } = range
    if (!fork) return []
    const out = await git(['log', '--numstat', `--max-count=${MAX_COMMITS}`, `--format=${RECORD}%H${FIELD}%cI${FIELD}%s`, `${fork}..${tip}`, '--'], repoRoot)
    return parseNumstatLog(out)
  } catch {
    return null
  }
}

/**
 * Gives each round the commits made while its task ran: a commit belongs to the latest round that started at or
 * before it. A commit from before the first start (another branch merged into this one before the work began) is
 * no round's work and is left out. `commits` null leaves the rounds as they are.
 */
export function assignCommits(rounds: TaskRound[], commits: RoundCommit[] | null): TaskRound[] {
  if (!commits) return rounds
  const starts = rounds.map((round) => (round.createdAt ? Date.parse(round.createdAt) : Number.NaN))
  const known = starts.some((start) => !Number.isNaN(start))
  const byRound = rounds.map(() => [] as RoundCommit[])
  for (const commit of commits) {
    const at = Date.parse(commit.committedAt)
    // Without any start time every commit goes to the first round.
    let index = known ? -1 : 0
    for (let n = 0; n < rounds.length; n += 1) {
      if (!Number.isNaN(starts[n]) && starts[n] <= at) index = n
    }
    if (index >= 0) byRound[index]?.push(commit)
  }
  return rounds.map((round, index) => ({ ...round, commits: byRound[index] }))
}
