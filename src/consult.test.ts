// Consulting a teammate in the middle of a task, and keeping a task as one commit: the paragraphs a work spec gets,
// a brokered consult's parsing, the board's pick of the teammate, the consult spec with the task's whole picture, the
// review's Consults section, and the commits each round leaves on the card.
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { removeTempFolder, runWithCleanup } from './test-temp-folder'
import { cardConsults, cardDetail, cardHistoryFor, cardTaskIds, saveCardHistory } from './card-detail'
import { buildConsultRequest, parseConsultPick, type JevRequest } from './jev'
import type { Agent, BoardItem, Decision, TaskRound, TeamConfig } from './protocol'
import {
  cardReviewer,
  CONSULT_DISAGREEMENT,
  consultChains,
  consultDisagreement,
  type ConsultLink,
  consultPickHow,
  consultPickLabel,
  historySteps,
  NO_CONSULTANT,
  ownerOf,
  pickConsultant,
  pickLabel,
  reportConsults,
  automaticReviewerPick,
  suggestedReviewerPick,
  requestChangesInARow,
  settlesDecision,
  taskItems
} from './shared/model'
import {
  COMMIT_PARAGRAPH,
  CONSULT_ANSWER_LIMIT,
  consultAnswer,
  consultParagraph,
  consultSpecsOf,
  consultTeammates,
  consultLinks,
  consultWay,
  createConsultSpec,
  createReviewSpec,
  LONG_CHECKS_RULE,
  parseConsult,
  readConsultCode,
  readRuns,
  roundReviewSpecs,
  recordRun,
  setRunVerdict,
  SETTLED_RULE,
  splitSpec,
  WHEN_TO_CONSULT,
  workRulesSection,
  writeWorkRules,
  type RecordedRun
} from './task-actions'
import { REPORT_FILE_RULE, STOP_PROCESSES_RULE } from './shared/brief-rules'
import { normalizeBoard } from './team-store'

const agent = (id: string, name: string, patch: Partial<Agent> = {}): Agent => ({ id, name, role: 'Engineer', team: null, agent: 'claude', model: null, effort: null, active: true, color: '#000', note: '', ...patch })
const agentA = agent('agent-a', 'Agent A')
const agentB = agent('agent-b', 'Agent B', { role: 'Reviewer', agent: 'codex' })
const dewi = agent('dewi', 'Dewi', { active: false })
const agentLead = agent('agent-lead', 'Agent Lead', { role: 'Lead', agent: null })
const cody = agent('cody', 'Cody', { agent: 'codex' })
const agents = [agentA, agentB, dewi, agentLead]
const config: TeamConfig = { version: 1, roles: [], teams: [], agents, board: { picker: 'me', lead: null, branch: 'new', commands: false, reviews: 'auto', consults: 'board', reviewRounds: 0, maxWorkers: 3, leadTriage: false, checks: [], checkMinutes: 20, resolver: null }, renamed: {} }

function withTeam(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'orchestra-consult-'))
  mkdirSync(join(dir, 'tasks'))
  mkdirSync(join(dir, 'agents'))
  for (const entry of agents) writeFileSync(join(dir, 'agents', `${entry.id}.md`), `# ${entry.name}\n`)
  return runWithCleanup(() => run(dir), () => removeTempFolder(dir))
}

test('every CLI consults through the board by default; the setting "in-session" lets Claude Code consult in its session', () => {
  assert.equal(consultWay(agentA, { consults: 'board' }), 'brokered')
  assert.equal(consultWay(agentB, { consults: 'board' }), 'brokered')
  assert.equal(consultWay(agentA, { consults: 'in-session' }), 'session')
  assert.equal(consultWay(agentB, { consults: 'in-session' }), 'brokered', 'a CLI that cannot start a subagent goes through the board')
  assert.equal(normalizeBoard({}).consults, 'board')
  assert.equal(normalizeBoard({ consults: 'session' }).consults, 'board', 'the old default reads as the board')
  assert.equal(normalizeBoard({ consults: 'separate' }).consults, 'board')
  assert.equal(normalizeBoard({ consults: 'in-session' }).consults, 'in-session')
})

test("the session paragraph says when to consult and lists the teammates' prompt files, never the worker or an inactive agent", () =>
  withTeam(async (dir) => {
    const teammates = consultTeammates(dir, agents, 'agent-a', 'session')
    assert.deepEqual(teammates.map((entry) => entry.id), ['agent-b', 'agent-lead'], 'a lead has a prompt to consult in a session')
    const text = consultParagraph({ way: 'session', teamFolder: dir, teammates })
    assert.ok(text.startsWith(`${WHEN_TO_CONSULT}\n\nTo consult a teammate, start a subagent whose instructions are that teammate's prompt file`))
    assert.match(text, /read-only: it must not edit files\. Give it your question and the files it needs\. Use what it answers\./)
    assert.match(text, /put the consult in the `--body` of your worker_done, after the summary, under a \*\*Consults\*\* heading: one list item per consult/)
    assert.ok(text.includes(`- Agent B (agent-b, Reviewer): \`${join(dir, 'agents', 'agent-b.md')}\``))
    assert.ok(!text.includes('agent-a.md') && !text.includes('dewi.md'))
    assert.match(text, /Only the teammates listed here: never yourself, an agent not listed, or an inactive one\./)
    assert.ok(!/at most|per round/i.test(text), 'no limit on consults')
    assert.match(text, /reads the work in progress in this worktree as it is: `git status`, `git diff`, and the new files, which `git diff` does not show\. Nobody commits for a consult\./)
  }))

test('the brokered paragraph says when to consult, what the text holds and what each verdict means, and lists no teammate', () =>
  withTeam(async (dir) => {
    const text = consultParagraph({ way: 'brokered', teamFolder: dir, teammates: consultTeammates(dir, agents, 'agent-b', 'brokered') })
    assert.equal(
      WHEN_TO_CONSULT,
      'When the spec leaves a design decision open, consult before you decide it, instead of leaving it for the reviewer. A consult answers one decision; it is not a review of your work.'
    )
    assert.ok(text.startsWith(`${WHEN_TO_CONSULT}\n\nTo consult, run \`orca orchestration ask --question "consult: <text>"\``))
    assert.match(text, /and end your turn; the answer wakes you in this session\./)
    assert.match(text, /give the decision to make, the options you see, the one you lean to and why, and the files involved\./)
    assert.match(text, /You may end it with `suggest: <name>` to name a teammate, a hint only: the board picks the teammate who fits the question best/)
    assert.match(text, /- \*\*approve:\*\* your leaning is right\. The decision is settled: go on to your next step\./)
    assert.match(text, /- \*\*approve with changes:\*\* your leaning is right with the changes named\. Apply them; the decision is then settled and you go on\./)
    assert.match(text, /- \*\*request changes:\*\* another way is better.*you may consult again on the revised approach until a consultant approves\./)
    assert.match(text, /You make every change yourself, in this session\. Consult as often as a decision needs\./)
    assert.match(text, /Nobody commits for a consult\./)
    assert.ok(!text.includes('Agent A') && !text.includes('The teammates you can consult'), 'no teammate list: the board picks')
    assert.ok(!/at most|per round/i.test(text), 'no limit on consults')
    assert.match(text, /To consult again on a revised approach to the same decision, start the text with `revised:` \(`consult: revised: <text>`\): it continues the decision most recently answered with request changes\. A consult without it starts a new decision\./)
    const none = consultParagraph({ way: 'brokered', teamFolder: dir, teammates: [] })
    assert.equal(none, 'No teammate can be consulted on this task: decide from the spec and your prompt.', 'no candidate: only that no teammate can be consulted, with no when-to-consult line')
  }))

