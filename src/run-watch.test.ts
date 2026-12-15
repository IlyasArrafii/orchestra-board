// The watch's parts that need no Orca: reading a check's answer, whether a worker is gone, and the marks on cards.
import { ChildProcess } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { PassThrough } from 'node:stream'
import { assert, test } from 'orca/testing'
import { AttentionStore, RunWatcher, checkWaitArgs, settleFailedStop, dispatchHealth, parseCheckOutput, readKilledCheck, setWaitSpawner, setWatchTiming, terminalClosed, withAttention, type AttentionEntry, type KilledCheck, type RunWatcherDeps } from './run-watch'
import { messagePayload, retryWorkerArgs, type OrcaCall } from './task-actions'
import type { Agent, BoardItem, WatchStatus } from './protocol'

const HOME = { terminal: 'term_board', runId: 'run_board' }

type StoredReplayOptions = Partial<Pick<RunWatcherDeps, 'home' | 'terminalClosed'>> & { probeMs?: number }

function storedReplay(keepaliveMs: number, backoffMs = 2_000, options: StoredReplayOptions = {}) {
  const requestId = 'stored-request'
  const logs: string[] = []
  const events = new EventEmitter()
  let lastChild: ChildProcess | undefined
  const watcher = new RunWatcher({
    home: options.home ?? (async () => HOME),
    terminalClosed: options.terminalClosed ?? (async () => null),
    env: () => ({}),
    status: () => {},
    log: (line) => logs.push(line),
    onMessages: () => {},
    killed: { load: async () => ({ requestId, home: HOME }), save: () => {} }
  })
  setWatchTiming({ keepaliveMs, backoffMs, ...(options.probeMs === undefined ? {} : { probeMs: options.probeMs }) })
  setWaitSpawner((args) => {
    const child = Object.assign(new ChildProcess(), {
      stdout: new PassThrough(),
      kill: () => {
        Object.assign(child, { killed: true })
        return true
      }
    })
    lastChild = child
    events.emit('check', { id: args.at(-1), args, child })
    return child
  })
  return {
    requestId, logs, watcher,
    async nextCheck(): Promise<{ id: string; args: string[]; child: ChildProcess & { stdout: PassThrough } }> {
      const [check] = await once(events, 'check', { signal: AbortSignal.timeout(5_000) })
      assert.ok(check.id)
      return check
    },
    dispose() {
      watcher.stop()
      lastChild?.emit('close', 1)
      setWaitSpawner(null)
      setWatchTiming(null)
    }
  }
}

test('a silent replay logs once for its request and asks the same request again', async () => {
  const replay = storedReplay(500, 10)
  const log = (id: string) =>
    `The replay of the board's killed check (request ${id}) sent no keepalive for 1 s, so the request is asked again.`
  try {
    const started = replay.nextCheck()
    replay.watcher.start()
    const first = await started
    assert.equal(first.id, replay.requestId)
    const retry = await replay.nextCheck()
    assert.ok(first.child.killed)
    assert.equal(retry.id, replay.requestId)
    assert.deepEqual(replay.logs, [log(replay.requestId)])
    const again = await replay.nextCheck()
    assert.ok(retry.child.killed)
    assert.equal(again.id, replay.requestId)
    assert.deepEqual(replay.logs, [log(replay.requestId)])

    const fresh = replay.nextCheck()
    again.child.stdout.write('{"ok":true,"result":{"messages":[]}}')
    again.child.emit('close', 0)
    const next = await fresh
    assert.notEqual(next.id, replay.requestId)
    // A new check can be killed too. Its replay gets a line of its own.
    assert.equal((await replay.nextCheck()).id, next.id)
    assert.equal((await replay.nextCheck()).id, next.id)
    assert.deepEqual(replay.logs.filter((line) => line.startsWith('The replay')), [log(replay.requestId), log(next.id)])
  } finally {
    replay.dispose()
  }
})

