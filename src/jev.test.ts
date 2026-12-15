import { assert, test } from 'orca/testing'
import type { Agent, BoardItem } from './protocol'
import { askJev, buildRequest, listModels, parseDecision, requestHash, SYSTEM_ONE_URL, type JevQuestion, type JevResponse } from './jev'
import { DecisionEngine } from './decisions'

const agent = (patch: Partial<Agent>): Agent => ({ id: 'agent-a', name: 'Agent A', role: 'Senior Software Engineer', team: 'core', agent: 'claude', model: 'm', effort: null, active: true, color: '#000000', note: '', ...patch })
const agents = [agent({}), agent({ id: 'agent-archive', name: 'Agent Archive', role: 'Principal (read-only)' }), agent({ id: 'krisna', name: 'Krisna', role: 'Lead', agent: null }), agent({ id: 'agus', name: 'Agus', active: false })]
const prompts = { 'agent-a': 'You implement.', 'agent-archive': 'You never edit files.' }

const card = (patch: Partial<BoardItem> = {}): BoardItem =>
  ({ key: 'spec:agent-a-x', column: 'Backlog', state: 'not-started', label: '', priority: '-', persona: 'agent-a', name: 'x', title: 'Add login', brief: '## Goal\nAdd a login endpoint.', deps: [], olderTaskIds: [], ...patch }) as BoardItem

test('the request asks for an assignee and a reviewer among the agents only, each with a Noul whether anyone fits', () => {
  const request = buildRequest(card(), agents, prompts, 'jev-latest')
  assert.ok(request)
  if (!request) return
  assert.deepEqual(Object.keys(request.questions).sort(), ['assignee', 'assignee_fits', 'fit:agent-a', 'fit:agent-archive', 'priority', 'reviewer_fits'], 'one reviewer candidate: no reviewer Choice')
  const assignee = request.questions.assignee
  assert.ok(assignee.type === 'choice')
  if (assignee.type === 'choice') assert.deepEqual(Object.keys(assignee.criteria), ['agent-a', 'agent-archive'], 'no none option')
  for (const id of ['assignee_fits', 'reviewer_fits']) {
    const question: JevQuestion = request.questions[id]
    assert.ok(question.type === 'noul', `${id} is a Noul`)
    if (question.type === 'noul') assert.ok(question.criteria.true && question.criteria.false, `${id} has criteria for yes and no`)
  }
  const reviewerFits = request.questions.reviewer_fits
  assert.match(reviewerFits.instructions, /other than `implementer`/)
  assert.deepEqual((request.state.implementer as { id: string }).id, 'agent-a')
  const unassigned = buildRequest(card({ persona: '-' }), agents, prompts, 'jev-latest')
  assert.equal(unassigned?.state.implementer, undefined)
  const open = unassigned?.questions.reviewer
  assert.ok(open?.type === 'choice')
  if (open?.type === 'choice') assert.deepEqual(Object.keys(open.criteria), ['agent-a', 'agent-archive'], 'no none option')
  assert.ok(!JSON.stringify(unassigned).includes('"none"'))
  const alone = buildRequest(card(), [agent({})], prompts, 'jev-latest')
  assert.deepEqual(Object.keys(alone?.questions ?? {}).sort(), ['assignee_fits', 'fit:agent-a', 'priority'], 'a single candidate: no Choice, and nobody else to review')
  assert.equal(buildRequest(card({ brief: '' }), agents, prompts, 'jev-latest'), null)
  assert.equal(buildRequest(card(), [agent({ active: false })], prompts, 'jev-latest'), null)
  const other = buildRequest(card({ brief: 'changed' }), agents, prompts, 'jev-latest')
  assert.ok(other && requestHash(request) !== requestHash(other))
})

const reply: JevResponse = {
  model: 'jev-1.14.0',
  answers: {
    assignee: { type: 'choice', choice: 'agent-a', confidence: 0.8, probabilities: { 'agent-a': 0.9, 'agent-archive': 0.1 } },
    assignee_fits: { type: 'noul', noul: 0.92 },
    reviewer_fits: { type: 'noul', noul: 0.81 },
    priority: { type: 'score', score: 1.6, confidence: 0.6 },
    'fit:agent-a': { type: 'score', score: 2.7, confidence: 0.7 },
    'fit:agent-archive': { type: 'score', score: 0.8, confidence: 0.6 },
  },
  usage: { input_tokens: 900, output_tokens: 20 }
}

test('answers become a decision', () => {
  const request = buildRequest(card(), agents, prompts, 'jev-latest')
  if (!request) throw new Error('no request')
  const decision = parseDecision(reply, request, 42)
  assert.deepEqual(decision.suggested, { agent: 'agent-a', probability: 0.9, anyFits: 0.92, probabilities: { 'agent-a': 0.9, 'agent-archive': 0.1 } })
  assert.deepEqual(decision.fit, { agent: 'agent-a', level: 'Strong fit', score: 2.7, confidence: 0.7 })
  assert.deepEqual(decision.fits['agent-archive'], { level: 'Partial fit', score: 0.8, confidence: 0.6 })
  assert.deepEqual(decision.reviewer, { agent: 'agent-archive', probability: 1, anyFits: 0.81 }, 'the only reviewer candidate is the pick')
  assert.deepEqual(decision.priority, { suggested: 'P1', score: 1.6, confidence: 0.6 })
  assert.throws(() => parseDecision({ ...reply, answers: { ...reply.answers, assignee_fits: { type: 'noul' } } }, request), /assignee_fits/)
  assert.throws(() => parseDecision({ ...reply, answers: { ...reply.answers, assignee: { type: 'choice', choice: 'none', probabilities: { none: 0.6 } } } }, request), /assignee/)
  assert.throws(() => parseDecision({ model: 'x', answers: {} }, request))

  const open = buildRequest(card({ persona: '-' }), agents, prompts, 'jev-latest')
  if (!open) throw new Error('no request')
  const reviewed = parseDecision({ ...reply, answers: { ...reply.answers, reviewer: { type: 'choice', choice: 'agent-archive', confidence: 0.49, probabilities: { 'agent-archive': 0.66, 'agent-a': 0.34 } } } }, open)
  assert.deepEqual(reviewed.reviewer, { agent: 'agent-archive', probability: 0.66, anyFits: 0.81 })
  assert.equal(parseDecision(reply, open).reviewer, null, 'no reviewer answer: no reviewer pick')

  const alone = buildRequest(card(), [agent({})], prompts, 'jev-latest')
  if (!alone) throw new Error('no request')
  const single = parseDecision({ model: 'm', answers: { assignee_fits: { type: 'noul', noul: 0.4 }, priority: { type: 'score', score: 1 } } }, alone)
  assert.deepEqual(single.suggested, { agent: 'agent-a', probability: 1, anyFits: 0.4, probabilities: { 'agent-a': 1 } }, 'a single candidate: the Noul decides alone')
  assert.equal(single.reviewer, null)
})

