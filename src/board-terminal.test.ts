import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, delimiter, dirname, join } from 'node:path'
import { test as nodeTest } from 'node:test'
import { assert, test } from 'orca/testing'
import { removeTempFolder, removeTempFolderWithRetry, runWithCleanup } from './test-temp-folder'
import { BOARD_TERMINAL_SCRIPT, BOARD_TERMINAL_TITLE, boardTerminalCreateArgs, ensureBoardTerminal } from './board-terminal'
import { CONSOLE_INPUT_SCRIPT } from './board-cli'
import { ensureLauncher, launcherCommand, launcherName, launcherText } from './node-launcher'

const NOTE = 'Orchestra Board: agents it starts report here; the board answers them, nothing to do in this tab.'

/** Orca's own executable, next to the orca CLI on PATH (<app>/resources/bin); this test runner's Node without Orca. */
function orcaApp(): string {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (basename(dir) !== 'bin' || basename(dirname(dir)) !== 'resources') continue
    const root = dirname(dirname(dir))
    const app = process.platform === 'win32' ? join(root, 'Orca.exe') : process.platform === 'darwin' ? join(root, 'MacOS', 'Orca') : join(root, 'orca')
    if (existsSync(app)) return app
  }
  return process.execPath
}

type Running = { child: ChildProcess; output: () => string }

function start(file: string, args: string[], stdin: 'ignore' | 'pipe', options: { cwd?: string; verbatim?: boolean; env?: NodeJS.ProcessEnv } = {}): Running {
  const child = spawn(file, args, {
    cwd: options.cwd,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', ...options.env },
    stdio: [stdin, 'pipe', 'pipe'],
    windowsHide: true,
    windowsVerbatimArguments: options.verbatim
  })
  let output = ''
  child.stdout?.on('data', (chunk) => (output += String(chunk)))
  child.stderr?.on('data', (chunk) => (output += String(chunk)))
  return { child, output: () => output }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitForNote(running: Running): Promise<void> {
  const end = Date.now() + 30_000
  while (!running.output().includes(NOTE) && running.child.exitCode === null && Date.now() < end) await sleep(50)
  assert.ok(running.output().includes(NOTE), `the program prints its note: ${JSON.stringify(running.output())}`)
}

/** Stops the program and, through a launcher, the processes it started; resolves once it has exited. */
async function stop(running: Running): Promise<void> {
  const { child } = running
  if (child.exitCode !== null || child.signalCode !== null || !child.pid) return
  const exited = new Promise((resolve) => child.once('exit', resolve))
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true })
  else child.kill('SIGKILL')
  await Promise.race([exited, sleep(10_000)])
}

/** Whether the process is stopped (Ctrl+Z) rather than running, as ps shows it on macOS and Linux. */
function stopped(pid: number | undefined): boolean {
  if (process.platform === 'win32' || !pid) return false
  return spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim().startsWith('T')
}

/** The program keeps running a while after its input is gone, so the tab is never left to a shell. */
async function assertStaysOpen(running: Running, why: string): Promise<void> {
  await waitForNote(running)
  await sleep(1500)
  assert.equal(running.child.exitCode, null, `still running: ${why}`)
  assert.equal(running.child.signalCode, null, `still running: ${why}`)
  assert.ok(!stopped(running.child.pid), `not stopped: ${why}`)
}

