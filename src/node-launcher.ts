// Launchers that run a JavaScript file on the Node runtime inside Orca's own executable (ELECTRON_RUN_AS_NODE=1),
// so a command needs nothing else installed: orchestra-board.cmd on Windows, orchestra-board.sh on macOS and Linux.
// The board writes them next to the script with the executable's path filled in, and rewrites them when it changes.
// Node only: never imported by the editor.
import { existsSync } from 'node:fs'
import { chmod, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/** The environment variable that names the file holding a Windows launcher's arguments, as cmd received them. */
export const ARGS_FILE_ENV = 'ORCHESTRA_ARGS_FILE'

export type LauncherPlatform = 'windows' | 'posix'

export const launcherPlatform = (platform: NodeJS.Platform = process.platform): LauncherPlatform => (platform === 'win32' ? 'windows' : 'posix')

/** The launcher's file name for a script: `<name>.cmd` on Windows, `<name>.sh` elsewhere. */
export function launcherName(script: string, platform: LauncherPlatform = launcherPlatform()): string {
  return `${script.replace(/\.m?js$/, '')}.${platform === 'windows' ? 'cmd' : 'sh'}`
}

/**
 * orchestra-board.cmd. A batch file that passes its arguments on (`%*`) makes cmd parse them a second time, and cmd
 * then acts on > < | & ^ in them: a `>` writes a file into the folder the command runs in. So the launcher never
 * does: cmd echoes them, untouched, in a REM line (whose rest cmd does not parse) into a file under %TEMP%, in UTF-8,
 * and the script reads and splits them itself (ARGS_FILE_ENV). The code page is restored before the script runs.
 *
 * - Each run makes a folder of its own for that file: %RANDOM% is seeded by the second, so launchers started in the
 *   same second would share a file name. `md` fails on a folder that exists, so the folder is the run's lock.
 *   The launcher releases it when it exits normally. The command-line script clears old empty folders on later runs,
 *   finding them by this folder name (removeOldArgsFolders in scripts/orchestra-board.mjs): a change to the name
 *   here needs the same change there.
 * - The FOR loop variable is U+0001, which typed text never holds: cmd expands FOR variables in the DO command after
 *   %* is in it, so `%%a` would turn an argument's `%a` (or `%~fa`) into the loop's value.
 * - `rem *` keeps a first argument of `/?` from asking REM for its help.
 * - cmd decodes each line of the batch in the code page active when it reads that line, and this file is UTF-8: Orca's
 *   path (under the user's profile, which may hold any letter) is read into a variable while 65001 is active.
 * - %TEMP% never appears inside a parenthesized block: a ")" in the profile path would end the block.
 */
function windowsLauncher(executable: string, script: string): string {
  return [
    '@echo off',
    `rem Runs ${script} on Orca's own Node. Written by the Orchestra Board plugin; it rewrites this file.`,
    'setlocal DisableDelayedExpansion',
    'set "ORCHESTRA_TRIES=0"',
    ':folder',
    'set /a ORCHESTRA_TRIES+=1',
    'if %ORCHESTRA_TRIES% gtr 100 goto nofolder',
    'set "ORCHESTRA_ARGS_DIR=%TEMP%\\orchestra-board-%RANDOM%%RANDOM%"',
    '2>nul md "%ORCHESTRA_ARGS_DIR%" || goto folder',
    `set "${ARGS_FILE_ENV}=%ORCHESTRA_ARGS_DIR%\\args"`,
    ...readExecutable(executable),
    'set "prompt=#"',
    '(',
    '  @echo on',
    '  @for %%\u0001 in (1) do rem * #%*#',
    '  @echo off',
    `) >"%${ARGS_FILE_ENV}%"`,
    ...RESTORE_CODE_PAGE,
    'set "ELECTRON_RUN_AS_NODE=1"',
    `"%ORCHESTRA_EXE%" "%~dp0${script}"`,
    'set "ORCHESTRA_EXIT=%ERRORLEVEL%"',
    `del "%${ARGS_FILE_ENV}%" >nul 2>&1`,
    'rd "%ORCHESTRA_ARGS_DIR%" >nul 2>&1',
    'exit /b %ORCHESTRA_EXIT%',
    ':nofolder',
    '>&2 echo orchestra-board: the launcher could not make a folder for its arguments in %TEMP%.',
    'exit /b 1',
    ''
  ].join('\r\n')
}

/** Keeps the active code page and reads Orca's path into ORCHESTRA_EXE while 65001 (UTF-8) is active. */
function readExecutable(executable: string): string[] {
  return [
    'set "ORCHESTRA_CP="',
    `for /f "tokens=2 delims=:" %%c in ('chcp') do set "ORCHESTRA_CP=%%c"`,
    '>nul 2>&1 chcp 65001',
    // In a batch file a % starts a variable, so a % in the path is doubled.
    `set "ORCHESTRA_EXE=${executable.replace(/%/g, '%%')}"`
  ]
}

const RESTORE_CODE_PAGE = ['if not defined ORCHESTRA_CP goto run', 'set "ORCHESTRA_CP=%ORCHESTRA_CP: =%"', '>nul 2>&1 chcp %ORCHESTRA_CP:.=%', ':run']

/**
 * The .cmd of a script that takes no arguments, such as the board's terminal: it hands none over, so it makes no
 * folder under %TEMP% for them and needs no cleanup when its tab closes.
 */
function windowsLauncherWithoutArgs(executable: string, script: string): string {
  return [
    '@echo off',
    `rem Runs ${script} on Orca's own Node. Written by the Orchestra Board plugin; it rewrites this file.`,
    'setlocal DisableDelayedExpansion',
    ...readExecutable(executable),
    ...RESTORE_CODE_PAGE,
    'set "ELECTRON_RUN_AS_NODE=1"',
    `"%ORCHESTRA_EXE%" "%~dp0${script}"`,
    ''
  ].join('\r\n')
}

/** A POSIX shell string literal: single quotes, a quote inside closed, escaped and reopened. */
const shString = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`

/** orchestra-board.sh: "$@" passes every argument on as it is. */
function posixLauncher(executable: string, script: string): string {
  return [
    '#!/bin/sh',
    `# Runs ${script} on Orca's own Node. Written by the Orchestra Board plugin; it rewrites this file.`,
    `ELECTRON_RUN_AS_NODE=1 exec ${shString(executable)} "$(dirname "$0")/${script}" "$@"`,
    ''
  ].join('\n')
}

