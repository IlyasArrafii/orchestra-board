// The one copy of how the board's command line and the developer script find the file Windows runs for a command, and
// run a .cmd or .bat through cmd.exe with its arguments escaped. Plain JavaScript, no dependencies: the board writes
// this file into the team folder next to the command line, and both programs import it.
import { existsSync } from 'node:fs'
import { delimiter, extname, join } from 'node:path'

/** The characters cmd.exe reads itself. */
const CMD_META = /([()\][%!^"`<>&|;, *?])/g

/**
 * One argument for a .cmd or .bat on cmd's command line: quoted as the C runtime reads it, then each meta character
 * escaped twice (cmd parses the line, and the script's %* parses it again).
 */
function cmdArgument(arg) {
  const quoted = `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1')}"`
  return quoted.replace(CMD_META, '^$1').replace(CMD_META, '^$1')
}

/**
 * The file Windows runs for `command`: the PATH and PATHEXT search a shell does, a command given as a path (with a
 * slash or a backslash) as it is, and the quotes around a PATH entry ignored; null when there is none.
 */
export function windowsCommand(command, env = process.env) {
  if (/[\\/]/.test(command)) return existsSync(command) ? command : null
  const extensions = extname(command) ? [''] : (env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
  for (const dir of (env.Path || env.PATH || '').split(delimiter).filter(Boolean)) {
    for (const extension of extensions) {
      const file = join(dir.replace(/^"(.*)"$/, '$1'), command + extension)
      if (existsSync(file)) return file
    }
  }
  return null
}

/**
 * What a spawn runs for `command` and `args`: on Windows a .cmd or .bat (an npm CLI's shim) through cmd.exe, its
 * arguments escaped and passed on verbatim, another file Windows finds as it is, and null when Windows has no file for
 * it. Elsewhere, the command as it is.
 */
export function commandSpawn(command, args, env = process.env) {
  if (process.platform !== 'win32') return { file: command, args, verbatim: false }
  const found = windowsCommand(command, env)
  if (!found) return null
  if (!/\.(cmd|bat)$/i.test(found)) return { file: found, args, verbatim: false }
  return {
    file: env.ComSpec || 'cmd.exe',
    args: ['/d', '/s', '/c', `"${found.replace(CMD_META, '^$1')} ${args.map(cmdArgument).join(' ')}"`],
    verbatim: true
  }
}
