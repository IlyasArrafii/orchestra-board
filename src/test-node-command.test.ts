import { assert, test } from 'orca/testing'
import { testNodeCommand } from './test-node-command'

test('the sh command closes, escapes, and reopens single quotes in the runtime path', () => {
  for (const platform of ['darwin', 'linux'] as const) {
    const [, quotedPath] = testNodeCommand("/opt/user's tools/node", platform).split(' exec ')
    assert.deepEqual(quotedPath?.split("'"), ['', '/opt/user', '\\', '', 's tools/node', ''], platform)
  }
})

test('the cmd command double-quotes the runtime path', () => {
  const [, quotedPath] = testNodeCommand(String.raw`C:\Program Files\nodejs\node.exe`, 'win32').split(' && ')
  assert.equal(quotedPath, String.raw`"C:\Program Files\nodejs\node.exe"`)
})
