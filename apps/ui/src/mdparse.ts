import type { Html, Nodes, Parents, PhrasingContent, RootContent } from 'mdast';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { mathFromMarkdown } from 'mdast-util-math';
import { gfm } from 'micromark-extension-gfm';
import { math } from 'micromark-extension-math';

// Agents write Markdown. This reads all of GitHub's Markdown, with formulas, into plain data, so the page draws it with its own
// elements and never takes HTML from an agent: a few tags without attributes are read as formatting, and any other stays as text.
type Mark = 'strong' | 'em' | 'del' | 'ins' | 'mark' | 'kbd' | 'sub' | 'sup';
export type Inline =
  | { t: 'text'; v: string }
  | { t: 'code'; v: string }
  | { t: 'math'; v: string; wide: boolean }
  | { t: 'br' }
  | { t: Mark; c: Inline[] }
  | { t: 'link'; href: string; c: Inline[] }
  | { t: 'image'; src: string; alt: string }
  | { t: 'note'; n: number };
export type Item = { done?: boolean; c: Block[] };
export type AlertKind = 'note' | 'tip' | 'important' | 'warning' | 'caution';
export type Block =
  | { t: 'p'; c: Inline[] }
  | { t: 'h'; level: number; c: Inline[] }
  | { t: 'ul'; loose: boolean; items: Item[] }
  | { t: 'ol'; loose: boolean; start: number; items: Item[] }
  | { t: 'code'; lang: string; v: string }
  | { t: 'math'; v: string }
  | { t: 'quote'; c: Block[] }
  | { t: 'alert'; kind: AlertKind; c: Block[] }
  | { t: 'fold'; title: Inline[]; open: boolean; c: Block[] }
  | { t: 'table'; align: ('left' | 'center' | 'right' | null)[]; head: Inline[][]; rows: Inline[][][] }
  | { t: 'hr' };
export type Doc = { body: Block[]; notes: Block[][] };

