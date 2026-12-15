import { assert, test } from 'orca/testing'
import { joinAnd, withSentenceStop } from './sentence'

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

test('joined names read as one sentence: a, a and b, a, b and c', () => {
  assert.equal(joinAnd([]), '')
  assert.equal(joinAnd(['a']), 'a')
  assert.equal(joinAnd(['a', 'b']), 'a and b')
  assert.equal(joinAnd(['a', 'b', 'c']), 'a, b and c')
})
