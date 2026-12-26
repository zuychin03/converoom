import mermaid, { type MermaidConfig } from 'mermaid';
import latin from '@fontsource-variable/mona-sans/files/mona-sans-latin-wght-normal.woff2?inline';
import latinExt from '@fontsource-variable/mona-sans/files/mona-sans-latin-ext-wght-normal.woff2?inline';
import vietnamese from '@fontsource-variable/mona-sans/files/mona-sans-vietnamese-wght-normal.woff2?inline';

// The document that draws diagrams. Mermaid writes style elements, which the interface's own policy refuses, so it runs here, under a
// policy that lets it load nothing but this script. It hands back a finished picture, with its font inside, since a picture loads none.
// `room` is the width a chart may take, in pixels.
export type Look = { dark: boolean; room: number; colour: Record<'ground' | 'surface' | 'raised' | 'line' | 'edge' | 'ink' | 'ink2' | 'muted' | 'ok' | 'warn' | 'fail', string>; series: string[] };
export type Drawn = { svg: string; width: number; height: number; label: string };
export type DrawDiagram = (code: string, look: Look) => Promise<Drawn>;

const FAMILY = 'Diagram Sans', SVG = 'http://www.w3.org/2000/svg';
const FONTS: [string, RegExp][] = [[latin, /[^]/], [latinExt, /[\u0100-\u02ba\u1e00-\u1e9f\u20a0-\u20c0]/], [vietnamese, /[\u0300-\u0309\u0323\u0102\u0103\u0110\u0111\u0128\u0129\u0168\u0169\u01a0\u01a1\u01af\u01b0\u1ea0-\u1ef9]/]];
const loaded = new Set<string>();
const face = (url: string) => `@font-face{font-family:'${FAMILY}';font-weight:200 900;src:url(${url}) format('woff2')}`;

// Relative luminance of a #rrggbb colour, as WCAG defines it.
const light = (hex: string) => {
  const [r = 0, g = 0, b = 0] = [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16) / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a: string, b: string) => (Math.max(light(a), light(b)) + 0.05) / (Math.min(light(a), light(b)) + 0.05);
const numbered = (name: string, values: string[], from = 0) => Object.fromEntries(values.map((value, i) => [name + (i + from), value]));
const twelve = (value: string) => Array.from({ length: 12 }, () => value);

// What Mermaid draws in fixed colours, whatever the theme says.
const ACTORS = ['#8FBC8F', '#7CFC00', '#00FFFF', '#20B2AA', '#B0E0E6', '#FFFFE0'], TABLEAU = ['#4e79a7', '#f28e2c', '#e15759', '#76b7b2', '#59a14f', '#edc949', '#af7aa1', '#ff9da7', '#9c755f', '#bab0ab'];
const fixed = (kind: string, { colour: c, series }: Look): [string, string][] => kind === 'sankey' || kind === 'journey' ? (kind === 'sankey' ? TABLEAU : ACTORS).map((from, i) => [from, series[i % series.length]!])
  : kind === 'architecture' ? [['#087ebf', c.raised], ['#fff', c.ink]] : kind.startsWith('c4') ? [['#444444', c.ink2]] : [];
const C4 = ['person', ...['system', 'container', 'component'].flatMap((name) => [name, `${name}_db`, `${name}_queue`])].flatMap((name) => [name, `external_${name}`]);

