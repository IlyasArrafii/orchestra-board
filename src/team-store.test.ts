import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { rename } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { removeTempFolder, runWithCleanup } from './test-temp-folder'
import { setRenameWholeFileForTests } from './task-actions'
import type { Agent } from './protocol'
import { agentIdAfterSave, DEFAULT_BOARD, normalizeBoard, deleteAgent, deleteTeam, followRename, idFromName, normalizePrompt, normalizeRenamed, PRESET_ROLES, readConfig, readTeamState, renameAgentLines, renamePromptHeading, saveAgent, saveBoard, saveTeam, setTaskListingForTests } from './team-store'
import { steerFile } from './task-actions'

function folder(specName: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'orchestra-team-'))
  mkdirSync(join(dir, 'agents'))
  mkdirSync(join(dir, 'tasks'))
  writeFileSync(join(dir, 'agents', 'agent-a.md'), '# Agent A\n')
  writeFileSync(join(dir, 'tasks', specName), 'spec\n')
  return dir
}

const agent = (patch: Partial<Agent>): Agent => ({ id: 'dewi', name: 'Dewi', role: 'QA Engineer', team: null, agent: 'claude', model: 'claude-opus-5-5', effort: 'high', active: true, color: '#123456', note: '', ...patch })

async function withFolder(run: (dir: string) => Promise<void>, specName = 'agent-a-old-task.md'): Promise<void> {
  const dir = folder(specName)
  return runWithCleanup(async () => {
    await run(dir)
  }, () => removeTempFolder(dir))
}

test('without team.json, agents come from agents/*.md', () =>
  withFolder(async (dir) => {
    const state = await readTeamState(dir)
    assert.deepEqual(state.config.agents.map((entry) => entry.id), ['agent-a'])
    assert.equal(state.prompts.agents['agent-a'], '# Agent A\n')
    assert.equal(state.specCounts['agent-a'], 1)
  }))

test('the spec count ignores case in the owner prefix and Markdown extension', () =>
  withFolder(async (dir) => {
    writeFileSync(join(dir, 'tasks', 'agent-a-plan.MD'), 'spec\n')
    writeFileSync(join(dir, 'tasks', 'agent-a-notes.txt'), 'notes\n')
    mkdirSync(join(dir, 'tasks', 'agent-a-folder.md'))
    assert.equal((await readTeamState(dir)).specCounts['agent-a'], 2)
  }, 'Agent-A-fix.md'))

test('a mixed-case spec filename alone prevents deleting its owner', () =>
  withFolder(async (dir) => {
    await assert.rejects(() => deleteAgent(dir, 'agent-a'), (error) =>
      error instanceof Error && error.message === 'agent-a has 1 spec file(s) in tasks/. Deactivate the agent instead of deleting it.'
    )
    assert.ok((await readConfig(dir)).agents.some((entry) => entry.id === 'agent-a'))
  }, 'Agent-A-fix.md'))

test('renaming an agent moves its unstarted spec with a mixed-case owner prefix', () =>
  withFolder(async (dir) => {
    const [originalAgent] = (await readConfig(dir)).agents
    const heading = `# ${originalAgent.name}`
    const spec = `${heading}\n\n---\n\n# Task: Fix\n`
    writeFileSync(join(dir, 'agents', 'agent-a.md'), `${heading}\n`)
    writeFileSync(join(dir, 'tasks', 'Agent-A-fix.md'), spec)
    const state = await saveAgent(dir, { ...originalAgent, name: 'Agent Z' }, heading, false, new Set(['Agent-A-fix']))
    assert.deepEqual(readdirSync(join(dir, 'tasks')), ['agent-z-fix.md'])
    assert.equal(readFileSync(join(dir, 'tasks', 'agent-z-fix.md'), 'utf8'), spec.replace(heading, '# Agent Z'))
    assert.equal(state.specCounts['agent-z'], 1)
  }, 'Agent-A-fix.md'))

test('renaming an agent refuses an existing spec target with different case', () =>
  withFolder(async (dir) => {
    const [originalAgent] = (await readConfig(dir)).agents
    const target = join(dir, 'tasks', 'Agent-Z-fix.md')
    writeFileSync(target, 'existing spec\n')
    await assert.rejects(
      () => saveAgent(dir, { ...originalAgent, name: 'Agent Z' }, '# Agent Z', false),
      /Renaming agent-a to agent-z would move a spec onto a file that already exists \(tasks\/Agent-A-fix\.md → tasks\/agent-z-fix\.md\)/
    )
    assert.equal(readFileSync(join(dir, 'tasks', 'Agent-A-fix.md'), 'utf8'), 'spec\n')
    assert.equal(readFileSync(target, 'utf8'), 'existing spec\n')
    assert.deepEqual((await readConfig(dir)).agents.map((entry) => entry.id), ['agent-a'])
  }, 'Agent-A-fix.md'))

test('a rename that would move two specs onto one name is refused with both specs named', () =>
  withFolder(async (dir) => {
    const [originalAgent] = (await readConfig(dir)).agents
    writeFileSync(join(dir, 'tasks', 'agent-a-fix.md'), 'spec\n')
    setTaskListingForTests(() => ['agent-a-fix.md', 'Agent-A-fix.md'])
    try {
      await assert.rejects(
        () => saveAgent(dir, { ...originalAgent, name: 'Agent Z' }, '# Agent Z', false),
        (error) => error instanceof Error && error.message === 'Renaming agent-a to agent-z would move more than one spec onto the same name (tasks/Agent-A-fix.md → tasks/agent-z-fix.md, tasks/agent-a-fix.md → tasks/agent-z-fix.md). Rename or remove all but one of them first, or choose another name.'
      )
    } finally {
      setTaskListingForTests()
    }
    assert.deepEqual((await readConfig(dir)).agents.map((entry) => entry.id), ['agent-a'])
    assert.deepEqual(readdirSync(join(dir, 'tasks')).sort(), ['agent-a-fix.md', 'agent-a-old-task.md'])
  }))

test('two specs that would move onto a name an existing file holds are both named in the existing-file refusal', () =>
  withFolder(async (dir) => {
    const [originalAgent] = (await readConfig(dir)).agents
    writeFileSync(join(dir, 'tasks', 'agent-z-fix.md'), 'left behind\n')
    setTaskListingForTests(() => ['agent-a-fix.md', 'Agent-A-fix.md', 'agent-z-fix.md'])
    try {
      await assert.rejects(
        () => saveAgent(dir, { ...originalAgent, name: 'Agent Z' }, '# Agent Z', false),
        (error) => error instanceof Error && error.message === 'Renaming agent-a to agent-z would move a spec onto a file that already exists (tasks/Agent-A-fix.md → tasks/agent-z-fix.md, tasks/agent-a-fix.md → tasks/agent-z-fix.md). Rename or remove that file first, or choose another name.'
      )
    } finally {
      setTaskListingForTests()
    }
    assert.deepEqual((await readConfig(dir)).agents.map((entry) => entry.id), ['agent-a'])
    assert.equal(readFileSync(join(dir, 'tasks', 'agent-z-fix.md'), 'utf8'), 'left behind\n')
  }))

