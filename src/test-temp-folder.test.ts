import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { removeTempFolder, removeTempFolderWithRetry, runWithCleanup } from './test-temp-folder'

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
