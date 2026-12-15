import { openSync } from 'node:fs'

/** Opens the terminal's keyboard, or returns null when the process has no terminal. */
export function openConsoleInput(platform, open = openSync) {
  try {
    return open(platform === 'win32' ? '\\\\.\\CONIN$' : '/dev/tty', 'r+')
  } catch {
    return null
  }
}
