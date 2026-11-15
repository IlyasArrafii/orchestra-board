// Runs Orchestra Board in Orca's dev mode from a runtime folder: a detached worktree of the checkout. Orca reloads a
// development plugin whenever a file in its folder changes, so with the team folder (.orca-team) inside the dev-loaded
// checkout every board write restarts the board mid-action. The runtime holds the code; the team folder stays in the
// checkout, and the board finds its scripts from its own folder (pluginRoot in src/worker.ts). README, "Developing the
// board". Run it with node or bun; plain JavaScript, no dependencies.
//
// It never approves on its own: when Orca answers approval_required, it shows the grants and passes --approve only after
// a yes. The probe file is the only thing it writes in the team folder.
import { spawnSync } from 'node:child_process'
import { existsSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { delimiter, dirname, extname, join, resolve, sep } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const USAGE = `Usage: node scripts/dev-runtime.mjs <action> [options]   (or bun in place of node)

  setup    create or update the runtime, unload the checkout (and any other loaded worktree of it), load the runtime, probe
  update   move the runtime to the ref (run it after each merge): the board reloads once
  status   the dev-loaded folder, the runtime's commit against the ref, and the probe
  remove   unload the runtime, load the checkout back (asking first), remove the worktree

  --repo <folder>          the checkout (default: the repository this script is in)
  --runtime <folder>       the runtime folder (default: <repo>-runtime, next to the checkout)
  --ref <ref>              what the runtime checks out (default: the checkout's current branch)
  --team-folder <folder>   the folder the probe writes in (default: <repo>/.orca-team)
  --probe-seconds <0-60>   how long Orca gets to notice the probe file (default: 3)`

const ACTIONS = ['setup', 'update', 'status', 'remove']
const OPTIONS = ['repo', 'runtime', 'ref', 'team-folder', 'probe-seconds']
const PLUGIN_ID = 'orchestra-board'
const PROBE_FILE = '.dev-runtime-probe.tmp'
const WINDOWS = process.platform === 'win32'

/** A failure the script names and stops on: its message is printed, and the script exits 1. */
class Failure extends Error {}

/** The end of a run with an exit code other than 0, after its messages are printed. */
class Exit extends Error {
  constructor(code) {
    super(`exit ${code}`)
    this.code = code
  }
}

function say(text) {
  process.stdout.write(`${text}\n`)
}

function parseArgs(args) {
  const values = []
  const options = {}
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg.startsWith('--') && arg.length > 2) {
      const [name, inline] = arg.slice(2).split(/=(.*)/s, 2)
      if (!OPTIONS.includes(name)) throw new Failure(`There is no option --${name}.\n\n${USAGE}`)
      const value = inline ?? args[++i]
      if (value === undefined || value === '') throw new Failure(`--${name} needs a value.`)
      options[name] = value
    } else values.push(arg)
  }
  if (values.length !== 1 || !ACTIONS.includes(values[0])) throw new Failure(USAGE)
  return { action: values[0], options }
}

function probeSeconds(value) {
  if (value === undefined) return 3
  if (!/^\d+$/.test(value) || Number(value) > 60) throw new Failure('--probe-seconds needs a whole number of seconds from 0 to 60.')
  return Number(value)
}

function git(args) {
  const result = spawnSync('git', args, { encoding: 'utf8', windowsHide: true })
  if (result.error) throw new Failure(`git ${args.join(' ')} did not start: ${result.error.message}`)
  const text = `${result.stdout}${result.stderr}`.trim()
  if (result.status !== 0) throw new Failure(`git ${args.join(' ')} exited ${result.status}. ${text}`.trim())
  return result.stdout.trim()
}

