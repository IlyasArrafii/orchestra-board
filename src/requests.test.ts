import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { removeTempFolder, runWithCleanup } from './test-temp-folder'
import type { BoardItem } from './protocol'
import { claimRequest, findRequestCard, finishRequest, INTERRUPTED_MESSAGE, parseRequest, readyRequests, recoverRequests, REQUESTS_DIR, STEER_INTERRUPTED_MESSAGE } from './requests'

test('a request names an action, a task and, except for start, an agent', () => {
  assert.deepEqual(parseRequest('{"action":"assign","task":" Build the API ","agent":"Agent A"}'), { action: 'assign', task: 'Build the API', agent: 'Agent A' })
  assert.deepEqual(parseRequest('﻿{"action":"start","task":"tasks/agent-a-build-the-api.md","agent":null}'), { action: 'start', task: 'tasks/agent-a-build-the-api.md', agent: null })
  assert.deepEqual(parseRequest('{"action":"start","task":"x"}'), { action: 'start', task: 'x', agent: null })
  assert.deepEqual(parseRequest('{"action":"review","task":"x","agent":""}'), { error: 'review needs an agent: orchestra-board review <task> <agent>.' })
  assert.deepEqual(parseRequest('{"action":"merge","task":"x"}'), { error: '"action" must be one of assign, start, review, steer, remove, session, next, answer.' })
  assert.deepEqual(parseRequest(JSON.stringify({ action: 'steer', task: 'x', agent: null, update: '  Log the version.\nKeep the flag. ' })), { action: 'steer', task: 'x', agent: null, update: 'Log the version.\nKeep the flag.' })
  assert.deepEqual(parseRequest('{"action":"steer","task":"x","agent":"agent-c","update":"Log it."}'), { action: 'steer', task: 'x', agent: 'agent-c', update: 'Log it.' }, 'the agent signs a steer')
  assert.deepEqual(parseRequest('{"action":"steer","task":"x","update":" "}'), { error: 'steer needs the update: orchestra-board steer <task> "<update>".' })
  assert.deepEqual(parseRequest('{"action":"remove","task":"x"}'), { action: 'remove', task: 'x', agent: null }, 'remove names no agent, so the person\'s')
  assert.deepEqual(parseRequest('{"action":"remove","task":"x","agent":" agent-b "}'), { action: 'remove', task: 'x', agent: 'agent-b' }, 'an agent signs a removal')
  assert.deepEqual(parseRequest('{"action":"remove","task":"x","agent":"agent-b","replacedBy":"New x"}'), { action: 'remove', task: 'x', agent: 'agent-b', replacedBy: 'New x' }, 'an agent signs a removal with a replacement')
  assert.deepEqual(parseRequest('{"action":"remove","task":"x","replacedBy":" New x "}'), { action: 'remove', task: 'x', agent: null, replacedBy: 'New x' }, 'remove may name its replacement')
  assert.deepEqual(parseRequest('{"action":"remove","task":"x","replacedBy":null}'), { action: 'remove', task: 'x', agent: null })
  assert.deepEqual(parseRequest('{"action":"remove","task":"x","replacedBy":" "}'), { error: '"replacedBy" must name a card by its title or spec file: orchestra-board remove <task> [agent] --replaced-by <task>.' })
  assert.deepEqual(parseRequest('{"action":"start","task":"  "}'), { error: '"task" must name a card by its title or spec file.' })
  assert.deepEqual(parseRequest('{"action":"start","task":"x","agent":3}'), { error: '"agent" must be an agent name or ID.' })
  assert.deepEqual(parseRequest('{"action":"start"'), { error: 'The request is not JSON.' })
  assert.deepEqual(parseRequest('[]'), { error: 'The request is not a JSON object.' })
})

test('a session request names an agent and, optionally, a topic, kept as it is', () => {
  const topic = 'Settings -> Board & 50% | "done" ^ !x\nsecond line'
  assert.deepEqual(parseRequest(JSON.stringify({ action: 'session', agent: ' agent-a ', topic })), { action: 'session', agent: 'agent-a', topic })
  assert.deepEqual(parseRequest('{"action":"session","agent":"agent-a"}'), { action: 'session', agent: 'agent-a', topic: '' })
  assert.deepEqual(parseRequest('{"action":"session","agent":" "}'), { error: 'session needs an agent: orchestra-board session <agent> --new-tab.' })
  assert.deepEqual(parseRequest('{"action":"session","agent":"agent-a","topic":3}'), { error: '"topic" must be text.' })
})