test('a rename that would both share a name and move a spec onto an existing file holds both refusals, the existing-file one first', () =>
  withFolder(async (dir) => {
    const [originalAgent] = (await readConfig(dir)).agents
    writeFileSync(join(dir, 'tasks', 'agent-z-plan.md'), 'left behind\n')
    setTaskListingForTests(() => ['agent-a-fix.md', 'Agent-A-fix.md', 'agent-a-plan.md', 'agent-z-plan.md'])
    try {
      await assert.rejects(
        () => saveAgent(dir, { ...originalAgent, name: 'Agent Z' }, '# Agent Z', false),
        (error) => error instanceof Error && error.message === 'Renaming agent-a to agent-z would move a spec onto a file that already exists (tasks/agent-a-plan.md → tasks/agent-z-plan.md). Rename or remove that file first, or choose another name. Renaming agent-a to agent-z would move more than one spec onto the same name (tasks/Agent-A-fix.md → tasks/agent-z-fix.md, tasks/agent-a-fix.md → tasks/agent-z-fix.md). Rename or remove all but one of them first, or choose another name.'
      )
    } finally {
      setTaskListingForTests()
    }
    assert.deepEqual((await readConfig(dir)).agents.map((entry) => entry.id), ['agent-a'])
  }))

test('each group of specs that would share a name is listed apart, the specs sorted by name', () =>
  withFolder(async (dir) => {
    const [originalAgent] = (await readConfig(dir)).agents
    setTaskListingForTests(() => ['agent-a-fix.md', 'Agent-A-fix.md', 'agent-a-plan.md', 'Agent-A-plan.md'])
    try {
      await assert.rejects(
        () => saveAgent(dir, { ...originalAgent, name: 'Agent Z' }, '# Agent Z', false),
        (error) => error instanceof Error && error.message === 'Renaming agent-a to agent-z would move more than one spec onto the same name (tasks/Agent-A-fix.md → tasks/agent-z-fix.md, tasks/agent-a-fix.md → tasks/agent-z-fix.md; tasks/Agent-A-plan.md → tasks/agent-z-plan.md, tasks/agent-a-plan.md → tasks/agent-z-plan.md). Rename or remove all but one of them first, or choose another name.'
      )
    } finally {
      setTaskListingForTests()
    }
  }))

test('teams and agents save to team.json and their prompt files', () =>
  withFolder(async (dir) => {
    await saveTeam(dir, { id: 'qa', name: 'QA', description: 'Testing' }, 'Write tests first.', true)
    const state = await saveAgent(dir, agent({ team: 'qa' }), '# Dewi — QA\n\nYou test things.', true)
    assert.deepEqual(state.config.agents.map((entry) => entry.id), ['agent-a', 'dewi'])
    assert.equal(readFileSync(join(dir, 'agents', 'dewi.md'), 'utf8'), '# Dewi — QA\n\nYou test things.\n')
    assert.equal(readFileSync(join(dir, 'teams', 'qa.md'), 'utf8'), 'Write tests first.\n')
    const saved = JSON.parse(readFileSync(join(dir, 'team.json'), 'utf8'))
    assert.equal(saved.agents[1].effort, 'high')
  }))

test('validation refuses bad ids, unknown teams, effort without a model, and bad agent ids', () =>
  withFolder(async (dir) => {
    await assert.rejects(() => saveAgent(dir, agent({ id: 'Bad Id' }), '', true), /ID must start/)
    await assert.rejects(() => saveAgent(dir, agent({ team: 'nope' }), '', true), /does not exist/)
    await assert.rejects(() => saveAgent(dir, agent({ model: null }), '', true), /Effort needs a model/)
    await assert.rejects(() => saveAgent(dir, agent({ agent: 'Not An Agent' }), '', true), /Orca agent id/)
    await assert.rejects(() => saveAgent(dir, agent({ id: 'agent-a' }), '', true), /already exists/)
    await assert.rejects(() => saveAgent(dir, agent({ id: 'ghost' }), '', false), /no agent/)
  }))

