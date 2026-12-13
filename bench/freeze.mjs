// Records the SHA-256 of each file in a task's hidden folder in FROZEN.json, before the task's first counted run. From then on
// score.mjs refuses to score the task if any of them changed. Freezing again after a fix needs a reason and keeps the old hashes.
import { writeFileSync } from 'node:fs';
import { flags, frozenFile, hiddenHashes, readFrozen } from './lib.mjs';

const f = flags(process.argv.slice(2));
if (typeof f.task !== 'string') throw new Error('Name the task with --task TASK');
const frozen = readFrozen(), files = hiddenHashes(f.task), before = frozen.tasks[f.task];
if (before && JSON.stringify(before.files) === JSON.stringify(files)) {
  console.log(`${f.task} is frozen since ${before.frozenAt}, unchanged.`);
} else {
  if (before && typeof f.reason !== 'string') {
    throw new Error(`The hidden tests of ${f.task} changed since they were frozen on ${before.frozenAt}. Give --reason, then score every run of the task again`);
  }
  frozen.tasks[f.task] = {
    frozenAt: new Date().toISOString(), files,
    ...(before ? { history: [...(before.history ?? []), { frozenAt: before.frozenAt, files: before.files, replacedBecause: f.reason }] } : {}),
  };
  writeFileSync(frozenFile(), JSON.stringify(frozen, null, 2) + '\n');
  console.log(`${f.task}: ${Object.keys(files).length} hidden files frozen in ${frozenFile()}.`);
}
