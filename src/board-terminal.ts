// The board's own terminal on Orca's own Node: scripts/board-terminal.mjs, which the board copies into the team folder
// with the launcher that runs it (board-terminal.cmd on Windows, board-terminal.sh on macOS and Linux), and the
// `orca terminal create` call that opens the tab on it. No PowerShell. Node only: never imported by the editor.
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ensureConsoleInput, writeIfChanged } from './board-cli'
import { ensureLauncher, launcherCommand, launcherPlatform, type LauncherPlatform } from './node-launcher'

export const BOARD_TERMINAL_SCRIPT = 'board-terminal.mjs'

/** The title of the board's terminal tab, which is how the board finds it again after Orca issues new handles. */
export const BOARD_TERMINAL_TITLE = 'Orchestra Board'

const SOURCE = fileURLToPath(new URL('../scripts/board-terminal.mjs', import.meta.url))

/**
 * Writes the shared console input module, board-terminal.mjs and this platform's launcher when missing or out of date
 * (a new Orca path, say), and returns the command that runs the launcher. `executable` is Orca's: the worker runs
 * inside it, so process.execPath.
 */
export async function ensureBoardTerminal(teamFolder: string, executable: string = process.execPath, platform: LauncherPlatform = launcherPlatform()): Promise<string> {
  await ensureConsoleInput(teamFolder)
  await writeIfChanged(join(teamFolder, BOARD_TERMINAL_SCRIPT), await readFile(SOURCE, 'utf8'))
  const launcher = await ensureLauncher(teamFolder, BOARD_TERMINAL_SCRIPT, executable, platform, { args: false })
  return launcherCommand(launcher, platform)
}

/**
 * The `orca terminal create` arguments that open the board's tab on `command`. Orca types --command into the shell the
 * terminal runs, so on Windows the terminal runs cmd, where a quoted path runs the .cmd whatever the default shell is
 * (PowerShell would only print it); macOS and Linux run the login shell, where `sh '<path>'` runs the .sh. Without
 * --focus: Orca opens the tab without switching to it. The host API's terminal.create opens a tab as well (and drops
 * its title), so it would not keep the terminal out of the tab bar either.
 */
export function boardTerminalCreateArgs(repoRoot: string, command: string, platform: LauncherPlatform = launcherPlatform()): string[] {
  return [
    'terminal',
    'create',
    '--worktree',
    `path:${repoRoot.replace(/\\/g, '/')}`,
    '--title',
    BOARD_TERMINAL_TITLE,
    ...(platform === 'windows' ? ['--shell', 'cmd.exe'] : []),
    '--command',
    command
  ]
}