test('a new agent gets its ID from its name, a palette colour, and its role joins the role list', () =>
  withFolder(async (dir) => {
    const state = await saveAgent(dir, agent({ id: '', name: 'Dewi Lestari', role: 'Release Manager', color: '' }), 'Line\n---\nmore', true)
    const dewi = state.config.agents.find((entry) => entry.name === 'Dewi Lestari')
    assert.equal(dewi?.id, 'dewi-lestari')
    assert.match(dewi?.color ?? '', /^#[0-9a-f]{6}$/)
    assert.ok(state.config.roles.includes('Release Manager'))
    assert.ok(PRESET_ROLES.every((role) => state.config.roles.includes(role)))
    assert.equal(readFileSync(join(dir, 'agents', 'dewi-lestari.md'), 'utf8'), 'Line\n***\nmore\n', 'a --- line becomes ***')
    assert.equal(idFromName('Dewi Lestari', ['dewi-lestari']), 'dewi-lestari-2')
    assert.equal(normalizePrompt('a\r\n---\r\nb'), 'a\n***\nb')
    const edited = await saveAgent(dir, { ...dewi, role: 'QA Lead' } as Agent, 'Line', false)
    assert.equal(edited.config.agents.find((entry) => entry.id === 'dewi-lestari')?.color, dewi?.color, 'editing keeps the colour')
  }))

test('renaming an agent gives it a new ID and moves its prompt, specs, run records, histories and the review links of specs not started', () =>
  withFolder(async (dir) => {
    await saveAgent(dir, agent({ id: '', name: 'Krisna', role: 'Lead' }), '# Krisna', true)
    await saveAgent(dir, agent({ id: '', name: 'Agent Archive', role: 'Reviewer' }), '# Agent Archive', true)
    writeFileSync(join(dir, 'tasks', 'krisna-plan.md'), '# Krisna\n\n---\n\n# Task: Plan\n')
    const startedReview = '# Agent Archive\n\n---\n\n# Review: Plan\n\n**Reviews:** tasks/krisna-plan.md (round 1)\n'
    const openReview = '# Agent Archive\n\n---\n\n# Review: Plan\n\n**Reviews:** tasks/krisna-plan.md (round 2)\n'
    const ownReview = '# Krisna\n\n---\n\n# Review: Plan\n\n**Reviews:** tasks/krisna-plan.md (round 3)\n'
    writeFileSync(join(dir, 'tasks', 'agent-archive-review-krisna-plan.md'), startedReview)
    writeFileSync(join(dir, 'tasks', 'agent-archive-review-krisna-plan-r2.md'), openReview)
    writeFileSync(join(dir, 'tasks', 'krisna-check.md'), ownReview)
    mkdirSync(join(dir, 'state'))
    const run = (key: string, agentId: string) => ({ runId: 'r', taskId: `t-${key}`, dispatchId: 'd', key: `spec:${key}`, agent: agentId, kind: 'work', startedAt: 'x' })
    writeFileSync(join(dir, 'state', 'orchestra-runs.json'), JSON.stringify({ runs: [run('krisna-plan', 'krisna'), run('agent-archive-review-krisna-plan', 'agent-archive')] }))
    // A cleaned-up card's commits; a history whose new name is taken stays where it is.
    mkdirSync(join(dir, 'state', 'history'))
    writeFileSync(join(dir, 'state', 'history', 'krisna-plan.json'), '{"plan":1}')
    writeFileSync(join(dir, 'state', 'history', 'krisna-check.json'), '{"check":1}')
    writeFileSync(join(dir, 'state', 'history', 'agent-lead-santoso-check.json'), '{"taken":1}')
    const before = (await readTeamState(dir)).config.agents.find((entry) => entry.id === 'krisna') as Agent
    assert.equal(agentIdAfterSave((await readTeamState(dir)).config, { ...before, name: 'Agent Lead Santoso' }, false), 'agent-lead-santoso')
    // agent-archive-review-krisna-plan is listed as not started, but a run record says Orca has it.
    const notStarted = new Set(['agent-archive-review-krisna-plan', 'agent-archive-review-krisna-plan-r2', 'krisna-check'])
    const state = await saveAgent(dir, { ...before, name: 'Agent Lead Santoso' }, '# Agent Lead', false, notStarted)
    assert.deepEqual(state.config.agents.map((entry) => entry.id), ['agent-a', 'agent-lead-santoso', 'agent-archive'])
    assert.equal(state.config.agents[1].color, before.color, 'a rename keeps the colour')
    assert.ok(!existsSync(join(dir, 'agents', 'krisna.md')), 'the old prompt file is gone')
    assert.equal(readFileSync(join(dir, 'agents', 'agent-lead-santoso.md'), 'utf8'), '# Agent Lead\n')
    assert.deepEqual(readdirSync(join(dir, 'tasks')).sort(), ['agent-a-old-task.md', 'agent-archive-review-krisna-plan-r2.md', 'agent-archive-review-krisna-plan.md', 'agent-lead-santoso-check.md', 'agent-lead-santoso-plan.md'])
    assert.equal(readFileSync(join(dir, 'tasks', 'agent-archive-review-krisna-plan.md'), 'utf8'), startedReview, 'a review in Orca keeps its text; team.json renamed still reaches the card')
    assert.equal(readFileSync(join(dir, 'tasks', 'agent-archive-review-krisna-plan-r2.md'), 'utf8'), openReview.replace('tasks/krisna-plan.md', 'tasks/agent-lead-santoso-plan.md'))
    assert.equal(
      readFileSync(join(dir, 'tasks', 'agent-lead-santoso-check.md'), 'utf8'),
      ownReview.replace('# Krisna', '# Agent Lead Santoso').replace('tasks/krisna-plan.md', 'tasks/agent-lead-santoso-plan.md'),
      "the agent's own moved spec is looked up by its name before the move"
    )
    const runs = JSON.parse(readFileSync(join(dir, 'state', 'orchestra-runs.json'), 'utf8')).runs
    assert.deepEqual([runs[0].key, runs[0].agent], ['spec:agent-lead-santoso-plan', 'agent-lead-santoso'])
    assert.deepEqual(readdirSync(join(dir, 'state', 'history')).sort(), ['agent-lead-santoso-check.json', 'agent-lead-santoso-plan.json', 'krisna-check.json'])
    assert.equal(readFileSync(join(dir, 'state', 'history', 'agent-lead-santoso-plan.json'), 'utf8'), '{"plan":1}')
    assert.equal(readFileSync(join(dir, 'state', 'history', 'agent-lead-santoso-check.json'), 'utf8'), '{"taken":1}', 'an existing history is never overwritten')
    assert.equal(state.specCounts['agent-lead-santoso'], 2, 'a dashed ID still owns its specs')
    const same = await saveAgent(dir, { ...state.config.agents[1], name: 'Agent Lead santoso', role: 'Lead Engineer' }, '# Agent Lead', false)
    assert.ok(same.config.agents.some((entry) => entry.id === 'agent-lead-santoso'), 'a name with the same slug keeps the ID')
  }))

/** A steers/ file for `key`, written as a steer writes it: `steerFile` with the stamp's own date. */
function keepSteer(dir: string, key: string, stamp: string, text: string): string {
  const file = steerFile(dir, key, new Date(`${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}T${stamp.slice(9, 11)}:${stamp.slice(11, 13)}:${stamp.slice(13, 15)}Z`))
  mkdirSync(join(dir, 'state', 'steers'), { recursive: true })
  writeFileSync(file, text)
  return file
}

test("renaming an agent moves its cards' long steer updates to their new spec names, keeping their stamps and content", () =>
  withFolder(async (dir) => {
    const first = keepSteer(dir, 'spec:agent-a-fix', '20261118T103000Z', 'First update.\n')
    const second = keepSteer(dir, 'spec:agent-a-fix', '20261118T104500Z', 'Second update.\n')
    const other = keepSteer(dir, 'spec:agent-b-fix', '20261118T103000Z', 'Another agent.\n')
    const before = (await readConfig(dir)).agents[0]
    await saveAgent(dir, { ...before, name: 'Agent Z' }, '# Agent Z', false)
    assert.ok(!existsSync(first) && !existsSync(second), 'no steer file stays under the old spec name')
    assert.equal(readFileSync(join(dir, 'state', 'steers', 'agent-z-fix-20261118T103000Z.md'), 'utf8'), 'First update.\n')
    assert.equal(readFileSync(join(dir, 'state', 'steers', 'agent-z-fix-20261118T104500Z.md'), 'utf8'), 'Second update.\n')
    assert.equal(readFileSync(other, 'utf8'), 'Another agent.\n', "another agent's steer file stays where it is")
  }, 'agent-a-fix.md'))

test("a rename sends each steer file to its own card when one spec name begins another's", () =>
  withFolder(async (dir) => {
    writeFileSync(join(dir, 'tasks', 'agent-a-fix-again.md'), '# Task: Again\n')
    keepSteer(dir, 'spec:agent-a-fix', '20261118T103000Z', 'The first card.\n')
    keepSteer(dir, 'spec:agent-a-fix-again', '20261118T103000Z', 'The second card.\n')
    const before = (await readConfig(dir)).agents[0]
    await saveAgent(dir, { ...before, name: 'Agent Z' }, '# Agent Z', false)
    assert.deepEqual(readdirSync(join(dir, 'state', 'steers')).sort(), ['agent-z-fix-20261118T103000Z.md', 'agent-z-fix-again-20261118T103000Z.md'])
    assert.equal(readFileSync(join(dir, 'state', 'steers', 'agent-z-fix-20261118T103000Z.md'), 'utf8'), 'The first card.\n')
    assert.equal(readFileSync(join(dir, 'state', 'steers', 'agent-z-fix-again-20261118T103000Z.md'), 'utf8'), 'The second card.\n')
  }, 'agent-a-fix.md'))

test("a steer file whose new name is taken stays, keeps both files' content, and the rename goes on with the log", () =>
  withFolder(async (dir) => {
    const kept = keepSteer(dir, 'spec:agent-a-fix', '20261118T103000Z', 'The old card.\n')
    const taken = keepSteer(dir, 'spec:agent-z-fix', '20261118T103000Z', 'The new card.\n')
    const logs: string[] = []
    const before = (await readConfig(dir)).agents[0]
    const state = await saveAgent(dir, { ...before, name: 'Agent Z' }, '# Agent Z', false, new Set(), (line) => logs.push(line))
    assert.deepEqual(state.config.agents.map((entry) => entry.id), ['agent-z'])
    assert.ok(existsSync(join(dir, 'tasks', 'agent-z-fix.md')), 'the spec moved')
    assert.ok(existsSync(kept), 'the old steer file stays')
    assert.equal(readFileSync(kept, 'utf8'), 'The old card.\n')
    assert.equal(readFileSync(taken, 'utf8'), 'The new card.\n', 'the taken file keeps its content')
    assert.deepEqual(logs, ['state/steers/agent-a-fix-20261118T103000Z.md stays: state/steers/agent-z-fix-20261118T103000Z.md is there already.'])
  }, 'agent-a-fix.md'))

test('a rename with no state/steers/ folder completes without a steer log line', () =>
  withFolder(async (dir) => {
    const logs: string[] = []
    const before = (await readConfig(dir)).agents[0]
    const state = await saveAgent(dir, { ...before, name: 'Agent Z' }, '# Agent Z', false, new Set(), (line) => logs.push(line))
    assert.deepEqual(state.config.agents.map((entry) => entry.id), ['agent-z'])
    assert.ok(existsSync(join(dir, 'tasks', 'agent-z-fix.md')))
    assert.ok(!existsSync(join(dir, 'state', 'steers')))
    assert.deepEqual(logs.filter((line) => line.includes('state/steers/')), [])
  }, 'agent-a-fix.md'))

test('a rename with a state/steers/ that cannot be listed logs it and completes', () =>
  withFolder(async (dir) => {
    mkdirSync(join(dir, 'state'))
    writeFileSync(join(dir, 'state', 'steers'), 'not a folder\n')
    const logs: string[] = []
    const before = (await readConfig(dir)).agents[0]
    const state = await saveAgent(dir, { ...before, name: 'Agent Z' }, '# Agent Z', false, new Set(), (line) => logs.push(line))
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'team.json'), 'utf8')).agents.map((entry: Agent) => entry.id), ['agent-z'], 'team.json names the new ID')
    assert.deepEqual(state.config.agents.map((entry) => entry.id), ['agent-z'])
    assert.ok(existsSync(join(dir, 'tasks', 'agent-z-fix.md')), 'the spec moved to its new name')
    assert.ok(!existsSync(join(dir, 'tasks', 'agent-a-fix.md')), 'no spec stays under the old name')
    assert.ok(!existsSync(join(dir, 'agents', 'agent-a.md')), 'the old prompt file is gone')
    assert.equal(readFileSync(join(dir, 'state', 'steers'), 'utf8'), 'not a folder\n', 'the file state/steers stays as it is')
    assert.equal(logs.length, 1, 'one log line for the listing error')
    assert.match(logs[0], /^state\/steers\/ could not be listed \(ENOTDIR: not a directory, scandir .*\), so the steer files there keep their old names\.$/)
  }, 'agent-a-fix.md'))

