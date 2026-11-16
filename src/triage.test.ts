// The lead's triage of what an approved task leaves over: the triage spec, the out-of-scope record, the follow-ups the
// inbox imports as cards only the person starts, the Follow-ups rule in every work and review spec, and the triage's
// place in its card (details and cleanup).
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { cardDetail, cardTaskIds, recordTriageWorktree } from './card-detail'
import { boardEvents } from './notify'
import { guideText, inboxBrief, parseInboxTask, startsManually } from './inbox'
import type { Agent, BoardItem, TeamConfig } from './protocol'
import { leftOvers, parseTriage } from './shared/model'
import { createReviewSpec, createTriageSpec, FOLLOW_UPS_RULE, readOutOfScope, triageSpecsOf, workRulesSection, type RecordedRun } from './task-actions'
import { DEFAULT_BOARD, normalizeBoard } from './team-store'

const agent = (id: string, name: string, patch: Partial<Agent> = {}): Agent => ({ id, name, role: 'Engineer', team: null, agent: 'claude', model: null, effort: null, active: true, color: '#000', note: '', ...patch })
const agentA = agent('agent-a', 'Agent A')
const agentB = agent('agent-b', 'Agent B', { role: 'Reviewer' })
const agentC = agent('agent-c', 'Agent C', { role: 'Lead' })
const agents = [agentA, agentB, agentC]
const config: TeamConfig = { version: 1, roles: [], teams: [], agents, board: { ...DEFAULT_BOARD, picker: 'me', lead: 'agent-c' }, renamed: {} }

function withTeam(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'orchestra-triage-'))
  mkdirSync(join(dir, 'tasks'))
  mkdirSync(join(dir, 'agents'))
  for (const entry of agents) writeFileSync(join(dir, 'agents', `${entry.id}.md`), `# ${entry.name}\n`)
  return run(dir).finally(() => rmSync(dir, { recursive: true, force: true }))
}

const target = { name: 'agent-a-ship-it', specFile: 'tasks/agent-a-ship-it.md', title: 'Ship it', priority: 'P1' as const, worker: 'agent-a', taskId: 'task_1', round: 1 }

test('the lead triages by default once the team has a lead; the setting can turn it off', () => {
  assert.equal(normalizeBoard({}).leadTriage, true)
  assert.equal(normalizeBoard({ leadTriage: false }).leadTriage, false)
  assert.equal(normalizeBoard({ leadTriage: 'yes' }).leadTriage, true)
})

