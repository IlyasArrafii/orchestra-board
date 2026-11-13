// scripts/dev-runtime.ps1 for real, on a scratch repository, against a stand-in `orca` that keeps Orca's dev folders in
// state.json. Like Orca, a load without --approve asks for approval and leaves the folder loaded but not running. A
// `plugin list` counts a reload only while the probe file exists in a team folder that a loaded folder holds, so a probe
// that writes nothing, or deletes its file before the count is read, cannot pass. It logs every call, so the tests check
// the calls and their order.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, test } from 'orca/testing'

const SCRIPT = fileURLToPath(new URL('../scripts/dev-runtime.ps1', import.meta.url))
const FINGERPRINT = 'sha256-standin'

/** `pwsh` on PATH, then PowerShell 7's default install folders on Windows. */
function pwshCandidates(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  const candidates = ['pwsh']
  if (platform === 'win32') {
    for (const base of [env.ProgramFiles, env.ProgramW6432, 'C:\\Program Files']) {
      if (base) candidates.push(join(base, 'PowerShell', '7', 'pwsh.exe'))
    }
  }
  return [...new Set(candidates)]
}

const STAND_IN = String.raw`
$ErrorActionPreference = 'Stop'
$statePath = Join-Path $PSScriptRoot 'state.json'
$state = Get-Content -Raw $statePath | ConvertFrom-Json
$argv = @($args | Where-Object { $_ -ne '--json' })
Add-Content -LiteralPath (Join-Path $PSScriptRoot 'calls.log') -Value ($argv -join ' ')
function Norm([string]$path) { [IO.Path]::GetFullPath($path).TrimEnd('\', '/').ToLowerInvariant() }
function Answer($body, [int]$code) {
  $state | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $statePath
  $body | ConvertTo-Json -Depth 8 -Compress
  exit $code
}
$loaded = @($state.loaded)
switch ($argv[0..2] -join ' ') {
  'plugin dev unload' {
    $target = Norm $argv[3]
    if (-not ($loaded | Where-Object { (Norm $_) -eq $target })) {
      Answer @{ ok = $false; error = @{ code = 'plugin_not_found'; message = 'That folder is not a loaded development folder.'; data = @{ loaded = $loaded } } } 1
    }
    $state.loaded = @($loaded | Where-Object { (Norm $_) -ne $target })
    Answer @{ ok = $true; result = @{ unloaded = $argv[3] } } 0
  }
  'plugin dev load' {
    if (-not ($loaded | Where-Object { (Norm $_) -eq (Norm $argv[3]) })) { $state.loaded = @($loaded + $argv[3]) }
    if ($argv[4] -ne '--approve' -or $argv[5] -ne '${FINGERPRINT}') {
      Answer @{ ok = $false; error = @{ code = 'approval_required'; message = 'Approval required.'; data = @{ pluginKey = 'local.orchestra-board'; name = 'Orchestra Board'; version = '0.4.0'; approvalFingerprint = '${FINGERPRINT}'; grants = @{ execution = 'trusted-worker'; executionDescription = 'Runs its own code.'; capabilities = @(@{ description = 'Start agents' }); contributions = @(@{ kind = 'commands'; name = 'Open board' }) } } } } 3
    }
    Answer @{ ok = $true; result = @{ loaded = $argv[3] } } 0
  }
  'plugin list' {
    $team = (Norm $state.team) + '/'
    $probe = Test-Path -LiteralPath (Join-Path $state.team '.dev-runtime-probe.tmp')
    if ($probe -and ($loaded | Where-Object { $team.Replace('\', '/').StartsWith((Norm $_).Replace('\', '/') + '/') })) { $state.count = [int]$state.count + 1 }
    $plugins = @(if ($loaded.Count) { @{ pluginKey = 'local.orchestra-board'; isDev = $true; devChangeCount = [int]$state.count } })
    Answer @{ ok = $true; result = @{ plugins = $plugins } } 0
  }
  default { Answer @{ ok = $false; error = @{ code = 'unexpected'; message = "unexpected call: $($argv -join ' ')" } } 1 }
}
`

