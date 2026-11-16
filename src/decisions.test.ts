import { assert, test } from 'orca/testing'
import type { Agent, BoardItem, Column, Decision } from './protocol'
import { DecisionEngine, type DecisionDeps } from './decisions'
import { buildRequest, requestHash, type JevResponse } from './jev'

const agent = (patch: Partial<Agent>): Agent => ({ id: 'agent-a', name: 'Agent A', role: 'Engineer', team: 'core', agent: 'claude', model: 'm', effort: null, active: true, color: '#000000', note: '', ...patch })
const agents = [agent({}), agent({ id: 'agent-b', name: 'Agent B', role: 'Reviewer' })]
const prompts = { 'agent-a': 'You implement.', 'agent-b': 'You review.' }

const card = (name: string, column: Column = 'Backlog'): BoardItem => {
  const patch: Partial<BoardItem> = { key: `spec:${name}`, column, name, title: `Task ${name}`, brief: `## Goal\nDo ${name}.` }
  return { state: 'not-started', label: '', priority: '-', persona: 'agent-a', deps: [], olderTaskIds: [], ...patch } as BoardItem
}

const reply: JevResponse = {
  model: 'jev-1.14.0',
  answers: {
    assignee: { type: 'choice', choice: 'agent-a', confidence: 0.8, probabilities: { 'agent-a': 0.9, 'agent-b': 0.1 } },
    assignee_fits: { type: 'noul', noul: 0.92 },
    reviewer_fits: { type: 'noul', noul: 0.81 },
    priority: { type: 'score', score: 1.6, confidence: 0.6 },
    'fit:agent-a': { type: 'score', score: 2.7, confidence: 0.7 },
    'fit:agent-b': { type: 'score', score: 0.8, confidence: 0.6 }
  },
  usage: { input_tokens: 900, output_tokens: 20 }
}

/** A TypeSafe that always answers with `reply`. */
const fetch = (async () => ({ ok: true, status: 200, text: async () => JSON.stringify(reply) })) as never

type Store = Record<string, unknown>

function engineWith(store: Store, patch: Partial<DecisionDeps> = {}) {
  const logs: string[] = []
  const engine = new DecisionEngine({
    token: async () => 'tok',
    model: async () => 'jev-latest',
    auto: async () => false,
    protection: async () => 'os-keyring',
    storage: { get: async (key) => store[key] ?? null, set: async (key, value) => void (store[key] = value) },
    fetch,
    log: (message) => void logs.push(message),
    changed: () => undefined,
    status: () => undefined,
    ...patch
  })
  return { engine, logs }
}

/** A cache entry for a card as the engine stores it, current for the card as it is. */
function entry(item: BoardItem, assessedAt: number): { hash: string; decision: Decision } {
  const request = buildRequest(item, agents, prompts, 'jev-latest')
  if (!request) throw new Error('no request')
  const decision = { model: 'jev-1.14.0', assessedAt, suggested: { agent: 'agent-a', probability: 0.9, anyFits: 0.92, probabilities: { 'agent-a': 0.9 } }, fits: {}, fit: null, reviewer: null, priority: { suggested: 'P2', score: 1, confidence: 0.5 } } as Decision
  return { hash: requestHash(request), decision }
}

const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length

/** Run `body` with Date.now counting from `start`, one millisecond per call, so assessments have distinct times. */
async function withClock<T>(start: number, body: () => Promise<T>): Promise<T> {
  const real = Date.now
  let now = start
  Date.now = () => now++
  try {
    return await body()
  } finally {
    Date.now = real
  }
}

test('the cache keeps only the decisions of open cards on the board', async () => {
  const open = [card('backlog'), card('working', 'In Progress'), card('reported', 'Under Review')]
  const done = card('finished', 'Done')
  const store: Store = {
    decisions: {
      ...Object.fromEntries(open.map((item, index) => [item.key, entry(item, index + 1)])),
      [done.key]: entry(done, 10),
      'spec:removed': entry(card('removed'), 11),
      'spec:old-key-of-a-renamed-card': entry(card('old-key-of-a-renamed-card'), 12),
      'review:some-review': entry(card('some-review'), 13)
    }
  }
  const { engine } = engineWith(store)
  await engine.init()
  await engine.setContext([...open, done], agents, prompts)
  assert.deepEqual(Object.keys(engine.current()).sort(), open.map((item) => item.key).sort())
  assert.deepEqual(Object.keys(store.decisions as object).sort(), open.map((item) => item.key).sort(), 'the pruned cache is written back')

  const fresh = card('fresh')
  await engine.setContext([...open, done, fresh], agents, prompts)
  const result = await engine.assess(fresh.key)
  assert.equal(result.error, null)
  assert.deepEqual(Object.keys(store.decisions as object).sort(), [...open, fresh].map((item) => item.key).sort(), 'the next save writes only open cards')
})