test('a stopped replay logs nothing when its silence timer fires', async () => {
  const keepaliveMs = 10
  const replay = storedReplay(keepaliveMs)
  try {
    const started = replay.nextCheck()
    replay.watcher.start()
    const first = await started
    assert.equal(first.id, replay.requestId)
    replay.watcher.stop()
    assert.ok(first.child.killed)
    // Leave the pipes open so the silence timer settles the replay after stop.
    await new Promise<void>((resolve) => setTimeout(resolve, keepaliveMs * 3))
    assert.equal(replay.watcher.running, false)
    assert.deepEqual(replay.logs, [])
  } finally {
    replay.dispose()
  }
})

test('a replay ended by a moved home logs nothing and asks the same request again', async () => {
  const replay = storedReplay(500)
  try {
    const started = replay.nextCheck()
    replay.watcher.start()
    const first = await started
    assert.equal(first.id, replay.requestId)
    // The kill leaves the replay's pipes open, so its silence timer still settles it after the move.
    replay.watcher.restart()
    assert.ok(first.child.killed)
    const retry = await replay.nextCheck()
    assert.equal(retry.id, replay.requestId)
    assert.deepEqual(replay.logs, [])
  } finally {
    replay.dispose()
  }
})

test('a replay ended by a closed terminal logs only the home setup line and asks the same request on the new terminal', async () => {
  const nextHome = { terminal: 'term_next', runId: HOME.runId }
  let closed: string | null = null
  const replay = storedReplay(500, 2_000, {
    probeMs: 10,
    terminalClosed: async () => closed,
    home: async (reopen) => (reopen ? nextHome : HOME)
  })
  try {
    const started = replay.nextCheck()
    replay.watcher.start()
    const first = await started
    assert.equal(first.id, replay.requestId)
    // The terminal probe kills the replay while its pipes stay open.
    closed = 'not connected'
    const retry = await replay.nextCheck()
    closed = null
    assert.ok(first.child.killed)
    assert.equal(retry.id, replay.requestId)
    assert.equal(retry.args[retry.args.indexOf('--terminal') + 1], nextHome.terminal)
    assert.equal(retry.args[retry.args.indexOf('--run') + 1], nextHome.runId)
    assert.deepEqual(replay.logs, [
      `The board's terminal ${HOME.terminal} is closed or gone, so the board's Run moved to terminal ${nextHome.terminal}.`
    ])
  } finally {
    replay.dispose()
  }
})

for (const [answer, code, output] of [
  ['success', 0, '{"ok":true,"result":{"messages":[{"id":"msg_1","type":"question"}]}}'],
  ['error', 1, '{"ok":false,"error":{"message":"orca sent no keepalive for 1 s, so the check was started again"}}']
] as const) {
  test(`a replay that answers with ${answer} logs nothing and the next check uses a new request`, async () => {
    const replay = storedReplay(500)
    try {
      const started = replay.nextCheck()
      replay.watcher.start()
      const first = await started
      assert.equal(first.id, replay.requestId)
      const fresh = replay.nextCheck()
      first.child.stdout.write(output)
      first.child.emit('close', code)
      const next = await fresh
      assert.notEqual(next.id, replay.requestId)
      assert.deepEqual(replay.logs, [])
    } finally {
      replay.dispose()
    }
  })
}