test('the shared rule runs long checks to completion and requires reporting before the turn ends', () => {
  assert.match(LONG_CHECKS_RULE, /^Run long checks \(tests, builds, type checks\) to their end, however long they take\./)
  assert.match(LONG_CHECKS_RULE, /If a check may run longer than your tool lets one command run, run it in the background and wait until it finishes before continuing\./)
  assert.ok(!LONG_CHECKS_RULE.includes('outlast a single command'))
  assert.match(LONG_CHECKS_RULE, /A check stopped at a time limit has no result\. Never report it as passed, failed, stalled or hung\. Run it again to its end\./)
  assert.match(LONG_CHECKS_RULE, /Never end your turn while a check runs in the background\./)
  assert.match(LONG_CHECKS_RULE, /Do not end your turn before you send worker_done; a turn that ends without it leaves the task paused until someone looks\./)
  // The consult paragraph says to end the turn after asking: the rule makes that its one exception, so they agree.
  assert.match(LONG_CHECKS_RULE, /The one exception: right after you ask a question or a consult through the board \(`orca orchestration ask`\), end your turn, because that is how the answer arrives\./)
  assert.ok(workRulesSection('Consult A.').trimEnd().endsWith(STOP_PROCESSES_RULE))
  assert.ok(workRulesSection('No teammate can be consulted on this task: decide from the spec and your prompt.').includes(LONG_CHECKS_RULE))
  assert.ok(workRulesSection('Consult A.').includes(REPORT_FILE_RULE))
  assert.equal(workRulesSection('Consult A.').split(REPORT_FILE_RULE).length - 1, 1, 'the work spec carries the rule on the report file once')
  assert.equal(workRulesSection('Consult A.').split(STOP_PROCESSES_RULE).length - 1, 1, 'the work spec carries the rule on stopping processes once')
})

test('the shared rule ends a started process with its children, only by the ID it got then, because the machine and its process lists are shared', () => {
  assert.match(STOP_PROCESSES_RULE, /^Stop only processes you started yourself, each by the process ID you got when you started it, in one stop that also ends its child processes, which keep running when only it stops\./)
  assert.match(STOP_PROCESSES_RULE, /Never stop a process you found by name, by a match on its command line or in a list of running processes, even by its ID and even when it is a child of yours:/)
  assert.match(STOP_PROCESSES_RULE, /such a list shows every session's processes on the machine, other agents' work runs there too, and such a stop ends it\.$/)
  assert.ok(!STOP_PROCESSES_RULE.includes('command printed') && !STOP_PROCESSES_RULE.includes('tool returned'), 'an ID a command printed is not one the agent holds')
  assert.ok(!/taskkill|pkill|Stop-Process|node\.exe|\.exe/.test(STOP_PROCESSES_RULE), 'it names no tool and no process, so it reads the same for every CLI and team')
  assert.ok(!STOP_PROCESSES_RULE.includes('\n'), 'it stays one line, because the board types a brief that carries it as one line')
})

test('the shared rule names the report file a worker_done takes, so no other task\'s file of that name is sent', () => {
  assert.match(REPORT_FILE_RULE, /^Give worker_done its report with `--body`\./)
  assert.match(REPORT_FILE_RULE, /If you pass it in a file instead \(`--body-file`\) or name a full report file \(`--report-path`\), write a new file for this report, with your task ID in its name,/)
  assert.match(REPORT_FILE_RULE, /give the flag you use the same full path you wrote it to, in the form your operating system uses \(on Windows, with its drive letter\), never a `\/tmp\/…` path:/)
  assert.match(REPORT_FILE_RULE, /on Windows a shell and the program that reads the file can read `\/tmp` as two different folders, and a file of that name that another task left is then sent, as your report, or read as your full report file\.$/)
  assert.ok(!/a full report file is required/i.test(REPORT_FILE_RULE), 'the full report file stays optional')
  assert.ok(!REPORT_FILE_RULE.includes('\n'), 'it stays one line, because the board types a brief that carries it as one line')
})

test('the commit paragraph keeps a task as one commit, amended in later rounds, and never a commit for a consult', () => {
  assert.match(COMMIT_PARAGRAPH, /^Keep this task as one commit on your branch\. Commit once, when the work is done and the checks pass, just before you report/)
  assert.match(COMMIT_PARAGRAPH, /`<type>: <what the change does>` \(type: feat, fix, refactor, test, docs or chore\)/)
  assert.match(COMMIT_PARAGRAPH, /amend that commit \(`git commit --amend`\) and update its message: never add a commit for a round, and never name a round or a review in a message\. Never commit to consult anyone\.$/)
})

test('a question is a consult when it reads "consult: <text>", with an optional suggestion, or "consult <name>: <text>"', () => {
  assert.deepEqual(parseConsult('consult: Keep the port in config or env?\nI lean to config.'), { suggestion: null, question: 'Keep the port in config or env?\nI lean to config.' })
  assert.deepEqual(parseConsult('consult: Which port?\nsuggest: Agent B'), { suggestion: 'Agent B', question: 'Which port?\nsuggest: Agent B' }, 'the text stays as written')
  assert.deepEqual(
    parseConsult('consult: Port 8080 or 3000? I lean to 8080. Files: src/api.ts. suggest: Agent B'),
    { suggestion: 'Agent B', question: 'Port 8080 or 3000? I lean to 8080. Files: src/api.ts. suggest: Agent B' },
    'a one-line consult: the suggestion after the last sentence'
  )
  assert.equal(parseConsult('consult: What do you suggest: A or B?')?.suggestion, null, 'only after a sentence end')
  assert.deepEqual(parseConsult('consult agent-b: Should the idle shell count?'), { suggestion: 'agent-b', question: 'Should the idle shell count?' })
  assert.deepEqual(parseConsult('Consult Dewi Lestari:  Which colour?\nThe header one.'), { suggestion: 'Dewi Lestari', question: 'Which colour?\nThe header one.' })
  assert.deepEqual(parseConsult('"consult: is git branch -D safe here?"'), { suggestion: null, question: 'is git branch -D safe here?' })
  assert.equal(parseConsult('Which port should the API use?'), null)
  assert.equal(parseConsult('consult:'), null)
  assert.equal(parseConsult('consult agent-b:'), null)
  assert.equal(parseConsult('I will consult agent-b: later'), null)
  assert.equal(parseConsult('Consultation: tomorrow'), null)
})