test('an agent with specs cannot be deleted; one without goes, its prompt to .trash', () =>
  withFolder(async (dir) => {
    await assert.rejects(() => deleteAgent(dir, 'agent-a'), /Deactivate the agent/)
    await saveAgent(dir, agent({}), '# Dewi\n', true)
    const state = await deleteAgent(dir, 'dewi')
    assert.deepEqual(state.config.agents.map((entry) => entry.id), ['agent-a'])
    assert.ok(!existsSync(join(dir, 'agents', 'dewi.md')))
    assert.equal(readdirSync(join(dir, 'agents', '.trash')).length, 1)
  }))

test('a spec left under an old ID counts as the renamed agent, counts once in the state and blocks the delete', () =>
  withFolder(async (dir) => {
    await saveAgent(dir, agent({ id: '', name: 'Agent Archive' }), '# Agent Archive', true)
    const archive = (await readConfig(dir)).agents.find((entry) => entry.id === 'agent-archive') as Agent
    await saveAgent(dir, { ...archive, name: 'Agent B' }, '# Agent Archive', false)
    // A rename that could not move a file leaves its spec under the old ID.
    writeFileSync(join(dir, 'tasks', 'agent-archive-plan.md'), '# Task: Plan\n')
    const state = await readTeamState(dir)
    assert.equal(state.specCounts['agent-b'], 1, 'the leftover is the renamed agent\'s card')
    await assert.rejects(() => deleteAgent(dir, 'agent-b'), /agent-b has 1 spec file\(s\) in tasks\/\. Deactivate the agent instead/)
    const saved = JSON.parse(readFileSync(join(dir, 'team.json'), 'utf8'))
    assert.ok(saved.agents.some((entry: Agent) => entry.id === 'agent-b'), 'a refused delete keeps the agent')
    assert.deepEqual(saved.renamed, { 'agent-archive': 'agent-b' }, 'and its renamed entry')
  }))

test('a spec that starts with both a current ID and a longer old one counts as the current agent', () =>
  withFolder(async (dir) => {
    writeFileSync(
      join(dir, 'team.json'),
      JSON.stringify({
        version: 1,
        roles: [],
        teams: [],
        agents: [
          { id: 'ana', name: 'Ana', role: 'Engineer' },
          { id: 'bea', name: 'Bea', role: 'Engineer' }
        ],
        renamed: { 'ana-archive': 'bea' }
      })
    )
    writeFileSync(join(dir, 'tasks', 'ana-archive-plan.md'), '# Task: Plan\n')
    const state = await readTeamState(dir)
    assert.equal(state.specCounts['ana'], 1, 'current IDs come first, also when an old ID is longer')
    assert.equal(state.specCounts['bea'], undefined)
  }))

