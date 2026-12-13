# Add two text helpers

The project is wordtools, a small library of text helpers in plain JavaScript. `npm test` runs its tests with Node's test runner. It has no dependencies; do not add any.

Add two independent helpers, as two parts, each in its own files:

1. `countSentences(text)`, exported from `src/sentences.js`, with tests in `test/sentences.test.js`. A sentence ends at a run of one or more of `.`, `!` and `?` that is followed by whitespace or by the end of the text. The text after the last such run counts as one more sentence if it holds a letter or a digit. A stretch of text that holds no letter or digit is not a sentence, so empty or blank text has 0 sentences. There is no special case for abbreviations or numbers: `'Wait... what?!'` has 2 sentences, `'Mr. Smith left.'` has 2 and `'3.14 is pi.'` has 1.
2. `longestWord(text)`, exported from `src/longest.js`, with tests in `test/longest.test.js`. Words are split the way `countWords` in `src/words.js` splits them. Characters that are not letters or digits are removed from both ends of each word before it is measured, and a word left empty is skipped. Length counts Unicode code points, not UTF-16 code units. The answer is the longest word with its end characters removed; of equally long words the first wins; when there is no word the answer is `''`. For example, `longestWord('"Hello," she said.')` is `'Hello'` and `longestWord('lynx fox!')` is `'lynx'`.

A letter or digit means any Unicode letter or number: `\p{L}` or `\p{N}` in a JavaScript regular expression with the `u` flag. Use `node:test` like the existing tests. Leave `README.md` and `src/words.js` unchanged.