test('a cache over its budget saves the newest decisions and logs once how many it left out', async () => {
  const limit = 3000
  const budget = 2500
  const store: Store = {}
  const writes: number[] = []
  const { engine, logs } = engineWith(store, {
    budgetBytes: budget,
    storage: {
      get: async (key) => store[key] ?? null,
      set: async (key, value) => {
        const size = bytes(value)
        if (size > limit) throw new Error(`value exceeds ${limit} bytes`)
        writes.push(size)
        store[key] = value
      }
    }
  })
  await engine.init()
  const items = Array.from({ length: 8 }, (_, index) => card(`task-${index}`))
  await engine.setContext(items, agents, prompts)
  await withClock(1_000, async () => {
    for (const item of items) assert.equal((await engine.assess(item.key)).error, null)
  })
  const saved = store.decisions as Record<string, { decision: Decision }>
  assert.ok(bytes(saved) <= budget, 'the saved value fits the budget')
  assert.ok(writes.every((size) => size <= budget), 'no save went over the budget')
  const kept = Object.keys(saved)
  assert.ok(kept.length > 0 && kept.length < items.length, `some decisions are left out (${kept.length} kept)`)
  assert.deepEqual(kept.sort(), items.slice(items.length - kept.length).map((item) => item.key).sort(), 'the oldest ones go first')
  const trimmed = logs.filter((line) => /oldest decisions/.test(line))
  assert.equal(trimmed.length, 1, 'one log line')
  assert.match(trimmed[0], /the \d+ oldest decisions were left out/)
  assert.equal(Object.keys(engine.current()).length, items.length, 'the decisions left out of the save are still used')
  assert.equal((await engine.status()).saveError, null)
})

test('a failed save keeps the decision and reports a save error, not a Jev error', async () => {
  const { engine, logs } = engineWith({}, {
    storage: {
      get: async () => null,
      set: async () => {
        throw new Error('value exceeds 262144 bytes')
      }
    }
  })
  await engine.init()
  const items = [card('one'), card('two')]
  await engine.setContext(items, agents, prompts)
  const result = await engine.assess(items[0].key)
  assert.equal(result.error, null)
  assert.ok(result.decision)
  assert.ok(engine.current()[items[0].key], 'current() includes the decision')
  // The engine's own record of the cards Jev failed on, read here since nothing outside it shows the record.
  const failures = (engine as unknown as { failures: Record<string, unknown> }).failures
  assert.deepEqual(Object.keys(failures), [], 'the card is not recorded as failed')
  await engine.assess(items[1].key)
  assert.equal(Object.keys(engine.current()).length, 2)
  const status = await engine.status()
  assert.equal(status.lastError, null, 'not a Jev error')
  assert.equal(status.saveError, "Jev's decisions could not be saved: value exceeds 262144 bytes")
  assert.equal(logs.filter((line) => /could not be saved/.test(line)).length, 1, 'logged once per reason')
  assert.ok(!logs.some((line) => /Jev failed/.test(line)), 'no card recorded as failed')
  // A card Jev failed on lately is not queued again; these were not recorded as failed, and are current.
  await engine.setContext(items, agents, prompts)
  await engine.enqueueKeys(items.map((item) => item.key))
  assert.equal((await engine.status()).pending, 0, 'nothing to ask again')
})

test('a stored cache over the budget is pruned with the first board and saved under the budget', async () => {
  const budget = 4000
  const open = Array.from({ length: 4 }, (_, index) => card(`open-${index}`))
  const finished = Array.from({ length: 20 }, (_, index) => card(`finished-${index}`, 'Done'))
  const stored = Object.fromEntries([...finished, ...open].map((item, index) => [item.key, entry(item, index + 1)]))
  assert.ok(bytes(stored) > budget, 'the stored cache starts over the budget')
  const store: Store = { decisions: stored }
  const { engine } = engineWith(store, { budgetBytes: budget })
  await engine.init()
  assert.equal(store.decisions, stored, 'init only reads')
  await engine.setContext([...open, ...finished], agents, prompts)
  assert.ok(bytes(store.decisions) <= budget, 'saved under the budget')
  assert.deepEqual(Object.keys(store.decisions as object).sort(), open.map((item) => item.key).sort())
  assert.deepEqual(Object.keys(engine.current()).sort(), open.map((item) => item.key).sort())
})

test('with automatic assessment on, Done cards are never asked of Jev, however many refreshes', async () => {
  let calls = 0
  const counting = (async () => {
    calls++
    return { ok: true, status: 200, text: async () => JSON.stringify(reply) }
  }) as never
  const { engine } = engineWith({}, { auto: async () => true, fetch: counting })
  await engine.init()
  const items = [card('open'), card('done-1', 'Done'), card('done-2', 'Done')]
  for (let refresh = 0; refresh < 3; refresh++) {
    await engine.setContext(items, agents, prompts)
    await engine.enqueue()
    await engine.enqueueKeys(items.map((item) => item.key))
    const deadline = Date.now() + 5000
    while ((await engine.status()).pending && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20))
  }
  assert.equal(calls, 1, 'only the open card, once')
  assert.deepEqual(Object.keys(engine.current()), ['spec:open'])
  const done = await engine.assess('spec:done-1')
  assert.equal(done.decision, null)
  assert.match(done.error ?? '', /Done/)
  assert.equal(calls, 1, 'assessing a Done card asks nothing')
})