test('a team with members cannot be deleted, and an empty team prompt leaves no file', () =>
  withFolder(async (dir) => {
    await saveTeam(dir, { id: 'qa', name: 'QA', description: '' }, '', true)
    assert.ok(!existsSync(join(dir, 'teams', 'qa.md')))
    await saveAgent(dir, agent({ team: 'qa' }), '# Dewi\n', true)
    await assert.rejects(() => deleteTeam(dir, 'qa'), /Move Dewi/)
  }))

test('a rename rewrites the Assignee and Reviewer lines of specs not started, and leaves started specs byte for byte', () =>
  withFolder(async (dir) => {
    await saveAgent(dir, agent({ id: '', name: 'Agent Archive', role: 'Principal Software Engineer' }), '# Agent Archive — Principal Software Engineer\n\nYou review.', true)
    const open = '# Agent A\n\n---\n\n# Task: Plan\n\n**Priority:** P1\n**Assignee:** Agent Archive\n**Reviewer:** agent-archive\n\nPlan.\n\n## Review\n**Reviewer:** agent-archive stays in the review\n'
    const started = '# Agent A\r\n\r\n---\r\n\r\n# Task: Ship\r\n\r\n**Reviewer:** agent-archive\r\n'
    const recorded = '# Agent A\n\n---\n\n# Task: Run\n\n**Reviewer:** agent-archive\n'
    writeFileSync(join(dir, 'tasks', 'agent-a-plan.md'), open)
    writeFileSync(join(dir, 'tasks', 'agent-a-ship.md'), started)
    writeFileSync(join(dir, 'tasks', 'agent-a-run.md'), recorded)
    mkdirSync(join(dir, 'state'))
    writeFileSync(join(dir, 'state', 'orchestra-runs.json'), JSON.stringify({ runs: [{ runId: 'r', taskId: 't1', dispatchId: 'd', key: 'spec:agent-a-run', agent: 'agent-a', kind: 'work', startedAt: 'x' }] }))
    const agentArchive = (await readConfig(dir)).agents.find((entry) => entry.id === 'agent-archive') as Agent
    // agent-a-run is listed as not started, but a run record says Orca has it.
    const state = await saveAgent(dir, { ...agentArchive, name: 'Agent B' }, '# Agent Archive — Principal Software Engineer\n\nYou review.', false, new Set(['agent-a-plan', 'agent-a-run']))
    assert.equal(readFileSync(join(dir, 'tasks', 'agent-a-plan.md'), 'utf8'), open.replace('**Assignee:** Agent Archive', '**Assignee:** Agent B').replace('**Reviewer:** agent-archive\n\nPlan', '**Reviewer:** agent-b\n\nPlan'))
    assert.equal(readFileSync(join(dir, 'tasks', 'agent-a-ship.md'), 'utf8'), started)
    assert.equal(readFileSync(join(dir, 'tasks', 'agent-a-run.md'), 'utf8'), recorded)
    assert.equal(readFileSync(join(dir, 'agents', 'agent-b.md'), 'utf8'), '# Agent B — Principal Software Engineer\n\nYou review.\n')
    assert.deepEqual(state.config.renamed, { 'agent-archive': 'agent-b' })
  }))

test('a spec the rename cannot write is logged and skipped, and the agent still moves', () =>
  withFolder(async (dir) => {
    await saveAgent(dir, agent({ id: '', name: 'Agent Archive', role: 'Principal Software Engineer' }), '# Agent Archive', true)
    const locked = join(dir, 'tasks', 'agent-a-plan.md')
    const plan = '# Agent A\n\n---\n\n# Task: Plan\n\n**Reviewer:** agent-archive\n'
    const own = '# Agent Archive\n\n---\n\n# Task: Check\n\n**Reviewer:** agent-a\n'
    writeFileSync(locked, plan)
    writeFileSync(join(dir, 'tasks', 'agent-a-run.md'), plan)
    writeFileSync(join(dir, 'tasks', 'agent-archive-check.md'), own)
    const logs: string[] = []
    setRenameWholeFileForTests(async (from, to) => {
      if (to === locked) throw new Error('spec could not be replaced')
      await rename(from, to)
    })
    try {
      const agentArchive = (await readConfig(dir)).agents.find((entry) => entry.id === 'agent-archive') as Agent
      const state = await saveAgent(dir, { ...agentArchive, name: 'Agent B' }, '# Agent Archive', false, new Set(['agent-a-plan', 'agent-a-run', 'agent-archive-check']), (message) => logs.push(message))
      assert.equal(logs.length, 1)
      assert.match(logs[0], /^Rename Agent Archive → Agent B: tasks\/agent-a-plan\.md keeps its old Assignee and Reviewer lines \(/)
      assert.equal(readFileSync(locked, 'utf8'), plan)
      assert.equal(readFileSync(join(dir, 'tasks', 'agent-a-run.md'), 'utf8'), plan.replace('agent-archive', 'agent-b'), 'the other specs are still rewritten')
      assert.ok(!existsSync(join(dir, 'tasks', 'agent-archive-check.md')))
      assert.equal(readFileSync(join(dir, 'tasks', 'agent-b-check.md'), 'utf8'), own.replace('# Agent Archive', '# Agent B'))
      assert.ok(existsSync(join(dir, 'agents', 'agent-b.md')) && !existsSync(join(dir, 'agents', 'agent-archive.md')))
      assert.deepEqual(state.config.renamed, { 'agent-archive': 'agent-b' })
    } finally {
      setRenameWholeFileForTests()
    }
  }))

test('renaming twice resolves both old IDs to the last one; deleting the agent drops its entries, and a new agent does not take an old ID', () =>
  withFolder(async (dir) => {
    await saveAgent(dir, agent({ id: '', name: 'Ana' }), '# Ana', true)
    const ana = (await readConfig(dir)).agents.find((entry) => entry.id === 'ana') as Agent
    await saveAgent(dir, { ...ana, name: 'Bea' }, '# Ana', false)
    const bea = (await readConfig(dir)).agents.find((entry) => entry.id === 'bea') as Agent
    const twice = await saveAgent(dir, { ...bea, name: 'Cici' }, '# Bea', false)
    assert.deepEqual(twice.config.renamed, { ana: 'cici', bea: 'cici' })
    assert.equal(readFileSync(join(dir, 'agents', 'cici.md'), 'utf8'), '# Cici\n')
    const back = await saveAgent(dir, { ...(twice.config.agents.find((entry) => entry.id === 'cici') as Agent), name: 'Ana' }, '# Cici', false)
    assert.deepEqual(back.config.renamed, { bea: 'ana', cici: 'ana' }, 'renaming back to an old ID drops its entry')
    const deleted = await deleteAgent(dir, 'ana')
    assert.deepEqual(deleted.config.renamed, {})
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'team.json'), 'utf8')).renamed, {})
    await saveAgent(dir, agent({ id: '', name: 'Dodi' }), '# Dodi', true)
    const dodi = (await readConfig(dir)).agents.find((entry) => entry.id === 'dodi') as Agent
    await saveAgent(dir, { ...dodi, name: 'Eka' }, '# Dodi', false)
    const fresh = await saveAgent(dir, agent({ id: '', name: 'Dodi' }), '# Dodi', true)
    assert.ok(fresh.config.agents.some((entry) => entry.id === 'dodi-2'), 'dodi still leads to Eka, so the new Dodi gets dodi-2')
    assert.deepEqual(fresh.config.renamed, { dodi: 'eka' })
  }))