test('start --next asks for the first n cards of Start next, or as many as there are free slots', () => {
  assert.deepEqual(parseRequest('{"action":"next","count":4}'), { action: 'next', count: 4 })
  assert.deepEqual(parseRequest('{"action":"next","count":null}'), { action: 'next', count: null })
  assert.deepEqual(parseRequest('{"action":"next"}'), { action: 'next', count: null })
  for (const count of ['0', '2.5', '"3"', '-1']) assert.deepEqual(parseRequest('{"action":"next","count":' + count + '}'), { error: '"count" must be a whole number above 0: orchestra-board start --next [n].' }, count)
})

const card = (fields: Partial<BoardItem>): BoardItem => ({ column: 'Backlog', reviews: null, consults: null, ...fields }) as BoardItem

test('a request finds its card by spec file or title; reviews and consults are not cards; a shared title is an error', () => {
  const api = card({ key: 'spec:agent-a-build-the-api', title: 'Build the API', specFile: 'tasks/agent-a-build-the-api.md' })
  const review = card({ key: 'spec:agent-b-review-build-the-api', title: 'Build the API', specFile: 'tasks/agent-b-review-build-the-api.md', reviews: 'tasks/agent-a-build-the-api.md' })
  const oldDocs = card({ key: 'spec:agent-a-docs', title: 'Write docs', specFile: 'tasks/agent-a-docs.md', column: 'Done' })
  const docs = card({ key: 'spec:agent-b-docs', title: 'Write docs', specFile: 'tasks/agent-b-docs.md' })
  const items = [api, review, oldDocs, docs]
  assert.equal(findRequestCard('build  the api', items), api)
  assert.equal(findRequestCard('tasks/agent-a-build-the-api.md', items), api)
  assert.equal(findRequestCard('agent-a-build-the-api', items), api)
  assert.equal(findRequestCard('C:\\repo\\.orca-team\\tasks\\agent-a-build-the-api.md', items), api)
  assert.ok('error' in findRequestCard('agent-b-review-build-the-api', items), 'a review task is not a card')
  assert.equal(findRequestCard('Write docs', items), docs, 'the open card of two with one title')
  assert.match((findRequestCard('Write docs', [oldDocs, docs, card({ ...docs, key: 'spec:x', specFile: 'tasks/x.md' })]) as { error: string }).error, /^2 cards are titled "Write docs": tasks\/agent-b-docs\.md, tasks\/x\.md\. Name the spec file instead\.$/)
  assert.match((findRequestCard('Nothing like it', items) as { error: string }).error, /^No card on the board is titled "Nothing like it"/)
})

test('remove also finds a card an Orca task with no spec file makes, by its title or task ID; the other actions do not', () => {
  const api = card({ key: 'spec:agent-a-build-the-api', title: 'Build the API', specFile: 'tasks/agent-a-build-the-api.md' })
  const loose = card({ key: 'task:task_7', title: 'Agent A: Tidy the logs', specFile: null, taskId: 'task_7' })
  const items = [api, loose]
  assert.equal(findRequestCard('task_7', items, true), loose)
  assert.equal(findRequestCard('agent a: tidy the logs', items, true), loose)
  assert.equal(findRequestCard('Build the API', items, true), api)
  assert.ok('error' in findRequestCard('task_7', items), 'assign, start and review need a spec file')
})