type Bench = { root: string; repo: string; runtime: string; team: string; bin: string; env: NodeJS.ProcessEnv }

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' })
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`)
  return result.stdout.trim()
}

function bench(): Bench {
  const root = mkdtempSync(join(tmpdir(), 'orchestra-dev-runtime-'))
  const repo = join(root, 'board')
  const runtime = join(root, 'board-runtime')
  const team = join(repo, '.orca-team')
  const bin = join(root, 'bin')
  for (const dir of [team, bin]) mkdirSync(dir, { recursive: true })
  const env = { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' }
  git(root, 'init', '-q', '-b', 'main', repo)
  writeFileSync(join(repo, '.gitignore'), '.orca-team/\n')
  writeFileSync(join(team, 'team.json'), '{}')
  spawnSync('git', ['add', '.'], { cwd: repo, env })
  spawnSync('git', ['commit', '-q', '-m', 'first'], { cwd: repo, env })
  writeFileSync(join(bin, 'orca.ps1'), STAND_IN)
  if (process.platform === 'win32') {
    writeFileSync(join(bin, 'orca.cmd'), '@pwsh -NoProfile -NonInteractive -File "%~dp0orca.ps1" %*\r\n')
  } else {
    writeFileSync(join(bin, 'orca'), '#!/bin/sh\nexec pwsh -NoProfile -NonInteractive -File "$(dirname "$0")/orca.ps1" "$@"\n')
    chmodSync(join(bin, 'orca'), 0o755)
  }
  writeFileSync(join(bin, 'state.json'), JSON.stringify({ loaded: [repo], team, count: 0 }))
  return { root, repo, runtime, team, bin, env }
}

function run(b: Bench, action: string, input = ''): { status: number | null; out: string; calls: string[] } {
  writeFileSync(join(b.bin, 'calls.log'), '')
  const args = ['-NoProfile', '-NonInteractive', '-File', SCRIPT, action, '-Repo', b.repo, '-Runtime', b.runtime, '-ProbeSeconds', '0']
  let result = null
  for (const pwsh of pwshCandidates(process.env, process.platform)) {
    result = spawnSync(pwsh, args, { env: b.env, input, encoding: 'utf8', timeout: 120_000 })
    if (!(result.error && (result.error as NodeJS.ErrnoException).code === 'ENOENT')) break
  }
  assert.ok(result && !result.error, `pwsh ran: ${result?.error?.message}`)
  // Paths in the log, with the scratch folder as <root> and forward slashes, so the order reads the same everywhere.
  const tidy = (text: string) => text.split(b.root).join('<root>').replace(/\\/g, '/')
  const calls = readFileSync(join(b.bin, 'calls.log'), 'utf8').split(/\r?\n/).filter(Boolean).map(tidy)
  return { status: result.status, out: tidy(`${result.stdout}${result.stderr}`), calls }
}

function loaded(b: Bench): string[] {
  return (JSON.parse(readFileSync(join(b.bin, 'state.json'), 'utf8').replace(/^﻿/, '')) as { loaded: string[] | string }).loaded as string[]
}

test('setup creates the runtime, unloads the checkout, loads the runtime after a yes, and probes the reload count', () => {
  const b = bench()
  try {
    const result = run(b, 'setup', 'y\n')
    assert.equal(result.status, 0, result.out)
    assert.deepEqual(result.calls, [
      'plugin dev unload <root>/board-runtime/.dev-runtime-query',
      'plugin dev unload <root>/board',
      'plugin dev load <root>/board-runtime',
      `plugin dev load <root>/board-runtime --approve ${FINGERPRINT}`,
      'plugin list',
      'plugin list'
    ])
    assert.equal(git(b.runtime, 'rev-parse', 'HEAD'), git(b.repo, 'rev-parse', 'main'))
    assert.match(result.out, /Approving grants:[\s\S]*Start agents[\s\S]*Approve and load\? \[y\/N\]/)
    assert.match(result.out, /the reload count stayed at 0/)
    assert.ok(!existsSync(join(b.team, '.dev-runtime-probe.tmp')), 'the probe file is deleted')
    assert.deepEqual(loaded(b), [b.runtime])
    assert.deepEqual(readFileSync(join(b.team, 'team.json'), 'utf8'), '{}', 'the team folder is left as it was')
  } finally {
    rmSync(b.root, { recursive: true, force: true })
  }
})

test('setup never approves without a yes, says no board runs, and approves on the next setup', () => {
  const b = bench()
  try {
    const result = run(b, 'setup', 'n\n')
    assert.equal(result.status, 3, result.out)
    assert.ok(!result.calls.some((call) => call.includes('--approve')), result.calls.join('\n'))
    assert.match(result.out, /Not approved: .* stays loaded, but nothing in it runs\. No board runs now: the checkout is unloaded\. Run setup again to approve, or remove/)
    assert.deepEqual(loaded(b), [b.runtime], 'the declined runtime stays loaded, as in Orca')

    const again = run(b, 'setup', 'y\n')
    assert.equal(again.status, 0, again.out)
    assert.deepEqual(again.calls, [
      'plugin dev unload <root>/board-runtime/.dev-runtime-query',
      'plugin dev load <root>/board-runtime',
      `plugin dev load <root>/board-runtime --approve ${FINGERPRINT}`,
      'plugin list',
      'plugin list'
    ])
    assert.deepEqual(loaded(b), [b.runtime])
  } finally {
    rmSync(b.root, { recursive: true, force: true })
  }
})

test('update moves the runtime to the ref, status names the loaded folder, the commit and the probe, remove restores the checkout after asking', () => {
  const b = bench()
  try {
    assert.equal(run(b, 'setup', 'y\n').status, 0)
    writeFileSync(join(b.repo, 'next.txt'), 'next')
    spawnSync('git', ['add', '.'], { cwd: b.repo, env: b.env })
    spawnSync('git', ['commit', '-q', '-m', 'second'], { cwd: b.repo, env: b.env })
    const head = git(b.repo, 'rev-parse', 'main')

    const behind = run(b, 'status')
    assert.equal(behind.status, 0, behind.out)
    assert.match(behind.out, /Dev-loaded: <root>\/board-runtime \(the runtime\)/)
    assert.match(behind.out, /main is at [0-9a-f]{7}, 1 commit\(s\) ahead\. Run update\./)
    assert.match(behind.out, /the reload count stayed at 0/)

    const update = run(b, 'update')
    assert.equal(update.status, 0, update.out)
    assert.deepEqual(update.calls, [], 'update only moves the worktree: Orca reloads the runtime by itself')
    assert.equal(git(b.runtime, 'rev-parse', 'HEAD'), head)
    assert.match(update.out, new RegExp(`Runtime: ${head.slice(0, 7)}, the commit of main\\.`))

    const remove = run(b, 'remove', 'y\ny\n')
    assert.equal(remove.status, 0, remove.out)
    assert.deepEqual(remove.calls, [
      'plugin dev unload <root>/board-runtime/.dev-runtime-query',
      'plugin dev unload <root>/board-runtime',
      'plugin dev load <root>/board',
      `plugin dev load <root>/board --approve ${FINGERPRINT}`
    ])
    assert.match(remove.out, /Load the checkout .* back into Orca's dev mode\? \[y\/N\]/)
    assert.ok(!existsSync(b.runtime), 'the runtime worktree is removed')
    assert.equal(loaded(b).length, 1)

    // With the checkout dev-loaded again, the probe sees the team folder write reload the board.
    const status = run(b, 'status')
    assert.equal(status.status, 1, status.out)
    assert.match(status.out, /Dev-loaded: <root>\/board \(the checkout/)
    assert.match(status.out, /the reload count moved from 0 to 1/)
    assert.ok(!existsSync(join(b.team, '.dev-runtime-probe.tmp')), 'the probe file is deleted after a reload too')
  } finally {
    rmSync(b.root, { recursive: true, force: true })
  }
})

test('remove keeps the checkout unloaded when the answer is no', () => {
  const b = bench()
  try {
    assert.equal(run(b, 'setup', 'y\n').status, 0)
    const remove = run(b, 'remove', 'n\n')
    assert.equal(remove.status, 0, remove.out)
    assert.ok(!remove.calls.some((call) => call.startsWith('plugin dev load')), remove.calls.join('\n'))
    assert.ok(!existsSync(b.runtime))
    assert.deepEqual(loaded(b), [])
  } finally {
    rmSync(b.root, { recursive: true, force: true })
  }
})

test('setup unloads another loaded runtime of the same board and leaves other plugins loaded', () => {
  const b = bench()
  try {
    const other = join(b.root, 'other-runtime')
    const plugin = join(b.root, 'another-plugin')
    mkdirSync(plugin)
    git(b.repo, 'worktree', 'add', '-q', '--detach', other, 'main')
    writeFileSync(join(b.bin, 'state.json'), JSON.stringify({ loaded: [plugin, other], team: b.team, count: 0 }))

    const result = run(b, 'setup', 'y\n')
    assert.equal(result.status, 0, result.out)
    assert.deepEqual(result.calls, [
      'plugin dev unload <root>/board-runtime/.dev-runtime-query',
      'plugin dev unload <root>/other-runtime',
      'plugin dev load <root>/board-runtime',
      `plugin dev load <root>/board-runtime --approve ${FINGERPRINT}`,
      'plugin list',
      'plugin list'
    ])
    assert.deepEqual(loaded(b), [plugin, b.runtime])
    assert.ok(existsSync(other), 'the other runtime is unloaded, not removed')
  } finally {
    rmSync(b.root, { recursive: true, force: true })
  }
})