test("the board's terminal program stays open when its stdin is the null device or ends, and runs nothing typed into it", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchestra-terminal-'))
  const started: Running[] = []
  return runWithCleanup(async () => {
    await ensureBoardTerminal(dir, orcaApp())
    const script = join(dir, BOARD_TERMINAL_SCRIPT)
    const nul = start(orcaApp(), [script], 'ignore', { cwd: dir })
    started.push(nul)
    await assertStaysOpen(nul, 'stdin is the null device, as Orca as Node gets it on Windows')
    // Windows has no SIGINT to send to another process (kill ends it); elsewhere Ctrl+C, Ctrl+\ and Ctrl+Z are these signals.
    if (process.platform !== 'win32') {
      for (const [signal, key] of [['SIGINT', 'Ctrl+C'], ['SIGQUIT', 'Ctrl+\\'], ['SIGTSTP', 'Ctrl+Z']] as const) {
        nul.child.kill(signal)
        await assertStaysOpen(nul, `after ${key}`)
      }
    }

    const typed = start(orcaApp(), [script], 'pipe', { cwd: dir })
    started.push(typed)
    await waitForNote(typed)
    // What a wake-up line or a person could type: a shell command and a node one, each would write a file. On macOS and
    // Linux the program reads these lines; on Windows it reads the console (CONIN$), not a stdin that is no console, so
    // there they show only that a piped stdin is not run either.
    typed.child.stdin?.write('echo ran > ran-shell.txt\n')
    typed.child.stdin?.write(`node -e "require('fs').writeFileSync('ran-node.txt', '')"\n`)
    typed.child.stdin?.end()
    await assertStaysOpen(typed, 'its stdin reached its end')
    assert.deepEqual(readdirSync(dir).sort(), [BOARD_TERMINAL_SCRIPT, CONSOLE_INPUT_SCRIPT, launcherName(BOARD_TERMINAL_SCRIPT)].sort(), 'no line was run')
    assert.equal(typed.output().trim(), NOTE, 'it prints its note and nothing else')
  }, async () => {
    await Promise.all(started.map(stop))
  }, () => removeTempFolderWithRetry(dir))
})

nodeTest('on Windows the board terminal runs through board-terminal.cmd on Orca as Node, with no arguments folder under %TEMP%', { skip: process.platform !== 'win32' && 'a .cmd launcher is a Windows matter: skipped' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchestra-terminal-'))
  // A %TEMP% of its own: the machine's is shared with every other process running the CLI's launcher.
  const temp = join(dir, 'temp')
  let running: Running | null = null
  return runWithCleanup(async () => {
    mkdirSync(temp)
    const command = await ensureBoardTerminal(dir, orcaApp(), 'windows')
    const launcher = join(dir, 'board-terminal.cmd')
    assert.equal(command, `"${launcher}"`, 'the command is the quoted path of the .cmd')
    const text = readFileSync(launcher, 'utf8')
    assert.equal(text, launcherText(orcaApp(), BOARD_TERMINAL_SCRIPT, 'windows', { args: false }))
    assert.ok(text.includes('set "ELECTRON_RUN_AS_NODE=1"\r\n"%ORCHESTRA_EXE%" "%~dp0board-terminal.mjs"\r\n'), 'Orca runs the program as Node')
    assert.ok(!/ORCHESTRA_ARGS|%\*|pwsh|powershell/i.test(text), 'it hands over no arguments and runs no PowerShell')
    // As Orca types the command into the cmd terminal: cmd runs the line it was given.
    // Started outside the test folder, so the program it runs does not hold that folder as its working directory.
    running = start(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${command}"`], 'ignore', { cwd: tmpdir(), verbatim: true, env: { TEMP: temp, TMP: temp } })
    await assertStaysOpen(running, 'run through the launcher')
    assert.deepEqual(readdirSync(temp), [], 'nothing is left under %TEMP%')
  }, async () => {
    if (running) await stop(running)
  }, () => removeTempFolderWithRetry(dir))
})

/** The console input path a script passes to openSync, as JavaScript reads its string literal. */
function openedPath(source: string): string {
  const literal = /'([^']*CONIN\$)'/.exec(source)?.[1]
  assert.ok(literal !== undefined, 'the script opens the console input')
  // A backslash keeps the character after it, as in JavaScript for every character the path can hold.
  return literal.replace(/\\(.)/g, '$1')
}

test('on Windows the shared console input module opens the console input device', () => {
  const source = readFileSync(new URL('../scripts/console-input.mjs', import.meta.url), 'utf8')
  assert.equal(openedPath(source), '\\\\.\\CONIN$', 'the device path \\\\.\\CONIN$, not a file at the drive root')
})

