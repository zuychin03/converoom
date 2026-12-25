// Agents write Markdown. This reads the common part of it into plain data, so the page draws it with its own elements and never
// takes HTML from an agent. Anything it does not know stays as text.
export type Inline =
  | { t: 'text'; v: string }
  | { t: 'code'; v: string }
  | { t: 'strong'; c: Inline[] }
  | { t: 'em'; c: Inline[] }
  | { t: 'link'; v: string; href: string };
export type Block =
  | { t: 'p'; c: Inline[] }
  | { t: 'h'; level: 1 | 2 | 3; c: Inline[] }
  | { t: 'ul'; items: Inline[][] }
  | { t: 'ol'; start: number; items: Inline[][] }
  | { t: 'code'; v: string }
  | { t: 'quote'; c: Inline[] }
  | { t: 'hr' };

// Only web links are drawn as links.
const INLINE = /(`+)([^`]+?)\1|\*\*([^*]+?)\*\*|__([^_]+?)__|\*([^*\s][^*]*?)\*|(?<![\p{L}\p{N}])_([^_\s][^_]*?)_(?![\p{L}\p{N}])|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/u;
export function inline(text: string): Inline[] {
  const out: Inline[] = [];
  let rest = text;
  while (rest) {
    const m = INLINE.exec(rest);
    if (!m) {
      out.push({ t: 'text', v: rest });
      break;
    }
    if (m.index) out.push({ t: 'text', v: rest.slice(0, m.index) });
    if (m[1]) out.push({ t: 'code', v: m[2]! });
    else if (m[3] ?? m[4]) out.push({ t: 'strong', c: inline((m[3] ?? m[4])!) });
    else if (m[5] ?? m[6]) out.push({ t: 'em', c: inline((m[5] ?? m[6])!) });
    else out.push({ t: 'link', v: m[7]!, href: m[8]! });
    rest = rest.slice(m.index + m[0].length);
  }
  return out;
}

const FENCE = /^\s*(```|~~~)/, HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/, RULE = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/;
const BULLET = /^\s{0,3}[-*+]\s+/, NUMBER = /^\s{0,3}\d{1,3}[.)]\s+/, QUOTE = /^\s{0,3}>/;
const starts = (line: string) => FENCE.test(line) || HEADING.test(line) || BULLET.test(line) || NUMBER.test(line) || QUOTE.test(line);
export function blocks(text: string): Block[] {
  const lines = text.replace(/\r\n?/g, '\n').split('\n'), out: Block[] = [];
  for (let i = 0; i < lines.length;) {
    const line = lines[i]!;
    if (!line.trim()) { i++; continue; }
    const fence = FENCE.exec(line);
    if (fence) {
      const body: string[] = [];
      for (i++; i < lines.length && !lines[i]!.trim().startsWith(fence[1]!); i++) body.push(lines[i]!);
      i++;
      out.push({ t: 'code', v: body.join('\n') });
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      out.push({ t: 'h', level: Math.min(3, heading[1]!.length) as 1 | 2 | 3, c: inline(heading[2]!) });
      i++;
      continue;
    }
    if (RULE.test(line)) { out.push({ t: 'hr' }); i++; continue; }
    if (BULLET.test(line) || NUMBER.test(line)) {
      const kind = BULLET.test(line) ? 'ul' : 'ol', marker = kind === 'ul' ? BULLET : NUMBER, items: string[] = [];
      // An indented line goes on with the item above it; anything else ends the list.
      for (; i < lines.length && lines[i]!.trim(); i++) {
        if (marker.test(lines[i]!)) items.push(lines[i]!.replace(marker, ''));
        else if (/^\s+\S/.test(lines[i]!) && !BULLET.test(lines[i]!) && !NUMBER.test(lines[i]!)) items[items.length - 1] += ' ' + lines[i]!.trim();
        else break;
      }
      const parsed = items.map((item) => inline(item.trim()));
      // A list that text or bullets interrupt goes on with its own number.
      out.push(kind === 'ul' ? { t: 'ul', items: parsed } : { t: 'ol', start: parseInt(line.trim(), 10), items: parsed });
      continue;
    }
    if (QUOTE.test(line)) {
      const body: string[] = [];
      for (; i < lines.length && QUOTE.test(lines[i]!); i++) body.push(lines[i]!.replace(/^\s{0,3}>\s?/, ''));
      out.push({ t: 'quote', c: inline(body.join(' ').trim()) });
      continue;
    }
    const body: string[] = [];
    for (; i < lines.length && lines[i]!.trim() && (!body.length || !starts(lines[i]!)); i++) body.push(lines[i]!.trim());
    out.push({ t: 'p', c: inline(body.join(' ')) });
  }
  return out;
}
// The words alone, for a line that has no room for formatting.
export const plain = (parts: Inline[]): string => parts.map((p) => (p.t === 'strong' || p.t === 'em' ? plain(p.c) : p.v)).join('');
