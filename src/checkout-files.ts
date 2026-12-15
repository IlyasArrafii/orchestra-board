// Checkout file details and their one-line form for the event log, reports and start messages.
import { lstat } from 'node:fs/promises'
import { join } from 'node:path'
import type { CheckoutFile, MergeCheckout } from './protocol'

/** Maximum number of file names to show in a one-line checkout message. */
export const CHECKOUT_FILES_IN_LINE = 5

/** A file that disappeared after git status, or a symlink, does not count as empty. */
async function isEmptyFile(path: string): Promise<boolean> {
  try {
    const info = await lstat(path)
    return info.isFile() && info.size === 0
  } catch {
    return false
  }
}

/** Adds the empty-file flag to the first `limit` entries, checking only untracked files on disk. */
export async function checkoutFiles(root: string, entries: ReadonlyArray<Omit<CheckoutFile, 'empty'>>, limit: number): Promise<CheckoutFile[]> {
  const files: CheckoutFile[] = []
  for (const { path, kind } of entries.slice(0, limit)) {
    files.push({ path, kind, empty: kind === 'untracked' && (await isEmptyFile(join(root, path))) })
  }
  return files
}

/** Escapes line breaks in a path for a one-line message. */
export const checkoutPathInLine = (path: string): string => path.replace(/\r/g, '\\r').replace(/\n/g, '\\n')

/** Names up to five files with their kinds. `more` counts files outside the supplied array. */
export function checkoutFilesInLine(files: readonly CheckoutFile[], more: number): string {
  const shown = files.slice(0, CHECKOUT_FILES_IN_LINE)
  const names = shown.map(({ path, kind, empty }) => `${checkoutPathInLine(path)} (${kind}${kind === 'untracked' && empty ? ', empty file' : ''})`)
  const remaining = files.length - shown.length + more
  return `${names.join(', ')}${remaining ? ` and ${remaining} more` : ''}`
}

/** Describes the checkout's location, branch mismatch and uncommitted work on one line. */
export function mergeCheckoutInLine({ root, base, branch, files, more }: MergeCheckout): string {
  const count = files.length + more
  const problems = [
    branch === base ? '' : `it is on ${branch ?? 'a detached HEAD'}, not ${base}`,
    count ? `${count} uncommitted ${count === 1 ? 'file' : 'files'}: ${checkoutFilesInLine(files, more)}` : ''
  ].filter(Boolean)
  return `${checkoutPathInLine(root)}: ${problems.join(', with ')}`
}
