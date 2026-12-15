// The lead's triage of what an approved task leaves over: the triage spec, the out-of-scope record, the follow-ups the
// inbox imports as cards only the person starts, the Follow-ups rule in every work and review spec, and the triage's
// place in its card (details and cleanup).
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { removeTempFolder, runWithCleanup } from './test-temp-folder'
import { cardDetail, cardTaskIds, readCardHistory, recordTriageItems, recordTriageWorktree, triageRounds, updateCardHistory } from './card-detail'
import { boardEvents } from './notify'
import { guideText, inboxBrief, parseInboxTask, startsManually } from './inbox'
import type { Agent, BoardItem, TeamConfig } from './protocol'
import { collectLeftOvers, leftOvers, parseTriage, triagePlan } from './shared/model'
import { createReviewSpec, createTriageSpec, FOLLOW_UPS_RULE, LONG_CHECKS_RULE, fullReportLine, readOutOfScope, REVIEW_FOLLOW_UPS_RULE, triageItemSource, triageSpecsOf, workRulesSection, type RecordedRun } from './task-actions'
import { REPORT_FILE_RULE, STOP_PROCESSES_RULE } from './shared/brief-rules'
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
  return runWithCleanup(() => run(dir), () => removeTempFolder(dir))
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
    const round = leftOvers({ report: '## Follow-ups\n- Retry the upload on a timeout\n- Cache the agent list', review: { subject: 'Approve', body: '- [standards] low · src/x.ts:3 · a long name' }, ranOut: false })
    const items = collectLeftOvers([{ round: 1, worker: 'Agent A', reviewer: 'Agent B', items: round }])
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
    assert.equal(text.split(LONG_CHECKS_RULE).length - 1, 1, 'the triage spec carries the shared rule once')
    assert.equal(text.split(REPORT_FILE_RULE).length - 1, 1, 'the triage spec carries the report-file rule once')
    assert.equal(text.split(STOP_PROCESSES_RULE).length - 1, 1, 'the triage spec carries the rule on stopping processes once')
    assert.match(text, /^# Agent C\n\n---\n\n# Task: Triage — Ship it \(round 1\)\n/)
    assert.match(text, /^\*\*Triages:\*\* tasks\/agent-a-ship-it\.md \(round 1\)$/m)
    assert.match(text, /^1\. \(Agent A, round 1, follow-up\) Retry the upload on a timeout$/m)
    assert.match(text, /^3\. \(Agent B, round 1, advisory finding\) \[standards\] low · src\/x\.ts:3 · a long name$/m)
    assert.match(text, /agent-a-ship-it\.md` \(read-only/)
    assert.match(text, /- Agent A's latest report \(round 1\): \*\*feat: ship it\*\*/)
    assert.match(text, /- Round 1, Agent B: \*\*Approve: clean\*\*/)
    assert.match(text, /^- Backlog · Not started · Cache everything$/m)
    assert.match(text, /- `out-of-scope\/retry-on-timeout\.md`:\n\n {2}> # Retry on timeout\n/)
    assert.match(text, /- \*\*Category:\*\* bug .* or enhancement/)
    assert.match(text, /- \*\*Already done or already planned\?\*\* Search the code by concept, not by the items' wording, and the open cards above\. Say where/)
    assert.match(text, /- \*\*Rejected before\?\*\*/)
    for (const outcome of ['blocks', 'ready-for-agent', 'ready-for-human', 'needs-info', 'wontfix']) assert.match(text, new RegExp(`\\*\\*${outcome}:\\*\\*`), outcome)
    assert.match(text, /current behaviour, the desired behaviour, the acceptance criteria and what is out of scope/)
    assert.match(text, /never names line numbers/)
    assert.match(text, /create or extend `.*out-of-scope[\\/]<concept>\.md`, one file per concept/)
    assert.match(text, /Read the diff only to place an item .*never to review the change again/)
    assert.match(text, /change no code.*commit nothing/)
    assert.match(text, /`git diff main\.\.\.orchestra\/agent-a-ship-it` is the change\. Read it only to place an item\./)
    assert.match(text, /- \[<outcome>\] <the thing, in a few words> \(items <n>, <n>\) — <the reason, the question or the detail>/)
    assert.match(text, /`— task: <the exact title of the task you wrote>`/)
    assert.match(text, /`— rejected before: out-of-scope\/<concept>\.md`/)
    // A question is asked only when no task can be written without the person, never to confirm a task, with its recommendation.
    assert.match(text, /\*\*ready-for-human:\*\* you cannot write the task without the person: a choice of behaviour or of a rule, a team setting, or an access only the person has\./)
    assert.match(text, /\*\*Ask only when you cannot write a task without the person\.\*\* A group you can write a task for is ready-for-agent[^\n]*Never ask the person to confirm a task\./)
    assert.match(text, /may end with `— recommends: <the answer you recommend>`/)
    assert.ok(!/Review the change on two axes|## How to review/.test(text), 'no code review')
    // The lines a follow-up gets are indented: the reader reads no Follow-up of, Start, Reviews or Consults line from it.
    assert.ok(!/^\*\*(Follow-up of|Start|Reviews|Consults|Assignee|Reviewer|Depends on):\*\*/m.test(text))
    assert.match(text, /^ {9}\*\*From:\*\* agent-c\n {9}\*\*Start:\*\* manual\n {9}\*\*Follow-up of:\*\* Ship it$/m)
    // The board finds it for its round, and only for it.
    assert.deepEqual((await triageSpecsOf(dir, config, 'tasks/agent-a-ship-it.md', 1)).map((entry) => [entry.key, entry.lead, entry.round]), [['spec:agent-c-triage-ship-it-r1', 'agent-c', 1]])
    assert.deepEqual(await triageSpecsOf(dir, config, 'tasks/agent-a-ship-it.md', 2), [])
  }))

test('a triage spec under both a current ID and a longer old one belongs to the current agent, as on the board', () =>
  withTeam(async (dir) => {
    // `agent-a-archive` leads to agent-b, yet `agent-a-archive-…` starts with the current `agent-a` too, which wins.
    const renamed: TeamConfig = { ...config, renamed: { 'agent-a-archive': 'agent-b' } }
    writeFileSync(join(dir, 'tasks', 'agent-a-ship-it.md'), '# Agent A\n\n---\n\n# Task: Ship it\n\nShip it.\n')
    writeFileSync(join(dir, 'tasks', 'agent-a-archive-triage-ship-it-r1.md'), '# Agent A\n\n---\n\n# Task: Triage — Ship it (round 1)\n\n**Triages:** tasks/agent-a-ship-it.md (round 1)\n')
    assert.deepEqual((await triageSpecsOf(dir, renamed, 'tasks/agent-a-ship-it.md', 1)).map((entry) => [entry.key, entry.lead, entry.round]), [
      ['spec:agent-a-archive-triage-ship-it-r1', 'agent-a', 1]
    ])
  }))

test('a triage for a card left under its agent\'s old ID is named from its slug, with no old ID', () =>
  withTeam(async (dir) => {
    const renamed: TeamConfig = { ...config, renamed: { 'writer-old': 'agent-a' } }
    const spec = await createTriageSpec(dir, renamed, { ...target, name: 'writer-old-ship-it', specFile: 'tasks/writer-old-ship-it.md', worker: 'agent-a' }, 'agent-c', {
      items: [],
      report: null,
      reviews: [],
      openCards: [],
      outOfScope: [],
      code: { worktree: null, branch: null, base: null }
    })
    assert.equal(spec.key, 'spec:agent-c-triage-ship-it-r1')
    assert.match(readFileSync(spec.specPath, 'utf8'), /^\*\*Triages:\*\* tasks\/writer-old-ship-it\.md \(round 1\)$/m)
  }))

test("the triage spec names the worker's full report file under its latest report, as the board knew it", () =>
  withTeam(async (dir) => {
    writeFileSync(join(dir, 'tasks', 'agent-a-ship-it.md'), '# Agent A\n\n---\n\n# Task: Ship it\n\nShip it.\n')
    const report = { round: 1, who: 'Agent A', subject: 'feat: ship it', body: 'The full report is in report.md.', taskId: 'task_1' }
    const context = { items: [], reviews: [], openCards: [], outOfScope: [], code: { worktree: null, branch: null, base: null } }
    const path = '/tmp/agent-run/report.md'
    const kept = { path, relative: false, copy: 'kept' as const }
    const keptLine = `- The worker's full report file: \`${path}\` (read-only; it is the Markdown the worker wrote, and it holds the evidence the report's excerpt leaves out).`
    const named = readFileSync((await createTriageSpec(dir, config, target, 'agent-c', { ...context, report, fullReport: kept })).specPath, 'utf8')
    assert.deepEqual(fullReportLine(kept), [keptLine], 'one helper says it, and the board kept a copy')
    assert.ok(named.includes(`- Agent A's latest report (round 1): **feat: ship it**\n\n  > The full report is in report.md.\n\n${keptLine}\n`), 'under the worker\'s latest report')
    // The file gone as the worker reported: the excerpt is of the report, and the agent is not sent to look for the file.
    const gone = { path, relative: false, copy: 'gone' as const }
    const goneLine = fullReportLine(gone)[0]
    const goneSpec = readFileSync((await createTriageSpec(dir, config, target, 'agent-c', { ...context, report, fullReport: gone })).specPath, 'utf8')
    assert.ok(goneSpec.includes(goneLine))
    assert.ok(goneLine.endsWith("so only the report's excerpt is here: do not go looking for the file."), 'the end says what is left')
    assert.ok(!goneSpec.includes('is left of it'), 'the excerpt is of the report, not of the file')
    // The board kept no copy: the file may be gone, and the agent knows before it looks.
    const uncopied = { path, relative: false, copy: 'none' as const }
    const uncopiedLine = `- The worker's full report file: \`${path}\` (read-only; the board kept no copy of it, so it may be gone; when it is there, it holds the evidence the report's excerpt leaves out).`
    assert.deepEqual(fullReportLine(uncopied), [uncopiedLine], 'a copy the board kept none of says the file may be gone')
    assert.ok(readFileSync((await createTriageSpec(dir, config, target, 'agent-c', { ...context, report, fullReport: uncopied })).specPath, 'utf8').includes(uncopiedLine))
    // A path the board could not resolve is said as it is, and the board has no copy of what it never read.
    const relativeLine = `- The worker's full report file: it named \`notes/report.md\`, which was not an absolute path and had no worktree to be read in, so the board cannot say where the file is; only the report's excerpt is here.`
    assert.deepEqual(fullReportLine({ path: 'notes/report.md', relative: true, copy: 'none' }), [relativeLine])
    // Nothing in any variant points above or below it: a triage spec puts it after the excerpt, a review spec before it.
    for (const line of [keptLine, goneLine, uncopiedLine, relativeLine]) assert.ok(!/\b(above|below)\b/i.test(line))
    // No file named: no line, and the spec is as it was.
    const plain = readFileSync((await createTriageSpec(dir, config, target, 'agent-c', { ...context, report })).specPath, 'utf8')
    assert.ok(!plain.includes("The worker's full report file"))
    assert.equal(plain, named.replace(`${keptLine}\n`, ''))
  }))

