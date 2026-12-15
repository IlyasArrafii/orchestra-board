import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { assert, test } from 'orca/testing'
import { removeTempFolder, removeTempFolderWithRetry, runWithCleanup, trackBoardWork } from './test-temp-folder'

type Fixture = {
  root: string
  target: string
  link: string
  marker: string
  before: string
  readOnly: string
  nested: string
  nestedReadOnly: string
  after: string
}

async function makeFixture(): Promise<Fixture> {
  const root = mkdtempSync(join(tmpdir(), 'test-cleanup-'))
  const target = mkdtempSync(join(tmpdir(), 'test-cleanup-target-'))
  const fixture: Fixture = {
    root,
    target,
    link: join(root, 'm-link'),
    marker: join(target, 'marker'),
    before: join(root, 'a-before'),
    readOnly: join(root, 'b-readonly'),
    nested: join(root, 'c-nested'),
    nestedReadOnly: join(root, 'c-nested', 'readonly'),
    after: join(root, 'z-after'),
  }
  try {
    mkdirSync(fixture.nested)
    writeFileSync(fixture.before, 'before')
    writeFileSync(fixture.readOnly, 'root read-only')
    writeFileSync(fixture.nestedReadOnly, 'nested read-only')
    chmodSync(fixture.readOnly, 0o444)
    chmodSync(fixture.nestedReadOnly, 0o444)
    writeFileSync(fixture.after, 'after')
    writeFileSync(fixture.marker, 'keep')
    symlinkSync(target, fixture.link, process.platform === 'win32' ? 'junction' : 'dir')
    return fixture
  } catch (error) {
    return runWithCleanup(() => { throw error }, () => removeFixture(fixture))
  }
}

function assertIntact(fixture: Fixture): void {
  assert.ok(existsSync(fixture.root), 'the temporary folder is still there')
  assert.equal(readFileSync(fixture.before, 'utf8'), 'before')
  assert.equal(readFileSync(fixture.readOnly, 'utf8'), 'root read-only')
  assert.equal(readFileSync(fixture.nestedReadOnly, 'utf8'), 'nested read-only')
  assert.equal(lstatSync(fixture.readOnly).mode & 0o200, 0, 'the root read-only file stays read-only')
  assert.equal(lstatSync(fixture.nestedReadOnly).mode & 0o200, 0, 'the nested read-only file stays read-only')
  assert.equal(readFileSync(fixture.after, 'utf8'), 'after')
  assert.ok(lstatSync(fixture.link, { throwIfNoEntry: false })?.isSymbolicLink(), 'the link is still there')
  assert.equal(readFileSync(fixture.marker, 'utf8'), 'keep')
}

/** The target's clean-up runs even when the temporary folder's removal throws. */
function removeFixture(fixture: Fixture): Promise<void> {
  return runWithCleanup(
    () => {},
    () => removeTempFolder(fixture.root),
    () => removeTempFolder(fixture.target)
  )
}

function namesLink(link: string, expectedCause?: Error): (error: unknown) => boolean {
  return (error) => {
    const { message, cause } = error as Error & { cause?: unknown }
    assert.ok(message.includes(link), `the error names the link: ${message}`)
    if (expectedCause) assert.equal(cause, expectedCause, 'the original error is the cause')
    return true
  }
}

test('removes a temporary folder with read-only files and preserves the link target', async () => {
  const fixture = await makeFixture()
  return runWithCleanup(() => {
    removeTempFolder(fixture.root)

    assert.ok(!existsSync(fixture.root), 'the temporary folder is gone')
    assert.equal(readFileSync(fixture.marker, 'utf8'), 'keep')
  }, () => removeFixture(fixture))
})

test('a link whose removal throws is named and leaves the folder and the link target untouched', async () => {
  const fixture = await makeFixture()
  const failure = Object.assign(new Error('EPERM: the link is held'), { code: 'EPERM' })
  return runWithCleanup(() => {
    assert.throws(
      () => removeTempFolder(fixture.root, () => { throw failure }),
      namesLink(fixture.link, failure)
    )
    assertIntact(fixture)
  }, () => removeFixture(fixture))
})

test('a link that stays after its removal is named and leaves the folder and the link target untouched', async () => {
  const fixture = await makeFixture()
  return runWithCleanup(() => {
    assert.throws(
      () => removeTempFolder(fixture.root, () => {}),
      namesLink(fixture.link)
    )
    assertIntact(fixture)
  }, () => removeFixture(fixture))
})