const fit = (level: number) => ({ level: 'Good fit' as const, score: level, confidence: 0.9 })
const decision = (fits: Record<string, number>): Decision => ({
  model: 'jev', assessedAt: 0, suggested: { agent: 'agent-a', probability: 0.9, anyFits: 0.9, probabilities: {} }, reviewer: null,
  fits: Object.fromEntries(Object.entries(fits).map(([id, score]) => [id, fit(score)])), fit: null, priority: { suggested: 'P2', score: 1, confidence: 0.9 }
})

test("the board picks a consult's teammate: Jev's clear pick, else the suggestion, the card's reviewer, the best fit, or nobody", () => {
  const candidates = ['agent-b', 'cody', 'ana']
  const jev = (agent: string, probability: number, anyFits: number) => ({ agent, probability, anyFits })
  const pick = (patch: Partial<Parameters<typeof pickConsultant>[0]>) => pickConsultant({ candidates, jev: null, suggestion: null, reviewer: null, decision: undefined, ...patch })
  assert.deepEqual(pick({ jev: jev('cody', 0.82, 0.9), suggestion: 'agent-b', reviewer: 'ana' }), { agent: 'cody', how: 'jev', probability: 0.82, anyFits: 0.9 })
  assert.deepEqual(pick({ jev: jev('cody', 0.5, 0.7) }), { agent: 'cody', how: 'jev', probability: 0.5, anyFits: 0.7 }, "the consult's bar: it answers one decision, with no second try")
  assert.deepEqual(pick({ jev: jev('cody', 0.49, 0.9), suggestion: 'agent-b', reviewer: 'ana' }), { agent: 'agent-b', how: 'suggested' }, 'under the consult bar')
  assert.deepEqual(pick({ jev: jev('cody', 0.45, 0.9), suggestion: 'agent-b' }), { agent: 'agent-b', how: 'suggested' }, 'a consult pick under 50% does not answer')
  assert.deepEqual(pick({ jev: jev('cody', 0.9, 0.5), suggestion: 'agent-b' }), { agent: 'agent-b', how: 'suggested' }, 'Jev is unsure anyone fits')
  assert.deepEqual(pick({ jev: jev('agent-a', 0.9, 0.9), suggestion: 'agent-b' }), { agent: 'agent-b', how: 'suggested' }, 'never the asker or anyone outside the candidates')
  assert.deepEqual(pick({ suggestion: 'agent-a', reviewer: 'ana' }), { agent: 'ana', how: 'reviewer' }, 'a suggestion that is not a candidate')
  assert.deepEqual(pick({ suggestion: 'dewi', reviewer: 'dewi', decision: decision({ dewi: 3, cody: 2, 'agent-b': 1 }) }), { agent: 'cody', how: 'fit' }, 'an inactive agent is never a candidate')
  assert.equal(pick({ decision: decision({ cody: 1, 'agent-b': 1.4 }) }), null, 'only a Good or Strong fit')
  assert.equal(pick({ jev: jev('cody', 0.9, 0.3), suggestion: 'agent-b', reviewer: 'ana', decision: decision({ cody: 3 }) }), null, "Jev's Noul says nobody fits: no fallback")
  assert.equal(pickConsultant({ candidates: [], jev: null, suggestion: 'agent-b', reviewer: 'agent-b', decision: undefined }), null)
  assert.equal(NO_CONSULTANT, 'No teammate clearly fits; decide from the spec.')
  assert.deepEqual(['jev', 'suggested', 'reviewer', 'fit'].map((how) => consultPickLabel({ how: how as 'jev', probability: 0.8249 })), ['Jev 0.82', 'suggested by the worker', "the card's reviewer", 'the best fit'])
  // The card's history keeps Jev's numbers, or the fallback's reason.
  assert.deepEqual(consultPickHow({ agent: 'cody', how: 'jev', probability: 0.82, anyFits: 0.9 }), { by: 'jev', probability: 0.82, anyFits: 0.9 })
  assert.deepEqual(consultPickHow({ agent: 'agent-b', how: 'suggested' }), { by: 'fallback', why: 'suggested by the worker' })
})

test("History says how each pick was made: Jev's two numbers, a spec line, you, or the fallback's reason", () => {
  assert.equal(pickLabel({ by: 'jev', probability: 0.912, anyFits: 0.95 }), 'Jev 0.91, anyone fits 0.95')
  assert.equal(pickLabel({ by: 'line', line: 'Assignee' }), 'Assignee line')
  assert.equal(pickLabel({ by: 'line', line: 'Reviewer' }), 'Reviewer line')
  assert.equal(pickLabel({ by: 'person' }), 'chosen by you')
  assert.equal(pickLabel({ by: 'assignee' }), "the card's assignee")
  assert.equal(pickLabel({ by: 'fallback', why: 'the best fit (Good fit)' }), 'the best fit (Good fit)')

  // The board's own reviewer comes with how it was picked, from the decision the pick used: the Reviewer line, Jev's
  // reviewer with its numbers when the board acts on it, else the best fit.
  const board = { picker: 'jev' as const, reviews: 'auto' as const }
  const card = { ...item({ key: 'spec:agent-a-x' }), proposedReviewer: 'agent-b' }
  const unnamed = { ...card, proposedReviewer: null }
  const withJev = (probability: number, anyFits: number) => ({ ...decision({ 'agent-b': 2.5 }), reviewer: { agent: 'agent-b', probability, anyFits } })
  assert.deepEqual(automaticReviewerPick(card, board, agents, withJev(0.7, 0.8)), { agent: 'agent-b', how: { by: 'line', line: 'Reviewer' } })
  assert.deepEqual(automaticReviewerPick(unnamed, board, agents, withJev(0.7, 0.8)), { agent: 'agent-b', how: { by: 'jev', probability: 0.7, anyFits: 0.8 } })
  // A clear Noul starts Jev's reviewer at any probability; an unsure one is not Jev's pick even when the best fit is
  // the same agent.
  assert.deepEqual(automaticReviewerPick(unnamed, board, agents, withJev(0.45, 0.8)), { agent: 'agent-b', how: { by: 'jev', probability: 0.45, anyFits: 0.8 } })
  assert.deepEqual(automaticReviewerPick(unnamed, board, agents, withJev(0.7, 0.5)), { agent: 'agent-b', how: { by: 'fallback', why: 'the best fit (Good fit)' } })
  assert.equal(automaticReviewerPick(unnamed, board, agents, withJev(0.7, 0.2)), null, 'nobody fits')
  // The side panel's suggestion (Review in the details) takes Jev's reviewer at any probability, and says so.
  assert.deepEqual(suggestedReviewerPick(unnamed, agents, withJev(0.45, 0.5)), { agent: 'agent-b', how: { by: 'jev', probability: 0.45, anyFits: 0.5 } })
  assert.deepEqual(suggestedReviewerPick(unnamed, agents, decision({ 'agent-b': 1 })), { agent: 'agent-b', how: { by: 'fallback', why: 'the best fit (Good fit)' } })
  assert.equal(suggestedReviewerPick(unnamed, agents, undefined), null)

  // History: the consult's pick from the card's history comes before its spec's Picked line.
  const consult = {
    ...item({ key: 'spec:agent-b-consult-x-r1-1', persona: 'agent-b' }),
    consults: 'tasks/agent-a-x.md',
    consultRound: 1,
    createdAt: '2026-11-09T09:00:00Z',
    brief: '**Picked:** suggested by the worker\n\n## Question\nWhich port?\n',
    rounds: [{ round: 1, taskId: 'c1', title: null, status: 'dispatched', createdAt: '2026-11-09T09:00:00Z', completedAt: null, report: null, picked: { agent: 'agent-b', how: { by: 'person' as const }, at: '' } }]
  }
  const steps = historySteps({ ...item({ key: 'spec:agent-a-x' }), consultTasks: [consult] }, agents)
  assert.equal(steps.find((step) => step.consult === consult.key)?.title, 'Consulted Agent B · chosen by you · round 1')
})

