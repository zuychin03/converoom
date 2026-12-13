// Applies the three rules the 0.7.0 plan fixed before the first run to the unblinded results, so the data decides and not a reading
// made after seeing it: which cells to repeat, the default discussion depth (P6), and whether the integration repair bar (B4) is met.
// Reads results-0.7.0.jsonl in the bench root, or --results FILE; --json prints the decisions as JSON.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEPTHS, benchRoot, flags } from './lib.mjs';

const TASKS = ['wordtools', 'parcel-rates', 'ledger-currency'];
const CELLS = [['solo', null], ['review', null], ['room', 0], ['room', 1], ['room', 2]];
const MAX_REPEATS = 6;
const same = (a, b) => Math.abs(a - b) < 1e-9;
const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
const nameOf = ([arm, depth]) => (arm === 'room' ? `room, ${DEPTHS[depth]}` : arm);
const timed = (r) => typeof r.elapsedMinutes === 'number' && typeof r.waitingMinutes === 'number';
const sum = (xs) => (xs.some((x) => x === null) ? null : xs.reduce((a, b) => a + b, 0));

function decide(rows) {
  const counted = rows.filter((r) => !r.void && typeof r.defects === 'number');
  const runs = (task, [arm, depth]) => counted.filter((r) => r.task === task && r.arm === arm && (arm !== 'room' || (r.depth ?? 2) === depth))
    .sort((a, b) => String(a.preparedAt).localeCompare(String(b.preparedAt)));
  const cells = TASKS.flatMap((task) => CELLS.map((cell) => {
    const its = runs(task, cell);
    return { task, cell: nameOf(cell), arm: cell[0], depth: cell[1], runs: its.length, first: its[0]?.defects ?? null,
      defects: its.length ? mean(its.map((r) => r.defects)) : null,
      elapsed: its.length && its.every(timed) ? mean(its.map((r) => r.elapsedMinutes)) : null,
      waiting: its.length && its.every(timed) ? mean(its.map((r) => r.waitingMinutes)) : null,
      // The agents' own time: elapsed minus the time the run waited for the owner.
      agents: its.length && its.every(timed) ? mean(its.map((r) => Math.round((r.elapsedMinutes - r.waitingMinutes) * 10) / 10)) : null };
  }));
  const missing = cells.filter((c) => !c.runs).map((c) => `${c.task}: ${c.cell}`);

  // Repeats: within a task, two cells whose first runs differ by exactly 1 defect are each run once more; ties are not repeated.
  const wanted = [];
  for (const task of TASKS) {
    const own = cells.filter((c) => c.task === task && c.first !== null);
    for (const c of own) if (own.some((o) => o !== c && same(Math.abs(o.first - c.first), 1)) && !wanted.includes(c)) wanted.push(c);
  }
  const repeats = wanted.map((c) => ({ task: c.task, cell: c.cell, done: c.runs > 1 }));

  // P6: the depth with the fewest defects summed over the three tasks. A tie goes to the shorter total time the agents worked, elapsed
  // minus waiting for the owner, so how soon the owner came back does not decide it (the owner's choice of 13/12/2026, before any counted run).
  const depths = [0, 1, 2].map((depth) => {
    const own = cells.filter((c) => c.arm === 'room' && c.depth === depth), ran = own.every((c) => c.runs);
    const complete = ran && own.every((c) => c.agents !== null);
    return { depth, name: DEPTHS[depth], ran, complete, defects: ran ? own.reduce((a, c) => a + c.defects, 0) : null,
      elapsed: ran ? sum(own.map((c) => c.elapsed)) : null, waiting: ran ? sum(own.map((c) => c.waiting)) : null,
      agents: complete ? sum(own.map((c) => c.agents)) : null };
  });
  let depth = { decided: false, reason: 'A room cell has no counted run yet: ' + missing.filter((m) => m.includes('room')).join('; ') };
  if (depths.every((d) => d.ran) && !depths.every((d) => d.complete)) {
    depth = { decided: false, reason: 'A room run has no elapsed or waiting time; collect it again with this kit, then unblind its task again' };
  } else if (depths.every((d) => d.complete)) {
    const fewest = Math.min(...depths.map((d) => d.defects)), best = depths.filter((d) => same(d.defects, fewest));
    const quickest = Math.min(...best.map((d) => d.agents)), chosen = best.filter((d) => same(d.agents, quickest));
    const allSame = best.length === depths.length;
    depth = chosen.length > 1
      ? { decided: false, reason: `${chosen.map((d) => d.name).join(' and ')} tie on defects and on the agents' time; the plan's rule does not settle this` }
      : { decided: true, default: chosen[0].depth, name: chosen[0].name, byTime: best.length > 1, selectGoes: allSame,
        reason: allSame ? `Every depth has ${fewest} defects, so the select goes and code change rooms use ${chosen[0].name}, where the agents took the least time in total`
          : best.length > 1 ? `${best.map((d) => d.name).join(' and ')} tie at ${fewest} defects; at ${chosen[0].name} the agents took less time in total`
            : `${chosen[0].name} has the fewest defects, ${fewest}` };
  }

  // B4: at least a third of the room runs stop with no branch because the combined checks failed, and that happens in at least two tasks.
  const rooms = counted.filter((r) => r.arm === 'room'), stopped = (r) => r.combinedFailed === true && (!r.source || r.source === 'none');
  const perTask = TASKS.map((task) => {
    const own = rooms.filter((r) => r.task === task);
    return { task, rooms: own.length, stopped: own.filter(stopped).length };
  });
  const stoppedAll = rooms.filter(stopped).length, tasksWith = perTask.filter((t) => t.stopped).length;
  // The sentence reads most plainly as a third of all room runs; a third within each of two tasks is the other reading, shown beside it.
  const overall = rooms.length > 0 && stoppedAll * 3 >= rooms.length && tasksWith >= 2;
  const eachTask = perTask.filter((t) => t.rooms && t.stopped * 3 >= t.rooms).length >= 2;
  const repair = { rooms: rooms.length, stopped: stoppedAll, tasksWith, perTask, met: overall, otherReading: eachTask, readingsAgree: overall === eachTask,
    complete: !missing.some((m) => m.includes('room')) };
  return { cells, missing, repeats, maxRepeats: MAX_REPEATS, depths, depth, repair };
}