test('the silence timer cannot save a killed check after the watcher stops', async () => {
  const child = Object.assign(new ChildProcess(), {
    kill: () => {
      Object.assign(child, { killed: true })
      return true
    }
  })
  const saved: (KilledCheck | null)[] = []
  let requestId: string | undefined
  let markSpawned!: () => void
  // The check has started the moment the spawner asks for it; a pause would race the silence timer below.
  const spawned = new Promise<void>((resolve) => (markSpawned = resolve))
  const watcher = new RunWatcher({
    home: async () => HOME,
    terminalClosed: async () => null,
    env: () => ({}),
    status: () => {},
    log: () => {},
    onMessages: () => {},
    killed: { load: async () => null, save: (check) => saved.push(check) }
  })
  const timerMs = 10
  setWatchTiming({ keepaliveMs: timerMs })
  setWaitSpawner((args) => {
    requestId = args.at(-1)
    markSpawned()
    return child
  })
  try {
    watcher.start()
    // Stopping once the watcher holds the check's process leaves the timer no time to fire, however slow the machine.
    await spawned
    assert.ok(requestId)
    assert.ok(watcher.running)
    watcher.stop()
    assert.ok(child.killed, 'stop killed the check')
    const stoppedCheck = { requestId, home: HOME }
    assert.deepEqual(saved, [stoppedCheck])
    // A killed process can leave its pipes open, delaying close past the timer.
    await new Promise<void>((resolve) => setTimeout(resolve, timerMs * 3))
    assert.equal(watcher.running, false, 'the silence timer settled the stopped loop')
    assert.deepEqual(saved, [stoppedCheck], 'stop made the last save')
  } finally {
    watcher.stop()
    child.emit('close', 1)
    setWaitSpawner(null)
    setWatchTiming(null)
  }
})

test('the terminal probe cannot save a killed check, post a status, or start a new probe after the watcher stops', async () => {
  let kills = 0
  const child = Object.assign(new ChildProcess(), {
    kill: () => {
      kills += 1
      Object.assign(child, { killed: true })
      return true
    }
  })
  const saved: (KilledCheck | null)[] = []
  const statuses: WatchStatus[] = []
  let requestId: string | undefined
  let stopped = false
  let probesAfterStop = 0
  let markProbeStarted!: () => void
  const probeStarted = new Promise<void>((resolve) => (markProbeStarted = resolve))
  let answerProbe!: (reason: string | null) => void
  const pendingProbe = new Promise<string | null>((resolve) => (answerProbe = resolve))
  let probeAsked = false
  const watcher = new RunWatcher({
    home: async () => HOME,
    terminalClosed: async () => {
      if (!requestId) return null
      if (stopped) {
        probesAfterStop += 1
        return null
      }
      if (!probeAsked) {
        probeAsked = true
        markProbeStarted()
        return pendingProbe
      }
      return null
    },
    env: () => ({}),
    status: (status) => statuses.push(status),
    log: () => {},
    onMessages: () => {},
    killed: { load: async () => null, save: (check) => saved.push(check) }
  })
  const probeMs = 10
  setWatchTiming({ probeMs })
  setWaitSpawner((args) => {
    requestId = args.at(-1)
    return child
  })
  try {
    watcher.start()
    await probeStarted
    assert.ok(requestId)
    assert.ok(watcher.running)
    stopped = true
    watcher.stop()
    assert.ok(child.killed, 'stop killed the check')
    const stoppedCheck = { requestId, home: HOME }
    assert.deepEqual(saved, [stoppedCheck])
    assert.equal(statuses.at(-1)?.state, 'stopped')
    const statusesAtStop = statuses.length
    answerProbe('not connected')
    // A killed process can leave its pipes open, delaying close past several probe intervals.
    await new Promise<void>((resolve) => setTimeout(resolve, probeMs * 5))
    assert.equal(kills, 2, 'the in-flight probe ran its closed answer after stop')
    assert.equal(probesAfterStop, 0, 'no terminalClosed call starts after stop')
    assert.deepEqual(saved, [stoppedCheck], 'stop made the last save')
    assert.equal(statuses.length, statusesAtStop, 'no status follows the stop')
    assert.equal(watcher.status.state, 'stopped')
  } finally {
    answerProbe(null)
    watcher.stop()
    child.emit('close', 1)
    setWaitSpawner(null)
    setWatchTiming(null)
  }
})