test('the triage spec names each item with every writer, groups the items before any outcome, and asks for one line per group with its items', () =>
  withTeam(async (dir) => {
    writeFileSync(join(dir, 'tasks', 'agent-a-ship-it.md'), '# Agent A\n\n---\n\n# Task: Ship it\n\nShip it.\n')
    const items = [
      { text: 'Retry the upload', sources: [{ who: 'Agent A', round: 1, kind: 'follow-up' as const }, { who: 'Agent A', round: 2, kind: 'follow-up' as const }] },
      { text: '[spec] low · a.ts:1 · nit — asked by the review', sources: [{ who: 'Agent B', round: 2, kind: 'changes' as const }] }
    ]
    const spec = await createTriageSpec(dir, config, { ...target, round: 2 }, 'agent-c', { items, report: null, reviews: [], openCards: [], outOfScope: [], code: { worktree: null, branch: null, base: null } })
    const text = readFileSync(spec.specPath, 'utf8')
    assert.match(text, /^1\. \(Agent A, round 1, follow-up; Agent A, round 2, follow-up\) Retry the upload$/m)
    assert.match(text, /^2\. \(Agent B, round 2, asked by the review\) \[spec\] low/m)
    assert.match(text, /group the items below, and give each group exactly one outcome/)
    // The order: read and group, check each group, one outcome per group, then the tasks and records.
    const order = [
      /1\. \*\*Read every item first, and group them\.\*\* Items about the same thing are one group, and so are items that would end in one task\./,
      /2\. \*\*For each group:\*\*\n {3}- \*\*Category:\*\*/,
      /- \*\*Already done or already planned\?\*\*/,
      /- \*\*Rejected before\?\*\*/,
      /3\. \*\*One outcome per group:\*\*/,
      /4\. \*\*Only when every group is decided,\*\* write the task files and the out-of-scope records: one task at most per group\./
    ].map((pattern) => pattern.exec(text)?.index ?? -1)
    assert.ok(order.every((at) => at >= 0), `every step is there: ${order.join(', ')}`)
    assert.deepEqual([...order].sort((a, b) => a - b), order, 'in that order')
    // Already done: a wontfix with where, and no out-of-scope record.
    assert.match(text, /A group that a later round already did is a wontfix with `— already done: <where>`, and gets no out-of-scope record: the record is for rejections\./)
    assert.match(text, /one a later round already did, with `— already done: <where>`/)
    // Every line names its items.
    assert.match(text, /one line per group, never per item/)
    assert.match(text, /Every line names its items: `\(items 1, 3\)`, or `\(item 2\)` for a group of one\. Every item is on exactly one line\./)
    assert.ok(!/For each item, in order/.test(text))
  }))