const CODE = /^[ \t>*+\-\d.)]*(`{3,}|~{3,})[^\n]*(?:\n(?![ \t>]*\1)[^\n]*)*(?:\n[^\n]*)?|(`+)(?!`)(?:[^`]|(?!\2(?!`))`+)*?\2(?!`)/gm;
const DOLLAR = /\\[\s\S]|\$\$[\s\S]+?\$\$|(?<![\p{L}\p{N}])\$(?![\s$])(?:\\.|[^$\\\n]|\n(?!\s*\n))*?(?<!\s)\$(?![\p{L}\p{N}$])|\$/gu;
// A line opens at most this many quotes and lists inside each other. Without a limit, a line of nothing but marks nests deeper than the
// parser can go.
const MARK = String.raw`[ \t]*(?:>|[-*+](?=[ \t])|\d{1,9}[.)](?=[ \t]))`, NESTED = new RegExp(`^((?:${MARK}){16})(?:${MARK})+`, 'gm'), FOLDS = 8;
// A formula is $x$, $$x$$, \(x\) or \[x\]. A dollar sign that opens none, as in a price or a shell variable, is escaped.
const formulas = (text: string) => text.replace(/\\\[([\s\S]+?)\\\]/g, (_, v: string) => `$$${v}$$`).replace(/\\\((.+?)\\\)/g, (_, v: string) => `$${v.trim()}$`)
  .replace(DOLLAR, (m) => (m === '$' ? '\\$' : m));
function outsideCode(text: string, change: (part: string) => string): string {
  let out = '', at = 0;
  for (const m of text.matchAll(CODE)) {
    out += change(text.slice(at, m.index)) + m[0];
    at = m.index + m[0].length;
  }
  return out + change(text.slice(at));
}

const TAGS: Record<string, Mark> = { b: 'strong', strong: 'strong', i: 'em', em: 'em', s: 'del', del: 'del', u: 'ins', ins: 'ins',
  mark: 'mark', kbd: 'kbd', sub: 'sub', sup: 'sup' };
const FILE_NAME = /^[^\s`*]*[./\\][^\s`*]*$/, WEB = /^https?:\/\//i, PICTURE = /^data:image\/(?:png|jpeg|gif|webp|avif|svg\+xml)[;,]/i;
const ALERT = /^\[!(note|tip|important|warning|caution)\][ \t]*(?:\n|$)/i;
const DETAILS = /^\s*<details(\s+open(?:="[^"]*")?)?\s*>\s*(?:<summary>([\s\S]*?)<\/summary>)?([\s\S]*)$/i;

export function read(text: string): Doc {
  try {
    return parse(text, 0);
  } catch {
    // What cannot be read is shown as it was written.
    return { body: [{ t: 'code', lang: '', v: text }], notes: [] };
  }
}
function parse(text: string, folds: number): Doc {
  const source = outsideCode(text.replace(/\r\n?/g, '\n'), (part) => formulas(part.replace(NESTED, '$1')));
  const root = fromMarkdown(source, { extensions: [gfm({ singleTilde: false }), math()], mdastExtensions: [gfmFromMarkdown(), mathFromMarkdown()] });
  const targets = new Map<string, string>(), footnotes = new Map<string, Parents>(), order: string[] = [];
  const collect = (node: Nodes) => {
    if (node.type === 'definition' && !targets.has(node.identifier)) targets.set(node.identifier, node.url);
    if (node.type === 'footnoteDefinition' && !footnotes.has(node.identifier)) footnotes.set(node.identifier, node);
    if ('children' in node) node.children.forEach(collect);
  };
  collect(root);

  const link = (href: string, c: Inline[]): Inline[] => {
    if (WEB.test(href)) return [{ t: 'link', href, c }];
    // A link to a file opens nothing on the page, so its name is drawn alone, with the line that only its address gives.
    const name = plain(c), line = /#L(\d+)|:(\d+)(?::\d+)?$/.exec(href), at = line && !/\d$/.test(name) ? ':' + (line[1] ?? line[2]) : '';
    return FILE_NAME.test(name) ? [{ t: 'code', v: name + at }] : c;
  };
  const image = (src: string, alt: string): Inline[] => {
    if (PICTURE.test(src)) return [{ t: 'image', src, alt }];
    const name = alt || src.split(/[\\/]/).pop() || 'Picture';
    return link(src, [{ t: 'text', v: name }]);
  };
  // `keep`: a line that ends in the text ends on the page too.
  const inlines = (nodes: PhrasingContent[], keep: boolean): Inline[] => {
    const out: Inline[] = [], ends = new Map<string, number>(), tagAt = (k: number) => (nodes[k]!.type === 'html' ? (nodes[k] as Html).value.toLowerCase() : '');
    nodes.forEach((_, k) => ends.set(tagAt(k), k));
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i]!;
      if (node.type === 'text') node.value.split('\n').forEach((v, k) => {
        if (k) out.push(keep ? { t: 'br' } : { t: 'text', v: ' ' });
        if (v) out.push({ t: 'text', v });
      });
      else if (node.type === 'inlineCode') out.push({ t: 'code', v: node.value });
      else if (node.type === 'inlineMath') out.push({ t: 'math', v: node.value, wide: source.startsWith('$$', node.position?.start.offset) });
      else if (node.type === 'break') out.push({ t: 'br' });
      else if (node.type === 'strong') out.push({ t: 'strong', c: inlines(node.children, keep) });
      else if (node.type === 'emphasis') out.push({ t: 'em', c: inlines(node.children, keep) });
      else if (node.type === 'delete') out.push({ t: 'del', c: inlines(node.children, keep) });
      else if (node.type === 'link') out.push(...link(node.url, inlines(node.children, keep)));
      else if (node.type === 'linkReference') out.push(...link(targets.get(node.identifier) ?? '', inlines(node.children, keep)));
      else if (node.type === 'image') out.push(...image(node.url, node.alt ?? ''));
      else if (node.type === 'imageReference') out.push(...image(targets.get(node.identifier) ?? '', node.alt ?? ''));
      else if (node.type === 'footnoteReference') {
        if (!order.includes(node.identifier)) order.push(node.identifier);
        out.push({ t: 'note', n: order.indexOf(node.identifier) + 1 });
      } else if (node.type === 'html') {
        const tag = /^<(\w+)>$/.exec(node.value)?.[1]?.toLowerCase() ?? '', end = `</${tag}>`;
        let close = TAGS[tag] && (ends.get(end) ?? -1) > i ? i + 1 : -1;
        while (close > 0 && tagAt(close) !== end) close++;
        if (/^<br\s*\/?>$/i.test(node.value)) out.push({ t: 'br' });
        else if (close > 0) {
          out.push({ t: TAGS[tag]!, c: inlines(nodes.slice(i + 1, close), keep) });
          i = close;
        } else out.push({ t: 'text', v: node.value });
      }
    }
    // The parser leaves neighbours apart where a mark turned out to be text.
    return out.reduce<Inline[]>((all, part) => {
      const last = all.at(-1);
      if (part.t === 'text' && last?.t === 'text') all[all.length - 1] = { t: 'text', v: last.v + part.v };
      else all.push(part);
      return all;
    }, []);
  };
  // Text that was wrapped by hand, three lines or more of much the same length, flows as one paragraph.
  const wrapped = (node: Nodes) => {
    const lines = source.slice(node.position?.start.offset, node.position?.end.offset).split('\n').slice(0, -1);
    return lines.length > 1 && lines.every((line) => line.trim().length >= 60 && line.trim().length <= 100);
  };
  const paragraph = (node: Extract<Nodes, { type: 'paragraph' }>): Block => {
    const c = inlines(node.children, !wrapped(node)), only = c.length === 1 ? c[0]! : undefined;
    return only?.t === 'math' && only.wide ? { t: 'math', v: only.v } : { t: 'p', c };
  };
  const blocks = (nodes: RootContent[], deep = folds): Block[] => {
    const out: Block[] = [], open: number[] = [], ends = new Map<number, number>();
    // Where each fold ends, found in one pass.
    nodes.forEach((node, k) => {
      if (node.type !== 'html') return;
      let more = (node.value.match(/<details/gi)?.length ?? 0) - (node.value.match(/<\/details>/gi)?.length ?? 0);
      for (; more > 0; more--) open.push(k);
      for (; more < 0; more++) ends.set(open.pop() ?? -1, k);
    });
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i]!;
      if (node.type === 'paragraph') out.push(paragraph(node));
      else if (node.type === 'heading') out.push({ t: 'h', level: node.depth, c: inlines(node.children, true) });
      else if (node.type === 'thematicBreak') out.push({ t: 'hr' });
      else if (node.type === 'code') out.push(node.lang === 'math' ? { t: 'math', v: node.value } : { t: 'code', lang: (node.lang ?? '').toLowerCase(), v: node.value });
      else if (node.type === 'math') out.push({ t: 'math', v: node.value });
      else if (node.type === 'list') {
        const loose = !!node.spread || node.children.some((item) => item.spread);
        const items = node.children.map((item) => ({ ...(typeof item.checked === 'boolean' ? { done: item.checked } : {}), c: blocks(item.children, deep) }));
        out.push(node.ordered ? { t: 'ol', loose, start: node.start ?? 1, items } : { t: 'ul', loose, items });
      } else if (node.type === 'blockquote') {
        const c = blocks(node.children, deep), first = node.children[0], mark = first?.type === 'paragraph' && first.children[0]?.type === 'text' ? ALERT.exec(first.children[0].value) : null;
        if (!mark || c[0]?.t !== 'p') out.push({ t: 'quote', c });
        else {
          // The mark is the first line, and its text and the break after it go.
          const rest = c[0].c.slice(1), head = rest[0]?.t === 'br' ? rest.slice(1) : rest;
          out.push({ t: 'alert', kind: mark[1]!.toLowerCase() as AlertKind, c: [...(head.length ? [{ t: 'p' as const, c: head }] : []), ...c.slice(1)] });
        }
      } else if (node.type === 'table') {
        const [head, ...rows] = node.children.map((row) => row.children.map((cell) => inlines(cell.children, true)));
        out.push({ t: 'table', align: head!.map((_, k) => node.align?.[k] ?? null), head: head!, rows: rows.map((row) => row.slice(0, head!.length)) });
      } else if (node.type === 'html') {
        const fold = deep < FOLDS ? DETAILS.exec(node.value) : null, end = fold && /<\/details>/i.test(fold[3]!) ? i : ends.get(i);
        if (fold && end !== undefined) {
          const inner = parse(fold[3]!.replace(/<\/details>\s*$/i, ''), deep + 1).body;
          out.push({ t: 'fold', title: flat(parse(fold[2] ?? '', FOLDS).body), open: !!fold[1], c: [...inner, ...blocks(nodes.slice(i + 1, end), deep + 1)] });
          i = end;
        } else if (!/^\s*<br\s*\/?>\s*$/i.test(node.value)) out.push({ t: 'code', lang: 'html', v: node.value });
      }
    }
    return out;
  };
  const body = blocks(root.children), notes: Block[][] = [];
  // A note can name another, which then joins the end of the list.
  for (let i = 0; i < order.length; i++) notes.push(blocks((footnotes.get(order[i]!)?.children ?? []) as RootContent[]));
  return { body, notes };
}

const flat = (list: Block[]): Inline[] => list.flatMap((b) => (b.t === 'p' || b.t === 'h' ? b.c : []));
// The words alone, for a line that has no room for formatting.
export const plain = (parts: Inline[]): string => parts.map((p) => ('c' in p ? plain(p.c) : p.t === 'image' ? p.alt : p.t === 'br' ? ' ' : p.t === 'note' ? '' : p.v)).join('');
export const firstLine = (text: string): string => plain(flat(read(text).body)).replace(/\s+/g, ' ').trim();