test('a keepalive on stderr after the watcher stops changes no status and posts none', async () => {
  const stderr = new PassThrough()
  const child = Object.assign(new ChildProcess(), {
    stderr,
    kill: () => {
      Object.assign(child, { killed: true })
      return true
    }
  })
  const statuses: WatchStatus[] = []
  let requestId: string | undefined
  const watcher = new RunWatcher({
    home: async () => HOME,
    terminalClosed: async () => null,
    env: () => ({}),
    status: (status) => statuses.push(status),
    log: () => {},
    onMessages: () => {},
    killed: { load: async () => null, save: () => {} }
  })
  setWaitSpawner((args) => {
    requestId = args.at(-1)
    return child
  })
  try {
    watcher.start()
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.ok(requestId)
    assert.ok(watcher.running)
    watcher.stop()
    assert.ok(child.killed, 'stop killed the check')
    assert.equal(statuses.at(-1)?.state, 'stopped')
    const statusesAtStop = statuses.length
    const ended = once(stderr, 'end')
    stderr.end('{"_keepalive":true}\n')
    await ended
    assert.equal(statuses.length, statusesAtStop, 'no status follows the stop')
    assert.equal(statuses.at(-1)?.state, 'stopped')
    assert.equal(watcher.status.state, 'stopped')
  } finally {
    watcher.stop()
    child.emit('close', 1)
    setWaitSpawner(null)
  }
})

test('a restart that kills an answered check handles its batch without replaying the request', async () => {
  const stdout = new PassThrough()
  const first = Object.assign(new ChildProcess(), { stdout, kill: () => true })
  const next = Object.assign(new ChildProcess(), { kill: () => true })
  const message = { id: 'msg_1', type: 'question', body: 'Which port?' }
  const batches: unknown[] = []
  const requests: (string | undefined)[] = []
  const saved: (KilledCheck | null)[] = []
  const watcher = new RunWatcher({
    home: async () => HOME,
    terminalClosed: async () => null,
    env: () => ({}),
    status: () => {},
    log: () => {},
    onMessages: (messages) => batches.push(messages),
    killed: { load: async () => null, save: (check) => saved.push(check) }
  })
  setWaitSpawner((args) => {
    requests.push(args.at(-1))
    return requests.length === 1 ? first : next
  })
  try {
    watcher.start()
    // Let the watcher reach the spawner after loading its saved check and home.
    await new Promise<void>((resolve) => setImmediate(resolve))
    const [requestId] = requests
    assert.ok(requestId)
    const ended = once(stdout, 'end')
    stdout.end(JSON.stringify({ ok: true, result: { messages: [message] } }))
    await ended
    watcher.restart()
    assert.deepEqual(saved, [{ requestId, home: HOME }])
    first.emit('close', 0)
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.equal(requests.length, 2)
    assert.notEqual(requests[1], requestId)
    assert.deepEqual(batches, [[message]])
    assert.deepEqual(saved, [{ requestId, home: HOME }, null])
  } finally {
    watcher.stop()
    first.emit('close', 1)
    next.emit('close', 1)
    setWaitSpawner(null)
  }
})

test('a check waits on the board Run as its terminal, and its answer gives the messages, none on a timeout, or the error', () => {
  const id = '0b9f3c1e-6a3d-4f7e-9a51-2c8e5d7f1a20'
  assert.deepEqual(checkWaitArgs(HOME, 600_000, id), ['orchestration', 'check', '--wait', '--run', 'run_board', '--terminal', 'term_board', '--timeout-ms', '600000', '--retry-request', id])
  // A killed check kept in storage comes back only whole.
  assert.deepEqual(readKilledCheck({ requestId: id, home: HOME, extra: 1 }), { requestId: id, home: HOME })
  assert.equal(readKilledCheck({ requestId: id, home: { runId: 'run_board' } }), null)
  assert.equal(readKilledCheck(undefined), null)
  const message = { id: 'msg_1', type: 'worker_done', subject: 'Done', payload: { taskId: 'task_1' } }
  assert.deepEqual(parseCheckOutput(`${JSON.stringify({ ok: true, result: { messages: [message, { id: 7 }] } })}\n`, '', 0), [message])
  assert.deepEqual(parseCheckOutput(JSON.stringify({ ok: true, result: { messages: [], timedOut: true } }), '{"_keepalive":true}\n', 0), [])
  assert.throws(
    () => parseCheckOutput(JSON.stringify({ ok: false, error: { code: 'terminal_handle_stale', message: 'terminal_handle_stale' } }), '', 1),
    (error: unknown) => (error as { code?: unknown }).code === 'terminal_handle_stale'
  )
  // No answer: the last line on stderr that is not a keepalive says why.
  assert.throws(() => parseCheckOutput('', '{"_keepalive":true}\nerror: Orca is not running\n', 1), /Orca is not running/)
  assert.throws(() => parseCheckOutput('', '', 3), /exited 3 without an answer/)
})