function fakeFetch(responses: Array<{ status: number; body: unknown }>) {
  const calls: Array<{ url: string; init: { method: string; headers: Record<string, string>; body?: string } }> = []
  const fetch = async (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => {
    calls.push({ url, init })
    const next = responses.shift() ?? { status: 500, body: 'no more' }
    return { ok: next.status < 300, status: next.status, text: async () => (typeof next.body === 'string' ? next.body : JSON.stringify(next.body)) }
  }
  return { fetch, calls }
}

test('the HTTP call sends the bearer token, retries 429, and explains a 401', async () => {
  const request = buildRequest(card(), agents, prompts, 'jev-latest')
  if (!request) throw new Error('no request')
  const ok = fakeFetch([{ status: 429, body: 'slow down' }, { status: 200, body: reply }])
  const answer = await askJev(ok.fetch, 'tok_123', request)
  assert.equal(answer.model, 'jev-1.14.0')
  assert.equal(ok.calls.length, 2)
  assert.equal(ok.calls[0].url, SYSTEM_ONE_URL)
  assert.equal(ok.calls[0].init.headers.Authorization, 'Bearer tok_123')
  assert.equal(JSON.parse(ok.calls[0].init.body ?? '{}').model, 'jev-latest')

  const denied = fakeFetch([{ status: 401, body: { detail: 'bad key' } }])
  await assert.rejects(() => askJev(denied.fetch, 'bad', request), /refused the API key/)
  const models = fakeFetch([{ status: 200, body: { models: [{ name: 'jev-latest' }, { name: 'jev-1.14.0' }] } }])
  assert.deepEqual(await listModels(models.fetch, 'tok'), ['jev-latest', 'jev-1.14.0'])
})

test('the engine caches by request, skips current cards, and stops on a bad token', async () => {
  const store: Record<string, unknown> = {}
  let changed = 0
  const responses: Array<{ status: number; body: unknown }> = [{ status: 200, body: reply }]
  const { fetch, calls } = fakeFetch(responses)
  const engine = new DecisionEngine({
    token: async () => 'tok',
    model: async () => 'jev-latest',
    auto: async () => true,
    protection: async () => 'os-keyring',
    storage: { get: async (key) => store[key] ?? null, set: async (key, value) => void (store[key] = value) },
    fetch,
    log: () => undefined,
    changed: () => void changed++,
    status: () => undefined
  })
  await engine.init()
  await engine.setContext([card()], agents, prompts)
  const result = await engine.assess('spec:agent-a-x')
  assert.equal(result.error, null)
  assert.equal(changed, 1)
  assert.ok(engine.current()['spec:agent-a-x'])
  assert.ok(store.decisions)
  await engine.setContext([card({ brief: 'different brief' })], agents, prompts)
  assert.deepEqual(engine.current(), {}, 'a changed brief makes the decision stale')
  responses.push({ status: 401, body: 'nope' })
  const denied = await engine.assess('spec:agent-a-x')
  assert.ok(denied.fatal)
  assert.equal(calls.length, 2)
  assert.match((await engine.status()).lastError ?? '', /refused the API key/)
})

test('a decision that waits past its signal ends as Jev did not answer in time', async () => {
  const signals: Array<AbortSignal | undefined> = []
  // A TypeSafe that never answers: only the signal ends the request, as fetch does.
  const fetch = ((_url: string, init: { signal?: AbortSignal }) => {
    signals.push(init.signal)
    return new Promise((_resolve, reject) => {
      // Fails the test instead of hanging it when the signal never reaches fetch.
      const fallback = setTimeout(() => reject(new Error('the signal never reached fetch')), 5_000)
      init.signal?.addEventListener('abort', () => {
        clearTimeout(fallback)
        reject(init.signal?.reason)
      })
    })
  }) as never
  const engine = new DecisionEngine({
    token: async () => 'tok',
    model: async () => 'jev-latest',
    auto: async () => false,
    protection: async () => 'os-keyring',
    storage: { get: async () => null, set: async () => undefined },
    fetch,
    log: () => undefined,
    changed: () => undefined,
    status: () => undefined
  })
  await engine.init()
  await engine.setContext([card()], agents, prompts)
  const started = Date.now()
  const result = await engine.decide('spec:agent-a-x', AbortSignal.timeout(50))
  assert.equal(result.decision, null)
  assert.equal(result.error, 'TypeSafe did not answer in time.')
  assert.ok(Date.now() - started < 5000)
  assert.ok(signals[0], 'the signal reaches the HTTP call')
})
