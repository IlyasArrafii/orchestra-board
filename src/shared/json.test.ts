import { assert, test } from 'orca/testing'
import { toJson } from './json'

test('a move with no verdict and no agent reaches Orca without those fields', () => {
  const input = { key: 'tasks/a.md', to: 'In Progress', verdict: undefined, note: 'Fix the header.', agent: undefined }
  const sent = toJson(input)
  assert.deepEqual(sent, { key: 'tasks/a.md', to: 'In Progress', note: 'Fix the header.' })
  assert.deepEqual(Object.keys(sent), ['key', 'to', 'note'])
})

test('nested undefined fields go too, an undefined in an array becomes null, and other values stay as they are', () => {
  assert.deepEqual(toJson({ a: { b: undefined, c: 1 }, list: [1, undefined, 'x'], flag: false, none: null }), {
    a: { c: 1 },
    list: [1, null, 'x'],
    flag: false,
    none: null
  })
  assert.equal(toJson('text'), 'text')
  assert.equal(toJson(undefined), undefined)
})