test("a message's task comes from its payload, an object or a JSON string", () => {
  assert.deepEqual(messagePayload({ id: 'm', type: 'question', payload: { taskId: 'task_1', dispatchId: 'ctx_1' } }), { taskId: 'task_1', dispatchId: 'ctx_1', outcome: undefined })
  assert.deepEqual(messagePayload({ id: 'm', type: 'worker_done', payload: '{"taskId":"task_2","outcome":"failed"}' }), { taskId: 'task_2', dispatchId: undefined, outcome: 'failed' })
  assert.deepEqual(messagePayload({ id: 'm', type: 'status', payload: 'not json' }), {})
  assert.deepEqual(messagePayload({ id: 'm', type: 'status' }), {})
})

/** An orca stand-in for worker-show and terminal show. */
function shows(show: Record<string, unknown>, terminal: string | null): OrcaCall {
  return async (args) => {
    if (args[1] === 'worker-show') return show
    if (args[0] === 'terminal' && args[1] === 'show') {
      if (terminal) throw Object.assign(new Error(terminal), { code: terminal })
      return { terminal: {} }
    }
    throw new Error(`unexpected ${args.join(' ')}`)
  }
}

test('a worker is dead only when Orca says it exited; a stale handle Orca cannot verify is silent, never dead', async () => {
  const health = async (show: Record<string, unknown>, terminal: string | null) => (await dispatchHealth(shows(show, terminal), 'ctx_1')).verdict
  assert.deepEqual(await dispatchHealth(shows({ runId: 'run_board', terminal: 'term_x', liveness: 'exited' }, 'terminal_handle_stale'), 'ctx_1'), { verdict: 'dead', runId: 'run_board' })
  assert.equal(await health({ terminal: null, liveness: 'exited' }, null), 'dead')
  // After an Orca restart a live worker can keep its old handle with liveness unverifiable: the person decides.
  assert.deepEqual(await dispatchHealth(shows({ terminal: 'term_x', liveness: 'unverifiable' }, 'terminal_handle_stale'), 'ctx_1'), { verdict: 'silent', terminal: 'term_x' })
  // A structured session is not a terminal; terminal show cannot address it, and it works.
  assert.equal(await health({ terminal: 'structworker_1', liveness: 'unverifiable' }, 'terminal_unsupported_for_agent_session'), 'alive')
  assert.equal(await health({ terminal: 'term_x', liveness: 'live' }, 'terminal_handle_stale'), 'alive')
  assert.equal(await health({ terminal: 'term_x' }, null), 'alive')
  assert.equal(await health({ terminal: 'term_x' }, 'runtime_unavailable'), 'alive')
  assert.equal(await health({ terminal: null }, 'terminal_handle_stale'), 'alive')
})

test("the board's terminal counts as closed when Orca shows it disconnected, orphaned or exited, or no longer knows its handle; an error proves nothing", async () => {
  const closed = (terminal: Record<string, unknown> | null, code?: string) =>
    terminalClosed(async (args) => {
      assert.deepEqual(args, ['terminal', 'show', '--terminal', 'term_board'])
      if (code) throw Object.assign(new Error(code), { code })
      return terminal ? { terminal } : {}
    }, 'term_board')
  assert.equal(await closed({ handle: 'term_board', connected: true, orphaned: false }), null)
  assert.equal(await closed({ handle: 'term_board', connected: true, orphaned: false, exitCause: null }), null)
  assert.equal(await closed({ handle: 'term_board', connected: false, orphaned: true, exitCause: 'operator_close' }), 'not connected')
  assert.equal(await closed({ handle: 'term_board', connected: false, orphaned: false }), 'not connected')
  assert.equal(await closed({ handle: 'term_board', connected: true, orphaned: true }), 'orphaned')
  assert.equal(await closed({ handle: 'term_board', connected: true, orphaned: false, exitCause: 'process_exit' }), 'exit cause process_exit')
  assert.equal(await closed(null, 'terminal_handle_stale'), 'unknown handle')
  // An answer without the fields says nothing either way.
  assert.equal(await closed(null), null)
  let thrown: unknown = null
  await closed(null, 'runtime_unavailable').catch((error: unknown) => (thrown = error))
  assert.equal((thrown as { code?: unknown } | null)?.code, 'runtime_unavailable')
})