test("the card's reviewer for a consult: its Reviewer line, else Jev's clear reviewer, never the implementer", () => {
  const card = { ...item({ key: 'spec:agent-a-x' }), proposedReviewer: 'agent-b' }
  assert.equal(cardReviewer(card, agents, undefined), 'agent-b')
  assert.equal(cardReviewer({ ...card, proposedReviewer: 'agent-a' }, agents, undefined), null)
  const jevReviewer = (probability: number) => ({ ...decision({}), reviewer: { agent: 'agent-b', probability, anyFits: 0.9 } })
  assert.equal(cardReviewer({ ...card, proposedReviewer: null }, agents, jevReviewer(0.6)), 'agent-b')
  assert.equal(cardReviewer({ ...card, proposedReviewer: null }, agents, jevReviewer(0.49)), 'agent-b', 'a review only reads: no probability bar')
  const unsureReviewer = { ...decision({}), reviewer: { agent: 'agent-b', probability: 0.49, anyFits: 0.5 } }
  assert.equal(cardReviewer({ ...card, proposedReviewer: null }, agents, unsureReviewer), null, 'Jev unsure anyone can review')
})

test('Jev is asked which teammate fits the question: a Choice among the candidates with a companion Noul, the reviewer in its state', () => {
  const input = { question: 'Config or env?', task: { title: 'Ship it', brief: 'Ship it.' }, asker: agentA, reviewer: agentB, candidates: [agentB, cody] }
  const request = buildConsultRequest(input, { 'agent-b': 'Reviews code.', cody: 'Builds.' }, 'jev-latest') as JevRequest
  assert.deepEqual(Object.keys(request.questions).sort(), ['consultant', 'consultant_fits'])
  assert.equal(request.questions.consultant_fits.type, 'noul')
  assert.match(request.questions.consultant_fits.instructions, /Can at least one of these teammates in `agents` answer this question\?/)
  assert.deepEqual(Object.keys((request.questions.consultant as { criteria: Record<string, string> }).criteria), ['agent-b', 'cody'])
  assert.deepEqual([request.state.question, (request.state.reviewer as Agent).id, (request.state.asker as Agent).id], ['Config or env?', 'agent-b', 'agent-a'])
  assert.deepEqual((request.state.agents as Array<{ prompt_summary: string }>).map((agent) => agent.prompt_summary), ['Reviews code.', 'Builds.'])
  const answered = parseConsultPick({ model: 'jev', answers: { consultant: { type: 'choice', choice: 'cody', probabilities: { cody: 0.82, 'agent-b': 0.18 } }, consultant_fits: { type: 'noul', noul: 0.9 } } }, request)
  assert.deepEqual(answered, { agent: 'cody', probability: 0.82, anyFits: 0.9 })
  assert.throws(() => parseConsultPick({ model: 'jev', answers: { consultant: { type: 'choice', choice: 'cody' } } }, request), /consultant_fits/)
  const single = buildConsultRequest({ ...input, candidates: [agentB] }, {}, 'jev-latest') as JevRequest
  assert.deepEqual(Object.keys(single.questions), ['consultant_fits'], 'one candidate: no Choice, the Noul decides')
  assert.deepEqual(parseConsultPick({ model: 'jev', answers: { consultant_fits: { type: 'noul', noul: 0.2 } } }, single), { agent: 'agent-b', probability: 1, anyFits: 0.2 })
  assert.equal(buildConsultRequest({ ...input, candidates: [] }, {}, 'jev-latest'), null)
})

function git(cwd: string, args: string[], at?: string): string {
  const env: NodeJS.ProcessEnv = { ...process.env }
  if (at) Object.assign(env, { GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at })
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd, env, encoding: 'utf8' }).trim()
}

const SPEC = '# Agent A\n\n---\n\n# Task: Ship it\n\n## Goal\nShip it.\n\n## Acceptance criteria\n- [ ] The API listens on the configured port.\n- [ ] Tests pass.\n\n## Deliverables\n- src/api.ts\n'