test('the triage spec holds the items, the reports and reviews, the open cards, the out-of-scope record and the procedure, and asks for no code review', () =>
  withTeam(async (dir) => {
    writeFileSync(join(dir, 'tasks', 'agent-a-ship-it.md'), '# Agent A\n\n---\n\n# Task: Ship it\n\nShip it.\n')
    mkdirSync(join(dir, 'out-of-scope'))
    writeFileSync(join(dir, 'out-of-scope', 'retry-on-timeout.md'), '# Retry on timeout\n\nDecision: not now.\nReason: the gateway retries.\nRaised by: Upload files\n')
    const items = leftOvers({ report: '## Follow-ups\n- Retry the upload on a timeout\n- Cache the agent list', review: { subject: 'Approve', body: '- [standards] low · src/x.ts:3 · a long name' }, ranOut: false })
    const spec = await createTriageSpec(dir, config, target, 'agent-c', {
      items,
      report: { round: 1, who: 'Agent A', subject: 'feat: ship it', body: 'Shipped.' },
      reviews: [{ round: 1, who: 'Agent B', subject: 'Approve: clean', body: 'Fine.' }],
      openCards: [{ title: 'Cache everything', column: 'Backlog', label: 'Not started' }],
      outOfScope: await readOutOfScope(dir),
      code: { worktree: '/repo-ship-it', branch: 'orchestra/agent-a-ship-it', base: 'main' }
    })
    assert.equal(spec.key, 'spec:agent-c-triage-ship-it-r1')
    assert.equal(spec.title, 'Triage — Ship it (round 1)')
    const text = readFileSync(spec.specPath, 'utf8')
    assert.match(text, /^# Agent C\n\n---\n\n# Task: Triage — Ship it \(round 1\)\n/)
    assert.match(text, /^\*\*Triages:\*\* tasks\/agent-a-ship-it\.md \(round 1\)$/m)
    assert.match(text, /^1\. \(from Agent A's report, follow-up\) Retry the upload on a timeout$/m)
    assert.match(text, /^3\. \(from the review, advisory finding\) \[standards\] low · src\/x\.ts:3 · a long name$/m)
    assert.match(text, /agent-a-ship-it\.md` \(read-only/)
    assert.match(text, /- Agent A's latest report \(round 1\): \*\*feat: ship it\*\*/)
    assert.match(text, /- Round 1, Agent B: \*\*Approve: clean\*\*/)
    assert.match(text, /^- Backlog · Not started · Cache everything$/m)
    assert.match(text, /- `out-of-scope\/retry-on-timeout\.md`:\n\n {2}> # Retry on timeout\n/)
    assert.match(text, /1\. \*\*Category:\*\* bug .* or enhancement/)
    assert.match(text, /2\. \*\*Already done or already planned\?\*\* Search the code by concept, not by the item's wording, and the open cards above\. Say where/)
    assert.match(text, /3\. \*\*Rejected before\?\*\*/)
    for (const outcome of ['blocks', 'ready-for-agent', 'ready-for-human', 'needs-info', 'wontfix']) assert.match(text, new RegExp(`\\*\\*${outcome}:\\*\\*`), outcome)
    assert.match(text, /current behaviour, the desired behaviour, the acceptance criteria and what is out of scope/)
    assert.match(text, /never names line numbers/)
    assert.match(text, /Create or extend `.*out-of-scope[\\/]<concept>\.md`, one file per concept/)
    assert.match(text, /Read the diff only to place an item .*never to review the change again/)
    assert.match(text, /change no code.*commit nothing/)
    assert.match(text, /`git diff main\.\.\.orchestra\/agent-a-ship-it` is the change\. Read it only to place an item\./)
    assert.match(text, /- \[<outcome>\] <the item, in a few words> — <the reason, the question or the detail>/)
    assert.match(text, /`— task: <the exact title of the task you wrote>`/)
    assert.match(text, /`— rejected before: out-of-scope\/<concept>\.md`/)
    assert.ok(!/Review the change on two axes|## How to review/.test(text), 'no code review')
    // The lines a follow-up gets are indented: the reader reads no Follow-up of, Start, Reviews or Consults line from it.
    assert.ok(!/^\*\*(Follow-up of|Start|Reviews|Consults|Assignee|Reviewer|Depends on):\*\*/m.test(text))
    assert.match(text, /^ {9}\*\*From:\*\* agent-c\n {9}\*\*Start:\*\* manual\n {9}\*\*Follow-up of:\*\* Ship it$/m)
    // The board finds it for its round, and only for it.
    assert.deepEqual((await triageSpecsOf(dir, config, 'tasks/agent-a-ship-it.md', 1)).map((entry) => [entry.key, entry.lead, entry.round]), [['spec:agent-c-triage-ship-it-r1', 'agent-c', 1]])
    assert.deepEqual(await triageSpecsOf(dir, config, 'tasks/agent-a-ship-it.md', 2), [])
  }))

test('a wontfix record written by one triage is in the spec of the next, which reports the concept as rejected before', () =>
  withTeam(async (dir) => {
    const empty = await createTriageSpec(dir, config, target, 'agent-c', { items: [{ from: 'report', kind: 'follow-up', text: 'Retry on timeout' }], report: null, reviews: [], openCards: [], outOfScope: await readOutOfScope(dir), code: { worktree: null, branch: null, base: null } })
    assert.match(readFileSync(empty.specPath, 'utf8'), /- Empty: nothing was rejected before\./)
    // The first triage's lead records the decision, as its spec says.
    mkdirSync(join(dir, 'out-of-scope'))
    writeFileSync(join(dir, 'out-of-scope', 'retry-on-timeout.md'), '# Retry on timeout\n\nDecision: wontfix.\nReason: the gateway retries.\nRaised by: Ship it\n')
    const record = await readOutOfScope(dir)
    assert.deepEqual(record.map((entry) => entry.file), ['out-of-scope/retry-on-timeout.md'])
    const next = await createTriageSpec(dir, config, { ...target, name: 'agent-a-upload', specFile: 'tasks/agent-a-upload.md', title: 'Upload', round: 1 }, 'agent-c', {
      items: [{ from: 'review', kind: 'finding', text: 'Retry the upload when it times out' }],
      report: null,
      reviews: [],
      openCards: [],
      outOfScope: record,
      code: { worktree: null, branch: null, base: null }
    })
    assert.match(readFileSync(next.specPath, 'utf8'), /Reason: the gateway retries\./)
    // The second lead's report names the record, and the board reads it as rejected before.
    const { items } = parseTriage('- [wontfix] Retry the upload when it times out — rejected before: out-of-scope/retry-on-timeout.md')
    assert.equal(items[0].rejectedBefore, 'out-of-scope/retry-on-timeout.md')
  }))

test('every work spec and every review spec asks for a Follow-ups section in the report', () =>
  withTeam(async (dir) => {
    assert.ok(workRulesSection('Consult.').includes(FOLLOW_UPS_RULE))
    assert.match(FOLLOW_UPS_RULE, /^End the `--body` of your worker_done with a \*\*Follow-ups\*\* section, after your summary: out-of-scope work you noticed, risks and ideas, one per line/)
    assert.match(FOLLOW_UPS_RULE, /repeat it in your full report file/)
    writeFileSync(join(dir, 'tasks', 'agent-a-ship-it.md'), '# Agent A\n\n---\n\n# Task: Ship it\n\nShip it.\n')
    const review = await createReviewSpec(dir, config, { name: 'agent-a-ship-it', specFile: 'tasks/agent-a-ship-it.md', title: 'Ship it', priority: 'P1', persona: 'agent-a', taskId: 'task_1', round: 1, report: null }, 'agent-b')
    assert.ok(readFileSync(review.specPath, 'utf8').includes(FOLLOW_UPS_RULE))
  }))

test("the review of a round the lead's triage sent back names the blocking items to check, and the triage procedure says the once-per-card rule", () =>
  withTeam(async (dir) => {
    writeFileSync(join(dir, 'tasks', 'agent-a-ship-it.md'), '# Agent A\n\n---\n\n# Task: Ship it\n\nShip it.\n')
    const reviewTarget = { name: 'agent-a-ship-it', specFile: 'tasks/agent-a-ship-it.md', title: 'Ship it', priority: 'P1' as const, persona: 'agent-a', taskId: 'task_2', round: 2, report: null }
    const fix = await createReviewSpec(dir, config, { ...reviewTarget, triageFix: { lead: 'Agent C', round: 1, items: ['Retry on timeout — bug: the upload hangs', 'Close the file'] } }, 'agent-b')
    const text = readFileSync(fix.specPath, 'utf8')
    assert.match(text, /\n## What this round had to fix\nAgent C's triage of round 1 found these items block the merge, and sent the task back to have them fixed: this round had to fix them\. Check each one against the change, besides the usual review, and say for each whether it is fixed\.\n\n1\. Retry on timeout — bug: the upload hangs\n2\. Close the file\n\n## How to review\n/)
    assert.match(text, /- \[ \] Each item under "What this round had to fix" is checked against the change and said fixed or not\./)
    // Any other round's review has no such section.
    const plain = readFileSync((await createReviewSpec(dir, config, { ...reviewTarget, round: 3, triageFix: null }, 'agent-b')).specPath, 'utf8')
    assert.ok(!plain.includes('What this round had to fix'))
    const triage = readFileSync((await createTriageSpec(dir, config, target, 'agent-c', { items: [], report: null, reviews: [], openCards: [], outOfScope: await readOutOfScope(dir), code: { worktree: '/repo-ship-it', branch: 'orchestra/agent-a-ship-it', base: 'main' } })).specPath, 'utf8')
    assert.match(triage, /\*\*blocks:\*\* it must be fixed before this task merges\. Give the reason\. The board sends it back to the worker by itself once per task, using no review round, and the fix is reviewed; a later blocking item waits for the person, who may send it back\./)
    assert.ok(!/within the review rounds/.test(triage))
  }))

test('an inbox follow-up waits for Start: its Start line is kept, or added above its Follow-up of line; CREATING-TASKS.md documents both lines', () => {
  const written = parseInboxTask('# Task: Retry the upload\n\n**From:** agent-c\n**Start:** manual\n**Follow-up of:** Ship it\n\nRetry it.\n')
  const forgot = parseInboxTask('# Task: Cache the list\n\n**From:** agent-c\n**Follow-up of:** Ship it\n\nCache it.\n')
  const plain = parseInboxTask('# Task: Plain\n\nDo it.\n')
  if ('error' in written || 'error' in forgot || 'error' in plain) throw new Error('not parsed')
  assert.equal(startsManually(written.brief), true)
  assert.equal(startsManually(forgot.brief), true)
  assert.equal(startsManually(plain.brief), false)
  assert.equal(inboxBrief(forgot, agents), '**From:** Agent C (agent-c), through inbox/\n\n**Start:** manual\n**Follow-up of:** Ship it\n\nCache it.')
  assert.equal(inboxBrief(written, agents).match(/\*\*Start:\*\*/g)?.length, 1)
  const guide = guideText('/team', { board: { ...config.board }, agents, template: null })
  assert.match(guide, /^ {4}\*\*Start:\*\* manual$/m)
  assert.match(guide, /^ {4}\*\*Follow-up of:\*\* <exact title of the task this one follows up>$/m)
  assert.match(guide, /- \*\*Start:\*\* manual: the card waits in Backlog until a person presses Start \(on its card, or by ticking it in the board's Start next… or with `orchestra-board start --next`; [^)]*\)\. The import, the picker and a \*\*Depends on:\*\* line never start it/)
  assert.match(guide, /- \*\*Follow-up of:\*\* the task this one follows up, by its exact title/)
})

function item(patch: Partial<BoardItem> & { key: string }): BoardItem {
  return {
    column: 'Done',
    state: 'triage-done',
    label: '',
    priority: 'P2',
    persona: 'agent-a',
    name: patch.key,
    title: patch.key,
    specFile: null,
    specModified: null,
    taskId: null,
    olderTaskIds: [],
    runId: null,
    runObjective: null,
    status: null,
    deps: [],
    createdAt: null,
    completedAt: null,
    time: '',
    report: null,
    review: null,
    reviews: null,
    reviewRound: null,
    proposedAssignee: null,
    proposedReviewer: null,
    dependsOn: [],
    waitingFor: [],
    branch: null,
    reviewer: null,
    ...patch
  }
}

test("a triage belongs to its card: in the details with the cards it wrote, and among the card's tasks the cleanup closes", async () => {
  const card = item({ key: 'spec:agent-a-ship-it', column: 'Under Review', state: 'reviewed', title: 'Ship it', specFile: 'tasks/agent-a-ship-it.md', taskId: 'task_1' })
  const review = item({ key: 'spec:agent-b-review-ship-it', persona: 'agent-b', specFile: 'tasks/agent-b-review-ship-it.md', reviews: 'tasks/agent-a-ship-it.md', reviewRound: 1, taskId: 'task_2' })
  const triage = item({ key: 'spec:agent-c-triage-ship-it-r1', persona: 'agent-c', specFile: 'tasks/agent-c-triage-ship-it-r1.md', triages: 'tasks/agent-a-ship-it.md', triageRound: 1, taskId: 'task_3' })
  const followUp = item({ key: 'spec:agent-a-retry', column: 'Backlog', state: 'not-started', title: 'Retry it', specFile: 'tasks/agent-a-retry.md', followUpOf: 'Ship it', startManual: true, brief: 'secret brief' })
  const all = [card, review, triage, followUp]
  const runs: RecordedRun[] = [{ runId: 'r', taskId: 'task_4', dispatchId: 'c', key: triage.key, agent: 'agent-c', kind: 'triage', startedAt: '' }]
  assert.deepEqual(cardTaskIds(card, all, runs), ['task_1', 'task_2', 'task_3', 'task_4'])
  const detail = await cardDetail(card, all, { repoRoot: null, runs: [], agents })
  assert.deepEqual(detail.triageTasks?.map((entry) => entry.key), [triage.key])
  assert.deepEqual(detail.followUps?.map((entry) => entry.key), [followUp.key])
  assert.equal(detail.followUps?.[0].brief, undefined, 'a follow-up comes as the board shows it')
})

test('an approving review says the lead triages next when it does, and "ready to merge" only when no triage follows', () => {
  const card = item({ key: 'spec:agent-a-ship-it', column: 'Under Review', state: 'reviewed', title: 'Ship it', specFile: 'tasks/agent-a-ship-it.md', taskId: 'task_1' })
  const review = item({ key: 'spec:agent-b-review-ship-it', persona: 'agent-b', specFile: 'tasks/agent-b-review-ship-it.md', reviews: 'tasks/agent-a-ship-it.md', reviewRound: 1, taskId: 'task_2', status: 'completed', report: { outcome: 'succeeded', subject: 'Approve: clean', body: 'Fine.', filesModified: [] } })
  const said = (triageFollows: boolean) =>
    boardEvents([review], { name: (persona) => persona, reviewStarts: () => false, cardOf: () => card, waitsForReviewer: () => false, triageFollows: () => triageFollows }).find((event) => event.key === 'review:task_2')?.body
  assert.equal(said(true), 'Ship it: agent-b approves; the lead triages what it leaves over')
  assert.equal(said(false), 'Ship it: agent-b approves; ready to merge')
})

test("the details read a round's Follow-ups from its saved full report, and what a triage changed in the worktree, from the card's history", () =>
  withTeam(async (dir) => {
    const card = item({
      key: 'spec:agent-a-ship-it',
      column: 'Under Review',
      title: 'Ship it',
      specFile: 'tasks/agent-a-ship-it.md',
      taskId: 'task_1',
      report: { outcome: 'succeeded', subject: 'feat: x', body: 'Three sentences, no list.', filesModified: [] },
      rounds: [{ round: 1, taskId: 'task_1', title: null, status: 'completed', createdAt: null, completedAt: null, report: { outcome: 'succeeded', subject: 'feat: x', body: 'Three sentences, no list.', filesModified: [] } }]
    })
    const triage = item({ key: 'spec:agent-c-triage-ship-it-r1', persona: 'agent-c', specFile: 'tasks/agent-c-triage-ship-it-r1.md', triages: 'tasks/agent-a-ship-it.md', triageRound: 1, taskId: 'task_3', rounds: [{ round: 1, taskId: 'task_3', title: null, status: 'completed', createdAt: null, completedAt: null, report: null }] })
    mkdirSync(join(dir, 'state', 'history'), { recursive: true })
    const report = { path: '/tmp/report.md', savedAt: '2026-11-12T00:00:00Z', missing: false, cut: false, text: '# Report\n\n## Follow-ups\n- Retry the upload\n' }
    writeFileSync(join(dir, 'state', 'history', 'agent-a-ship-it.json'), JSON.stringify({ version: 1, savedAt: '2026-11-12T00:00:00Z', rounds: [{ round: 1, taskId: 'task_1', commits: [], report }] }))
    await recordTriageWorktree(dir, card.key, { key: triage.key, round: 1, taskId: 'task_3' }, 'HEAD moved from aaaaaaa to bbbbbbb')
    const detail = await cardDetail(card, [card, triage], { repoRoot: null, teamFolder: dir, runs: [], agents })
    assert.deepEqual(detail.rounds?.[0].followUps, ['Retry the upload'])
    assert.equal(detail.triageTasks?.[0].rounds?.at(-1)?.worktreeChanged, 'HEAD moved from aaaaaaa to bbbbbbb')
    // An unchanged worktree is kept as compared, and shows nothing.
    await recordTriageWorktree(dir, card.key, { key: triage.key, round: 1, taskId: 'task_3' }, null)
    const again = await cardDetail(card, [card, triage], { repoRoot: null, teamFolder: dir, runs: [], agents })
    assert.equal(again.triageTasks?.[0].rounds?.at(-1)?.worktreeChanged, undefined)
  }))
