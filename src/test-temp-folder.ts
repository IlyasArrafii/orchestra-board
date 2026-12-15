import { chmodSync, lstatSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'

/** Run every cleanup and keep the test body's failure first. */
export async function runWithCleanup<T>(
  body: () => T | Promise<T>,
  ...cleanups: Array<() => void | Promise<void>>
): Promise<T> {
  const failures: unknown[] = []
  try {
    return await body()
  } catch (error) {
    failures.push(error)
    throw error
  } finally {
    for (const cleanup of cleanups) {
      try {
        await cleanup()
      } catch (error) {
        failures.push(error)
      }
    }
    if (failures.length > 1) {
      const [first, ...rest] = failures.map((error) => error instanceof Error ? error.message : String(error))
      // Node's TAP reporter prints the aggregate message without its nested errors.
      throw new AggregateError(failures, `${first}; cleanup also failed: ${rest.join('; ')}`)
    }
    if (failures.length === 1) throw failures[0]
  }
}

const BOARD_WORK_TIMEOUT_MS = 20_000

/**
 * Tracks writes across worker reloads, including work started by an already tracked promise.
 *
 * `folder` is the folder the harness removes once the wait is over, so the one line a run-out writes (below) names the
 * folder a leftover in the temp folder shows. `boundMs` is the bound of a `wait` that names none: the harnesses keep
 * 20 seconds for their teardown wait; only this helper's own tests pass a shorter one.
 */
export function trackBoardWork(folder: string, boundMs = BOARD_WORK_TIMEOUT_MS) {
  const pending = new Set<Promise<unknown>>()

  return {
    observe(work: Promise<unknown>): void {
      pending.add(work)
      const forget = () => pending.delete(work)
      void work.then(forget, forget)
    },
    /**
     * Resolves once every observed promise has settled. The bound keeps a hung piece of work from hanging the suite.
     * A run-out calls `onTimeout` when the caller passes one (a test that fails on it). Otherwise it changes no result:
     * it writes one line to stderr, the only sign the wait's guarantee did not hold.
     */
    async wait(timeoutMs = boundMs, onTimeout?: () => void): Promise<void> {
      if (!pending.size) return
      const timeout = new AbortController()
      const expired = setTimeout(timeoutMs, undefined, { signal: timeout.signal })
      try {
        while (pending.size) {
          const settled = await Promise.race([Promise.allSettled(pending), expired])
          if (!settled) break
        }
      } finally {
        timeout.abort()
      }
      if (!pending.size) return
      if (onTimeout) {
        onTimeout()
        return
      }
      console.warn(
        `The wait for the board's work ran out after its bound of ${timeoutMs / 1000} seconds, with ${pending.size} still pending: ${folder} may be written to after it is removed.`
      )
    }
  }
}

function ignoreMissing(error: unknown): void {
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
}

/** Tests pass a stand-in so they can cover a link that cannot be removed. */
type RemoveLink = (path: string) => void

/** Recursive rm in Orca's Node can follow junctions and fail at read-only Git objects. */
export function removeTempFolder(folder: string, removeLink: RemoveLink = unlinkSync): void {
  const entries: { path: string; directory: boolean; readOnly: boolean }[] = []

  function collect(path: string): void {
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (!stat) return
    if (stat.isSymbolicLink()) {
      const message = `The link ${path} could not be removed, so ${folder} stays.`
      try {
        removeLink(path)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw new Error(message, { cause: error })
        }
      }
      if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
        throw new Error(message)
      }
      return
    }
    if (stat.isDirectory()) {
      let names: string[]
      try {
        names = readdirSync(path)
      } catch (error) {
        ignoreMissing(error)
        return
      }
      for (const name of names) collect(join(path, name))
    }
    entries.push({ path, directory: stat.isDirectory(), readOnly: !(stat.mode & 0o200) })
  }

  // A link failure must leave the ordinary files and directories in place.
  collect(folder)
  for (const { path, directory, readOnly } of entries) {
    try {
      if (directory) {
        rmdirSync(path)
      } else {
        if (readOnly) {
          const stat = lstatSync(path, { throwIfNoEntry: false })
          if (stat?.isFile()) chmodSync(path, stat.mode | 0o200)
        }
        unlinkSync(path)
      }
    } catch (error) {
      // A child process that is still ending may have removed its own files.
      ignoreMissing(error)
    }
  }
}

/** A child process may still hold its working directory briefly after it is stopped. */
export async function removeTempFolderWithRetry(folder: string, removeLink: RemoveLink = unlinkSync): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      removeTempFolder(folder, removeLink)
      return
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException
      if (attempt >= 8 || !['EBUSY', 'EPERM', 'ENOTEMPTY'].includes(code ?? '')) throw error
      await setTimeout(100 * (attempt + 1))
    }
  }
}
