export const TITLE_MAX = 80;
const plainLine = (line: string) => line.replace(/^\s*(?:(?:#{1,6}(?=\s|$)|>|[-*+](?=\s)|\d{1,9}[.)](?=\s)|\[[ xX]\](?=\s))\s*)+/, '')
  .replace(/\s+#+\s*$/, (end) => /^\s*#/.test(line) ? '' : end).replace(/\s+/g, ' ').trim().replace(/^(\*\*|__)(.+)\1$/, '$2').trim();
// R38, R39: the title and the commit subject made from it are the goal's first line of text without the Markdown marks that open
// it. A long one ends with its first sentence or at its first colon, and otherwise at its last comma or at a word.
export function titleFromGoal(goal: string): string {
  const line = goal.split('\n').map(plainLine).find(Boolean) ?? goal.replace(/\s+/g, ' ').trim();
  if (line.length <= TITLE_MAX) return line;
  const phrase = /^.{16,}?(?:[?!](?=\s)|(?=[.;:]\s))/.exec(line.slice(0, TITLE_MAX + 2))?.[0];
  if (phrase && phrase.length <= TITLE_MAX) return phrase;
  const start = line.slice(0, TITLE_MAX), comma = start.search(/,\s[^,]*$/), space = start.lastIndexOf(' ');
  return (comma >= 24 ? line.slice(0, comma) : space > TITLE_MAX / 2 ? line.slice(0, space) : line.slice(0, TITLE_MAX - 1)).replace(/[\s,;:(-]+$/, '') + '…';
}
const opens = (goal: string, start: string) => !!start && (goal.trimStart().startsWith(start) || plainLine(goal.trimStart().split('\n')[0]!).startsWith(start));
// A title that an earlier version cut from its goal, at 80 characters or at a word, or that kept the goal's Markdown, is made again.
export function shownTitle(title: string, goal: string): string {
  const cut = title.endsWith('…') || title.length === TITLE_MAX || plainLine(title) !== title;
  return cut && opens(goal, title.replace(/…$/, '')) ? titleFromGoal(goal) : title;
}
// The rest of a goal starts a sentence of its own. A name or a command, such as countWords() or npm, keeps its small letter.
const asSentence = (text: string) => text.replace(/^[a-z]*[aeiouy][a-z]*(?=[\s,])/, (word) => word[0]!.toUpperCase() + word.slice(1));
// What the goal says after its title, so a page that shows both says nothing twice. The whole goal when the title is not how it begins.
export function goalAfter(title: string, goal: string): string {
  const start = title.replace(/…$/, ''), text = goal.trim(), first = text.split('\n')[0]!, line = plainLine(first);
  if (!opens(text, start)) return text;
  const rest = [line.slice(start.length).replace(/^[.;:,]?\s*/, ''), ...text.split('\n').slice(1)].join('\n').trim();
  return rest && title.endsWith('…') ? '…' + rest : asSentence(rest);
}