test('an old ID stays taken: a new or renamed agent with that name gets a suffix, and the started links keep reaching the renamed agent', () =>
  withFolder(async (dir) => {
    await saveAgent(dir, agent({ id: '', name: 'Agent Archive' }), '# Agent Archive', true)
    const agentArchive = (await readConfig(dir)).agents.find((entry) => entry.id === 'agent-archive') as Agent
    await saveAgent(dir, { ...agentArchive, name: 'Agent B' }, '# Agent Archive', false)
    const config = await readConfig(dir)
    assert.equal(agentIdAfterSave(config, agent({ id: '', name: 'Agent Archive' }), true), 'agent-archive-2')
    const agentA = config.agents.find((entry) => entry.id === 'agent-a') as Agent
    const moved = await saveAgent(dir, { ...agentA, name: 'Agent Archive' }, '# Agent A', false)
    assert.deepEqual(moved.config.agents.map((entry) => entry.id), ['agent-archive-2', 'agent-b'])
    assert.deepEqual(moved.config.renamed, { 'agent-archive': 'agent-b', 'agent-a': 'agent-archive-2' })
    assert.ok(existsSync(join(dir, 'tasks', 'agent-archive-2-old-task.md')))
    const agentB = moved.config.agents.find((entry) => entry.id === 'agent-b') as Agent
    assert.equal(agentIdAfterSave(moved.config, { ...agentB, name: 'Agent Archive' }, false), 'agent-archive', 'the agent an old ID leads to may take it back')
  }))