test('after a failed worker-stop, the stop counts only once the worker is stopped, failed or abandoned; a worker left in stop_unknown is abandoned', async () => {
  const settle = async (state: string | undefined, after?: string) => {
    const calls: string[] = []
    let now = state
    const orca: OrcaCall = async (args) => {
      calls.push(args[1])
      if (args[1] === 'worker-abandon') {
        now = after
        return { state: after }
      }
      return now === undefined ? {} : { dispatchId: 'ctx_1', state: now }
    }
    return { done: await settleFailedStop(orca, 'ctx_1'), calls }
  }
  for (const state of ['stopped', 'failed', 'abandoned']) assert.deepEqual(await settle(state), { done: true, calls: ['worker-show'] }, state)
  // A gone terminal leaves the worker in stop_unknown, which Orca does not retry from.
  assert.deepEqual(await settle('stop_unknown', 'abandoned'), { done: true, calls: ['worker-show', 'worker-abandon', 'worker-show'] })
  assert.deepEqual(await settle('stop_unknown', 'stop_unknown'), { done: false, calls: ['worker-show', 'worker-abandon', 'worker-show'] })
  // A stop in flight must finish first; a worker that reported or still runs is not stopped.
  for (const state of ['stopping', 'succeeded', 'ready', 'start_unknown', undefined]) assert.equal((await settle(state)).done, false, String(state))
})

test('a retry starts the agent again on the same task after the stopped dispatch, in the worktree named again', () => {
  const agent: Agent = { id: 'agent-a', name: 'Agent A', role: 'Engineer', team: null, agent: 'claude', model: 'claude-opus-5-5', effort: 'high', active: true, color: '#000', note: '' }
  const args = retryWorkerArgs({ agent, taskId: 'task_1', retryOf: 'ctx_1', worktree: 'branch:orchestra/agent-a-x', home: HOME })
  assert.deepEqual(args.slice(0, 6), ['orchestration', 'worker-start', '--task', 'task_1', '--retry-of', 'ctx_1'])
  for (const [flag, value] of [['--agent', 'claude'], ['--model', 'claude-opus-5-5'], ['--effort', 'high'], ['--worktree', 'branch:orchestra/agent-a-x'], ['--run', 'run_board'], ['--from', 'term_board']]) {
    assert.equal(args[args.indexOf(flag) + 1], value, flag)
  }
  assert.ok(args.includes('--keep-open'))
  assert.ok(!args.includes('--spec-file'))
})

const card = (key: string, extra: Partial<BoardItem>): BoardItem =>
  ({ key, column: 'In Progress', state: 'working', label: 'Working', status: 'dispatched', taskId: null, olderTaskIds: [], reviewer: null, ...extra }) as BoardItem

const mark = (taskId: string, kind: AttentionEntry['kind']): AttentionEntry => ({ kind, taskId, agent: 'Agent A', text: `${kind} text`, at: '2026-11-10T08:00:00.000Z' })

