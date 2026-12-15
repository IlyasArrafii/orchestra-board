import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** Whether a process the test's own check started, by the ID its script wrote, is still running. */
export function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/**
 * Waits for the holder to exit after its own deadline or the test's stop file.
 */
export async function endHolder(dir: string): Promise<void> {
  const pidPath = join(dir, 'holder.pid')
  if (!existsSync(pidPath)) return
  const pid = Number(readFileSync(pidPath, 'utf8'))
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline && processAlive(pid)) await sleep(50)
  if (processAlive(pid)) throw new Error(`Holder process ${pid} still appears to be running.`)
}