test('requests are claimed once, answered in done/, and one cut off by a restart is marked interrupted, never run again', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchestra-requests-'))
  return runWithCleanup(async () => {
    const requests = join(dir, REQUESTS_DIR)
    mkdirSync(requests)
    const now = Date.now()
    writeFileSync(join(requests, 'a.json'), '{"action":"start","task":"Build the API"}')
    writeFileSync(join(requests, 'half.json'), '{"action":"st')
    writeFileSync(join(requests, 'broken.json'), 'not json')
    utimesSync(join(requests, 'broken.json'), new Date(now - 60_000), new Date(now - 60_000))
    writeFileSync(join(requests, 'notes.txt'), 'ignored')
    assert.deepEqual(await readyRequests(dir, now), { ready: ['a.json', 'broken.json'], waiting: 1 }, 'a file that does not parse yet waits, unless it is old')
    mkdirSync(join(requests, 'done'))
    writeFileSync(join(requests, 'done', 'a.json'), '{"ok":true,"message":"an older answer"}')
    assert.deepEqual(await claimRequest(dir, 'a.json'), { action: 'start', task: 'Build the API', agent: null })
    assert.ok(!existsSync(join(requests, 'done', 'a.json')), 'a stale outcome of the same name goes')
    assert.equal(await claimRequest(dir, 'a.json'), null, 'a request is claimed once')
    assert.deepEqual(await claimRequest(dir, 'broken.json'), { error: 'The request is not JSON.' })
    await finishRequest(dir, 'broken.json', { ok: false, message: 'The request is not JSON.' })
    assert.deepEqual(JSON.parse(readFileSync(join(requests, 'done', 'broken.json'), 'utf8')), { ok: false, message: 'The request is not JSON.' })
    // a.json is still in processing/: the worker stopped before it finished. A second one finished but kept its claim.
    mkdirSync(join(requests, 'processing'), { recursive: true })
    writeFileSync(join(requests, 'processing', 'b.json'), '{"action":"start","task":"x"}')
    writeFileSync(join(requests, 'done', 'b.json'), '{"ok":true,"message":"started"}')
    assert.deepEqual(await recoverRequests(dir), ['a.json'])
    assert.deepEqual(readdirSync(join(requests, 'processing')), [])
    assert.deepEqual(JSON.parse(readFileSync(join(requests, 'done', 'a.json'), 'utf8')), { ok: false, message: INTERRUPTED_MESSAGE })
    assert.deepEqual(JSON.parse(readFileSync(join(requests, 'done', 'b.json'), 'utf8')), { ok: true, message: 'started' }, 'an outcome already written stays')
    assert.deepEqual((await readyRequests(dir, Date.now() + 60_000)).ready, ['half.json'], 'a file left half-written is answered once it is old, as not JSON')
  }, () => removeTempFolder(dir))
})

test('a steer request cut off by a restart says its update may be recorded and may have reached the worker', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchestra-steer-recovery-'))
  return runWithCleanup(async () => {
    const requests = join(dir, REQUESTS_DIR)
    const processing = join(requests, 'processing')
    mkdirSync(processing, { recursive: true })
    writeFileSync(join(processing, 'steer.json'), '{"action":"steer","task":"Build the API","agent":"agent-a","update":"Log the version."}')
    writeFileSync(join(processing, 'assign.json'), '{"action":"assign","task":"Build the API","agent":"agent-a"}')
    writeFileSync(join(processing, 'broken.json'), 'not json')
    writeFileSync(join(processing, 'bad-steer.json'), '{"action":"steer","task":"Build the API"}')
    assert.deepEqual((await recoverRequests(dir)).sort(), ['assign.json', 'bad-steer.json', 'broken.json', 'steer.json'])
    assert.deepEqual(readdirSync(processing), [], 'processing/ is emptied')
    const steer = JSON.parse(readFileSync(join(requests, 'done', 'steer.json'), 'utf8'))
    assert.deepEqual(steer, { ok: false, message: STEER_INTERRUPTED_MESSAGE })
    assert.ok(steer.message.startsWith('The board restarted while it ran this steer'), 'the message names the steer')
    assert.ok(steer.message.includes('may be recorded in the spec as a `Steer` line'), 'the line may be recorded')
    assert.ok(steer.message.includes('may have reached the worker'), 'the send may have happened')
    assert.ok(steer.message.includes("check the worker's session before you send it again"), 'the worker session decides')
    assert.ok(!steer.message.includes('send the request again if it did not happen'), 'tasks shows no steer, so it gives no such advice')
    for (const name of ['assign.json', 'broken.json', 'bad-steer.json']) {
      assert.deepEqual(JSON.parse(readFileSync(join(requests, 'done', name), 'utf8')), { ok: false, message: INTERRUPTED_MESSAGE }, `${name} keeps the generic message`)
    }
  }, () => removeTempFolder(dir))
})