test('the retrying removal rejects with the error that names the link', async () => {
  const fixture = await makeFixture()
  const failure = Object.assign(new Error('EPERM: the link is held'), { code: 'EPERM' })
  return runWithCleanup(async () => {
    await assert.rejects(
      () => removeTempFolderWithRetry(fixture.root, () => { throw failure }),
      namesLink(fixture.link)
    )
    assertIntact(fixture)
  }, () => removeFixture(fixture))
})

test('a failing body is reported before failing cleanup', async () => {
  const bodyError = new Error('A: body failed')
  const cleanupError = new Error('B: cleanup failed')
  let cleaned = false
  await assert.rejects(
    () => runWithCleanup(
      () => { throw bodyError },
      async () => { throw cleanupError },
      () => { cleaned = true }
    ),
    (error: unknown) => {
      assert.ok(error instanceof AggregateError)
      assert.deepEqual(error.errors, [bodyError, cleanupError])
      assert.equal(error.message, 'A: body failed; cleanup also failed: B: cleanup failed')
      return true
    }
  )
  assert.ok(cleaned, 'later cleanup still runs')
})

test('a passing body fails with the cleanup error', async () => {
  const cleanupError = new Error('B: cleanup failed')
  await assert.rejects(
    () => runWithCleanup(() => 'passed', () => { throw cleanupError }),
    (error: unknown) => error === cleanupError
  )
})

test('successful cleanup still runs when a body fails', async () => {
  const bodyError = new Error('A: body failed')
  let cleaned = false
  await assert.rejects(
    () => runWithCleanup(async () => { throw bodyError }, () => { cleaned = true }),
    (error: unknown) => error === bodyError
  )
  assert.ok(cleaned)
})

test('successful cleanup preserves the body result', async () => {
  assert.equal(await runWithCleanup(async () => 42, () => {}), 42)
})

test('board work includes jobs observed by a job that was already running', async () => {
  const work = trackBoardWork(join(tmpdir(), 'test-cleanup-follow-up'))
  let finishFollowUp = () => {}
  const followUp = new Promise<void>((resolve) => { finishFollowUp = resolve })
  work.observe(Promise.resolve().then(() => { work.observe(followUp) }))
  let drained = false
  const waiting = work.wait().then(() => { drained = true })
  try {
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(drained, false)
  } finally {
    finishFollowUp()
    await waiting
  }
  assert.equal(drained, true)
})

test('a timed out board drain can report the timeout and retry', async () => {
  const work = trackBoardWork(join(tmpdir(), 'test-cleanup-timed-out'))
  let finishJob = () => {}
  work.observe(new Promise<void>((resolve) => { finishJob = resolve }))
  const expired = new Error('The job is still running')
  await assert.rejects(() => work.wait(0, () => { throw expired }), (error: unknown) => error === expired)
  finishJob()
  await work.wait(0, () => { throw new Error('Completed work stayed pending') })
})

/** The run-out line goes to stderr, so the runner shows it without it being a result; this keeps it out of the output. */
async function captureWarnings(body: () => Promise<void>): Promise<string[]> {
  const lines: string[] = []
  const original = console.warn
  console.warn = (...args: unknown[]) => {
    lines.push(args.map(String).join(' '))
  }
  try {
    await body()
    return lines
  } finally {
    console.warn = original
  }
}

test('a wait that runs out writes one line naming its bound, the work still pending and the folder', async () => {
  const folder = join(tmpdir(), 'test-cleanup-run-out')
  const lines = await captureWarnings(async () => {
    const work = trackBoardWork(folder, 100)
    work.observe(new Promise<void>(() => {}))
    // The wait resolves anyway: the bound is there so hung work cannot hang the suite.
    await work.wait()
  })

  assert.equal(lines.length, 1, `one line was written: ${lines.join(' | ')}`)
  assert.match(lines[0], /bound of 0\.1 seconds/, 'the line gives the bound in seconds')
  assert.match(lines[0], /with 1 still pending/, 'the line gives the number of promises still pending')
  assert.ok(lines[0].includes(folder), `the line names the folder: ${lines[0]}`)
})

test('a wait whose work settles writes no line', async () => {
  const lines = await captureWarnings(async () => {
    const work = trackBoardWork(join(tmpdir(), 'test-cleanup-settled'), 5_000)
    work.observe(Promise.resolve())
    work.observe(setTimeout(10))
    await work.wait()
  })

  assert.deepEqual(lines, [], 'every promise settled, so the wait kept its guarantee')
})
