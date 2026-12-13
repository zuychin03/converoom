// Copies each collected run of one task into a folder named by a random code, as plain files with no Git metadata, branch name or
// commit author, so whoever scores and reads the results cannot tell which arm made them. The key stays in key.json beside the
// copies; nothing this prints names a run. Runs added later, such as repeats, get new codes and the old ones are kept.
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { benchRoot, changesOf, copyResult, flags, readJson, runsOf } from './lib.mjs';

const f = flags(process.argv.slice(2));
if (typeof f.task !== 'string') throw new Error('Name the task with --task TASK');
const root = benchRoot(f.root), dir = join(root, 'blind', f.task), keyFile = join(dir, 'key.json');
mkdirSync(dir, { recursive: true });
const key = existsSync(keyFile) ? readJson(keyFile) : {};
const blinded = new Set(Object.values(key).map((k) => k.runId));
let added = 0, waiting = 0, voided = 0;

for (const run of runsOf(root, f.task)) {
  if (blinded.has(run.runId)) continue;
  const file = join(run.dir, 'collected.json');
  if (!existsSync(file)) {
    waiting++;
    continue;
  }
  const collected = readJson(file);
  // A void run is listed in the table with its reason but not scored.
  if (collected.void) {
    voided++;
    continue;
  }
  let code;
  do code = randomBytes(3).toString('hex');
  while (key[code]);
  copyResult(run, collected.source, join(dir, code), true);
  key[code] = { runId: run.runId, source: collected.source, changes: changesOf(run, collected.source), blindedAt: new Date().toISOString() };
  added++;
}
writeFileSync(keyFile, JSON.stringify(key, null, 2) + '\n');
writeFileSync(join(dir, 'codes.txt'), Object.keys(key).sort().join('\n') + '\n');

console.log([
  `Task     ${f.task}`, `Copies   ${dir}`, `Added    ${added}, ${Object.keys(key).length} in all`,
  ...(waiting ? [`Waiting  ${waiting} run(s) not collected yet`] : []), ...(voided ? [`Void     ${voided} run(s), not copied`] : []),
  `Next     node bench/score.mjs --blind all --task ${f.task}`,
  'Do not open key.json until every code is scored and notes.md holds your notes.',
].join('\n'));
