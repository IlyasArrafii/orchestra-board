import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { removeTempFolder } from './test-temp-folder'

test('removes a temporary folder with read-only files and preserves the link target', () => {
  const root = mkdtempSync(join(tmpdir(), 'test-cleanup-'))
  const outside = mkdtempSync(join(tmpdir(), 'test-cleanup-target-'))
  const file = join(root, 'a-readonly')
  const nested = join(root, 'b-nested')
  const nestedFile = join(nested, 'readonly')
  const link = join(root, 'z-link')
  const marker = join(outside, 'marker')
  try {
    mkdirSync(nested)
    writeFileSync(file, 'root')
    writeFileSync(nestedFile, 'nested')
    chmodSync(file, 0o444)
    chmodSync(nestedFile, 0o444)
    writeFileSync(marker, 'keep')
    symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir')

    removeTempFolder(root)

    assert.ok(!existsSync(root), 'the temporary folder is gone')
    assert.equal(readFileSync(marker, 'utf8'), 'keep')
  } finally {
    if (lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink()) unlinkSync(link)
    if (existsSync(file)) chmodSync(file, 0o600)
    if (existsSync(nestedFile)) chmodSync(nestedFile, 0o600)
    removeTempFolder(root)
    removeTempFolder(outside)
  }
})
