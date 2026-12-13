// Counts the words in a text. A word is a run of characters between spaces, tabs or line breaks.
export function countWords(text) {
  return text.split(/\s+/).filter((word) => word.length > 0).length;
}
