import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { removeTempFolder, runWithCleanup } from './test-temp-folder'
import { saveCardHistory } from './card-detail'
import { assignCommits, branchCommits, landingMerge, parseNumstatLog, runGit, safeBranch } from './git-history'
import type { BoardItem, RoundCommit, TaskRound } from './protocol'

const RS = '\u001e'
const US = '\u001f'

test('git log --numstat output becomes commits with their files; a binary file has no line counts', () => {
  const text = `${RS}bbb${US}2026-11-09T10:00:00+00:00${US}Fix: the header\n\n3\t1\tui/a.tsx\n-\t-\tlogo.png\n${RS}aaa${US}2026-11-09T09:00:00+00:00${US}First\n\n10\t0\tsrc/{old => new}.ts\n`
  assert.deepEqual(parseNumstatLog(text), [
    { hash: 'bbb', committedAt: '2026-11-09T10:00:00+00:00', subject: 'Fix: the header', files: [{ path: 'ui/a.tsx', added: 3, removed: 1 }, { path: 'logo.png', added: null, removed: null }] },
    { hash: 'aaa', committedAt: '2026-11-09T09:00:00+00:00', subject: 'First', files: [{ path: 'src/{old => new}.ts', added: 10, removed: 0 }] }
  ])
  assert.deepEqual(parseNumstatLog(''), [])
})

test('only a plain branch name reaches git', () => {
  assert.equal(safeBranch('orchestra/agent-a-card-details'), 'orchestra/agent-a-card-details')
  for (const bad of [null, '', 'new', 'current', '--all', 'a..b', 'HEAD@{1}', 'x y', 'main^']) assert.equal(safeBranch(bad), null, String(bad))
})

const commit = (hash: string, at: string): RoundCommit => ({ hash, subject: hash, committedAt: at, files: [] })
const round = (n: number, createdAt: string | null): TaskRound => ({ round: n, taskId: `t${n}`, title: null, status: 'completed', createdAt, completedAt: null, report: null })

test('a commit belongs to the round whose task was running when it was made, and to no round before the first start', () => {
  const rounds = [round(1, '2026-11-09T08:00:00Z'), round(2, '2026-11-09T10:00:00Z'), round(3, '2026-11-09T12:00:00Z')]
  const commits = [commit('late', '2026-11-09T12:30:00Z'), commit('mid', '2026-11-09T11:59:59Z'), commit('first', '2026-11-09T08:10:00+00:00'), commit('early', '2026-11-09T07:00:00Z')]
  const assigned = assignCommits(rounds, commits)
  assert.deepEqual(assigned.map((entry) => entry.commits?.map((c) => c.hash)), [['first'], ['mid'], ['late']], 'a commit from before the first start is no round\'s work')
  assert.equal(assignCommits(rounds, null), rounds, 'without git the rounds stay as they are')
  assert.deepEqual(assignCommits([round(1, null)], [commit('x', '2026-11-09T12:00:00Z')])[0].commits?.map((c) => c.hash), ['x'])
})

function git(cwd: string, args: string[], at?: string): string {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_AUTHOR_DATE: at ?? '', GIT_COMMITTER_DATE: at ?? '' }
  if (!at) {
    delete env.GIT_AUTHOR_DATE
    delete env.GIT_COMMITTER_DATE
  }
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd, env, encoding: 'utf8' }).trim()
}

test('the commits of a task branch since it left its base, before and after it is merged', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'orchestra-git-'))
  return runWithCleanup(async () => {
    git(repo, ['init', '-q', '-b', 'main'])
    writeFileSync(join(repo, 'a.txt'), 'one\n')
    git(repo, ['add', '.'])
    git(repo, ['commit', '-q', '-m', 'Base'], '2026-11-09T07:00:00Z')
    git(repo, ['branch', 'orchestra/x'])
    git(repo, ['checkout', '-q', 'orchestra/x'])
    writeFileSync(join(repo, 'a.txt'), 'one\ntwo\nthree\n')
    git(repo, ['commit', '-q', '-am', 'Round one'], '2026-11-09T08:30:00Z')
    writeFileSync(join(repo, 'b.txt'), 'b\n')
    writeFileSync(join(repo, 'a.txt'), 'one\n')
    git(repo, ['add', '.'])
    git(repo, ['commit', '-q', '-m', 'Round two'], '2026-11-09T10:30:00Z')
    git(repo, ['checkout', '-q', 'main'])
    writeFileSync(join(repo, 'c.txt'), 'main only\n')
    git(repo, ['add', '.'])
    git(repo, ['commit', '-q', '-m', 'Main moves on'], '2026-11-09T09:00:00Z')

    const open = await branchCommits(repo, 'orchestra/x')
    assert.deepEqual(open?.map((entry) => entry.subject), ['Round two', 'Round one'])
    assert.deepEqual(open?.[0].files, [{ path: 'a.txt', added: 0, removed: 2 }, { path: 'b.txt', added: 1, removed: 0 }])
    assert.deepEqual(open?.[1].files, [{ path: 'a.txt', added: 2, removed: 0 }])

    git(repo, ['merge', '-q', '--no-ff', '-m', 'Merge orchestra/x', 'orchestra/x'], '2026-11-09T11:00:00Z')
    const merged = await branchCommits(repo, 'orchestra/x')
    assert.deepEqual(merged?.map((entry) => entry.subject), ['Round two', 'Round one'], 'a merged branch still shows its commits')

    assert.equal(await branchCommits(repo, 'orchestra/missing'), null)
    assert.equal(await branchCommits(repo, 'new'), null)
    assert.equal(await branchCommits(join(repo, 'nowhere'), 'orchestra/x'), null, 'a folder git cannot read gives no commits')
  }, () => removeTempFolder(repo))
})