// The names that a chart's lines and bars have. Mermaid can only list them beside the chart, and leaves them out where that is narrow.
const LEGEND = 12, LONGER = 11, titled = (code: string) => [...code.matchAll(/^\s*(?:line|bar)\s+(?:"([^"]+)"|([^"[\s][^"[]*?))\s*\[/gm)].map((found) => found[1] ?? found[2]!);
function beside(code: string) {
  const pen = document.createElement('canvas').getContext('2d')!;
  pen.font = `400 ${LEGEND}px '${FAMILY}'`;
  return Math.max(0, ...titled(code).map((name) => pen.measureText(name).width + 40 + LONGER));
}
// Lines differ by their dashes as well as by their colour. A key of Mermaid's is 9 px long, which is too short to show them.
const DASHES = ['', '7 4', '2 3', '12 3 2 3'];
// A chart in words, for someone who does not see it: its title, then each series with its values.
function told(kind: string, code: string): string[] {
  const bare = (text = '') => text.trim().replace(/^["'`]+|["'`]+$/g, '').trim(), title = bare(/^\s*(?:pie\b.*?)?title\s+(.+)$/m.exec(code)?.[1]);
  const rows = kind === 'pie' ? [...code.matchAll(/^\s*"([^"]+)"\s*:\s*([\d.]+)/gm)].map((row) => `${row[1]} ${row[2]}`)
    : kind === 'xychart' ? [...code.matchAll(/^\s*(?:x-axis|line|bar)\b([^[\n]*)\[([^\]]*)\]/gm)].map((row) => [bare(row[1]), row[2]!.split(',').map(bare).join(', ')].filter(Boolean).join(': ')) : [];
  return rows.length ? [title, ...rows].filter(Boolean) : [];
}
function settings({ dark, room, colour: c, series }: Look, kind: string, code: string): MermaidConfig {
  const family = `'${FAMILY}', 'Segoe UI', system-ui, sans-serif`, on = (fill: string) => (contrast(fill, c.ink) >= contrast(fill, c.ground) ? c.ink : c.ground), wheel = [...series, ...series.slice(0, 4)];
  const axis = { titleFontSize: 12, labelFontSize: 12, titlePadding: 6, tickWidth: 1, axisLineWidth: 1 }, narrow = room < 480;
  return {
    startOnLoad: false, securityLevel: 'strict', suppressErrorRendering: true, htmlLabels: false, theme: 'base', look: 'classic', layout: 'dagre', darkMode: dark, fontFamily: family, fontSize: 13, maxTextSize: 20000, maxEdges: 300,
    // What a diagram's own settings may not change, so that every one is drawn in the colours of the page.
    secure: ['secure', 'securityLevel', 'startOnLoad', 'maxTextSize', 'suppressErrorRendering', 'maxEdges', 'theme', 'themeVariables', 'themeCSS', 'darkMode', 'look', 'layout', 'fontFamily', 'altFontFamily', 'fontSize', 'htmlLabels'],
    flowchart: { nodeSpacing: 32, rankSpacing: 40, padding: 12, diagramPadding: 4, minNodeWidth: 48, curve: 'basis' },
    // The class diagram reads its spacing from here too.
    state: { minNodeWidth: 0, nodeSpacing: 40, rankSpacing: 56 },
    er: { nodeSpacing: 56, rankSpacing: 72, diagramPadding: 14, fontSize: 13 },
    sequence: { width: 128, height: 38, actorMargin: 44, messageMargin: 30, boxMargin: 8, noteMargin: 8, diagramMarginX: 4, diagramMarginY: 4, mirrorActors: false },
    gantt: { useWidth: Math.max(320, room), barHeight: 24, barGap: 6, topPadding: 44, leftPadding: narrow ? 64 : 88, rightPadding: 16, gridLineStartPadding: 30, fontSize: 12, sectionFontSize: 12 },
    // On a narrow page the chart keeps the page's width, and its list of names gets room of its own, which tidy() moves below the chart.
    xyChart: { width: room + (narrow ? beside(code) : 0), height: narrow ? 240 : 320, plotReservedSpacePercent: narrow ? 30 : 50, titleFontSize: 14, titlePadding: 8, legendFontSize: LEGEND, xAxis: axis, yAxis: axis },
    pie: { textPosition: narrow ? 1.18 : 1.13, legendPosition: narrow ? 'bottom' : 'right' },
    quadrantChart: { chartWidth: Math.min(460, room), chartHeight: narrow ? 300 : 380, titleFontSize: 14, quadrantLabelFontSize: 13, xAxisLabelFontSize: 12, yAxisLabelFontSize: 12, pointLabelFontSize: 12, pointRadius: 4 },
    radar: { width: narrow ? 180 : 300, height: narrow ? 180 : 300, marginTop: 44, marginBottom: 32, marginLeft: 110, marginRight: 130 },
    timeline: { leftMargin: 20, width: 140, height: 40 },
    journey: { leftMargin: 110, width: 130, height: 48, taskMargin: 20, taskFontSize: 12, taskFontFamily: family, titleFontFamily: family },
    sankey: { width: room, height: 260, linkColor: 'source' },
    packet: { bitWidth: room / 32 },
    c4: { c4ShapeInRow: 3, width: 150, ...Object.fromEntries(C4.flatMap((name) => [[`${name}_bg_color`, c.raised], [`${name}_border_color`, c.edge], [`${name}FontFamily`, family], [`${name}FontSize`, 13]])) },
    themeCSS: `text { font-family: ${family}; ${kind.startsWith('c4') ? `fill: ${c.ink};` : ''} }
      text[font-size="4ex"], .titleText, .radarTitle, .packetTitle, .treemapTitle, [class$="TitleText"]:not(.pieTitleText) { font-size: 14px; font-weight: 600; fill: ${c.ink}; }
      .messageText { paint-order: stroke; stroke: ${c.surface}; stroke-width: 5px; stroke-linejoin: round; }
      .grid .tick line { stroke: ${c.line}; }
      .grid .tick text { fill: ${c.ink2}; }
      .edge { stroke: ${c.edge} !important; stroke-width: 1.5px !important; }
      .edgeLabel .background { stroke: ${c.surface}; stroke-width: 6px; }
      .statediagram-state rect { rx: 0 !important; ry: 0 !important; }`,
    themeVariables: {
      darkMode: dark, background: c.surface, fontFamily: family, fontSize: '13px', useGradient: false, dropShadow: 'none', radius: 0, strokeWidth: 1,
      primaryColor: c.raised, primaryTextColor: c.ink, primaryBorderColor: c.edge, secondaryColor: c.raised, secondaryTextColor: c.ink, secondaryBorderColor: c.edge, tertiaryColor: c.surface, tertiaryTextColor: c.ink, tertiaryBorderColor: c.edge,
      textColor: c.ink, titleColor: c.ink, lineColor: c.ink2, mainBkg: c.raised, nodeBorder: c.edge, clusterBkg: c.ground, clusterBorder: c.line, edgeLabelBackground: c.surface,
      actorBkg: c.raised, actorBorder: c.edge, actorTextColor: c.ink, actorLineColor: c.edge, signalColor: c.ink2, signalTextColor: c.ink, labelBoxBkgColor: c.surface, labelBoxBorderColor: c.edge, labelTextColor: c.ink, loopTextColor: c.ink2,
      noteBkgColor: c.ground, noteBorderColor: c.edge, noteTextColor: c.ink, activationBkgColor: c.surface, activationBorderColor: c.edge, sequenceNumberColor: c.ground,
      sectionBkgColor: c.surface, sectionBkgColor2: c.surface, altSectionBkgColor: c.ground, gridColor: c.line, todayLineColor: c.warn, excludeBkgColor: c.ground, taskBkgColor: c.raised, taskBorderColor: c.edge, activeTaskBkgColor: c.raised, activeTaskBorderColor: c.ink,
      doneTaskBkgColor: c.surface, doneTaskBorderColor: c.edge, critBkgColor: c.raised, critBorderColor: c.fail, taskTextColor: c.ink, taskTextOutsideColor: c.ink, taskTextLightColor: c.ink, taskTextDarkColor: c.ink, taskTextClickableColor: c.ink,
      transitionColor: c.ink2, transitionLabelColor: c.ink, stateBkg: c.raised, stateLabelColor: c.ink, labelBackgroundColor: c.surface, compositeBackground: c.ground, compositeTitleBackground: c.raised, compositeBorder: c.edge, altBackground: c.surface, innerEndBackground: c.ink, specialStateColor: c.ink,
      rowOdd: c.surface, rowEven: c.surface, attributeBackgroundColorOdd: c.surface, attributeBackgroundColorEven: c.surface, classText: c.ink,
      // Colour is for a chart's series. Everything else is told apart by its words.
      ...numbered('cScale', kind === 'radar' ? wheel : twelve(c.raised)), ...numbered('cScaleLabel', twelve(c.ink)), ...numbered('cScaleInv', twelve(c.edge)), ...numbered('cScalePeer', twelve(c.edge)), ...numbered('fillType', twelve(c.raised)),
      ...numbered('pie', wheel, 1), pieOpacity: '1', pieStrokeColor: c.surface, pieStrokeWidth: '3px', pieOuterStrokeWidth: '0px', pieTitleTextSize: narrow ? '23px' : '19px', pieTitleTextColor: c.ink, pieSectionTextSize: narrow ? '21px' : '17px', pieSectionTextColor: c.ink, pieLegendTextSize: narrow ? '21px' : '17px', pieLegendTextColor: c.ink,
      ...numbered('git', kind === 'mindmap' ? twelve(c.ground) : series), ...numbered('gitInv', series.map(() => c.ink)), ...numbered('gitBranchLabel', kind === 'mindmap' ? twelve(c.ink) : series.map(on)), commitLabelColor: c.ink2, commitLabelBackground: c.surface, commitLabelFontSize: '11px', tagLabelColor: c.ink, tagLabelBackground: c.raised, tagLabelBorder: c.edge, tagLabelFontSize: '11px',
      ...numbered('venn', series, 1), vennTitleTextColor: c.ink, vennSetTextColor: c.ink,
      quadrant1Fill: c.surface, quadrant2Fill: c.surface, quadrant3Fill: c.surface, quadrant4Fill: c.surface, quadrant1TextFill: c.muted, quadrant2TextFill: c.muted, quadrant3TextFill: c.muted, quadrant4TextFill: c.muted, quadrantPointFill: series[0], quadrantPointTextFill: c.ink,
      quadrantXAxisTextFill: c.ink2, quadrantYAxisTextFill: c.ink2, quadrantInternalBorderStrokeFill: c.line, quadrantExternalBorderStrokeFill: c.edge, quadrantTitleFill: c.ink,
      xyChart: { backgroundColor: c.surface, titleColor: c.ink, dataLabelColor: c.ink, legendTextColor: c.ink, xAxisTitleColor: c.ink2, xAxisLabelColor: c.ink2, xAxisTickColor: c.edge, xAxisLineColor: c.edge, yAxisTitleColor: c.ink2, yAxisLabelColor: c.ink2, yAxisTickColor: c.edge, yAxisLineColor: c.edge, plotColorPalette: series.join(',') },
      radar: { axisColor: c.edge, axisStrokeWidth: 1, axisLabelFontSize: 12, curveOpacity: 0.18, curveStrokeWidth: 2, graticuleColor: c.line, graticuleStrokeWidth: 1, graticuleOpacity: 0.25, legendBoxSize: 12, legendFontSize: 12 },
      requirementBackground: c.raised, requirementBorderColor: c.edge, requirementTextColor: c.ink, relationColor: c.ink2, relationLabelBackground: c.surface, relationLabelColor: c.ink,
      archEdgeColor: c.ink2, archEdgeArrowColor: c.ink2, archGroupBorderColor: c.edge, archGroupBorderWidth: '1px', archEdgeWidth: '1.5', faceColor: c.raised, arrowheadColor: c.ink2, packet: { startByteColor: c.ink2, endByteColor: c.ink2, labelColor: c.ink, titleColor: c.ink, blockStrokeColor: c.edge, blockFillColor: c.raised }, personBkg: c.raised, personBorder: c.edge, errorBkgColor: c.surface, errorTextColor: c.ink,
    },
  };
}

// What Mermaid has no setting for.
function tidy(picture: SVGSVGElement, kind: string, narrow: boolean) {
  const set = (el: Element, values: Record<string, number>) => { for (const [name, value] of Object.entries(values)) el.setAttribute(name, String(value)); }, get = (el: Element, name: string) => Number(el.getAttribute(name));
  for (const rect of picture.querySelectorAll('rect[rx]')) if (get(rect, 'rx') <= 5) { rect.removeAttribute('rx'); rect.removeAttribute('ry'); }
  // The title sat on the labels of the first slices.
  const title = picture.querySelector('.pieTitleText'), raised = title?.textContent ? 36 : 0;
  if (title && raised) set(title, { y: get(title, 'y') - raised });
  // The bands were drawn over the names.
  if (kind === 'sankey') picture.append(...picture.querySelectorAll('.node-labels'));
  if (kind === 'xychart') for (const plot of picture.querySelectorAll('[class*="bar-plot"]')) {
    const bars = [...plot.querySelectorAll('rect')], lying = bars.length > 1 && new Set(bars.map((bar) => bar.getAttribute('x'))).size === 1, [at, size] = lying ? ['y', 'height'] as const : ['x', 'width'] as const;
    for (const bar of bars) set(bar, { [at]: get(bar, at) + get(bar, size) * 0.2, [size]: get(bar, size) * 0.6 });
  }
  // "Name [12]" reads as code, and the name touched its colour.
  if (kind === 'pie') for (const [i, name] of [...picture.querySelectorAll('.legend text')].entries()) {
    set(name, { x: get(name, 'x') + 4, y: get(name, 'y') + (narrow ? 2 : 0) });
    name.textContent = (name.textContent ?? '').replace(/ \[([^\]]*)\]$/, ' · $1');
    // On a narrow page the pie is shown at half its size, so its words are larger, and these need more room between them.
    const row = narrow && name.closest('.legend');
    if (row) row.setAttribute('transform', (row.getAttribute('transform') ?? '').replace(/,\s*([\d.-]+)\)/, (_, y: string) => `,${Number(y) + 10 + i * 8})`));
  }
  const lines = kind === 'xychart' ? [...picture.querySelectorAll('[class*="line-plot"] path')] : [];
  if (lines.length > 1) {
    const keys = [...picture.querySelectorAll('.legend .markers path')], box = picture.viewBox.baseVal;
    for (const [i, line] of lines.entries()) for (const el of [line, keys[i]]) el?.setAttribute('stroke-dasharray', DASHES[i % DASHES.length]!);
    for (const key of keys) key.setAttribute('d', (key.getAttribute('d') ?? '').replace(/^M\s*([\d.-]+),\s*([\d.-]+).*$/, (_, x: string, y: string) => `M ${x},${y} L ${Number(x) + 9 + LONGER},${y}`));
    if (keys.length) picture.querySelector('.legend .label')?.setAttribute('transform', `translate(${LONGER} 0)`);
    picture.setAttribute('viewBox', [box.x, box.y, box.width + LONGER, box.height].join(' '));
  }
  // One label for each day, though it has a line every few hours.
  if (kind === 'gantt') [...picture.querySelectorAll('.grid .tick text')].reduce((before, tick) => { const now = tick.textContent ?? ''; if (now === before) tick.remove(); return now; }, '');
  // Each kind leaves its own margin, up to a hundred pixels. The box it is shown in has one. Some lines go on past the edge.
  document.body.append(picture);
  const legend = kind === 'xychart' && narrow ? picture.querySelector<SVGGElement>('g.legend') : null;
  if (legend) {
    picture.querySelector('rect.background')?.remove();
    const from = legend.getBBox(), holder = legend.parentNode!;
    legend.remove();
    const chart = picture.getBBox();
    holder.append(legend);
    legend.setAttribute('transform', `translate(${chart.x - from.x + 4} ${chart.y + chart.height + 14 - from.y})`);
  }
  if (narrow && (legend || kind === 'pie')) {
    const all = picture.getBBox();
    picture.setAttribute('viewBox', [all.x - 4, all.y - 4, all.width + 8, all.height + 8].join(' '));
  }
  const drawn = picture.getBBox(), whole = picture.viewBox.baseVal, x = Math.max(drawn.x - 4, whole.x), y = Math.max(drawn.y - 4, whole.y - raised);
  const width = Math.min(drawn.x + drawn.width + 4, whole.x + whole.width) - x, height = Math.min(drawn.y + drawn.height + 4, whole.y + whole.height) - y;
  picture.remove();
  if (width > 0 && height > 0) picture.setAttribute('viewBox', [x, y, width, height].map((n) => n.toFixed(1)).join(' '));
}

// An agent may give a box its own colour, chosen for the other theme. Its words then take whichever of our two inks can be read on it.
function readable(picture: SVGSVGElement, look: Look) {
  const probe = document.body.appendChild(document.createElement('i'));
  for (const node of picture.querySelectorAll('.node')) {
    const own = [...node.querySelectorAll<SVGElement>('rect,circle,ellipse,polygon,path')].map((shape) => /(?:^|;)\s*fill:\s*([^;!]+)/.exec(shape.getAttribute('style') ?? '')?.[1]).find((fill) => fill && fill !== 'none');
    if (!own) continue;
    probe.style.color = '';
    probe.style.color = own;
    const parts = getComputedStyle(probe).color.match(/[\d.]+/g) ?? [];
    if (!probe.style.color || parts.length > 3) continue;
    const fill = '#' + parts.map((part) => Math.round(Number(part)).toString(16).padStart(2, '0')).join(''), ink = contrast(fill, look.colour.ink) >= contrast(fill, look.colour.ground) ? look.colour.ink : look.colour.ground;
    for (const words of node.querySelectorAll<SVGElement>('text,tspan')) words.style.setProperty('fill', ink, 'important');
  }
  probe.remove();
}

let last: Promise<unknown> = Promise.resolve(), count = 0;
async function draw(code: string, look: Look): Promise<Drawn> {
  const fonts = FONTS.filter(([, needed]) => needed.test(code)).map(([url]) => url);
  for (const url of fonts) if (!loaded.has(url)) {
    document.fonts.add(await new FontFace(FAMILY, `url(${url})`, { weight: '200 900' }).load());
    loaded.add(url);
  }
  let kind = '';
  try { kind = mermaid.detectType(code); } catch { /* render() says what is wrong */ }
  mermaid.initialize(settings(look, kind, code));
  const { svg } = await mermaid.render(`diagram-${++count}`, code), coloured = fixed(kind, look).reduce((text, [from, to]) => text.replaceAll(from, to), svg);
  const picture = new DOMParser().parseFromString(coloured, 'text/html').querySelector('svg')!;
  tidy(picture, kind, look.room < 480);
  const box = picture.viewBox.baseVal;
  // A pie has one size, about twice what a message needs.
  const scale = kind === 'pie' ? 0.72 : 1, width = Math.ceil((box?.width || 300) * scale), height = Math.ceil((box?.height || 150) * scale);
  readable(picture, look);
  picture.removeAttribute('style');
  picture.setAttribute('width', String(width));
  picture.setAttribute('height', String(height));
  const style = document.createElementNS(SVG, 'style');
  style.textContent = fonts.map(face).join('');
  picture.prepend(style);
  const words = (el: Element) => ([...el.querySelectorAll('.text-outer-tspan')].map((row) => row.textContent).join(' ') || el.textContent || '').replace(/\s+/g, ' ').trim();
  const title = picture.querySelector('title')?.textContent?.trim(), names = [...new Set([...picture.querySelectorAll('text')].map(words).filter(Boolean))].join(', ');
  const short = (text: string) => (text.length > 600 ? text.slice(0, 600) + '…' : text), chart = told(kind, code).join('. ');
  return { svg: new XMLSerializer().serializeToString(picture), width, height, label: `Diagram: ${chart ? short([title, chart].filter(Boolean).join('. ')) : title || short(names)}` };
}
// One after the other, since the library keeps one set of colours at a time.
(window as Window & { drawDiagram?: DrawDiagram }).drawDiagram = (code, look) => {
  const next = last.then(() => draw(code, look));
  last = next.catch(() => undefined);
  return next;
};
