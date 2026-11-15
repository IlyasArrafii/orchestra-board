// The board's own terminal, on the Node runtime that ships with Orca (ELECTRON_RUN_AS_NODE=1). Orca binds the
// board's Run to this terminal, so agents the board starts report here instead of to a coordinator session. The board
// reads that mail as it arrives and answers their questions itself, so Orca rarely has a wake-up line to type; one
// that comes anyway lands here and does nothing. The board finds the tab again by its title after Orca restarts.
//
// The board writes this file into the team folder next to its launchers (board-terminal.cmd on Windows,
// board-terminal.sh elsewhere). It never exits on its own: when it ended, the tab would be left to a shell, and the
// shell would run Orca's wake-up lines. Plain JavaScript, no dependencies.
import { createReadStream, openSync } from 'node:fs'

const TITLE = 'Orchestra Board'
const NOTE = 'Orchestra Board: agents it starts report here; the board answers them, nothing to do in this tab.'
/** How long to wait before reading the console again after a read came back empty, so that never spins. */
const REREAD_MS = 200

/**
 * Where typed lines come from, or null when nothing can be typed. On Windows, Orca's executable running as Node gets
 * the console for its output but not for its input: its stdin is NUL, which ends at once. So when stdin is no terminal
 * there, the console's input (CONIN$) is read instead. `console` says the input is a console, where more can be typed
 * after a read came back empty.
 */
function openInput() {
  if (process.platform !== 'win32' || process.stdin.isTTY) return { fd: 0, console: Boolean(process.stdin.isTTY) }
  try {
    return { fd: openSync('\\\\.\\CONIN$', 'r+'), console: true }
  } catch {
    // No console (a detached process): nothing can be typed here.
    return null
  }
}

/**
 * Reads and drops every line typed into the tab. A console read comes back empty on Ctrl+D (on Windows on Ctrl+C or
 * Ctrl+Z, Enter), which ends the stream though the person can type on, so the console is read again. A pipe or the
 * null device that ends stays ended, and the program stays as it is.
 */
function swallowInput(input) {
  if (input === null) return
  const stream = createReadStream('', { fd: input.fd, autoClose: false })
  stream.on('data', () => undefined)
  stream.on('error', () => undefined)
  if (input.console) stream.on('end', () => setTimeout(() => swallowInput(input), REREAD_MS))
}

process.title = TITLE
if (process.stdout.isTTY) process.stdout.write(`\x1b]0;${TITLE}\x07\x1b[36m${NOTE}\x1b[0m\n`)
else process.stdout.write(`${NOTE}\n`)

// Keys that would end or suspend the program and leave the tab to the shell: Ctrl+C and Ctrl+Break on Windows; Ctrl+C,
// Ctrl+\ and Ctrl+Z elsewhere. SIGHUP still ends it, as the tab closes. Windows can listen for its own signals only.
const ignored = process.platform === 'win32' ? ['SIGINT', 'SIGBREAK'] : ['SIGINT', 'SIGQUIT', 'SIGTSTP']
for (const signal of ignored) process.on(signal, () => undefined)
swallowInput(openInput())
// Keeps the program running whatever happens to its input.
setInterval(() => undefined, 1 << 30)