test("a card shows its task's mark or its current review's; a stopped or silent worker's mark replaces the label", () => {
  const items = [
    card('spec:a', { taskId: 'task_1' }),
    card('spec:b', { taskId: 'task_2', column: 'Under Review', state: 'reviewing', label: 'In review: Agent B', reviewer: { key: 'spec:agent-b-review-b', persona: 'agent-b', round: 1, status: 'dispatched' } }),
    card('spec:agent-b-review-b', { taskId: 'task_3' }),
    card('spec:c', { taskId: 'task_4' })
  ]
  const shown = withAttention(items, { task_1: mark('task_1', 'escalation'), task_3: mark('task_3', 'stopped'), task_4: mark('task_4', 'silent') })
  assert.equal(shown[0].label, 'Working')
  assert.equal(shown[0].attention?.kind, 'escalation')
  assert.equal(shown[1].label, 'Worker stopped: Agent A left no report')
  assert.equal(shown[1].attention?.kind, 'stopped')
  assert.equal(shown[3].label, 'Worker not answering: Agent A')
  assert.equal(shown[3].attention?.kind, 'silent')
  assert.equal(withAttention(items, { task_1: mark('task_1', 'escalation') })[3].attention, undefined)
  assert.equal(withAttention(items, {}), items)
})

function memoryStorage() {
  const data: Record<string, unknown> = {}
  return { data, storage: { get: async (key: string) => data[key], set: async (key: string, value: never) => void (data[key] = value) } }
}

test('a mark is replaced only while it is the one read: a report that dropped it meanwhile is not undone', async () => {
  const { storage } = memoryStorage()
  const store = new AttentionStore(storage, () => undefined)
  const read = mark('task_1', 'escalation')
  await store.set('/team', read)
  const next = { ...read, text: 'replaced' }
  assert.equal(await store.replace('/team', read, next), true)
  assert.equal(store.current('/team').task_1?.text, 'replaced')
  // The check read `read`, which is gone now: nothing changes.
  assert.equal(await store.replace('/team', read, { ...read, text: 'stale' }), false)
  await store.delete('/team', 'task_1')
  assert.equal(await store.replace('/team', next, { ...next, text: 'back' }), false)
  assert.deepEqual(store.current('/team'), {})
})

test('a mark is removed only while it is the one read: a newer mark set meanwhile stays', async () => {
  const { storage } = memoryStorage()
  const store = new AttentionStore(storage, () => undefined)
  const read = mark('task_1', 'paused')
  await store.set('/team', read)
  const newer = { ...read, text: 'paused again' }
  await store.set('/team', newer)
  assert.equal(await store.remove('/team', read), false)
  assert.equal(store.current('/team').task_1?.text, 'paused again')
  assert.equal(await store.remove('/team', newer), true)
  assert.deepEqual(store.current('/team'), {})
  assert.equal(await store.remove('/team', newer), false)
})

test("marks stay in the plugin's storage until their task settles: an escalation ends with the task, a stopped worker's at Retry or Done", async () => {
  const { data, storage } = memoryStorage()
  const store = new AttentionStore(storage, () => undefined)
  await store.set('/team', mark('task_1', 'escalation'))
  await store.set('/team', mark('task_2', 'stopped'))
  await store.set('/team', mark('task_3', 'escalation'))
  const again = new AttentionStore(storage, () => undefined)
  await again.ready()
  assert.deepEqual(Object.keys(again.current('/team')).sort(), ['task_1', 'task_2', 'task_3'], 'a reload keeps them')

  // task_1 still runs; task_2 failed after its stop; task_3 reported.
  const items = [card('spec:a', { taskId: 'task_1' }), card('spec:b', { taskId: 'task_2', status: 'failed', column: 'Under Review' }), card('spec:c', { taskId: 'task_3', status: 'completed', column: 'Under Review' })]
  assert.equal(await store.settle('/team', items), true)
  assert.deepEqual(Object.keys(store.current('/team')).sort(), ['task_1', 'task_2'])
  assert.equal(await store.settle('/team', items), false)

  // A new round of the card (another task) and a Done card drop the rest.
  assert.equal(await store.delete('/team', 'task_2', 'escalation'), false, 'only a mark of that kind')
  await store.settle('/team', [card('spec:a', { taskId: 'task_9', olderTaskIds: ['task_1'] }), card('spec:b', { taskId: 'task_2', column: 'Done', status: 'failed' })])
  assert.deepEqual(store.current('/team'), {})
  assert.deepEqual(data.attention, {})
})