/** The file Windows runs for `command`: the PATH and PATHEXT search a shell does; null when there is none. */
function windowsCommand(command) {
  const extensions = extname(command) ? [''] : (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
  for (const dir of (process.env.Path || process.env.PATH || '').split(delimiter).filter(Boolean)) {
    for (const extension of extensions) {
      const file = join(dir.replace(/^"(.*)"$/, '$1'), command + extension)
      if (existsSync(file)) return file
    }
  }
  return null
}

const CMD_META = /([()\][%!^"`<>&|;, *?])/g

/** One argument for a .cmd or .bat on cmd's command line: quoted as the C runtime reads it, then each meta character escaped twice (cmd parses the line, and the script's %* parses it again). */
function cmdArgument(arg) {
  const quoted = `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1')}"`
  return quoted.replace(CMD_META, '^$1').replace(CMD_META, '^$1')
}

/** The orca CLI on PATH, as a file and arguments spawnSync runs: a .cmd runs through cmd, escaped. */
function orcaCommand(args) {
  if (!WINDOWS) return ['orca', args, false]
  const found = windowsCommand('orca')
  if (!found) throw new Failure('The orca CLI is not on the PATH.')
  if (!/\.(cmd|bat)$/i.test(found)) return [found, args, false]
  return [process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${found.replace(CMD_META, '^$1')} ${args.map(cmdArgument).join(' ')}"`], true]
}

/** Every answer of the orca CLI as { exit, ok, result, error }: a refusal (exit 1 or 3) is an answer the caller reads. */
function orca(args) {
  const [file, argv, verbatim] = orcaCommand([...args, '--json'])
  // Run on Orca's own Node (ELECTRON_RUN_AS_NODE=1), this script would pass that on and start Orca's CLI as plain Node.
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const result = spawnSync(file, argv, { env, encoding: 'utf8', windowsHide: true, windowsVerbatimArguments: verbatim, maxBuffer: 64 * 1024 * 1024 })
  if (result.error) {
    const missing = result.error.code === 'ENOENT'
    throw new Failure(missing ? 'The orca CLI is not on the PATH.' : `orca ${args.join(' ')} did not start: ${result.error.message}`)
  }
  const text = `${result.stdout}${result.stderr}`.replace(/^﻿/, '')
  const start = text.indexOf('{')
  let parsed = null
  if (start >= 0) {
    try {
      parsed = JSON.parse(text.slice(start))
    } catch {
      parsed = null
    }
  }
  if (!parsed || typeof parsed !== 'object') throw new Failure(`orca ${args.join(' ')} exited ${result.status} without a JSON answer. ${text}`.trim())
  return { exit: result.status, ok: Boolean(parsed.ok) && result.status === 0, result: parsed.result, error: parsed.error ?? {} }
}

function fullPath(path) {
  const full = resolve(path)
  const trimmed = full.replace(/[\\/]+$/, '')
  return trimmed || full
}

function comparable(path) {
  const full = fullPath(path)
  return WINDOWS ? full.toLowerCase() : full
}

function samePath(a, b) {
  return comparable(a) === comparable(b)
}

function inside(path, folder) {
  return comparable(path).startsWith(comparable(folder) + sep)
}

let reader = null
let lines = null

/** The next line typed (or piped) in, or '' when the input has ended. One reader for every question, so piped answers are not lost between them. */
async function nextLine() {
  if (!lines) {
    reader = createInterface({ input: process.stdin, crlfDelay: Infinity })
    lines = reader[Symbol.asyncIterator]()
  }
  const next = await lines.next()
  return next.done ? '' : next.value
}

async function confirm(question) {
  process.stdout.write(`${question} [y/N] `)
  const answer = await nextLine()
  if (!process.stdin.isTTY) say('')
  return /^(y|yes)$/i.test(answer.trim())
}

function list(value) {
  if (value === undefined || value === null) return []
  return Array.isArray(value) ? value : [value]
}

/**
 * Orca has no command that lists development folders; `dev unload` of a folder that is not loaded refuses with
 * plugin_not_found and names the loaded ones. The folder asked for is never loaded, so nothing is unloaded.
 */
function loadedFolders(ctx) {
  const answer = orca(['plugin', 'dev', 'unload', join(ctx.runtime, '.dev-runtime-query')])
  if (answer.ok) throw new Failure('orca plugin dev unload answered ok for a folder that is never loaded.')
  if (answer.error.code !== 'plugin_not_found') throw new Failure(`orca plugin dev unload: ${answer.error.message}`)
  if (!answer.error.data || answer.error.data.loaded === undefined || answer.error.data.loaded === null) {
    throw new Failure("orca plugin dev unload answered plugin_not_found without data.loaded, the list of loaded folders this script reads. Orca's answer changed: update loadedFolders in scripts/dev-runtime.mjs.")
  }
  return list(answer.error.data.loaded).filter(Boolean)
}

function isLoaded(ctx, folder) {
  return loadedFolders(ctx).some((loaded) => samePath(loaded, folder))
}

function unloadFolder(folder) {
  const answer = orca(['plugin', 'dev', 'unload', folder])
  if (!answer.ok) throw new Failure(`orca plugin dev unload ${folder}: ${answer.error.message}`)
  say(`Unloaded ${folder}.`)
}

/**
 * Loads a folder; on approval_required the person sees the grants and decides. Returns false when they decline, after
 * telling them what runs now and what to do next (`declined`).
 */
async function loadFolder(folder, declined) {
  const answer = orca(['plugin', 'dev', 'load', folder])
  if (answer.ok) {
    say(`Loaded ${folder}.`)
    return true
  }
  if (answer.error.code !== 'approval_required') throw new Failure(`orca plugin dev load ${folder}: ${answer.error.message}`)
  const approval = answer.error.data ?? {}
  const fingerprint = approval.approvalFingerprint ? String(approval.approvalFingerprint) : ''
  if (!fingerprint) throw new Failure(`orca plugin dev load ${folder} needs approval but named no fingerprint: ${answer.error.message}`)
  const grants = approval.grants ?? {}
  say(`${approval.name} ${approval.version} needs your approval before Orca runs it. Approving grants:`)
  if (grants.executionDescription) say(`  - ${grants.executionDescription}`)
  for (const capability of list(grants.capabilities)) if (capability) say(`  - ${capability.description}`)
  for (const contribution of list(grants.contributions)) if (contribution) say(`  - ${contribution.kind}: ${contribution.name}`)
  if (approval.why) say(approval.why)
  if (!(await confirm('Approve and load?'))) {
    say(`Not approved: ${folder} stays loaded, but nothing in it runs. ${declined}`)
    return false
  }
  const approved = orca(['plugin', 'dev', 'load', folder, '--approve', fingerprint])
  if (!approved.ok) throw new Failure(`orca plugin dev load ${folder} --approve: ${approved.error.message}`)
  say(`Approved and loaded ${folder}.`)
  return true
}

function devChangeCount() {
  const answer = orca(['plugin', 'list'])
  if (!answer.ok) throw new Failure(`orca plugin list: ${answer.error.message}`)
  const plugin = list(answer.result?.plugins).find((entry) => entry && entry.isDev && (entry.pluginKey === PLUGIN_ID || String(entry.pluginKey).endsWith(`.${PLUGIN_ID}`)))
  return plugin ? Number.parseInt(plugin.devChangeCount, 10) || 0 : null
}

function isFolder(path) {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

/**
 * Writes a file in the team folder, as a board write would, gives Orca --probe-seconds to notice it, checks that the
 * reload count did not move, and only then deletes the file: a file gone before Orca's watcher looks may not count as a
 * change.
 */
async function probe(ctx) {
  if (!isFolder(ctx.teamFolder)) {
    say(`Probe skipped: ${ctx.teamFolder} does not exist yet.`)
    return true
  }
  const before = devChangeCount()
  if (before === null) {
    say('Probe skipped: Orca has no development Orchestra Board loaded.')
    return true
  }
  const file = join(ctx.teamFolder, PROBE_FILE)
  writeFileSync(file, 'Written and deleted by scripts/dev-runtime.mjs to check that team folder writes do not reload the board.\n')
  let after
  try {
    await new Promise((done) => setTimeout(done, ctx.probeSeconds * 1000))
    after = devChangeCount()
  } finally {
    rmSync(file, { force: true })
  }
  if (after === before) {
    say(`Probe: wrote and deleted a file in ${ctx.teamFolder}; the reload count stayed at ${before}.`)
    return true
  }
  say(`Probe: wrote and deleted a file in ${ctx.teamFolder}; the reload count moved from ${before} to ${after}. The team folder is inside the dev-loaded folder: run setup.`)
  return false
}

function worktrees(ctx) {
  return git(['-C', ctx.repo, 'worktree', 'list', '--porcelain'])
    .split(/\r?\n/)
    .filter((line) => line.startsWith('worktree '))
    .map((line) => line.slice('worktree '.length))
}

function hasRuntime(ctx) {
  return worktrees(ctx).some((worktree) => samePath(worktree, ctx.runtime))
}

function assertRuntime(ctx) {
  if (!hasRuntime(ctx)) throw new Failure(`${ctx.runtime} is not a worktree of ${ctx.repo}. Run setup first.`)
}

function commit(folder, name) {
  return git(['-C', folder, 'rev-parse', '--verify', `${name}^{commit}`])
}

function sayRuntimeCommit(ctx) {
  const head = commit(ctx.runtime, 'HEAD')
  const target = commit(ctx.repo, ctx.ref)
  if (head === target) {
    say(`Runtime: ${head.slice(0, 7)}, the commit of ${ctx.ref}.`)
    return
  }
  const behind = git(['-C', ctx.repo, 'rev-list', '--count', `${head}..${target}`])
  say(`Runtime: ${head.slice(0, 7)}; ${ctx.ref} is at ${target.slice(0, 7)}, ${behind} commit(s) ahead. Run update.`)
}

async function setup(ctx) {
  if (hasRuntime(ctx)) {
    git(['-C', ctx.runtime, 'checkout', '--detach', ctx.ref])
    say(`Runtime ${ctx.runtime} moved to ${ctx.ref}.`)
  } else {
    if (existsSync(ctx.runtime)) throw new Failure(`${ctx.runtime} exists and is not a worktree of ${ctx.repo}. Pass another --runtime.`)
    git(['-C', ctx.repo, 'worktree', 'add', '--detach', ctx.runtime, ctx.ref])
    say(`Runtime ${ctx.runtime} created at ${ctx.ref}.`)
  }
  // Every folder of this board that Orca has dev-loaded, other than the runtime, goes: the checkout, or a runtime set up
  // elsewhere. Left loaded, it would run next to the runtime under the same plugin key and take over again after remove.
  const ours = worktrees(ctx)
  for (const folder of loadedFolders(ctx)) {
    if (samePath(folder, ctx.runtime)) continue
    if (ours.some((worktree) => samePath(worktree, folder))) unloadFolder(folder)
  }
  if (!(await loadFolder(ctx.runtime, 'No board runs now: the checkout is unloaded. Run setup again to approve, or remove to go back to the checkout.'))) throw new Exit(3)
  sayRuntimeCommit(ctx)
  if (!(await probe(ctx))) throw new Exit(1)
}

function update(ctx) {
  assertRuntime(ctx)
  git(['-C', ctx.runtime, 'checkout', '--detach', ctx.ref])
  sayRuntimeCommit(ctx)
}

async function status(ctx) {
  const loaded = loadedFolders(ctx)
  if (!loaded.length) say('Dev-loaded: nothing.')
  for (const folder of loaded) {
    const label = samePath(folder, ctx.runtime) ? 'the runtime' : samePath(folder, ctx.repo) ? 'the checkout: its team folder writes reload the board; run setup' : 'another folder'
    say(`Dev-loaded: ${folder} (${label}).`)
  }
  if (hasRuntime(ctx)) sayRuntimeCommit(ctx)
  else say(`Runtime: ${ctx.runtime} does not exist. Run setup.`)
  if (!(await probe(ctx))) throw new Exit(1)
}

async function remove(ctx) {
  assertRuntime(ctx)
  if (isLoaded(ctx, ctx.runtime)) unloadFolder(ctx.runtime)
  if (await confirm(`Load the checkout ${ctx.repo} back into Orca's dev mode?`)) {
    await loadFolder(ctx.repo, `Run orca plugin dev load ${ctx.repo} to approve it.`)
  }
  git(['-C', ctx.repo, 'worktree', 'remove', ctx.runtime])
  say(`Removed ${ctx.runtime}.`)
}

/** The folders and ref the action works on, from the options and their defaults. */
function context(options) {
  const seconds = probeSeconds(options['probe-seconds'])
  const repo = fullPath(options.repo ?? git(['-C', dirname(fileURLToPath(import.meta.url)), 'rev-parse', '--show-toplevel']))
  const runtime = options.runtime ? fullPath(options.runtime) : `${repo}-runtime`
  const teamFolder = options['team-folder'] ? fullPath(options['team-folder']) : join(repo, '.orca-team')
  if (samePath(repo, runtime)) throw new Failure(`--runtime must be another folder than the checkout ${repo}.`)
  let ref = options.ref
  if (!ref) {
    ref = git(['-C', repo, 'branch', '--show-current'])
    if (!ref) throw new Failure(`${repo} is on no branch. Pass --ref.`)
  }
  if (inside(teamFolder, runtime)) throw new Failure(`The team folder ${teamFolder} is inside the runtime ${runtime}: every board write would reload the board.`)
  return { repo, runtime, teamFolder, ref, probeSeconds: seconds }
}

async function main() {
  const { action, options } = parseArgs(process.argv.slice(2))
  const ctx = context(options)
  if (action === 'setup') await setup(ctx)
  else if (action === 'update') update(ctx)
  else if (action === 'status') await status(ctx)
  else await remove(ctx)
}

try {
  await main()
} catch (error) {
  if (error instanceof Exit) process.exitCode = error.code
  else {
    process.stderr.write(`${error instanceof Failure ? error.message : error?.stack ?? error}\n`)
    process.exitCode = 1
  }
} finally {
  // The question reader keeps stdin open; closing it lets the process end.
  if (reader) {
    reader.close()
    process.stdin.destroy()
  }
}