test('after a rebase onto a moved base and a --no-ff merge, the Report and the saved history hold only the task\'s own commit', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'orchestra-git-'))
  return runWithCleanup(async () => {
    git(repo, ['init', '-q', '-b', 'main'])
    writeFileSync(join(repo, 'a.txt'), 'one\n')
    git(repo, ['add', '.'])
    git(repo, ['commit', '-q', '-m', 'Base'], '2026-11-09T07:00:00Z')
    // The branch is made here, so its reflog's first entry is this commit.
    git(repo, ['branch', 'orchestra/x'])
    writeFileSync(join(repo, 'other.txt'), 'another task\n')
    git(repo, ['add', '.'])
    git(repo, ['commit', '-q', '-m', 'Another task'], '2026-11-09T08:00:00Z')
    git(repo, ['checkout', '-q', 'orchestra/x'])
    writeFileSync(join(repo, 'task.txt'), 'the task\n')
    git(repo, ['add', '.'])
    git(repo, ['commit', '-q', '-m', 'The task'], '2026-11-09T09:00:00Z')
    git(repo, ['rebase', '-q', 'main'], '2026-11-09T09:30:00Z')
    git(repo, ['checkout', '-q', 'main'])
    writeFileSync(join(repo, 'later.txt'), 'main moves on\n')
    git(repo, ['add', '.'])
    git(repo, ['commit', '-q', '-m', 'Main moves on'], '2026-11-09T10:00:00Z')
    git(repo, ['merge', '-q', '--no-ff', '-m', 'Merge orchestra/x', 'orchestra/x'], '2026-11-09T11:00:00Z')

    const expected = [{ subject: 'The task', files: [{ path: 'task.txt', added: 1, removed: 0 }] }]
    const listed = await branchCommits(repo, 'orchestra/x')
    assert.deepEqual(listed?.map(({ subject, files }) => ({ subject, files })), expected, 'not "Another task", which the stale reflog entry would add')

    const team = join(repo, '.orca-team')
    mkdirSync(team)
    const card = { key: 'spec:agent-a-x', title: 'X', rounds: [{ round: 1, taskId: 't1', title: null, status: 'completed', createdAt: '2026-11-09T08:30:00Z', completedAt: null, report: null }] } as unknown as BoardItem
    const file = await saveCardHistory(team, card, { repoRoot: repo, branch: 'orchestra/x' })
    const saved = JSON.parse(readFileSync(file, 'utf8')) as { rounds: Array<{ commits: RoundCommit[] }> }
    assert.deepEqual(saved.rounds[0].commits.map(({ subject, files }) => ({ subject, files })), expected)

    const tip = git(repo, ['rev-parse', 'orchestra/x'])
    const landed = await landingMerge(runGit, repo, tip, 'main')
    assert.deepEqual(landed, { merge: git(repo, ['rev-parse', 'HEAD']), fork: git(repo, ['rev-parse', 'HEAD~1~1']) })
  }, () => removeTempFolder(repo))
})

test('a cherry-picked or squashed branch has no merge that landed it', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'orchestra-git-'))
  return runWithCleanup(async () => {
    git(repo, ['init', '-q', '-b', 'main'])
    writeFileSync(join(repo, 'a.txt'), 'one\n')
    git(repo, ['add', '.'])
    git(repo, ['commit', '-q', '-m', 'Base'])
    git(repo, ['checkout', '-q', '-b', 'orchestra/x'])
    writeFileSync(join(repo, 'a.txt'), 'one\ntwo\n')
    git(repo, ['commit', '-q', '-am', 'The task'])
    git(repo, ['checkout', '-q', 'main'])
    const tip = git(repo, ['rev-parse', 'orchestra/x'])
    git(repo, ['cherry-pick', 'orchestra/x'])
    assert.equal(await landingMerge(runGit, repo, tip, 'main'), null)
    git(repo, ['reset', '-q', '--hard', 'HEAD~1'])
    git(repo, ['merge', '-q', '--squash', 'orchestra/x'])
    git(repo, ['commit', '-q', '-m', 'Squashed'])
    assert.equal(await landingMerge(runGit, repo, tip, 'main'), null)
  }, () => removeTempFolder(repo))
})
