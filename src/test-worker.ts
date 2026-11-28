// The worker on the test kit's mock host, with Orca's JSON check on every request's answer.
// The mock host returns the handler's raw value; Orca checks that value is JSON before it passes it on,
// so a handler that leaves a field undefined must fail its test here, not only in front of a panel.
import { assert, mountWorker, type MountWorkerOptions, type TestWorker, type WorkerModule } from 'orca/testing'

/** The worker `mountWorker` returns: requests, posts, logs and the mock host. */
export type MountedWorker = TestWorker

/**
 * Fails on a value Orca would not pass on: `undefined` (nested too), a function, a symbol, a bigint, a
 * non-finite number, or an object that is neither a plain object nor an array. The message names the path.
 */
export function assertJsonAnswer(value: unknown, path = 'answer'): void {
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) return
  if (Array.isArray(value)) {
    for (const [index, entry] of value.entries()) assertJsonAnswer(entry, `${path}[${index}]`)
    return
  }
  assert.ok(typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype, `${path} is not a JSON value`)
  for (const [key, entry] of Object.entries(value)) assertJsonAnswer(entry, `${path}.${key}`)
}

/**
 * `worker`, with every request's answer checked as Orca checks it before a panel gets it. A request the
 * worker rejects rejects with the same error; a non-JSON answer rejects with the request and field path.
 */
export function checkedWorker(worker: MountedWorker): MountedWorker {
  return new Proxy(worker, {
    get(target, property, receiver) {
      if (property !== 'request') return Reflect.get(target, property, receiver)
      return async (...args: unknown[]): Promise<unknown> => {
        const answer: unknown = await Reflect.apply(target.request, target, args)
        assertJsonAnswer(answer, `${String(args[0])} answer`)
        return answer
      }
    }
  })
}

/** Mounts the worker on the mock host and checks every request's answer with `assertJsonAnswer`. */
export async function mountCheckedWorker(module: WorkerModule, options?: MountWorkerOptions): Promise<MountedWorker> {
  return checkedWorker(await mountWorker(module, options))
}