/** `args: false` for a script that takes no arguments: its Windows launcher hands none over. */
export type LauncherOptions = { args?: boolean }

export function launcherText(executable: string, script: string, platform: LauncherPlatform = launcherPlatform(), options: LauncherOptions = {}): string {
  if (platform === 'posix') return posixLauncher(executable, script)
  return options.args === false ? windowsLauncherWithoutArgs(executable, script) : windowsLauncher(executable, script)
}

/**
 * Writes the launcher of `folder/<script>` for this platform when it is missing or differs (a new Orca path, say),
 * and returns its path. `executable` is Orca's: the worker runs inside it, so process.execPath.
 */
export async function ensureLauncher(
  folder: string,
  script: string,
  executable: string = process.execPath,
  platform: LauncherPlatform = launcherPlatform(),
  options: LauncherOptions = {}
): Promise<string> {
  const file = join(folder, launcherName(script, platform))
  const text = launcherText(executable, script, platform, options)
  if (!existsSync(file) || (await readFile(file, 'utf8')) !== text) await writeFile(file, text, 'utf8')
  if (platform === 'posix') await chmod(file, 0o755)
  return file
}

/**
 * The command line that runs a launcher: the .cmd by its quoted path, which runs in cmd (PowerShell only prints a
 * quoted path), and the .sh through sh, in any POSIX shell. The .sh path is a single-quoted literal: inside double
 * quotes a POSIX shell would expand $, backticks and backslashes and a " would end the string.
 */
export function launcherCommand(file: string, platform: LauncherPlatform = launcherPlatform()): string {
  return platform === 'windows' ? `"${file}"` : `sh ${shString(file)}`
}