test("the command the board passes to terminal create runs the Node launcher, and no PowerShell, on every platform", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchestra-terminal-'))
  return runWithCleanup(async () => {
    const windows = await ensureBoardTerminal(dir, 'C:\\Program Files\\Orca\\Orca.exe', 'windows')
    const input = join(dir, CONSOLE_INPUT_SCRIPT)
    const inputSource = readFileSync(new URL('../scripts/console-input.mjs', import.meta.url), 'utf8')
    assert.equal(readFileSync(input, 'utf8'), inputSource, "the team folder holds the plugin's console input module")
    writeFileSync(input, 'old')
    assert.deepEqual(boardTerminalCreateArgs('C:\\code\\app', windows, 'windows'), [
      'terminal', 'create', '--worktree', 'path:C:/code/app', '--title', BOARD_TERMINAL_TITLE, '--shell', 'cmd.exe', '--command', `"${join(dir, 'board-terminal.cmd')}"`
    ], 'Windows: the .cmd, typed into a cmd terminal')
    const posix = await ensureBoardTerminal(dir, '/Applications/Orca.app/Contents/MacOS/Orca', 'posix')
    assert.equal(readFileSync(input, 'utf8'), inputSource, 'writing the terminal program refreshes the console input module')
    assert.deepEqual(boardTerminalCreateArgs('/code/app', posix, 'posix'), [
      'terminal', 'create', '--worktree', 'path:/code/app', '--title', BOARD_TERMINAL_TITLE, '--command', `sh '${join(dir, 'board-terminal.sh')}'`
    ], 'macOS and Linux: the .sh through sh, in the login shell')
    const sh = readFileSync(join(dir, 'board-terminal.sh'), 'utf8')
    assert.ok(sh.includes(`ELECTRON_RUN_AS_NODE=1 exec '/Applications/Orca.app/Contents/MacOS/Orca' "$(dirname "$0")/board-terminal.mjs"`), 'the .sh runs Orca as Node on the program')
    for (const args of [boardTerminalCreateArgs('C:\\code\\app', windows, 'windows'), boardTerminalCreateArgs('/code/app', posix, 'posix')]) {
      assert.ok(!args.some((arg) => /pwsh|powershell|\.ps1/i.test(arg)), `no PowerShell: ${args.join(' ')}`)
    }
    assert.equal(readFileSync(join(dir, BOARD_TERMINAL_SCRIPT), 'utf8'), readFileSync(new URL('../scripts/board-terminal.mjs', import.meta.url), 'utf8'), "the team folder holds the plugin's program")
  }, () => removeTempFolder(dir))
})

test('on macOS and Linux the launcher command single-quotes the path, a quote in it closed, escaped and reopened', () => {
  assert.equal(launcherCommand('/code/app/board-terminal.sh', 'posix'), "sh '/code/app/board-terminal.sh'")
  assert.equal(launcherCommand("/code/it's/board-terminal.sh", 'posix'), `sh '/code/it'\\''s/board-terminal.sh'`)
  assert.equal(launcherCommand('C:\\Program Files\\Orca\\board-terminal.cmd', 'windows'), '"C:\\Program Files\\Orca\\board-terminal.cmd"', 'Windows: unchanged')
})

/** Whether `sh` runs here: the shell the board's command for macOS and Linux runs the launcher in. */
const shRuns = (() => {
  const ran = spawnSync('sh', ['-c', 'true'], { windowsHide: true })
  return ran.error === undefined && ran.status === 0
})()

nodeTest('through sh, the launcher command runs the launcher in a team folder whose name holds $HOME, a backtick, a quote and a space', { skip: !shRuns && 'sh is not on PATH: skipped' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchestra-shell-'))
  return runWithCleanup(async () => {
    const team = join(dir, "team $HOME `echo ran` it's")
    mkdirSync(team)
    const script = 'launcher-ran.mjs'
    writeFileSync(join(team, script), [
      "import { writeFileSync } from 'node:fs'",
      "import { fileURLToPath } from 'node:url'",
      "import { dirname, join } from 'node:path'",
      "writeFileSync(join(dirname(fileURLToPath(import.meta.url)), 'ran.txt'), '')",
      ''
    ].join('\n'))
    const launcher = await ensureLauncher(team, script, process.execPath, 'posix')
    const command = launcherCommand(launcher, 'posix')
    assert.equal(command, `sh '${launcher.replace(/'/g, `'\\''`)}'`, 'the launcher path as a single-quoted literal')
    // As Orca types the command into the login shell, from outside the team folder.
    const ran = spawnSync('sh', ['-c', command], { cwd: dir, encoding: 'utf8', windowsHide: true })
    assert.equal(ran.status, 0, `the command runs: ${ran.stderr}`)
    assert.equal(ran.stdout, '', 'nothing in the path ran as a command')
    assert.ok(existsSync(join(team, 'ran.txt')), 'the program in the team folder ran')
  }, () => removeTempFolder(dir))
})