test('a wontfix record written by one triage is in the spec of the next, which reports the concept as rejected before', () =>
  withTeam(async (dir) => {
    const empty = await createTriageSpec(dir, config, target, 'agent-c', { items: [{ text: 'Retry on timeout', sources: [{ who: 'Agent A', round: 1, kind: 'follow-up' }] }], report: null, reviews: [], openCards: [], outOfScope: await readOutOfScope(dir), code: { worktree: null, branch: null, base: null } })
    assert.match(readFileSync(empty.specPath, 'utf8'), /- Empty: nothing was rejected before\./)
    // The first triage's lead records the decision, as its spec says.
    mkdirSync(join(dir, 'out-of-scope'))
    writeFileSync(join(dir, 'out-of-scope', 'retry-on-timeout.md'), '# Retry on timeout\n\nDecision: wontfix.\nReason: the gateway retries.\nRaised by: Ship it\n')
    const record = await readOutOfScope(dir)
    assert.deepEqual(record.map((entry) => entry.file), ['out-of-scope/retry-on-timeout.md'])
    const next = await createTriageSpec(dir, config, { ...target, name: 'agent-a-upload', specFile: 'tasks/agent-a-upload.md', title: 'Upload', round: 1 }, 'agent-c', {
      items: [{ text: 'Retry the upload when it times out', sources: [{ who: 'Agent B', round: 1, kind: 'finding' }] }],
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

test('every work spec asks for a Follow-ups section with only new ones: earlier rounds are kept for the lead, and a finding not done goes there once', () => {
  const section = workRulesSection('Consult.')
  assert.ok(section.includes(FOLLOW_UPS_RULE))
  assert.match(FOLLOW_UPS_RULE, /^End the `--body` of your worker_done with a \*\*Follow-ups\*\* section, after your summary: out-of-scope work you noticed, risks and ideas, one per line/)
  assert.match(FOLLOW_UPS_RULE, /repeat it in your full report file/)
  assert.match(section, /Follow-ups written in an earlier round, by you or by a review, are kept for the lead, so write only new ones\./)
  assert.match(section, /A review finding you chose not to do goes there once, with the reason\./)
})

test("every review spec has the reviewer's Follow-ups rule: only what is new, a disagreement, or None new; a finding still held is carried over once", () =>
  withTeam(async (dir) => {
    writeFileSync(join(dir, 'tasks', 'agent-a-ship-it.md'), '# Agent A\n\n---\n\n# Task: Ship it\n\nShip it.\n')
    const review = await createReviewSpec(dir, config, { name: 'agent-a-ship-it', specFile: 'tasks/agent-a-ship-it.md', title: 'Ship it', priority: 'P1', persona: 'agent-a', taskId: 'task_1', round: 1, reportedFailed: false, report: null }, 'agent-b')
    const text = readFileSync(review.specPath, 'utf8')
    assert.ok(!text.includes(FOLLOW_UPS_RULE), "the work spec's rule is not the reviewer's")
    assert.ok(text.includes(REVIEW_FOLLOW_UPS_RULE))
    assert.match(text, /\*\*Follow-ups\*\* section/)
    assert.match(text, /The worker's Follow-ups and those of earlier rounds already go to the lead: do not repeat them\./)
    assert.match(text, /a follow-up no one has named; `Disagree with the worker's follow-up "<its first words>": <why>` when one is wrong \(a bug in this change is a finding, not a follow-up\); or "None new\." when you have neither\./)
    assert.match(text, /A finding from an earlier round that you still hold is listed once among the findings, marked "carried over"\./)
    // "None new." is no item, so a review that adds nothing leaves nothing over.
    assert.deepEqual(leftOvers({ report: '', review: { subject: 'Approve', body: 'Fine.\n\nFollow-ups: None new.' }, ranOut: false }), [])
  }))

test("the review of a round the lead's triage sent back names the blocking items to check, and the triage procedure says the once-per-card rule", () =>
  withTeam(async (dir) => {
    writeFileSync(join(dir, 'tasks', 'agent-a-ship-it.md'), '# Agent A\n\n---\n\n# Task: Ship it\n\nShip it.\n')
    const reviewTarget = { name: 'agent-a-ship-it', specFile: 'tasks/agent-a-ship-it.md', title: 'Ship it', priority: 'P1' as const, persona: 'agent-a', taskId: 'task_2', round: 2, reportedFailed: false, report: null }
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

test("the triage reads every round of the card: an earlier round's saved full report gives its Follow-ups when the body lists none, and the review that stood gives its own", () =>
  withTeam(async (dir) => {
    const report = (body: string) => ({ outcome: 'succeeded', subject: 'feat: ship it', body, filesModified: [] })
    const roundOf = (n: number, taskId: string, body: string) => ({ round: n, taskId, title: `Agent A: round ${n}`, status: 'completed', createdAt: null, completedAt: null, report: report(body) })
    const card = item({
      key: 'spec:agent-a-ship-it',
      column: 'Under Review',
      state: 'reviewed',
      title: 'Ship it',
      specFile: 'tasks/agent-a-ship-it.md',
      taskId: 'task_2',
      olderTaskIds: ['task_1'],
      status: 'completed',
      report: report('Done. Follow-ups: None.'),
      rounds: [roundOf(1, 'task_1', 'Shipped it; the follow-ups are in the full report.'), roundOf(2, 'task_2', 'Done. Follow-ups: None.')],
      reviewer: { key: 'spec:agent-b-review-ship-it-r2', persona: 'agent-b', round: 2, status: 'completed' }
    })
    const reviewOf = (key: string, round: number, body: string) =>
      item({ key, persona: 'agent-b', specFile: `tasks/${key.slice(5)}.md`, reviews: 'tasks/agent-a-ship-it.md', reviewRound: round, taskId: `${key}-task`, status: 'completed', report: { outcome: 'succeeded', subject: 'Request changes', body, filesModified: [] } })
    // Round 1 was reviewed twice: the review that stood is the last one the board linked.
    const first = reviewOf('spec:agent-b-review-ship-it', 1, 'Request changes\n\nFollow-ups:\n- From the review that was retried')
    const retried = reviewOf('spec:agent-b-review-ship-it-2', 1, 'Request changes\n\nFollow-ups:\n- Cache the agent list')
    const current = { ...reviewOf('spec:agent-b-review-ship-it-r2', 2, 'Fine.\n\nFollow-ups: None new.'), report: { outcome: 'succeeded', subject: 'Approve', body: 'Fine.\n\nFollow-ups: None new.', filesModified: [] } }
    const all = [card, first, retried, current]
    const context = { runs: [], agents, renamed: {} }
    const fullText = '# Report\n\n## Follow-ups\n- Retry the upload on a timeout\n'
    const saved = { path: '/reports/round-1.md', savedAt: '2026-11-10T10:00:00Z', missing: false, cut: false, text: fullText }
    await updateCardHistory(dir, card.key, (kept) => ({ ...kept, rounds: [{ round: 1, taskId: 'task_1', commits: [], report: saved }] }))
    const history = await readCardHistory(dir, card.key)
    const { worker, earlier } = triageRounds(card, all, context, history)
    assert.equal(worker, 'Agent A')
    assert.deepEqual(earlier.map((entry) => [entry.round, entry.worker, entry.report, entry.review?.who, entry.review?.body]), [
      [1, 'Agent A', fullText, 'Agent B', 'Request changes\n\nFollow-ups:\n- Cache the agent list']
    ])
    const lead = { lead: 'agent-c', leadTriage: true, reviewRounds: 1 }
    const plan = triagePlan(card, current, lead, agents, { id: 'agent-b', name: 'Agent B' }, { worker, earlier })
    assert.deepEqual(plan?.items.map((entry) => `${entry.text} (${triageItemSource(entry.sources)})`), [
      'Retry the upload on a timeout (Agent A, round 1, follow-up)',
      'Cache the agent list (Agent B, round 1, follow-up)'
    ])
    // Without the history, the earlier round's body alone has none.
    assert.deepEqual(triagePlan(card, current, lead, agents, { id: 'agent-b', name: 'Agent B' }, triageRounds(card, all, context, null))?.items.map((entry) => entry.text), ['Cache the agent list'])
  }))

test('a later triage collects only the rounds after the card\'s latest finished triage: when the fix leaves nothing new, no triage starts', () => {
  const report = (body: string) => ({ outcome: 'succeeded', subject: 'feat: ship it', body, filesModified: [] })
  const roundOf = (n: number, body: string) => ({ round: n, taskId: `task_${n}`, title: `Agent A: round ${n}`, status: 'completed', createdAt: null, completedAt: null, report: report(body) })
  const cardAt = (n: number, bodies: string[]) =>
    item({
      key: 'spec:agent-a-ship-it',
      column: 'Under Review',
      state: 'reviewed',
      title: 'Ship it',
      specFile: 'tasks/agent-a-ship-it.md',
      taskId: `task_${n}`,
      olderTaskIds: bodies.slice(0, -1).map((_, index) => `task_${index + 1}`),
      status: 'completed',
      report: report(bodies.at(-1) as string),
      rounds: bodies.map((body, index) => roundOf(index + 1, body)),
      reviewer: { key: `spec:agent-b-review-ship-it-r${n}`, persona: 'agent-b', round: n, status: 'completed' }
    })
  const reviewOf = (n: number, body: string) =>
    item({ key: `spec:agent-b-review-ship-it-r${n}`, persona: 'agent-b', specFile: `tasks/agent-b-review-ship-it-r${n}.md`, reviews: 'tasks/agent-a-ship-it.md', reviewRound: n, taskId: `review_${n}`, status: 'completed', report: { outcome: 'succeeded', subject: 'Approve', body, filesModified: [] } })
  const triageOf = (n: number, status: string) =>
    item({ key: `spec:agent-c-triage-ship-it-r${n}`, persona: 'agent-c', specFile: `tasks/agent-c-triage-ship-it-r${n}.md`, triages: 'tasks/agent-a-ship-it.md', triageRound: n, taskId: `triage_${n}`, status })
  const context = { runs: [], agents, renamed: {} }
  const lead = { lead: 'agent-c', leadTriage: true, reviewRounds: 1 }
  const B = { id: 'agent-b', name: 'Agent B' }
  const round1 = '## Follow-ups\n- Retry the upload\n- Cache the agent list'
  const review1 = reviewOf(1, 'Fine.\n\n## Follow-ups\n- Log the size')
  // Triage of round 1 decided Retry, Cache and Log and sent the card back; round 2 fixed the blocker and adds nothing.
  const card = cardAt(2, [round1, 'Fixed it. Follow-ups: None.'])
  const review2 = reviewOf(2, 'Fine.\n\nFollow-ups: None new.')
  const plan = (all: BoardItem[], current = card, review = review2) => triagePlan(current, review, lead, agents, B, triageRounds(current, all, context, null))
  assert.equal(plan([card, review1, review2, triageOf(1, 'completed')]), null, 'nothing new: the card goes to the person, with no second triage')
  // A triage of round 1 that stopped without a report decided nothing: round 1's follow-ups are still collected.
  assert.deepEqual(plan([card, review1, review2, triageOf(1, 'failed')])?.items.map((entry) => entry.text), ['Retry the upload', 'Cache the agent list', 'Log the size'])
  // Round 3 after that triage of round 1: only round 2's follow-ups and round 3's own.
  const third = cardAt(3, [round1, '## Follow-ups\n- Split the module', 'Done. Follow-ups: None.'])
  const review3 = reviewOf(3, 'Fine.')
  assert.deepEqual(plan([third, review1, reviewOf(2, 'Fine.'), review3, triageOf(1, 'completed')], third, review3)?.items.map((entry) => entry.text), ['Split the module'])
})

test("a triage's item list is kept in the card's history, and the details carry it to the triage", () =>
  withTeam(async (dir) => {
    const card = item({ key: 'spec:agent-a-ship-it', column: 'Under Review', state: 'reviewed', title: 'Ship it', specFile: 'tasks/agent-a-ship-it.md', taskId: 'task_1' })
    const triage = item({ key: 'spec:agent-c-triage-ship-it-r1', persona: 'agent-c', specFile: 'tasks/agent-c-triage-ship-it-r1.md', triages: 'tasks/agent-a-ship-it.md', triageRound: 1, taskId: 'task_3' })
    const listed = [{ n: 1, names: ['Agent A'] }, { n: 2, names: ['Agent B', 'Agent A'] }]
    await recordTriageItems(dir, card.key, { key: triage.key, round: 1, taskId: 'task_3' }, listed)
    const detail = await cardDetail(card, [card, triage], { repoRoot: null, teamFolder: dir, runs: [], agents })
    assert.deepEqual(detail.triageTasks?.[0].triageItems, listed)
  }))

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