test('a Reviews link the rename cannot rewrite is logged and skipped, and the agent, its run records and its prompt still move', () =>
  withFolder(async (dir) => {
    await saveAgent(dir, agent({ id: '', name: 'Krisna' }), '# Krisna', true)
    await saveAgent(dir, agent({ id: '', name: 'Agent Archive' }), '# Agent Archive', true)
    writeFileSync(join(dir, 'tasks', 'krisna-plan.md'), '# Krisna\n\n---\n\n# Task: Plan\n')
    const review = '# Agent Archive\n\n---\n\n# Review: Plan\n\n**Reviews:** tasks/krisna-plan.md (round 2)\n'
    const locked = join(dir, 'tasks', 'agent-archive-review-krisna-plan-r2.md')
    writeFileSync(locked, review)
    writeFileSync(join(dir, 'tasks', 'agent-archive-review-krisna-plan-r3.md'), review.replace('round 2', 'round 3'))
    mkdirSync(join(dir, 'state'))
    writeFileSync(join(dir, 'state', 'orchestra-runs.json'), JSON.stringify({ runs: [{ runId: 'r', taskId: 't', dispatchId: 'd', key: 'spec:krisna-plan', agent: 'krisna', kind: 'work', startedAt: 'x' }] }))
    const logs: string[] = []
    setRenameWholeFileForTests(async (from, to) => {
      if (to === locked) throw new Error('spec could not be replaced')
      await rename(from, to)
    })
    try {
      const krisna = (await readConfig(dir)).agents.find((entry) => entry.id === 'krisna') as Agent
      const notStarted = new Set(['agent-archive-review-krisna-plan-r2', 'agent-archive-review-krisna-plan-r3'])
      const state = await saveAgent(dir, { ...krisna, name: 'Agent Lead' }, '# Krisna', false, notStarted, (message) => logs.push(message))
      assert.equal(logs.length, 1)
      assert.match(logs[0], /^Rename krisna → agent-lead: tasks\/agent-archive-review-krisna-plan-r2\.md keeps its old Reviews link \(/)
      assert.equal(readFileSync(locked, 'utf8'), review)
      assert.equal(readFileSync(join(dir, 'tasks', 'agent-archive-review-krisna-plan-r3.md'), 'utf8'), review.replace('round 2', 'round 3').replace('krisna-plan', 'agent-lead-plan'), 'the other links are still rewritten')
      const runs = JSON.parse(readFileSync(join(dir, 'state', 'orchestra-runs.json'), 'utf8')).runs
      assert.deepEqual([runs[0].key, runs[0].agent], ['spec:agent-lead-plan', 'agent-lead'])
      assert.ok(existsSync(join(dir, 'agents', 'agent-lead.md')) && !existsSync(join(dir, 'agents', 'krisna.md')))
      assert.deepEqual(state.config.renamed, { krisna: 'agent-lead' })
    } finally {
      setRenameWholeFileForTests()
    }
  }))

test('a rename that would move a spec onto an existing file is refused before anything changes', () =>
  withFolder(async (dir) => {
    await saveAgent(dir, agent({ id: '', name: 'Krisna' }), '# Krisna', true)
    writeFileSync(join(dir, 'tasks', 'krisna-plan.md'), 'mine\n')
    writeFileSync(join(dir, 'tasks', 'agent-lead-plan.md'), 'left behind\n')
    const teamJson = readFileSync(join(dir, 'team.json'), 'utf8')
    const krisna = (await readConfig(dir)).agents.find((entry) => entry.id === 'krisna') as Agent
    await assert.rejects(
      () => saveAgent(dir, { ...krisna, name: 'Agent Lead' }, '# Agent Lead', false),
      /Renaming krisna to agent-lead would move a spec onto a file that already exists \(tasks\/krisna-plan\.md → tasks\/agent-lead-plan\.md\)/
    )
    assert.equal(readFileSync(join(dir, 'team.json'), 'utf8'), teamJson)
    assert.equal(readFileSync(join(dir, 'agents', 'krisna.md'), 'utf8'), '# Krisna\n')
    assert.ok(!existsSync(join(dir, 'agents', 'agent-lead.md')))
    assert.equal(readFileSync(join(dir, 'tasks', 'krisna-plan.md'), 'utf8'), 'mine\n')
    assert.equal(readFileSync(join(dir, 'tasks', 'agent-lead-plan.md'), 'utf8'), 'left behind\n')
  }))

test('the rename map keeps only entries that lead to an agent, and follows a chain', () => {
  const agents = [{ id: 'agent-b' }, { id: 'agent-a' }]
  assert.deepEqual(normalizeRenamed({ 'agent-archive': 'agent-b', Old: 'AGENT-B', gone: 'nobody', 'agent-a': 'agent-b', 'bad id': 'agent-b' }, agents), { 'agent-archive': 'agent-b', old: 'agent-b' })
  assert.deepEqual(normalizeRenamed(['agent-archive'], agents), {})
  assert.deepEqual(followRename({ a: 'b' }, 'b', 'c'), { a: 'c', b: 'c' })
  assert.deepEqual(followRename({ a: 'b' }, 'b', 'a'), { b: 'a' })
})

test('rename hooks observe only committed agent IDs and successfully moved specs', () =>
  withFolder(async (dir) => {
    const worker = agent({ id: 'worker', name: 'Worker' })
    await saveAgent(dir, worker, '# Worker', true)
    const tasks = join(dir, 'tasks')
    writeFileSync(join(tasks, 'worker-first.md'), 'first\n')
    writeFileSync(join(tasks, 'worker-second.md'), 'second\n')
    const moves: Array<{ from: string; to: string; text: string }> = []
    let renamed: Record<string, string> = {}
    let remaining = ''
    const logs: string[] = []
    await assert.rejects(
      () =>
        saveAgent(dir, { ...worker, name: 'New Worker' }, '# Worker', false, new Set(), (line) => logs.push(line), {
          agent: async (from, to) => {
            renamed = (await readConfig(dir)).renamed
            assert.deepEqual([from, to], [['worker'], 'new-worker'])
          },
          spec: async (from, to) => {
            moves.push({ from, to, text: readFileSync(join(tasks, `${to}.md`), 'utf8') })
            remaining = from === 'worker-first' ? 'second' : 'first'
            mkdirSync(join(tasks, `new-worker-${remaining}.md`))
            throw new Error('waiting records unavailable')
          }
        }),
      /rename/
    )
    assert.deepEqual(renamed, { worker: 'new-worker' })
    const moved = remaining === 'second' ? 'first' : 'second'
    assert.deepEqual(moves, [{ from: `worker-${moved}`, to: `new-worker-${moved}`, text: `${moved}\n` }])
    assert.equal(readFileSync(join(tasks, `worker-${remaining}.md`), 'utf8'), `${remaining}\n`)
    assert.match(logs[0] ?? '', /waiting records unavailable/)
  }))

test('only the first heading of a prompt takes the new name, and only when it names the old one', () => {
  assert.equal(renamePromptHeading('# Agent Archive — Principal Software Engineer\n\nAgent Archive reviews.', 'Agent Archive', 'Agent B'), '# Agent B — Principal Software Engineer\n\nAgent Archive reviews.')
  assert.equal(renamePromptHeading('# Agent Archive\nYou review.', 'Agent Archive', 'Agent B'), '# Agent B\nYou review.')
  assert.equal(renamePromptHeading('# Agent Archive Pratama - Reviewer\n', 'Agent Archive Pratama', 'Agent B'), '# Agent B - Reviewer\n')
  assert.equal(renamePromptHeading('You are Agent Archive.\n# Agent Archive — Reviewer', 'Agent Archive', 'Agent B'), 'You are Agent Archive.\n# Agent B — Reviewer', 'the first heading, not the first line')
  assert.equal(renamePromptHeading('## Role\n# Agent Archive — Reviewer', 'Agent Archive', 'Agent B'), '## Role\n# Agent Archive — Reviewer', 'the first heading names someone else')
  assert.equal(renamePromptHeading('# Agent Archives — Reviewer', 'Agent Archive', 'Agent B'), '# Agent Archives — Reviewer')
})

test('renameAgentLines rewrites the brief lines that name the agent in any form, and nothing else', () => {
  const from = { ids: ['agent-archive', 'old-agent-archive'], name: 'Agent Archive' }
  const to = { id: 'agent-b', name: 'Agent B' }
  const spec = '**Reviewer:** agent-archive\n\n---\n\n**Assignee:** Agent Archive (agent-archive)\r\n**Reviewer:** old-agent-archive\n**Reviewer:** krisna\n**Reviewers:** agent-archive\n\n## Review\n**Reviewer:** agent-archive\n'
  assert.equal(renameAgentLines(spec, from, to, () => true), '**Reviewer:** agent-archive\n\n---\n\n**Assignee:** Agent B (agent-b)\r\n**Reviewer:** agent-b\n**Reviewer:** krisna\n**Reviewers:** agent-archive\n\n## Review\n**Reviewer:** agent-archive\n')
  assert.equal(renameAgentLines('---\n\n**reviewer:** AGENT ARCHIVE  \n', from, to, () => true), '---\n\n**reviewer:** Agent B  \n', 'an upper-case value reads as the name')
  assert.equal(renameAgentLines('---\n\n**Reviewer:** Agent Archive\n**Assignee:** agent-archive\n', from, to, (ref) => ref !== 'Agent Archive'), '---\n\n**Reviewer:** Agent Archive\n**Assignee:** agent-b\n', 'a line that reached another agent stays')
})

test('renaming one of two agents with the same name leaves the lines that reached the other one', () =>
  withFolder(async (dir) => {
    await saveAgent(dir, agent({ active: false }), '# Dewi', true)
    await saveAgent(dir, agent({ id: '', name: 'Dewi' }), '# Dewi', true)
    const config = await readConfig(dir)
    assert.deepEqual(config.agents.map((entry) => entry.id), ['agent-a', 'dewi', 'dewi-2'])
    // Both lines reach the active dewi-2: the inactive dewi cannot be started, so its name means dewi-2.
    const spec = '# Agent A\n\n---\n\n# Task: Test\n\n**Assignee:** dewi\n**Reviewer:** Dewi\n'
    const own = '# Agent A\n\n---\n\n# Task: Mine\n\n**Reviewer:** Dewi\n'
    writeFileSync(join(dir, 'tasks', 'agent-a-test.md'), spec)
    writeFileSync(join(dir, 'tasks', 'agent-a-mine.md'), own)
    const dewi = config.agents.find((entry) => entry.id === 'dewi') as Agent
    await saveAgent(dir, { ...dewi, name: 'Dewi Old' }, '# Dewi', false, new Set(['agent-a-test']))
    assert.equal(readFileSync(join(dir, 'tasks', 'agent-a-test.md'), 'utf8'), spec)
    // Renaming dewi-2 itself does rewrite them.
    const state = await saveAgent(dir, { ...(config.agents[2] as Agent), name: 'Dewi New' }, '# Dewi', false, new Set(['agent-a-test', 'agent-a-mine']))
    assert.equal(readFileSync(join(dir, 'tasks', 'agent-a-test.md'), 'utf8'), '# Agent A\n\n---\n\n# Task: Test\n\n**Assignee:** Dewi New\n**Reviewer:** Dewi New\n', 'a lower-case value that is not an ID reads as the name')
    assert.equal(readFileSync(join(dir, 'tasks', 'agent-a-mine.md'), 'utf8'), own.replace('Dewi\n', 'Dewi New\n'))
    assert.deepEqual(state.config.renamed, { dewi: 'dewi-old', 'dewi-2': 'dewi-new' })
  }))

test('review rounds are a whole number from 1 to 5, 1 by default; anything else reads as 1', () => {
  assert.equal(DEFAULT_BOARD.reviewRounds, 1)
  assert.equal(normalizeBoard({}).reviewRounds, 1, 'a team that never set it gets one round')
  assert.equal(normalizeBoard({ reviewRounds: 0 }).reviewRounds, 1, 'no 0: a team that had 0 gets one round')
  assert.equal(normalizeBoard({ reviewRounds: -1 }).reviewRounds, 1)
  assert.equal(normalizeBoard({ reviewRounds: 'x' as unknown as number }).reviewRounds, 1)
  assert.equal(normalizeBoard({ reviewRounds: null as unknown as number }).reviewRounds, 1)
  assert.equal(normalizeBoard({ reviewRounds: 1.5 }).reviewRounds, 1)
  assert.equal(normalizeBoard({ reviewRounds: 2 }).reviewRounds, 2)
  assert.equal(normalizeBoard({ reviewRounds: '3' as unknown as number }).reviewRounds, 3)
  assert.equal(normalizeBoard({ reviewRounds: 5 }).reviewRounds, 5)
  assert.equal(normalizeBoard({ reviewRounds: 7 }).reviewRounds, 5)
})

test('max concurrent workers is a whole number from 1 to 10, 3 by default; anything else reads as 3, and a save writes it to team.json', () =>
  withFolder(async (dir) => {
    assert.equal(DEFAULT_BOARD.maxWorkers, 3)
    assert.equal(normalizeBoard({}).maxWorkers, 3, 'a team.json written before the setting gets the limit of 3')
    for (const value of [0, 11, 2.5, -1, 'x', '4', null]) assert.equal(normalizeBoard({ maxWorkers: value as unknown as number }).maxWorkers, 3, `${String(value)} reads as 3`)
    for (const value of [1, 5, 10]) assert.equal(normalizeBoard({ maxWorkers: value }).maxWorkers, value)
    writeFileSync(join(dir, 'team.json'), JSON.stringify({ version: 1, agents: [], board: { picker: 'me', maxWorkers: 11 } }))
    assert.equal((await readConfig(dir)).board.maxWorkers, 3, 'a value outside 1 to 10 in team.json reads as 3')
    const state = await saveBoard(dir, { maxWorkers: 5 })
    assert.equal(state.config.board.maxWorkers, 5)
    assert.equal(JSON.parse(readFileSync(join(dir, 'team.json'), 'utf8')).board.maxWorkers, 5, 'saved as board.maxWorkers')
  }))

test('a team without a Check time limit defaults to 20 and can save just that setting', () =>
  withFolder(async (dir) => {
    assert.equal(normalizeBoard({}).checkMinutes, 20)
    const file = join(dir, 'team.json')
    const checks = [{ name: 'Typecheck', command: 'bun run typecheck' }]
    const resolver = 'agent-a'
    writeFileSync(file, JSON.stringify({ version: 1, agents: [agent({ id: resolver, name: 'Agent A' })], board: { checks, resolver } }))
    assert.equal((await readConfig(dir)).board.checkMinutes, 20)
    const state = await saveBoard(dir, { checkMinutes: 30 })
    assert.equal(state.config.board.checkMinutes, 30)
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).board, { ...DEFAULT_BOARD, checks, resolver, checkMinutes: 30 })
  }))