test("in a temporary repository, a consult spec holds the worker's text and the task's whole picture, and points at the diff in the worktree", () =>
  withTeam(async (dir) => {
    const repo = mkdtempSync(join(tmpdir(), 'orchestra-consult-repo-'))
    return runWithCleanup(async () => {
      git(repo, ['init', '-q', '-b', 'main'])
      writeFileSync(join(repo, 'README.md'), '# Repo\n')
      git(repo, ['add', '.'])
      git(repo, ['commit', '-q', '-m', 'first'])
      git(repo, ['checkout', '-q', '-b', 'orchestra/agent-a-ship-it'])
      mkdirSync(join(repo, 'src'))
      writeFileSync(join(repo, 'src', 'api.ts'), 'export const port = 3000\n')
      git(repo, ['add', '.'])
      git(repo, ['commit', '-q', '-m', 'feat: the api'])
      writeFileSync(join(repo, 'src', 'api.ts'), 'export const port = Number(process.env.PORT ?? 3000)\n')
      writeFileSync(join(repo, 'src', 'config.ts'), 'export {}\n')
      // git's own output, untrimmed: `git status --short` starts a line with a space.
      const code = await readConsultCode((args, cwd) => Promise.resolve(execFileSync('git', args, { cwd, encoding: 'utf8' })), repo, 'main')
      assert.equal(code.branch, 'orchestra/agent-a-ship-it')
      assert.match(code.status, /^ M src\/api\.ts$/m)
      assert.match(code.status, /^\?\? src\/config\.ts$/m)
      assert.match(code.committed ?? '', /src\/api\.ts \| 1 \+/)
      assert.match(code.uncommitted, /src\/api\.ts \| 2 \+-/)

      writeFileSync(join(dir, 'tasks', 'agent-a-ship-it.md'), SPEC)
      const target = { name: 'agent-a-ship-it', specFile: 'tasks/agent-a-ship-it.md', title: 'Ship it', priority: 'P1' as const, asker: 'agent-a', taskId: 'task_7', round: 2 }
      const question = 'Config or env for the port? Options: a config file, or PORT. I lean to PORT: the gateway sets it. Files: src/api.ts.\n## Not a heading'
      const context = {
        picked: 'Jev 0.82',
        acceptance: '- [ ] The API listens on the configured port.\n- [ ] Tests pass.',
        reviewLines: ['Changes requested — 2026-11-11 09:00 UTC (user via Orchestra Board). Read the port from the environment.'],
        reports: [{ round: 1, who: 'Agent A', subject: 'API on 3000', body: 'The API listens on 3000.', filesModified: ['src/api.ts'] }],
        reviews: [{ round: 1, who: 'Agent B', subject: 'Request changes: the port is hard-coded', body: 'src/api.ts:1 hard-codes 3000.' }],
        consults: [{ round: 1, who: 'Agent B', picked: 'suggested by the worker', question: 'Is 3000 fine?', subject: 'Approve: 3000 is free', body: 'Nothing else uses it.' }],
        code
      }
      const one = await createConsultSpec(dir, config, target, 'agent-b', question, 1, context)
      await createConsultSpec(dir, config, target, 'agent-b', 'And the timeout?', 2, context)
      assert.equal(one.key, 'spec:agent-b-consult-ship-it-r2-1')
      const text = readFileSync(one.specPath, 'utf8')
      assert.match(text, /^# Agent B\n\n---\n\n# Task: Consult — Ship it \(Agent A, round 2, 1\)\n/)
      assert.match(text, /^\*\*Consults:\*\* tasks\/agent-a-ship-it\.md \(2\)$/m)
      assert.match(text, /^\*\*Picked:\*\* Jev 0\.82$/m)
      assert.ok(text.includes('## Question\nConfig or env for the port? Options: a config file, or PORT. I lean to PORT: the gateway sets it. Files: src/api.ts.\n### Not a heading'), "the worker's text")
      assert.ok(text.includes(`Read it in full: \`${join(dir, 'tasks', 'agent-a-ship-it.md')}\``), "the task spec's absolute path")
      assert.ok(text.includes('> - [ ] The API listens on the configured port.\n> - [ ] Tests pass.'), 'the acceptance criteria, quoted')
      assert.ok(text.includes('- Changes requested — 2026-11-11 09:00 UTC (user via Orchestra Board). Read the port from the environment.'), 'the review lines')
      assert.ok(text.includes('- Round 1, Agent A: **API on 3000**\n\n  > The API listens on 3000.\n\n  Files changed: `src/api.ts`'), 'an earlier report')
      assert.ok(text.includes('- Round 1, Agent B: **Request changes: the port is hard-coded**\n\n  > src/api.ts:1 hard-codes 3000.'), 'a review')
      assert.ok(text.includes('- Round 1, Agent B (suggested by the worker), was asked:\n\n  > Is 3000 fine?\n\n  Agent B answered: **Approve: 3000 is free**\n\n  > Nothing else uses it.'), "an earlier consult's answer")
      assert.ok(text.includes(`You start in the asking task's worktree: \`${repo}\`, on \`orchestra/agent-a-ship-it\`, made from \`main\`.`))
      assert.match(text, /- `git status --short`:\n```\n M src\/api\.ts\n\?\? src\/config\.ts\n```/)
      assert.match(text, /- `git diff --stat main\.\.\.HEAD` \(committed on the task's branch\):\n```\n src\/api\.ts \| 1 \+/)
      assert.match(text, /- `git diff --stat HEAD` \(not committed yet\):\n```\n src\/api\.ts \| 2 \+-/)
      assert.match(text, /Read the diff itself there: `git diff main\.\.\.HEAD` for what is committed, `git diff` for what is not, and the new files/)
      assert.ok(!text.includes('Number(process.env.PORT'), 'the diff itself is not copied')
      assert.match(text, /\*\*Read-only:\*\* do not edit files, run commands that change anything, commit or push\./)
      assert.equal(text.split(REPORT_FILE_RULE).length - 1, 1, 'the consult spec carries the rule on the report file once')
      assert.equal(text.split(STOP_PROCESSES_RULE).length - 1, 1, 'the consult spec carries the shared rule on stopping processes once')
      assert.match(text, /Answer with the verdict first, in the review's words:\n {2}- \*\*approve:\*\*.*\n {2}- \*\*approve with changes:\*\*.*\n {2}- \*\*request changes:\*\*/)
      assert.match(text, /Then the recommendation, the reasons, the risks, and what Agent A should check\./)
      assert.match(text, /Finish with worker_done, outcome succeeded: the verdict in the subject .*, the whole answer in `--body`\./)
      assert.deepEqual((await consultSpecsOf(dir, config, 'tasks/agent-a-ship-it.md', 2)).map((spec) => [spec.key, spec.consultant]), [
        ['spec:agent-b-consult-ship-it-r2-1', 'agent-b'],
        ['spec:agent-b-consult-ship-it-r2-2', 'agent-b']
      ])
      assert.deepEqual(await consultSpecsOf(dir, config, 'tasks/agent-a-ship-it.md', 1), [])

      // Without git, the spec says so and the consultant reads the worktree itself.
      const blind = await createConsultSpec(dir, config, target, 'agent-b', 'Port?', 3, { ...context, code: { reason: 'Orca names no worktree' }, reports: [], reviews: [], consults: [], reviewLines: [] })
      const blindText = readFileSync(blind.specPath, 'utf8')
      assert.match(blindText, /git could not read the task's worktree \(Orca names no worktree\)/)
      assert.match(blindText, /### Earlier reports\n- None: this is the first round\./)
    }, () => removeTempFolder(repo))
  }))

test('a consult for a card left under its agent\'s old ID is named from its slug, with no old ID', () =>
  withTeam(async (dir) => {
    const renamed: TeamConfig = { ...config, renamed: { 'writer-old': 'agent-a' } }
    const target = { name: 'writer-old-ship-it', specFile: 'tasks/writer-old-ship-it.md', title: 'Ship it', priority: 'P1' as const, asker: 'agent-a', taskId: 'task_7', round: 2 }
    const spec = await createConsultSpec(dir, renamed, target, 'agent-b', 'Port?', 1, {
      picked: 'the card\'s reviewer',
      acceptance: '- [ ] The API listens on the configured port.',
      reviewLines: [],
      reports: [],
      reviews: [],
      consults: [],
      code: { reason: 'Orca names no worktree' }
    })
    assert.equal(spec.key, 'spec:agent-b-consult-ship-it-r2-1')
    assert.match(readFileSync(spec.specPath, 'utf8'), /^\*\*Consults:\*\* tasks\/writer-old-ship-it\.md \(2\)$/m)
  }))

test('a review or consult spec under both a current ID and a longer old one belongs to the current agent, as on the board', () =>
  withTeam(async (dir) => {
    // `agent-a-archive` leads to agent-b, yet `agent-a-archive-…` starts with the current `agent-a` too, which wins.
    const renamed: TeamConfig = { ...config, renamed: { 'agent-a-archive': 'agent-b' } }
    writeFileSync(join(dir, 'tasks', 'agent-a-ship-it.md'), SPEC)
    writeFileSync(join(dir, 'tasks', 'agent-a-archive-review-ship-it.md'), '# Agent A\n\n---\n\n# Task: Review — Ship it\n\n**Reviews:** tasks/agent-a-ship-it.md (round 1)\n')
    writeFileSync(join(dir, 'tasks', 'agent-a-archive-consult-ship-it-r1-1.md'), '# Agent A\n\n---\n\n# Task: Consult — Ship it\n\n**Consults:** tasks/agent-a-ship-it.md (1)\n')
    assert.deepEqual((await roundReviewSpecs(dir, renamed, 'tasks/agent-a-ship-it.md', 1)).map((spec) => [spec.key, spec.reviewer]), [
      ['spec:agent-a-archive-review-ship-it', 'agent-a']
    ])
    assert.deepEqual((await consultSpecsOf(dir, renamed, 'tasks/agent-a-ship-it.md', 1)).map((spec) => [spec.key, spec.consultant]), [
      ['spec:agent-a-archive-consult-ship-it-r1-1', 'agent-a']
    ])
  }))

test("the asker gets the consultant's whole report; one too long for a reply ends with the file that keeps it", () => {
  assert.equal(consultAnswer('Agent B', { subject: 'Approve: use 8080', body: 'The gateway proxies it.' }), 'Agent B answers your consult (read-only; nothing was committed):\n\n**Approve: use 8080**\n\nThe gateway proxies it.')
  assert.match(consultAnswer('Agent B', { subject: 'Could not read it', outcome: 'failed' }), /^Agent B could not fully answer/)
  const long = 'x'.repeat(CONSULT_ANSWER_LIMIT - 1)
  assert.ok(consultAnswer('Agent B', { body: long }).endsWith(long), 'a long answer that fits comes whole')
  const cut = consultAnswer('Agent B', { body: 'x'.repeat(CONSULT_ANSWER_LIMIT + 10) }, 'C:\\team\\state\\consult-answers\\agent-b-consult-x.md')
  assert.ok(cut.endsWith('\n…\n\nThe whole answer is in `C:\\team\\state\\consult-answers\\agent-b-consult-x.md`.'))
})

test('the review spec of a card with consults has a Consults section and the rule about settled decisions', () =>
  withTeam(async (dir) => {
    writeFileSync(join(dir, 'tasks', 'agent-a-ship-it.md'), SPEC)
    const target = { name: 'agent-a-ship-it', specFile: 'tasks/agent-a-ship-it.md', title: 'Ship it', priority: 'P1' as const, persona: 'agent-a', taskId: 'task_1', round: 1, reportedFailed: false, report: { subject: 'Done', body: 'Shipped.', filesModified: [] } }
    const consults = [{ round: 1, who: 'Agent B', picked: 'Jev 0.82', question: 'Config or env? I lean to env.', subject: 'Approve: env', body: 'The gateway sets PORT.' }]
    const review = readFileSync((await createReviewSpec(dir, config, { ...target, consults }, 'agent-b')).specPath, 'utf8')
    assert.match(review, /## Consults\nAgent A consulted teammates during the task\. Each consult, who answered and how the board picked them:\n\n- Round 1, Agent B \(Jev 0\.82\), was asked:\n\n {2}> Config or env\? I lean to env\.\n\n {2}Agent B answered: \*\*Approve: env\*\*\n\n {2}> The gateway sets PORT\./)
    assert.ok(review.includes(`- ${SETTLED_RULE}`))
    assert.equal(SETTLED_RULE, 'Decisions settled in a consult are not reopened, unless the change does not follow the advice or the advice contradicts the spec. Then say which, with the file and line.')
    const plain = readFileSync((await createReviewSpec(dir, config, target, 'agent-b')).specPath, 'utf8')
    assert.ok(!plain.includes('## Consults') && !plain.includes(SETTLED_RULE), 'no consult, no section')
  }))

test('"request changes" are counted per decision: a chain linked by `revised:`, told once at three, naming its consultants', () => {
  assert.equal(CONSULT_DISAGREEMENT, 3)
  assert.equal(requestChangesInARow(['request-changes', 'request-changes', 'request-changes']), 3)
  assert.equal(requestChangesInARow(['request-changes', 'request-changes', 'approve', 'request-changes']), 1)
  assert.equal(requestChangesInARow(['request-changes', null]), 0, 'an answer with no verdict ends the run')
  assert.equal(requestChangesInARow([]), 0)
  assert.ok(settlesDecision('approve') && settlesDecision('approve-with-changes') && !settlesDecision('request-changes') && !settlesDecision(null))
  let n = 0
  const link = (question: string, consultant: string, verdict: ConsultLink['verdict']): ConsultLink => ({ key: `spec:c${++n}`, consultant, question, verdict })
  // Three different decisions, each answered "request changes" once: no notice.
  const separate = [link('Port 8080 or 3000?', 'agent-b', 'request-changes'), link('Retry or fail fast?', 'agent-b', 'request-changes'), link('Config or env?', 'cody', 'request-changes')]
  assert.equal(consultChains(separate).length, 3)
  assert.ok(separate.every((consult) => consultDisagreement(separate, consult.key) === null))
  // Three on one decision, with a consult on another decision in between: one notice, at the third.
  const one = [
    link('Port 8080 or 3000?\nI lean to 8080.', 'agent-b', 'request-changes'),
    link('revised: 3000 then, behind the gateway?', 'cody', 'request-changes'),
    link('Retry or fail fast?', 'agent-b', 'approve'),
    link('Revised: 3000 with a PORT override?', 'agent-b', 'request-changes')
  ]
  assert.deepEqual(consultChains(one).map((chain) => chain.length), [3, 1])
  assert.deepEqual(one.map((consult) => consultDisagreement(one, consult.key)), [null, null, null, { decision: 'Port 8080 or 3000?', consultants: ['agent-b', 'cody'] }])
  const fourth = [...one, link('revised: 8080 after all?', 'cody', 'request-changes')]
  assert.equal(consultDisagreement(fourth, fourth[4].key), null, 'told once: not again at four')
  const settled = [link('Port?', 'agent-b', 'approve'), link('revised: Port again?', 'agent-b', 'request-changes')]
  assert.equal(consultChains(settled).length, 2, 'a revised consult of a settled decision starts a new one')
  // A consult with no verdict neither ends nor breaks its chain.
  const silent = [
    link('Port 8080 or 3000?', 'agent-b', 'request-changes'),
    link('revised: 3000?', 'cody', null),
    link('revised: 3000 behind the gateway?', 'agent-b', 'request-changes'),
    link('revised: 3000 with a PORT override?', 'cody', 'request-changes')
  ]
  assert.deepEqual(consultChains(silent).map((chain) => chain.length), [4])
  assert.deepEqual(consultDisagreement(silent, silent[3].key), { decision: 'Port 8080 or 3000?', consultants: ['agent-b', 'cody'] })
  assert.equal(consultDisagreement(silent, silent[1].key), null, 'an answer with no verdict tells nothing')
})

test("an answered consult's verdict is kept on its run record, and the card's consults are read in the order they started", () =>
  withTeam(async (dir) => {
    const consult = (n: number) => ({ runId: 'r', taskId: `task_c${n}`, dispatchId: `c${n}`, key: `spec:agent-b-consult-ship-it-r1-${n}`, agent: 'agent-b', kind: 'consult' as const })
    for (const n of [1, 2, 3]) await recordRun(dir, consult(n))
    await recordRun(dir, { runId: 'r', taskId: 'task_other', dispatchId: 'o', key: 'spec:agent-b-consult-other-r1-1', agent: 'agent-b', kind: 'consult' })
    await setRunVerdict(dir, 'task_c1', 'approve')
    await setRunVerdict(dir, 'task_c2', 'request-changes')
    await setRunVerdict(dir, 'task_other', 'request-changes')
    const spec = (n: number) => ({ key: consult(n).key, text: `# t\n\n---\n\n## Question\nrevised: Q${n}\nmore\n\n## Rules\n- x\n`, consultant: 'agent-b', round: 1 })
    const links = consultLinks(await readRuns(dir), [3, 1, 2].map(spec))
    assert.deepEqual(links.map((entry) => [entry.key, entry.question, entry.verdict]), [
      [consult(1).key, 'revised: Q1\nmore', 'approve'],
      [consult(2).key, 'revised: Q2\nmore', 'request-changes'],
      [consult(3).key, 'revised: Q3\nmore', undefined]
    ], 'in the order they started; not answered yet: no verdict')
    assert.match(readFileSync(join(dir, 'state', 'orchestra-runs.json'), 'utf8'), /\}\n$/, 'the runs file ends with a newline')
  }))

function item(patch: Partial<BoardItem> & { key: string }): BoardItem {
  return {
    column: 'In Progress', state: 'working', label: '', priority: 'P2', persona: 'agent-a', name: patch.key, title: patch.key, specFile: null, specModified: null,
    taskId: null, olderTaskIds: [], runId: null, runObjective: null, status: 'dispatched', deps: [], createdAt: null, completedAt: null, time: '', report: null,
    review: null, proposedAssignee: null, proposedReviewer: null, dependsOn: [], waitingFor: [], branch: null, reviews: null, reviewRound: null, reviewer: null,
    ...patch
  }
}

const card = item({ key: 'spec:agent-a-ship-it', specFile: 'tasks/agent-a-ship-it.md', taskId: 'task_1' })
const consultCard = item({
  key: 'spec:agent-b-consult-ship-it-r1-1',
  specFile: 'tasks/agent-b-consult-ship-it-r1-1.md',
  persona: 'agent-b',
  consults: 'tasks/agent-a-ship-it.md',
  consultRound: 1,
  taskId: 'task_2',
  createdAt: '2026-11-09T08:10:00Z',
  completedAt: '2026-11-09T08:20:00Z',
  column: 'Done',
  state: 'consult-done',
  brief: '# Task: Consult\n\n**Consults:** tasks/agent-a-ship-it.md (1)\n**Picked:** Jev 0.82\n\n## Question\nPort 8080?\n\n## Context\n- x',
  report: { outcome: 'succeeded', subject: 'Approve: use 8080', body: 'The gateway proxies it.', filesModified: [] }
})

test('a brokered consult lives inside its task: hidden from the board, in the details, and closed with the card', async () => {
  const all = [card, consultCard]
  assert.equal(ownerOf(consultCard, all)?.key, card.key)
  assert.deepEqual(taskItems(all).map((entry) => entry.key), [card.key])
  assert.equal(ownerOf({ ...consultCard, state: 'failed' }, all), null, 'a failed consult stays a card until it is resolved')
  const runs: RecordedRun[] = [{ runId: 'r', taskId: 'task_3', dispatchId: 'c', key: 'spec:agent-b-consult-ship-it-r1-1', agent: 'agent-b', kind: 'consult', startedAt: '' }]
  assert.deepEqual(cardTaskIds(card, all, runs), ['task_1', 'task_2', 'task_3'])
  const detail = await cardDetail(card, all, { repoRoot: null, runs: [], agents })
  assert.deepEqual(detail.consultTasks?.map((entry) => entry.key), [consultCard.key])
})

test("History shows a consult through the board and one recorded in a report's Consults section", () => {
  const rounds: TaskRound[] = [
    { round: 1, taskId: 'task_1', title: null, status: 'completed', createdAt: '2026-11-09T08:00:00Z', completedAt: '2026-11-09T09:00:00Z', report: null },
    {
      round: 2,
      taskId: 'task_5',
      title: null,
      status: 'completed',
      createdAt: '2026-11-09T10:00:00Z',
      completedAt: '2026-11-09T11:00:00Z',
      report: { outcome: 'succeeded', subject: 'Done', body: '## Summary\nDid it.\n\n## Consults\n- **Agent B**: is the idle-shell rule right? Yes, keep 10 minutes.\n  It matches Orca.\n- Dewi — which colour? The status one.\n\n## Changes\n- a.ts', filesModified: [] }
    }
  ]
  const older = { ...consultCard, key: 'spec:agent-b-consult-ship-it-r1-0', brief: '# Task: Consult\n\n## Question\nPort?', report: { outcome: 'succeeded', subject: 'Request changes: use 8080', body: '', filesModified: [] } }
  const pending = { ...consultCard, key: 'spec:cody-consult-ship-it-r1-2', persona: 'cody', completedAt: null, brief: '**Picked:** suggested by the worker\n\n## Question\nTimeout?', report: null }
  const steps = historySteps({ ...card, rounds, consultTasks: [older, consultCard, pending] }, [...agents, cody])
  const consults = steps.filter((step) => step.title.startsWith('Consulted'))
  assert.deepEqual(consults.map((step) => [step.title, step.aside, step.tone, step.by, step.consult ?? null]), [
    ['Consulted Agent B · round 1', 'Request changes', 'danger', 'Agent A', older.key],
    ['Consulted Agent B · Jev 0.82 · round 1', 'Approve · settled', 'done', 'Agent A', consultCard.key],
    ['Consulted Cody · suggested by the worker · round 1', 'answering', 'note', 'Agent A', pending.key],
    ['Consulted Agent B · round 2', 'in the session', 'note', 'Agent A', null],
    ['Consulted Dewi · round 2', 'in the session', 'note', 'Agent A', null]
  ])
  assert.equal(consults[1].detail, '**Question:** Port 8080?\n\n**Answer:** Approve: use 8080\n\nThe decision is settled.')
  assert.equal(consults[3].detail, '**Agent B**: is the idle-shell rule right? Yes, keep 10 minutes. It matches Orca.')
})

test("a consult reads the card's earlier reports, its reviews and its earlier consults, as the board keeps them", () => {
  const rounds: TaskRound[] = [
    { round: 1, taskId: 'task_1', title: null, status: 'completed', createdAt: '2026-11-09T08:00:00Z', completedAt: '2026-11-09T09:00:00Z', report: { outcome: 'succeeded', subject: 'API on 3000', body: 'Done.', filesModified: ['src/api.ts'] } },
    { round: 2, taskId: 'task_5', title: null, status: 'dispatched', createdAt: '2026-11-09T10:00:00Z', completedAt: null, report: null }
  ]
  const full = { ...card, taskId: 'task_5', rounds }
  const review = item({ key: 'spec:agent-b-review-ship-it', persona: 'agent-b', reviews: 'tasks/agent-a-ship-it.md', reviewRound: 1, taskId: 'task_r', report: { outcome: 'succeeded', subject: 'Request changes: hard-coded port', body: 'src/api.ts:1', filesModified: [] } })
  const all = [full, review, consultCard]
  const history = cardHistoryFor(full, all, { runs: [], agents }, 'task_5')
  assert.deepEqual(history.reports, [{ round: 1, who: 'Agent A', subject: 'API on 3000', body: 'Done.', filesModified: ['src/api.ts'], taskId: 'task_1' }], 'the asking round is left out')
  assert.deepEqual(history.reviews, [{ round: 1, who: 'Agent B', subject: 'Request changes: hard-coded port', body: 'src/api.ts:1' }])
  assert.deepEqual(cardConsults(full, all, agents), [{ round: 1, who: 'Agent B', picked: 'Jev 0.82', question: 'Port 8080?', subject: 'Approve: use 8080', body: 'The gateway proxies it.' }])
  assert.deepEqual(cardConsults(full, all, agents, {}, consultCard.key), [])
})

test("a report's Consults section reads one consult per item, or per paragraph, and none for None", () => {
  assert.deepEqual(reportConsults('**Consults**\nAgent B: one.\n\nAgent Lead: two\nmore.\n\n**Questions**\nx'), [
    { who: 'Agent B', text: 'Agent B: one.' },
    { who: 'Agent Lead', text: 'Agent Lead: two more.' }
  ])
  assert.deepEqual(reportConsults('## Consults\nNone.\n'), [])
  assert.deepEqual(reportConsults('## Summary\nNo consults here.'), [])
  assert.deepEqual(reportConsults(null), [])
})

test('a round 2 that amends round 1 leaves one commit on the branch, and the Report tab still shows a commit for each round', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'orchestra-amend-'))
  const team = join(repo, '.orca-team')
  mkdirSync(team)
  return runWithCleanup(async () => {
    git(repo, ['init', '-q', '-b', 'main'])
    writeFileSync(join(repo, '.gitignore'), '.orca-team/\n')
    writeFileSync(join(repo, 'a.txt'), 'one\n')
    git(repo, ['add', '.'])
    git(repo, ['commit', '-q', '-m', 'Base'], '2026-11-09T07:00:00Z')
    git(repo, ['checkout', '-q', '-b', 'orchestra/agent-a-ship-it'])
    const rounds: TaskRound[] = [
      { round: 1, taskId: 'task_1', title: 'Agent A: Ship it', status: 'completed', createdAt: '2026-11-09T08:00:00Z', completedAt: '2026-11-09T09:00:00Z', report: null },
      { round: 2, taskId: 'task_2', title: 'Agent A: Ship it', status: 'completed', createdAt: '2026-11-09T10:00:00Z', completedAt: '2026-11-09T11:00:00Z', report: null }
    ]
    const shipped = item({ key: 'spec:agent-a-ship-it', specFile: 'tasks/agent-a-ship-it.md', branch: 'orchestra/agent-a-ship-it', column: 'Under Review', state: 'not-reviewed', taskId: 'task_2', olderTaskIds: ['task_1'] })

    writeFileSync(join(repo, 'a.txt'), 'one\ntwo\n')
    git(repo, ['commit', '-q', '-am', 'feat: ship it'], '2026-11-09T08:30:00Z')
    // Round 1 reports: its commit is saved.
    await saveCardHistory(team, { ...shipped, rounds: rounds.slice(0, 1), taskId: 'task_1', olderTaskIds: [] }, { repoRoot: repo, branch: 'orchestra/agent-a-ship-it' })

    writeFileSync(join(repo, 'b.txt'), 'b\n')
    git(repo, ['add', 'b.txt'])
    git(repo, ['commit', '-q', '--amend', '-m', 'feat: ship it with b'], '2026-11-09T10:30:00Z')
    assert.equal(git(repo, ['rev-list', '--count', 'main..orchestra/agent-a-ship-it']), '1', 'one commit on the branch')
    // Round 2 reports: its commit is saved, and round 1 keeps the one saved before.
    await saveCardHistory(team, { ...shipped, rounds }, { repoRoot: repo, branch: 'orchestra/agent-a-ship-it' })
    const saved = JSON.parse(readFileSync(join(team, 'state', 'history', 'agent-a-ship-it.json'), 'utf8')) as { rounds: Array<{ commits: Array<{ subject: string }> }> }
    assert.deepEqual(saved.rounds.map((round) => round.commits.map((commit) => commit.subject)), [['feat: ship it'], ['feat: ship it with b']])

    const detail = await cardDetail({ ...shipped, rounds }, [shipped], { repoRoot: repo, teamFolder: team, runs: [], agents })
    assert.deepEqual(detail.rounds?.map((round) => (round.commits ?? []).map((commit) => `${commit.subject}: ${commit.files.map((file) => file.path).join(', ')}`)), [
      ['feat: ship it: a.txt'],
      ['feat: ship it with b: a.txt, b.txt']
    ])
  }, () => removeTempFolder(repo))
})
