import { assert, test } from 'orca/testing'
import { CardQueue } from './card-queue'

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve = () => {}
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

test('jobs on one card run one after another, in order; other cards do not wait', async () => {
  const queue = new CardQueue()
  const order: string[] = []
  const gate = deferred()
  const first = queue.run('spec:a', 'start', async (lock) => {
    order.push(`first:${lock.waited}`)
    await gate.promise
    order.push('first done')
  })
  const second = queue.run('spec:a', 'assign', async (lock) => {
    order.push(`second:${lock.waited}`)
  })
  await queue.run('spec:b', 'start', async (lock) => {
    order.push(`other:${lock.waited}`)
  })
  assert.deepEqual(order, ['first:false', 'other:false'])
  assert.ok(queue.busy('spec:a', 'start'))
  assert.ok(queue.busy('spec:a', 'assign'))
  assert.ok(!queue.busy('spec:a', 'review'))
  gate.resolve()
  await Promise.all([first, second])
  assert.deepEqual(order, ['first:false', 'other:false', 'first done', 'second:true'])
  assert.ok(!queue.busy('spec:a', 'start'))
})

test('a failed job releases the card and its error goes to its caller only', async () => {
  const queue = new CardQueue()
  const failed = queue.run('spec:a', 'start', async () => {
    throw new Error('worker-start failed')
  })
  const next = queue.run('spec:a', 'start', async () => 'started')
  await assert.rejects(failed, /worker-start failed/)
  assert.equal(await next, 'started')
  assert.ok(!queue.busy('spec:a', 'start'))
})

test('a rename moves the lock: jobs under the old and the new name wait, and see the new name', async () => {
  const queue = new CardQueue()
  const gate = deferred()
  const renamed = deferred()
  const seen: string[] = []
  const assign = queue.run('spec:unassigned-x', 'assign', async (lock) => {
    lock.renamed('spec:agent-a-x')
    renamed.resolve()
    await gate.promise
  })
  const viaOld = queue.run('spec:unassigned-x', 'start', async (lock) => {
    seen.push(`old:${lock.key}:${lock.names.join(',')}`)
  })
  await renamed.promise
  const viaNew = queue.run('spec:agent-a-x', 'priority', async (lock) => {
    seen.push(`new:${lock.key}:${lock.waited}`)
  })
  assert.ok(queue.busy('spec:agent-a-x', 'start'))
  gate.resolve()
  await Promise.all([assign, viaOld, viaNew])
  assert.deepEqual(seen, ['old:spec:agent-a-x:spec:unassigned-x,spec:agent-a-x', 'new:spec:agent-a-x:true'])
})

test('an idle card forgets its old names, so a new card may take a freed name', async () => {
  const queue = new CardQueue()
  await queue.run('spec:unassigned-x', 'assign', async (lock) => lock.renamed('spec:agent-a-x'))
  const key = await queue.run('spec:unassigned-x', 'create', async (lock) => {
    assert.equal(lock.waited, false)
    return lock.key
  })
  assert.equal(key, 'spec:unassigned-x')
})

test('a request arriving during a rename follows it, even after the renaming job settles', async () => {
  const queue = new CardQueue()
  const renamed = deferred()
  const finishRename = deferred()
  const finishRead = deferred()
  const assign = queue.run('spec:before', 'assign', async (lock) => {
    lock.renamed('spec:after')
    renamed.resolve()
    await finishRename.promise
  })
  await renamed.promise
  const pending = queue.request('spec:before', async (request) => {
    await finishRead.promise
    return queue.run(request, 'start', async (lock) => lock.key)
  })
  finishRename.resolve()
  await assign
  await queue.request('spec:before', async (request) => {
    assert.equal(request.key, 'spec:before')
  })
  finishRead.resolve()
  assert.equal(await pending, 'spec:after')
})

test('a request for a reused name gets its own lock while the renamed card still has work queued', async () => {
  const queue = new CardQueue()
  const finish = deferred()
  const rename = queue.run('spec:before', 'assign', async (lock) => lock.renamed('spec:after'))
  const wait = queue.run('spec:before', 'start', async (lock) => {
    await finish.promise
    return lock.key
  })
  await rename
  try {
    await queue.request('spec:before', (request) => {
      const started = queue.run(request, 'priority', async (lock) => lock.key)
      assert.ok(queue.busy('spec:before', 'priority'))
      assert.ok(!queue.busy('spec:after', 'priority'))
      return started.then((key) => assert.equal(key, 'spec:before'))
    })
  } finally {
    finish.resolve()
    assert.equal(await wait, 'spec:after')
  }
})

test('a job may change its label: busy sees the new one, and the card is released all the same', async () => {
  const queue = new CardQueue()
  const gate = deferred()
  const relabeled = deferred()
  const job = queue.run('spec:a', 'auto', async (lock) => {
    lock.relabel('start')
    relabeled.resolve()
    await gate.promise
  })
  await relabeled.promise
  assert.ok(queue.busy('spec:a', 'start'))
  assert.ok(!queue.busy('spec:a', 'auto'))
  gate.resolve()
  await job
  assert.ok(!queue.busy('spec:a', 'start'))
})

test('busyWhere sees a job on any card by its current key, and nothing once the cards are idle', async () => {
  const queue = new CardQueue()
  const gate = deferred()
  const renamed = deferred()
  const job = queue.run('spec:unassigned-x', 'start', async (lock) => {
    lock.renamed('spec:agent-a-x')
    renamed.resolve()
    await gate.promise
  })
  await renamed.promise
  assert.ok(queue.busyWhere((key) => key.startsWith('spec:agent-a-')))
  assert.ok(!queue.busyWhere((key) => key.startsWith('spec:unassigned-')))
  assert.ok(!queue.busyWhere((key) => key.startsWith('spec:agent-archive-')))
  gate.resolve()
  await job
  assert.ok(!queue.busyWhere(() => true))
})