const show = (n) => (n === null ? '-' : Number.isInteger(n) ? String(n) : n.toFixed(1));
function report(d) {
  const lines = [];
  if (d.missing.length) lines.push(`Not every cell has a counted run yet (${d.missing.length} missing): ${d.missing.join('; ')}.`, '');
  lines.push('## Repeats', '');
  if (!d.repeats.length) lines.push('No two cells of one task differ by exactly 1 defect, so nothing is repeated.');
  else {
    lines.push(`Cells whose first run is 1 defect from another cell of the same task, each run once more (at most ${d.maxRepeats} in all):`);
    for (const r of d.repeats) lines.push(`- ${r.task}: ${r.cell}${r.done ? ' (repeated)' : ''}`);
    if (d.repeats.length > d.maxRepeats) lines.push(`${d.repeats.length} cells qualify, more than ${d.maxRepeats}; the plan does not say which six, so that is your choice.`);
  }
  lines.push('', '## Default discussion depth (P6)', '',
    '| Discussion | Defects, summed over the tasks | Elapsed minutes, summed | Of it waiting for you | The agents\' minutes (the tie-break) |', '|---|---|---|---|---|',
    ...d.depths.map((x) => `| ${x.name} | ${show(x.defects)} | ${show(x.elapsed)} | ${show(x.waiting)} | ${show(x.agents)} |`), '', d.depth.reason + '.');
  const r = d.repair;
  lines.push('', '## Integration repair bar (B4)', '',
    `${r.stopped} of ${r.rooms} room runs stopped with no branch because the combined checks failed, in ${r.tasksWith} of 3 tasks ` +
    `(${r.perTask.map((t) => `${t.task} ${t.stopped} of ${t.rooms}`).join(', ')}).`,
    r.met ? 'The bar is met: at least a third of the room runs, in at least two tasks, so P7 is built.'
      : 'The bar is not met, so P7 is recorded as not needed by the data and moves to after 1.0.');
  if (!r.readingsAgree) lines.push(`Read as a third within each of two tasks, the bar would ${r.otherReading ? '' : 'not '}be met. The two readings differ, so this one is yours to settle.`);
  if (!r.complete) lines.push('Some room cells have no run yet, so this is not final.');
  return lines.join('\n');
}

const f = flags(process.argv.slice(2));
const file = typeof f.results === 'string' ? f.results : join(benchRoot(f.root), 'results-0.7.0.jsonl');
if (!existsSync(file)) throw new Error(`No results at ${file}: unblind each task first with node bench/table.mjs --task TASK --unblind`);
const decided = decide(readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)));
console.log(f.json ? JSON.stringify(decided, null, 2) : report(decided));
