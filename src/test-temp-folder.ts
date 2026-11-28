import { chmodSync, lstatSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'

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
