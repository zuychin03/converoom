import test from 'node:test';
import assert from 'node:assert/strict';
import { countWords } from '../src/words.js';

test('counts the words in a sentence', () => {
  assert.equal(countWords('The quick brown fox'), 4);
});

test('ignores extra spaces and line breaks', () => {
  assert.equal(countWords('  one   two\nthree  '), 3);
});

test('an empty text has no words', () => {
  assert.equal(countWords(''), 0);
});
