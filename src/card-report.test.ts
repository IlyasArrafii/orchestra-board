import { assert, test } from 'orca/testing'
import type { Agent, BoardItem, BoardReport, MergeStep, MergeView, TaskRound } from './protocol'
import { buildCardReport, type CardReportInput } from './card-report'
import type { CardHistory } from './card-detail'
import { cardReportAvailable, cardReportBlocker } from './shared/model'
import { parseMarkdown } from './shared/markdown'

const agents: Agent[] = [
  { id: 'ana', name: 'Ana', role: 'Engineer', team: null, agent: 'claude', model: null, effort: null, active: true, color: '#000', note: '' },
  { id: 'dewi', name: 'Dewi', role: 'Reviewer', team: null, agent: 'claude', model: null, effort: null, active: true, color: '#111', note: '' },
  { id: 'kris', name: 'Kris', role: 'Lead', team: null, agent: 'claude', model: null, effort: null, active: true, color: '#222', note: '' }
]

const SPEC = 'tasks/ana-x.md'

function item(patch: Partial<BoardItem> & { key: string }): BoardItem {
  return {
    column: 'Under Review', state: 'not-reviewed', label: '', priority: 'P2', persona: 'ana', name: patch.key, title: 'Ship it', specFile: SPEC,
    specModified: null, taskId: 't1', olderTaskIds: [], runId: null, runObjective: null, status: 'completed', deps: [], createdAt: '2026-11-10T08:00:00Z',
    completedAt: '2026-11-10T09:00:00Z', time: '', report: null, review: null, proposedAssignee: null, proposedReviewer: null, dependsOn: [],
    waitingFor: [], branch: 'orchestra/ana-x', reviews: null, reviewRound: null, reviewer: null, rounds: [],
    ...patch
  }
}

function round(n: number, taskId: string, report: Partial<BoardReport> | null, patch: Partial<TaskRound> = {}): TaskRound {
  return {
    round: n, taskId, title: `Ana: round ${n}`, status: 'completed', createdAt: `2026-11-10T0${n}:00:00Z`, completedAt: `2026-11-10T0${n}:30:00Z`,
    report: report ? { outcome: 'succeeded', subject: null, body: '', filesModified: [], ...report } : null,
    ...patch
  }
}

function review(n: number, taskId: string, subject: string, patch: Partial<BoardItem> = {}): BoardItem {
  return item({
    key: `spec:dewi-review-${n}-x`,
    persona: 'dewi',
    title: `Review — Ship it (round ${n})`,
    specFile: `tasks/dewi-review-${n}-x.md`,
    reviews: SPEC,
    reviewRound: n,
    taskId,
    olderTaskIds: [],
    rounds: [round(n, taskId, { subject, body: `${subject} body.` })],
    report: { outcome: 'succeeded', subject, body: `${subject} body.`, filesModified: [] },
    createdAt: `2026-11-10T0${n}:10:00Z`,
    completedAt: `2026-11-10T0${n}:20:00Z`,
    ...patch
  })
}

function step(kind: MergeStep['kind'], name: string, state: MergeStep['state'], detail = ''): MergeStep {
  return { kind, name, command: null, state, detail, output: '', ms: 10, worker: false }
}

function landing(patch: Partial<MergeView> = {}): MergeView {
  return {
    key: 'spec:ana-x',
    phase: 'merged',
    base: 'main',
    branch: 'orchestra/ana-x',
    commit: { hash: '1111222aaaa', subject: 'feat: ship it', body: '', count: 1 },
    totals: { files: 2, added: 12, removed: 3 },
    steps: [step('shape', 'One commit', 'passed', 'one commit of the task'), step('check', 'typecheck', 'passed')],
    conflicts: [],
    message: null,
    merge: { hash: 'abcdef1234', at: '2026-11-10T12:00:00Z' },
    cleanup: 'Closed 1 session and removed the worktree and its branch.',
    cleanupLeft: false,
    resolver: null,
    updatedAt: '2026-11-10T12:01:00Z',
    ...patch
  }
}

function history(patch: Partial<CardHistory> = {}): CardHistory {
  return {
    version: 1,
    savedAt: '2026-11-10T12:01:00Z',
    rounds: [
      {
        round: 1,
        taskId: 't1',
        commits: [
          {
            hash: '1111222aaaa',
            subject: 'feat: ship it',
            committedAt: '2026-11-10T08:50:00Z',
            files: [
              { path: 'src/a.ts', added: 12, removed: 3 },
              { path: 'logo.png', added: null, removed: null }
            ]
          }
        ]
      }
    ],
    landing: landing(),
    ...patch
  }
}

const report = (patch: Partial<CardReportInput>): string =>
  buildCardReport({ item: item({ key: 'spec:ana-x' }), all: [], history: null, runs: [], agents, ...patch })

const approvedReview = () => review(1, 'r1', 'Approve: ship it')
const approvedItem = () =>
  item({
    key: 'spec:ana-x',
    brief: '# Task: Ship it\n\n**Priority:** P2\n\n## Goal\n\nShip the thing safely.\n',
    rounds: [round(1, 't1', { subject: 'Shipped it', body: 'Short.' }, { createdAt: '2026-11-10T08:00:00Z', completedAt: '2026-11-10T09:00:00Z' })],
    reviewer: { key: 'spec:dewi-review-1-x', persona: 'dewi', round: 1, status: 'completed' },
    review: { verdict: null, lines: ['Approved — 2026-11-10 09:30 UTC (Dewi via Orchestra Board). Fine.'] }
  })

