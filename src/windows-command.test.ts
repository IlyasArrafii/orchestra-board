// scripts/windows-command.mjs: the shared lookup of the file Windows runs for a command and the shared quoting for a
// .cmd or .bat. The .cmd stand-in runs on Windows only: cmd.exe is what reads the quoted line.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { assert, test } from 'orca/testing'
import { commandSpawn, windowsCommand } from '../scripts/windows-command.mjs'
import { removeTempFolder, runWithCleanup } from './test-temp-folder'

test('the Windows lookup takes a command given as a path, a quoted PATH entry, and PATHEXT order', () => {
  const root = mkdtempSync(join(tmpdir(), 'orchestra-windows-command-'))
  return runWithCleanup(() => {
    const bin = join(root, 'bin dir')
    const other = join(root, 'other')
    mkdirSync(bin)
    mkdirSync(other)
    for (const name of ['tool.CMD', 'tool.BAT', 'by-path.CMD', 'default.CMD']) writeFileSync(join(bin, name), '')
    const env = { PATH: `"${bin}"${delimiter}${other}`, PATHEXT: '.CMD;.BAT' }
    assert.equal(windowsCommand(join(bin, 'by-path.CMD'), env), join(bin, 'by-path.CMD'), 'a command given as a path is checked as it is')
    assert.equal(windowsCommand(join(other, 'tool.CMD'), env), null, 'a path Windows has no file for is not searched on the PATH')
    assert.equal(windowsCommand('by-path', env), join(bin, 'by-path.CMD'), 'a PATH entry written in quotes is read without them')
    assert.equal(windowsCommand('tool', env), join(bin, 'tool.CMD'), 'PATHEXT in order: .CMD first')
    assert.equal(windowsCommand('tool', { ...env, PATHEXT: '.BAT;.CMD' }), join(bin, 'tool.BAT'), 'PATHEXT in order: .BAT first')
    assert.equal(windowsCommand('tool.CMD', env), join(bin, 'tool.CMD'), 'a command that already names its extension is not given another')
    assert.equal(windowsCommand('default', { PATH: bin }), join(bin, 'default.CMD'), 'the default PATHEXT when the environment names none')
  }, () => removeTempFolder(root))
})

test('a .cmd stand-in gets spaces, double quotes, trailing backslashes, % ^ & and ! unchanged through the shared quoting', () => {
  // cmd.exe is the program under test in the quoting: only Windows has it.
  if (process.platform !== 'win32') return
  const root = mkdtempSync(join(tmpdir(), 'orchestra-cmd-argument-'))
  return runWithCleanup(() => {
    const dir = join(root, 'shim folder')
    mkdirSync(dir)
    const record = join(root, 'args.json')
    writeFileSync(join(dir, 'record.cjs'), `require('node:fs').writeFileSync(${JSON.stringify(record)}, JSON.stringify(process.argv.slice(2)))\n`)
    // As npm writes a shim: %* passes the arguments on, so the script's own command line parses them once more.
    writeFileSync(join(dir, 'stand-in.cmd'), `@echo off\r\n"${process.execPath}" "%~dp0record.cjs" %*\r\n`)
    const args = ['two words', 'quote "inside" and "again"', 'trailing\\', 'two\\\\', '%OS%', '50%', 'caret ^ here', 'amp & here', 'bang ! here', '100% "done" ^ & !']
    const target = commandSpawn(join(dir, 'stand-in.cmd'), args)
    assert.ok(target !== null, 'the lookup takes the command as a path and runs the .cmd through cmd.exe')
    if (!target) return
    assert.equal(target.verbatim, true, 'cmd.exe reads the line as it is; the script %* parses it once more')
    const ran = spawnSync(target.file, target.args, { encoding: 'utf8', windowsVerbatimArguments: target.verbatim, windowsHide: true })
    assert.equal(ran.status, 0, ran.stderr)
    assert.deepEqual(JSON.parse(readFileSync(record, 'utf8')), args, 'every argument reached the .cmd as it is')
    assert.equal(commandSpawn(join(dir, 'missing.cmd'), []), null, 'a path Windows has no file for is null')
  }, () => removeTempFolder(root))
})
