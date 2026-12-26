import { createElement, useMemo, type ReactNode } from 'react';
import library, { type renderToMathMLTree } from 'temml';
import 'temml/dist/Temml-Local.css';

type MathNode = { type?: string; text?: string; attributes?: Record<string, string>; classes?: string[]; style?: Record<string, string>; children?: MathNode[] };
// Its types leave out the one call that gives nodes instead of a string.
const tree = (library as unknown as { __renderToMathMLTree: typeof renderToMathMLTree }).__renderToMathMLTree;
// The library's own nodes become the page's elements, so no markup is read from a string.
function draw(node: MathNode, key: number): ReactNode {
  if (typeof node.text === 'string' && !node.children) return node.text;
  const children = (node.children ?? []).map(draw);
  if (!node.type && !node.attributes) return children;
  return createElement(node.type ?? 'span', { ...node.attributes, key, className: node.classes?.filter(Boolean).join(' ') || undefined, style: node.style }, ...children);
}
// A formula in LaTeX, drawn as MathML. One that cannot be read stays as it was written.
export default function Formula({ tex, wide }: { tex: string; wide: boolean }) {
  const math = useMemo(() => {
    try {
      return draw(tree(tex, { displayMode: wide, throwOnError: true, maxSize: [40, 40], maxExpand: 500 }) as MathNode, 0);
    } catch {
      return null;
    }
  }, [tex, wide]);
  return math ?? <code>{tex}</code>;
}
