import { assert, test } from 'orca/testing'
import { assertJsonAnswer, checkedWorker, type MountedWorker } from './test-worker'

test('the JSON answer assertion checks nested values and rejects non-JSON types', () => {
  assertJsonAnswer([null, 'text', 0, false, [1.5], { nested: { value: true } }])
  assert.throws(() => assertJsonAnswer({ nested: { value: undefined } }), /answer\.nested\.value/)
  assert.throws(() => assertJsonAnswer([undefined]), /answer\[0\]/)
  for (const value of [() => {}, NaN, Infinity, Symbol(), BigInt(1), new Date()]) {
    assert.throws(() => assertJsonAnswer({ value }), /answer\.value/)
  }
})

test('the checked worker fails a non-JSON answer, names the request and field, and passes JSON answers and rejections through', async () => {
  const answer = { view: { phase: 'checking' }, steps: [1, 'two', null] }
  const failure = Object.assign(new Error('dispatch_not_found'), { code: 'action_failed' })
  const standIn = {
    request: async (name: string) =>
      name === 'task.mergeStatus'
        ? Promise.reject(failure)
        : name === 'task.merge'
          ? { view: { resolver: { unreportedTip: undefined } } }
          : answer
  } as unknown as MountedWorker
  const worker = checkedWorker(standIn)

  await assert.rejects(
    () => worker.request('task.merge', { key: 'spec:ship' }),
    /task\.merge answer\.view\.resolver\.unreportedTip is not a JSON value/
  )
  assert.equal(await worker.request('board.load', { force: true }), answer)
  await assert.rejects(
    () => worker.request('task.mergeStatus', { key: 'spec:ship' }),
    (error) => error === failure && error instanceof Error && 'code' in error && error.code === 'action_failed'
  )
})
