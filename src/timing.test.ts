import { assert, test } from 'orca/testing'
import { stepTimer } from './timing'

/** A clock that moves only when told to. */
function fakeClock(): { now: () => number; advance: (ms: number) => void } {
  let time = 1_000
  return { now: () => time, advance: (ms) => (time += ms) }
}

test('each step is timed in order, then the total', async () => {
  const clock = fakeClock()
  const timer = stepTimer(clock.now)
  const value = await timer.step('folder', async () => {
    clock.advance(2)
    return 'C:/team'
  })
  clock.advance(5)
  await timer.step('launch', async () => clock.advance(2310.4))
  assert.equal(value, 'C:/team')
  assert.equal(timer.summary(), 'folder 2ms, launch 2310ms, total 2317ms')
})

test('a failed step is timed and its error still reaches the caller', async () => {
  const clock = fakeClock()
  const timer = stepTimer(clock.now)
  await assert.rejects(
    () =>
      timer.step('launch', async () => {
        clock.advance(40)
        throw new Error('no such agent CLI')
      }),
    /no such agent CLI/
  )
  assert.equal(timer.summary(), 'launch 40ms, total 40ms')
})

test('with no steps the summary is the total alone', () => {
  assert.equal(stepTimer(fakeClock().now).summary(), 'total 0ms')
})
