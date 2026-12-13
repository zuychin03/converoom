// The owner's stopwatch for one run. Space starts and pauses it, Q pauses it and closes it. Every start and pause is saved at once
// in clock.json beside the run, so collect.mjs reads the owner's minutes from it and checks the owner's recorded actions against it.
import { existsSync, writeFileSync } from 'node:fs';
import { benchRoot, clockFile, clockText, clockTotal, flags, readJson, readRun } from './lib.mjs';

const f = flags(process.argv.slice(2));
if (typeof f.run !== 'string') throw new Error('Name the run with --run RUN_ID (or its folder)');
const run = readRun(benchRoot(f.root), f.run), file = clockFile(run);
// Opened again, it carries on as it was left: a stretch still open when the window closed keeps running, as a stopwatch would.
const clock = existsSync(file) ? readJson(file) : { runId: run.runId, intervals: [] };
const tty = Boolean(process.stdin.isTTY && process.stdout.isTTY);
const running = () => clock.intervals.at(-1)?.end === null;
const status = () => `${running() ? 'Running' : 'Paused '}  ${clockText(clockTotal(clock).ms)}`;
const save = () => writeFileSync(file, JSON.stringify(clock, null, 2) + '\n');
const show = () => (tty ? process.stdout.write(`\r${status()}   `) : console.log(status()));
const timer = tty ? setInterval(show, 500) : null;

function toggle() {
  const now = new Date().toISOString();
  if (running()) clock.intervals.at(-1).end = now;
  else clock.intervals.push({ start: now, end: null });
  save();
  show();
}

function close() {
  if (running()) clock.intervals.at(-1).end = new Date().toISOString();
  if (clock.intervals.length) save();
  clearInterval(timer);
  if (tty) process.stdin.setRawMode(false);
  const stretches = clock.intervals.length;
  console.log(`${tty ? '\n' : ''}Paused at ${clockText(clockTotal(clock).ms)} over ${stretches} stretch${stretches === 1 ? '' : 'es'}` +
    (stretches ? `, saved in ${file}` : ', nothing saved'));
  process.exit(0);
}

console.log([`Stopwatch for ${run.runId}`,
  'Space starts and pauses it. Run it only while you read, type, click or decide for this run, never while you wait.',
  'Q pauses it and closes it; the same command opens it again. Every press is saved at once.',
  ...(clock.intervals.length ? [`Carrying on from ${file}`] : [])].join('\n'));
if (tty) process.stdin.setRawMode(true);
process.stdin.setEncoding('utf8');
process.stdin.on('data', (keys) => {
  for (const key of keys) {
    if (key === ' ') toggle();
    // Raw mode passes Ctrl+C through as a key.
    else if (key === 'q' || key === 'Q' || key === '\u0003') close();
  }
});
process.stdin.on('end', close);
show();