test('a board save of one setting keeps the merge checks, the resolver and every other board setting team.json holds', () =>
  withFolder(async (dir) => {
    const checks = [{ name: 'Worker typecheck', command: 'bun run typecheck' }]
    const saved = { picker: 'me', branch: 'current', commands: false, reviews: 'ask', consults: 'in-session', reviewRounds: 2, leadTriage: false, checks, resolver: 'agent-a' } as const
    writeFileSync(join(dir, 'team.json'), JSON.stringify({ version: 1, agents: [agent({ id: 'agent-a', name: 'Agent A' })], board: { ...DEFAULT_BOARD, ...saved } }))
    const state = await saveBoard(dir, { maxWorkers: 4 })
    const expected = { ...DEFAULT_BOARD, ...saved, maxWorkers: 4 }
    assert.deepEqual(state.config.board, expected, 'the answer holds the saved board with the one field changed')
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'team.json'), 'utf8')).board, expected, 'team.json holds the merge check, the resolver and every other setting')
  }))

test('a board save of one setting keeps a merge check another save wrote after the caller read the team', () =>
  withFolder(async (dir) => {
    const file = join(dir, 'team.json')
    const first = [{ name: 'Typecheck', command: 'bun run typecheck' }]
    const newer = [{ name: 'Lint', command: 'bun run lint' }]
    writeFileSync(file, JSON.stringify({ version: 1, agents: [agent({ id: 'agent-a', name: 'Agent A' })], board: { ...DEFAULT_BOARD, checks: first } }))
    const read = await readConfig(dir)
    assert.deepEqual(read.board.checks, first, 'the caller holds the checks it read')
    // Another Settings view saves the checks while this caller still holds the team it read.
    const changed = JSON.parse(readFileSync(file, 'utf8'))
    changed.board.checks = newer
    writeFileSync(file, JSON.stringify(changed))
    const state = await saveBoard(dir, { maxWorkers: 5 })
    assert.equal(state.config.board.maxWorkers, 5)
    assert.deepEqual(state.config.board.checks, newer, 'the answer keeps the newer checks')
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).board.checks, newer, 'team.json keeps the newer checks')
  }))

test('a partial board save is checked as merged: an invalid merged board is refused and team.json is unchanged', () =>
  withFolder(async (dir) => {
    const file = join(dir, 'team.json')
    const agents = [agent({ id: 'agent-a', name: 'Agent A' }), agent({ id: 'agent-lead', name: 'Agent Lead', agent: null })]
    writeFileSync(file, JSON.stringify({ version: 1, agents, board: { ...DEFAULT_BOARD, picker: 'me' } }))
    const before = readFileSync(file, 'utf8')
    await assert.rejects(() => saveBoard(dir, { picker: 'lead' }), /Choose the lead agent who names the assignee and the reviewer\./)
    assert.equal(readFileSync(file, 'utf8'), before, 'a refused save writes nothing')

    // The merged board is checked, not the patch alone: team.json's resolver is a lead with no agent CLI, so a save
    // of another setting is refused too, which a save that wrote the patch as the whole board would not catch.
    writeFileSync(file, JSON.stringify({ version: 1, agents, board: { ...DEFAULT_BOARD, picker: 'me', resolver: 'agent-lead' } }))
    const withLeadResolver = readFileSync(file, 'utf8')
    await assert.rejects(() => saveBoard(dir, { maxWorkers: 4 }), /Agent Lead is the lead, with no agent CLI, so it cannot resolve merge conflicts\./)
    assert.equal(readFileSync(file, 'utf8'), withLeadResolver, 'the second refused save writes nothing')
  }))
