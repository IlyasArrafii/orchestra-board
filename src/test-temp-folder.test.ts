import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { removeTempFolder, removeTempFolderWithRetry } from './test-temp-folder'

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

function makeFixture(): Fixture {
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
    removeFixture(fixture)
    throw error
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
function removeFixture(fixture: Fixture): void {
  try {
    removeTempFolder(fixture.root)
  } finally {
    removeTempFolder(fixture.target)
  }
}

function namesLink(link: string, expectedCause?: Error): (error: unknown) => boolean {
  return (error) => {
    const { message, cause } = error as Error & { cause?: unknown }
    assert.ok(message.includes(link), `the error names the link: ${message}`)
    if (expectedCause) assert.equal(cause, expectedCause, 'the original error is the cause')
    return true
  }
}

test('removes a temporary folder with read-only files and preserves the link target', () => {
  const fixture = makeFixture()
  try {
    removeTempFolder(fixture.root)

    assert.ok(!existsSync(fixture.root), 'the temporary folder is gone')
    assert.equal(readFileSync(fixture.marker, 'utf8'), 'keep')
  } finally {
    removeFixture(fixture)
  }
})

test('a link whose removal throws is named and leaves the folder and the link target untouched', () => {
  const fixture = makeFixture()
  const failure = Object.assign(new Error('EPERM: the link is held'), { code: 'EPERM' })
  try {
    assert.throws(
      () => removeTempFolder(fixture.root, () => { throw failure }),
      namesLink(fixture.link, failure)
    )
    assertIntact(fixture)
  } finally {
    removeFixture(fixture)
  }
})

test('a link that stays after its removal is named and leaves the folder and the link target untouched', () => {
  const fixture = makeFixture()
  try {
    assert.throws(
      () => removeTempFolder(fixture.root, () => {}),
      namesLink(fixture.link)
    )
    assertIntact(fixture)
  } finally {
    removeFixture(fixture)
  }
})

test('the retrying removal rejects with the error that names the link', async () => {
  const fixture = makeFixture()
  const failure = Object.assign(new Error('EPERM: the link is held'), { code: 'EPERM' })
  try {
    await assert.rejects(
      () => removeTempFolderWithRetry(fixture.root, () => { throw failure }),
      namesLink(fixture.link)
    )
    assertIntact(fixture)
  } finally {
    removeFixture(fixture)
  }
})