test('one approved round merged: the header, the summary, the round, its review and the merge', () => {
  const card = { ...approvedItem(), column: 'Done' as const, state: 'merged' as const }
  const text = report({ item: card, all: [card, approvedReview()], history: history() })
  assert.match(text, /^# Ship it\n\n\*\*Outcome:\*\* Merged into `main` as `abcdef1` on 2026-11-10 12:00 UTC/)
  assert.match(text, /\*\*Agents:\*\* Ana \(work\) · Dewi \(review\)/)
  assert.match(text, /\*\*Rounds:\*\* 1/)
  assert.match(text, /\*\*Took:\*\* 4h, from 2026-11-10 08:00 UTC to 2026-11-10 12:00 UTC/)
  assert.match(text, /## What was asked\n\nShip the thing safely\./)
  assert.match(text, /\*\*Commit:\*\* `1111222` feat: ship it · 2 files, \+12 −3/)
  assert.match(text, /- `src\/a\.ts` \+12 −3/)
  assert.match(text, /- Round 1 · Ana · succeeded · Shipped it · 1h/)
  assert.match(text, /- Review of round 1 · Dewi · Approve · Approve: ship it/)
  assert.match(text, /- Merge · 2 of 2 steps passed · merge `abcdef1`/)
  assert.match(text, /## Rounds\n\n### Round 1 · Ana · succeeded/)
  assert.match(text, /\*\*Report:\*\* Shipped it/)
  assert.match(text, /#### Review of round 1 · Dewi · Approve/)
  assert.match(text, /\*\*Review:\*\* Approve: ship it/)
  assert.match(text, /## Merge\n\n\*\*Landing:\*\* base `main`/)
  assert.match(text, /- \*\*One commit\*\* — passed: one commit of the task/)
  assert.match(text, /\*\*Merge commit:\*\* `abcdef1` on 2026-11-10 12:00 UTC/)
  assert.match(text, /\*\*Cleanup:\*\* Closed 1 session and removed the worktree and its branch\./)
  assert.ok(!/\*not kept\*/.test(text), 'nothing is missing')
})

test('two rounds with a send-back: both rounds in order, the note and who wrote it, and both reviews', () => {
  const card = item({
    key: 'spec:ana-x',
    taskId: 't2',
    olderTaskIds: ['t1'],
    status: 'completed',
    createdAt: '2026-11-10T05:00:00Z',
    completedAt: '2026-11-10T06:00:00Z',
    rounds: [round(1, 't1', { subject: 'First cut' }), round(2, 't2', { subject: 'Fixed it' })],
    reviewer: { key: 'spec:dewi-review-2-x', persona: 'dewi', round: 2, status: 'completed' },
    review: {
      verdict: null,
      lines: ['Changes requested — 2026-11-10 05:30 UTC (Dewi via Orchestra Board). Dewi\'s review of round 1:\n\nRequest changes: add the missing test.', 'Rework — 2026-11-10 05:31 UTC (Dewi via Orchestra Board). Ana continues.']
    }
  })
  const reviews = [review(1, 'r1', 'Request changes: add the missing test'), review(2, 'r2', 'Approve: now it is covered')]
  const text = report({ item: card, all: [card, ...reviews], history: null })
  assert.ok(text.indexOf('### Round 1 · Ana') < text.indexOf('### Round 2 · Ana'), 'rounds in order')
  assert.match(text, /\*\*Sent back\*\* by the board, for Dewi's review:\n\nDewi's review of round 1:\n\nRequest changes: add the missing test\./)
  assert.match(text, /#### Review of round 1 · Dewi · Request changes\n\n\*\*Review:\*\* Request changes: add the missing test/)
  assert.match(text, /#### Review of round 2 · Dewi · Approve\n\n\*\*Review:\*\* Approve: now it is covered/)
  assert.match(text, /- Review of round 1 · Dewi · Request changes · Request changes: add the missing test/)
  assert.match(text, /- Review of round 2 · Dewi · Approve · Approve: now it is covered/)
})

test('a send-back the person wrote says it was theirs', () => {
  const card = item({
    key: 'spec:ana-x',
    taskId: 't2',
    olderTaskIds: ['t1'],
    rounds: [round(1, 't1', { subject: 'First cut' }), round(2, 't2', { subject: 'Fixed it' })],
    review: { verdict: null, lines: ['Changes requested — 2026-11-10 05:30 UTC (user via Orchestra Board). Please fix the test.'] }
  })
  const text = report({ item: card, all: [card], history: null })
  assert.match(text, /\*\*Sent back\*\* by you:\n\nPlease fix the test\./)
})

test('a triage send-back uses the signed author and the hand-back kind', () => {
  const note = "<lead alias>'s triage of round 1: these items block the merge."
  const card = item({
    key: 'spec:task',
    taskId: 't2',
    olderTaskIds: ['t1'],
    rounds: [round(1, 't1', { subject: 'First cut' }), round(2, 't2', { subject: 'Addressed triage' })],
    review: {
      verdict: null,
      lines: [`Changes requested — 2026-11-10 05:30 UTC (<lead> via Orchestra Board). ${note}`]
    }
  })
  const text = report({ item: card, all: [card], history: null })
  assert.ok(text.includes(`**Sent back** by the board, for <lead>'s triage:\n\n${note}`))
})

test("a round its worker reported as failed is reported as it was, and still shows in the summary", () => {
  const card = item({
    key: 'spec:ana-x',
    state: 'failed',
    status: 'failed',
    report: { outcome: 'failed', subject: 'The check fails outside the change', body: 'It fails.', filesModified: [] },
    rounds: [round(1, 't1', { outcome: 'failed', subject: 'The check fails outside the change' })],
    reviewer: { key: 'spec:dewi-review-1-x', persona: 'dewi', round: 1, status: 'completed' }
  })
  assert.equal(cardReportBlocker(card, approvedReview()), null, 'a failed round with a report and an approving review is finished')
  const failedCheck = history({ landing: landing({ steps: [step('shape', 'One commit', 'passed'), step('check', 'typecheck', 'failed', 'The typecheck fails')] }) })
  const text = report({ item: { ...card, column: 'Done', state: 'merged' }, all: [card, approvedReview()], history: failedCheck })
  assert.match(text, /- Round 1 · Ana · failed · The check fails outside the change/)
  assert.match(text, /\*\*Report:\*\* The check fails outside the change/)
  assert.match(text, /\*\*Outcome:\*\* Merged into `main` as `abcdef1`/)
  assert.match(text, /- Merge · 1 of 2 steps passed, failed: typecheck · merge `abcdef1`/)
  assert.match(text, /- \*\*typecheck\*\* — failed: The typecheck fails/)
})

test("the Full report names the checkout and falls back to a saved step's detail", () => {
  const name = "Team's checkout is clean and on main"
  const clean = { root: '/work/checkout', base: 'main', branch: 'main', files: [], more: 0 }
  const files = [
    { path: 'Board', kind: 'untracked', empty: true },
    { path: 'README.md', kind: 'modified', empty: false },
    { path: 'added.txt', kind: 'added', empty: false },
    { path: 'old.txt', kind: 'deleted', empty: false },
    { path: 'new.txt', kind: 'renamed', empty: false },
    { path: 'hidden.txt', kind: 'conflicted', empty: false }
  ] as const
  const cases = [
    {
      checkout: { ...clean, files: files.slice(0, 2) },
      detail: '2 uncommitted files.',
      expected: '/work/checkout: 2 uncommitted files: Board (untracked, empty file), README.md (modified)'
    },
    {
      checkout: { ...clean, files: [...files], more: 3 },
      detail: '9 uncommitted files.',
      expected: '/work/checkout: 9 uncommitted files: Board (untracked, empty file), README.md (modified), added.txt (added), old.txt (deleted), new.txt (renamed) and 4 more'
    },
    {
      checkout: { ...clean, branch: 'other' },
      detail: 'it is on other, not main.',
      expected: '/work/checkout: it is on other, not main'
    },
    {
      checkout: { ...clean, branch: 'other', files: [files[1]] },
      detail: '1 uncommitted file; it is on other, not main.',
      expected: '/work/checkout: it is on other, not main, with 1 uncommitted file: README.md (modified)'
    },
    { detail: '1 uncommitted file.', expected: '1 uncommitted file.' }
  ]
  const card = item({ key: 'spec:ship' })
  for (const { checkout, detail, expected } of cases) {
    const failed = history({ landing: landing({ phase: 'failed', steps: [{ ...step('shape', name, 'failed', detail), ...(checkout && { checkout }) }] }) })
    const text = report({ item: card, all: [card], history: failed })
    assert.ok(text.split('\n').includes(`- **${name}** — failed: ${expected}`), text)
  }
})

test('a card Done · Closed without a merge says so, and has no merge steps', () => {
  const card = item({ key: 'spec:ana-x', column: 'Done', state: 'closed', rounds: [round(1, 't1', { subject: 'Stopped here' })], status: 'completed' })
  assert.equal(cardReportAvailable(card, null), true)
  const text = report({ item: card, all: [card], history: null })
  assert.match(text, /\*\*Outcome:\*\* Closed without a merge/)
  assert.match(text, /## Merge\n\nNo Approve & merge ran: the card was closed without a merge\./)
  assert.match(text, /- Merge · closed without a merge/)
})

test('a card that finished before the board kept reports builds from the history, with not kept where a piece is missing', () => {
  const card = item({
    key: 'spec:ana-x',
    column: 'Done',
    state: 'merged',
    rounds: [],
    status: 'completed',
    report: null,
    review: { verdict: null, lines: ['Merged — 2026-11-10 12:00 UTC (user via Orchestra Board). Landed.'] }
  })
  const text = report({ item: card, all: [card], history: null })
  assert.match(text, /^# Ship it\n\n\*\*Outcome:\*\* Merged on 2026-11-10 12:00 UTC \(the rest was not kept\)/)
  assert.match(text, /\*\*Rounds:\*\* 1/)
  assert.match(text, /\*\*Commit:\*\* \*not kept\*/)
  assert.match(text, /### Round 1 · Ana · completed\n\n\*not kept\*/)
  assert.match(text, /## Merge\n\n\*not kept\*: the card was merged outside the board/)
})

test('a round reviewed twice shows the review that stood, in the order the board linked them', () => {
  const card = item({
    key: 'spec:ana-x',
    column: 'Done',
    state: 'closed',
    status: 'completed',
    rounds: [round(1, 't1', { subject: 'Shipped it' })],
    review: { verdict: 'Closed', lines: [] }
  })
  const stopped = {
    ...review(1, 'r1', 'Request changes: fix it', { createdAt: '2026-11-10T08:10:00Z' }),
    key: 'spec:agent-b-review-1-x',
    persona: 'agent-b',
    status: 'failed',
    report: null,
    rounds: [round(1, 'r1', null, { status: 'failed' })]
  }
  const approved = { ...review(1, 'r2', 'Approve: now it is fine', { createdAt: '2026-11-10T08:20:00Z' }), key: 'spec:dewi-review-1-x' }
  const text = report({ item: card, all: [card, approved, stopped], history: null })
  // A key sort would put agent-b (later) last and show its stopped review as the one that stood.
  assert.match(text, /#### Review of round 1 · Dewi · Approve\n\n\*\*Review:\*\* Approve: now it is fine/)
  assert.ok(!/#### Review of round 1 · Agent B/.test(text), 'the round shows the review that stood')
  assert.ok(text.indexOf('- Review of round 1 · Agent B · stopped') < text.indexOf('- Review of round 1 · Dewi · Approve'), 'the Summary keeps the board order')
})

test('the latest round shows the review the card names even when a later review stopped', () => {
  const approved = review(2, 'r1', 'Approve: ready to merge', {
    key: 'spec:review-1', persona: '<reviewer>', createdAt: '2026-11-10T08:10:00Z'
  })
  const stopped = review(2, 'r2', '', {
    key: 'spec:review-2', persona: '<lead>', createdAt: '2026-11-10T08:20:00Z',
    status: 'failed', report: null, rounds: [round(2, 'r2', null, { status: 'failed' })]
  })
  const card = item({
    key: 'spec:work', taskId: 't2', olderTaskIds: ['t1'],
    rounds: [round(1, 't1', { subject: 'First cut' }), round(2, 't2', { subject: 'Shipped it' })],
    reviewer: { key: approved.key, persona: approved.persona, round: 2, status: 'completed' }
  })
  const text = report({ item: card, all: [card, approved, stopped] })
  assert.match(text, /- Review of round 2 · <reviewer> · Approve[^\n]*\n- Review of round 2 · <lead> · stopped/)
  const rounds = text.slice(text.indexOf('## Rounds'), text.indexOf('## Merge'))
  assert.match(rounds, /#### Review of round 2 · <reviewer> · Approve\n\n\*\*Review:\*\* Approve: ready to merge/)
  assert.ok(!rounds.includes('#### Review of round 2 · <lead>'), 'the stopped review does not stand for the round')
})

test('a saved full report is shown, with a note when the board cut it; a missing one falls back to the report', () => {
  const card = approvedItem()
  const cut = history({
    rounds: [
      {
        round: 1,
        taskId: 't1',
        commits: [],
        report: { path: 'C:/reports/x.md', savedAt: '2026-11-10T09:01:00Z', missing: false, cut: true, text: '# Whole report\n\nDetails.' }
      }
    ],
    linked: [{ kind: 'review', key: 'spec:dewi-review-1-x', round: 1, taskId: 'r1', report: { path: 'C:/reports/review.md', savedAt: '2026-11-10T09:31:00Z', missing: false, cut: false, text: 'The review in full.' } }]
  })
  const text = report({ item: card, all: [card, approvedReview()], history: cut })
  assert.match(text, /\*From the report file the board kept, `C:\/reports\/x\.md` \(saved 2026-11-10 09:01 UTC\)\.\*\n\n\*The board cut it at the size it keeps\.\*/)
  assert.match(text, /# Whole report\n\nDetails\./)
  assert.ok(!/\*\*Report:\*\* Shipped it/.test(text), 'the saved file wins over the short report')
  // A review keeps its subject and body beside its saved report.
  assert.match(text, /\*\*Review:\*\* Approve: ship it/)
  assert.match(text, /Approve: ship it body\./)
  assert.match(text, /The review in full\./)

  const gone = history({
    rounds: [{ round: 1, taskId: 't1', commits: [], report: { path: 'C:/reports/x.md', savedAt: '2026-11-10T09:01:00Z', missing: true, cut: false, text: null } }]
  })
  const fallback = report({ item: card, all: [card, approvedReview()], history: gone })
  assert.match(fallback, /\*The board kept no text of the report file: it was gone when the agent reported\.\*/)
  assert.match(fallback, /\*\*Report:\*\* Shipped it/)
})

test('a round, its commit and its saved report build from the history alone (the worktree and branch are gone)', () => {
  const card = item({ key: 'spec:ana-x', column: 'Done', state: 'merged', rounds: [], status: null, report: null })
  const kept = history({
    rounds: [
      {
        round: 1,
        taskId: 't1',
        commits: [{ hash: '1111222aaaa', subject: 'feat: ship it', committedAt: '2026-11-10T08:50:00Z', files: [{ path: 'src/a.ts', added: 5, removed: 1 }] }],
        report: { path: 'C:/reports/x.md', savedAt: '2026-11-10T09:01:00Z', missing: false, cut: false, text: 'The round, in full.' }
      }
    ]
  })
  const text = report({ item: card, all: [card], history: kept })
  assert.match(text, /\*\*Commit:\*\* `1111222` feat: ship it · 1 file, \+5 −1/)
  assert.match(text, /### Round 1 · Ana · unknown\n\n\*From the report file the board kept/)
  assert.match(text, /The round, in full\./)
})

test('a failed review keeps its report and treats an approval prefix as part of the subject', () => {
  const card = approvedItem()
  const failed = review(1, 'r1', 'Approve: partial findings', { status: 'failed', rounds: [round(1, 'r1', { outcome: 'failed', subject: 'Approve: partial findings', body: 'Partial findings only.' }, { status: 'failed' })] })
  const text = report({ item: card, all: [card, failed], history: null })
  assert.match(text, /^- Review of round 1 · Dewi · reported as failed: Approve: partial findings$/m)
  assert.match(text, /^#### Review of round 1 · Dewi · reported as failed: Approve: partial findings$/m)
  assert.ok(text.includes('Partial findings only.'))
  assert.ok(!text.includes('· Dewi · Approve'))
})

test('a failed triage keeps its raw report and presents none of its items as outcomes or questions', () => {
  const card = approvedItem()
  const stopped = item({ key: 'spec:kris-triage-x', persona: 'kris', triages: SPEC, triageRound: 1, taskId: 'g1', status: 'failed' })
  const body = '- [blocks] Fix the failing check\n- [ready-for-human] Pick the port'
  const failed = { ...stopped, report: { outcome: 'failed', subject: 'Could not verify the items', body, filesModified: [] } }
  const text = report({ item: card, all: [card, failed], history: null })
  assert.match(text, /^- Triage of round 1 · Kris · reported as failed: Could not verify the items$/m)
  assert.ok(text.includes(`_reported as failed: Could not verify the items_\n\n${body}`))
  assert.ok(!/2 items:|\*\*Blocks\*\*|\*\*Ready for a person\*\*|Questions for you/.test(text))
  const stoppedText = report({ item: card, all: [card, stopped], history: null })
  assert.match(stoppedText, /^- Triage of round 1 · Kris · stopped$/m)
  assert.ok(stoppedText.includes('*The triage stopped without a report.*'))
})

test('the triage section lists each item with its outcome and the task it wrote, and its questions', () => {
  const card = approvedItem()
  const triage = item({
    key: 'spec:kris-triage-x',
    persona: 'kris',
    title: 'Triage — Ship it',
    specFile: 'tasks/kris-triage-x.md',
    triages: SPEC,
    triageRound: 1,
    taskId: 'g1',
    rounds: [round(1, 'g1', { subject: 'Triaged', body: '- [ready-for-agent] Add the missing docs — the README says nothing — task: Write the docs\n- [wontfix] Rename the API — out of scope\n- [ready-for-human] Pick the port — two work\n- [blocks] Fix the failing check — it fails' })],
    report: { outcome: 'succeeded', subject: 'Triaged', body: '- [ready-for-agent] Add the missing docs — the README says nothing — task: Write the docs\n- [wontfix] Rename the API — out of scope\n- [ready-for-human] Pick the port — two work\n- [blocks] Fix the failing check — it fails', filesModified: [] }
  })
  const text = report({ item: card, all: [card, triage], history: null })
  assert.match(text, /## Triage\n\n### Kris · round 1/)
  assert.match(text, /_4 items: 1 blocker, 1 task, 1 wontfix, 1 question_/)
  assert.match(text, /- \*\*Ready for an agent\*\* — Add the missing docs — the README says nothing — task: Write the docs/)
  assert.match(text, /- \*\*Wontfix\*\* — Rename the API — out of scope/)
  assert.match(text, /- \*\*Blocks\*\* — Fix the failing check — it fails/)
  assert.match(text, /\*\*Questions for you:\*\*\n\n- Pick the port — two work/)
  assert.match(text, /- Triage of round 1 · Kris · 4 items: 1 blocker, 1 task, 1 wontfix, 1 question/)
  assert.match(text, /- Merge · not merged yet/)
  assert.match(text, /## Merge\n\nNot merged yet: Approve & merge has not run\./)
})

test('a triage kept only in history counts and lists the items in its saved report', () => {
  const card = approvedItem()
  const kept = history({ linked: [{
    kind: 'triage', key: 'spec:triage', round: 1, taskId: 'g1',
    picked: { agent: '<lead>', how: { by: 'person' }, at: '2026-11-10T09:30:00Z' },
    report: { path: '/reports/triage.md', savedAt: '2026-11-10T10:00:00Z', missing: false, cut: false, text: '- [blocks] Fix the failing check\n- [wontfix] Rename the API' }
  }] })
  const text = report({ item: card, all: [card], history: kept })
  assert.match(text, /- Triage of round 1 · <lead> · 2 items: 1 blocker, 1 wontfix\n/)
  const triage = text.slice(text.indexOf('## Triage'), text.indexOf('## Merge'))
  assert.match(triage, /_2 items: 1 blocker, 1 wontfix_/)
  assert.match(triage, /- \*\*Blocks\*\* — Fix the failing check\n- \*\*Wontfix\*\* — Rename the API/)
  assert.ok(!triage.includes('not kept'))
})

test('a triage on the board uses its saved items when the Orca report only points to the file', () => {
  const card = approvedItem()
  const triage = item({
    key: 'spec:triage', persona: '<lead>', triages: SPEC, triageRound: 1, taskId: 'g1',
    report: { outcome: 'succeeded', subject: 'Triaged', body: 'See the full report.', filesModified: [] }
  })
  const kept = history({ linked: [{
    kind: 'triage', key: triage.key, round: 1, taskId: 'g1',
    report: { path: '/reports/triage.md', savedAt: '2026-11-10T10:00:00Z', missing: false, cut: false, text: '- [ready-for-agent] Add a test — task: Test the parser' }
  }] })
  const text = report({ item: card, all: [card, triage], history: kept })
  assert.match(text, /- Triage of round 1 · <lead> · 1 item: 1 task\n/)
  assert.match(text, /_1 item: 1 task_\n\n- \*\*Ready for an agent\*\* — Add a test — task: Test the parser/)

  const updated = { ...triage, rounds: [round(1, 'g1', { body: '- [wontfix] Rename the API' })] }
  const latest = report({ item: card, all: [card, updated], history: kept })
  assert.match(latest, /- Triage of round 1 · <lead> · 1 item: 1 wontfix\n/)
  assert.match(latest, /_1 item: 1 wontfix_\n\n- \*\*Wontfix\*\* — Rename the API/)
  assert.ok(!latest.includes('**Ready for an agent**'))
})

test('a completed triage without a report or saved text reads not kept', () => {
  const card = approvedItem()
  const triage = item({ key: 'spec:triage', persona: '<lead>', triages: SPEC, triageRound: 1, taskId: 'g1' })
  const text = report({ item: card, all: [card, triage] })
  assert.match(text, /- Triage of round 1 · <lead> · not kept\n/)
  assert.match(text, /## Triage\n\n### <lead> · round 1\n\n_no items in the board's format_\n\n\*not kept\*/)
})

test('the triage section shows who raised each group, asks a question once, and names the items with no outcome', () => {
  const card = approvedItem()
  const brief = [
    '## Items',
    '',
    '1. (Ana, round 1, follow-up) Add the docs',
    '2. (Dewi, round 1, follow-up) Which port?',
    '3. (Dewi, round 1, follow-up) Document the API',
    '4. (Ana, round 1, follow-up; Dewi, round 1, follow-up) Pick a port',
    '',
    '## Context'
  ].join('\n')
  const grouped = '- [ready-for-agent] Write the docs (items 1, 3) — task: Write the docs\n- [ready-for-human] Pick the port (items 2, 4) — two work'
  const triageOf = (body: string, patch: Partial<BoardItem> = {}) =>
    item({
      key: 'spec:kris-triage-x',
      persona: 'kris',
      title: 'Triage — Ship it',
      specFile: 'tasks/kris-triage-x.md',
      triages: SPEC,
      triageRound: 1,
      taskId: 'g1',
      brief,
      report: { outcome: 'succeeded', subject: 'Triaged', body, filesModified: [] },
      ...patch
    })
  const text = report({ item: card, all: [card, triageOf(grouped)], history: null })
  assert.match(text, /_2 items: 1 task, 1 question_/)
  assert.match(text, /\n- \*\*Ready for an agent\*\* — Write the docs — task: Write the docs · raised by Ana and Dewi · items 1, 3\n/)
  assert.match(text, /\n- \*\*Ready for a person\*\* — Pick the port — two work · raised by Dewi and Ana · items 2, 4\n\n/)
  assert.match(text, /\*\*Questions for you:\*\*\n\n- Pick the port — two work · raised by Dewi and Ana · items 2, 4\n\n/)
  assert.equal(text.match(/^- Pick the port/gm)?.length, 1, 'a question two agents raised is asked once')
  // The dialog shows the report with the board's Markdown, which has no nested lists: one list item per group, and one per question.
  const triagePart = text.slice(text.indexOf('## Triage'), text.indexOf('## Merge'))
  assert.deepEqual(parseMarkdown(triagePart).flatMap((block) => (block.kind === 'list' ? [block.items.length] : [])), [2, 1])
  assert.ok(!/got no outcome/.test(text), 'every item has one')

  // Items 1–3 out of four: the fourth is named.
  const three = report({ item: card, all: [card, triageOf('- [ready-for-agent] Write the docs (items 1, 3) — task: Write the docs\n- [needs-info] Which port? (item 2) — which one')], history: null })
  assert.match(three, /- \*\*Needs info\*\* — Which port\? — which one · raised by Dewi · item 2\n/)
  assert.match(three, /\nItem 4 got no outcome\.\n/)

  // Its spec no longer holds the list: the one the card's history kept still names who raised them.
  const kept = history({ linked: [{ kind: 'triage', key: 'spec:kris-triage-x', round: 1, taskId: 'g1', items: [{ n: 1, names: ['Ana'] }, { n: 2, names: ['Dewi'] }], report: { path: '/tmp/r.md', savedAt: '2026-11-10T10:00:00Z', missing: false, cut: false, text: null } }] })
  const gone = report({ item: card, all: [card, triageOf('- [wontfix] Docs (items 1, 2) — not now', { brief: '' })], history: kept })
  assert.match(gone, /- \*\*Wontfix\*\* — Docs — not now · raised by Ana and Dewi · items 1, 2\n/)

  // A report from before groups: one line per item, no raised-by line and nothing about items with no outcome.
  const old = report({ item: card, all: [card, triageOf('- [ready-for-agent] Add the docs — task: Write the docs\n- [ready-for-human] Pick the port — two work')], history: null })
  assert.ok(!/raised by|got no outcome|- item/.test(old))
  assert.match(old, /- \*\*Ready for an agent\*\* — Add the docs — task: Write the docs\n- \*\*Ready for a person\*\* — Pick the port — two work\n\n/)
})

test('a triage that is still running says so instead of reading not kept', () => {
  const card = approvedItem()
  const triage = item({
    key: 'spec:kris-triage-x',
    persona: 'kris',
    title: 'Triage — Ship it',
    specFile: 'tasks/kris-triage-x.md',
    triages: SPEC,
    triageRound: 1,
    taskId: 'g1',
    status: 'dispatched',
    rounds: [round(1, 'g1', null, { status: 'dispatched' })],
    report: null
  })
  const text = report({ item: card, all: [card, triage], history: null })
  assert.match(text, /- Triage of round 1 · Kris · running/)
  assert.match(text, /### Kris · round 1\n\n\*The triage is still running; its report is not there yet\.\*/)
  assert.ok(!/### Kris · round 1\n\n\*not kept\*/.test(text), 'a running triage is not missing')
})

test('the consults section says who asked whom, the question and the verdict', () => {
  const card = approvedItem()
  const consult = item({
    key: 'spec:dewi-consult-x',
    persona: 'dewi',
    title: 'Consult — the port',
    specFile: 'tasks/dewi-consult-x.md',
    consults: SPEC,
    consultRound: 1,
    taskId: 'c1',
    brief: '# Consult\n\n## Question\n\nWhich port should it use?\n',
    rounds: [round(1, 'c1', { subject: 'Approve: use 8080', body: 'Use 8080.' })],
    report: { outcome: 'succeeded', subject: 'Approve: use 8080', body: 'Use 8080.', filesModified: [] }
  })
  const kept: CardHistory = {
    version: 1,
    savedAt: '',
    rounds: [],
    linked: [{ kind: 'consult', key: 'spec:dewi-consult-x', round: 1, taskId: 'c1', report: { path: 'C:/reports/consult.md', savedAt: '2026-11-10T09:00:00Z', missing: false, cut: false, text: 'The long answer.' } }]
  }
  const text = report({ item: card, all: [card, consult], history: kept })
  assert.match(text, /## Consults\n\n### Dewi · round 1/)
  assert.match(text, /\*\*Asked:\*\* Ana asked Dewi\./)
  assert.match(text, /\*\*Question:\*\* Which port should it use\?/)
  assert.match(text, /\*\*Verdict:\*\* Approve — Approve: use 8080/)
  assert.match(text, /The board kept its full report file, `C:\/reports\/consult\.md`\./)
  assert.ok(!/The long answer\./.test(text), 'a consult stays one short block')
})

test('the availability function: finished work and an approving review, or a Done card; never a working round, a running review, a review that asks for changes or a held rework', () => {
  const card = approvedItem()
  assert.equal(cardReportAvailable(card, approvedReview()), true)
  assert.equal(cardReportAvailable(card, review(1, 'r1', 'Approve with changes: tidy the log')), true)
  assert.equal(cardReportAvailable(item({ key: 'k', column: 'Backlog', state: 'not-started', taskId: null, status: null, rounds: [] }), null), false)
  assert.equal(cardReportAvailable(item({ key: 'k', column: 'In Progress', state: 'working' }), null), false)
  assert.equal(cardReportAvailable(item({ key: 'k', status: 'dispatched', rounds: [] }), null), false, 'no report yet')
  assert.equal(cardReportAvailable({ ...card, reviewer: null }, null), false, 'no review yet')
  assert.equal(cardReportAvailable({ ...card, reviewer: { key: 'spec:dewi-review-1-x', persona: 'dewi', round: 1, status: 'dispatched' } }, approvedReview()), false, 'review running')
  assert.equal(cardReportAvailable({ ...card, reviewer: { key: 'spec:dewi-review-1-x', persona: 'dewi', round: 1, status: 'completed' } }, review(1, 'r1', 'Request changes: fix it')), false)
  assert.equal(cardReportAvailable(item({ key: 'k', column: 'Done', state: 'approved', rounds: [round(1, 't1', { subject: 'x' })] }), null), false)
  assert.equal(cardReportAvailable(item({ key: 'k', column: 'Done', state: 'merged', rounds: [round(1, 't1', { subject: 'x' })] }), null), true)
  assert.equal(cardReportAvailable(item({ key: 'k', column: 'Done', state: 'closed', rounds: [round(1, 't1', { subject: 'x' })] }), null), true)
  assert.equal(cardReportAvailable(item({ key: 'k', column: 'Done', state: 'merged', taskId: null, rounds: [], status: null, report: null }), null), true, 'Orca no longer lists the merged card’s tasks')

  // The rework of the last review round, which the board does not review again: no review approved round 2.
  const held = item({
    key: 'spec:ana-x',
    taskId: 't2',
    olderTaskIds: ['t1'],
    rounds: [round(1, 't1', { subject: 'First cut' }), round(2, 't2', { subject: 'Reworked' })],
    review: { verdict: null, lines: ["Changes requested — 2026-11-10 10:00 UTC (Dewi via Orchestra Board). Dewi's review of round 1:", 'Rework — 2026-11-10 10:01 UTC (Dewi via Orchestra Board). Ana continues.'] }
  })
  assert.equal(cardReportAvailable(held, null), false, 'held rework')
  assert.match(cardReportBlocker(held, null) ?? '', /Round 2 has no review yet/)

  assert.match(cardReportBlocker(item({ key: 'k', column: 'In Progress', state: 'working' }), null) ?? '', /still working on round 1/)
  assert.match(cardReportBlocker({ ...card, reviewer: { key: 'spec:dewi-review-1-x', persona: 'dewi', round: 1, status: 'completed' } }, review(1, 'r1', 'Request changes: fix it')) ?? '', /asks for changes/)
  assert.match(cardReportBlocker(item({ key: 'k', column: 'Backlog', state: 'not-started', taskId: null, status: null }), null) ?? '', /has not started/)
  const reviewCard = item({ key: 'spec:dewi-review-x', reviews: SPEC, reviewRound: 1 })
  assert.match(cardReportBlocker(reviewCard, null) ?? '', /is not a task card/)
})

test('a Closed card uses its earlier reported round when its latest round failed without a report', () => {
  const card = item({
    key: 'k', column: 'Done', state: 'closed', taskId: 't2', olderTaskIds: ['t1'], status: 'failed',
    rounds: [round(1, 't1', { outcome: 'failed', subject: 'First round reported' }, { status: 'failed' }), round(2, 't2', null, { status: 'failed' })]
  })
  assert.equal(cardReportBlocker(card, null), null)
  assert.equal(cardReportBlocker({ ...card, state: 'failed-resolved' }, null), null)
  assert.equal(cardReportBlocker({ ...card, olderTaskIds: [], rounds: [round(1, 't2', null, { status: 'failed' })] }, null), '"Ship it" has no reported round, so its Full report would be empty.')
  assert.equal(
    cardReportBlocker({ ...card, taskId: null, olderTaskIds: [], status: null, rounds: [] }, null),
    '"Ship it" has no reported round, so its Full report would be empty.',
    'a card closed before work started'
  )
})

test('a Done · Failed, resolved card reports as a Closed card, from its reported round to the Closed verdict', () => {
  const card = item({
    key: 'spec:ana-x', column: 'Done', state: 'failed-resolved', label: 'Failed, resolved', status: 'failed',
    taskId: 't2', olderTaskIds: ['t1'], completedAt: '2026-11-11T00:00:00Z',
    rounds: [
      round(1, 't1', { subject: 'First round reported' }, { createdAt: '2026-11-10T08:00:00Z', completedAt: '2026-11-10T08:30:00Z' }),
      round(2, 't2', null, { status: 'failed', createdAt: '2026-11-10T09:00:00Z', completedAt: '2026-11-10T09:30:00Z' })
    ],
    review: { verdict: 'Closed', lines: ['Closed — 2026-11-10 12:00 UTC (user via Orchestra Board). Stopped after the second attempt.'] }
  })
  assert.equal(cardReportAvailable(card, null), true)
  const text = report({ item: card, all: [card], history: null })
  assert.match(text, /\*\*Outcome:\*\* Closed without a merge/)
  assert.match(text, /- Merge · closed without a merge/)
  assert.match(text, /## Merge\n\nNo Approve & merge ran: the card was closed without a merge\./)
  // The card's own completion is later than the Closure, so the Took line's end can only be the verdict's time.
  assert.match(text, /\*\*Took:\*\* 4h, from 2026-11-10 08:00 UTC to 2026-11-10 12:00 UTC/)
  assert.match(text, /First round reported/)
  assert.ok(!/Failed, resolved/.test(text), 'the report has one wording per verdict, the Closed one')
})

test('a Done · Failed, resolved card whose only round its worker reported as failed has a Full report', () => {
  const card = item({
    key: 'spec:ana-x', column: 'Done', state: 'failed-resolved', label: 'Failed, resolved', status: 'failed',
    rounds: [round(1, 't1', { outcome: 'failed', subject: 'The check fails outside the change' }, { status: 'failed' })],
    review: { verdict: 'Closed', lines: ['Closed — 2026-11-10 12:00 UTC (user via Orchestra Board). Stopped.'] }
  })
  assert.equal(cardReportBlocker(card, null), null)
  assert.equal(cardReportAvailable(card, null), true)
  const text = report({ item: card, all: [card], history: null })
  assert.match(text, /\*\*Outcome:\*\* Closed without a merge/)
  assert.match(text, /The check fails outside the change/)
})

test('a Done · Failed, resolved card with no reported round has no Full report', () => {
  const card = item({
    key: 'spec:ana-x', column: 'Done', state: 'failed-resolved', label: 'Failed, resolved', status: 'failed',
    rounds: [round(1, 't1', null, { status: 'failed' })],
    review: { verdict: 'Closed', lines: ['Closed — 2026-11-10 12:00 UTC (user via Orchestra Board). Stopped.'] }
  })
  const blocker = '"Ship it" has no reported round, so its Full report would be empty.'
  assert.equal(cardReportBlocker(card, null), blocker)
  assert.equal(cardReportAvailable(card, null), false)
  assert.ok(!blocker.includes('Merged or Closed'), 'the refusal says nothing about a later verdict')
})
