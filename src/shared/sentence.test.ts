import { assert, test } from 'orca/testing'
import { withSentenceStop } from './sentence'

test('a sentence gets a period only when it has text and no final stop', () => {
  assert.equal(withSentenceStop('A check failed'), 'A check failed.')
  assert.equal(withSentenceStop(''), '')
  for (const stop of ['.', '!', '?']) {
    const sentence = `A check failed${stop}`
    assert.equal(withSentenceStop(sentence), sentence)
  }
})

test('a text clipped with an ellipsis counts as ended and gets no second stop', () => {
  assert.equal(withSentenceStop('A report clipped here…'), 'A report clipped here…')
})
