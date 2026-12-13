// The review arm's second step, run by hand when the builder has finished: asks Antigravity in its plan mode to review the run's
// changes against the brief, saves what it said, and puts the follow-up for the builder on the clipboard.
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BENCH, benchRoot, flags, git, readRun, toClipboard } from './lib.mjs';

const f = flags(process.argv.slice(2));
if (typeof f.run !== 'string') throw new Error('Name the run with --run RUN_ID (or its folder)');
const run = readRun(benchRoot(f.root), f.run);
if (run.arm !== 'review') throw new Error(`Run ${run.runId} is a ${run.arm} run; only a review run asks for a review`);

// CONVEROOM_BENCH_AGY is a JSON array naming a command to run in place of agy, for the kit's own tests.
const [command, ...prefix] = process.env.CONVEROOM_BENCH_AGY ? JSON.parse(process.env.CONVEROOM_BENCH_AGY) : ['agy'];
const s = run.settings?.antigravity ?? {};
// The room form names a model and its effort apart (gemini-4-neon, High), while `agy models` lists one name for each pair
// (gemini-4-neon-high), so the CLI gets the name it lists. Listing models starts no model.
const listed = spawnSync(command, [...prefix, 'models'], { encoding: 'utf8', windowsHide: true, timeout: 120000 });
const names = listed.status === 0 ? String(listed.stdout).split(/\r?\n/).filter((l) => l.includes('\t')).map((l) => l.split('\t')[0].trim()) : [];
const model = !s.model || !names.length || names.includes(s.model) ? s.model : names.find((n) => n === `${s.model}-${s.effort}`);
if (!model) throw new Error(`Antigravity lists neither ${s.model} nor ${s.model}-${s.effort}: ${names.filter((n) => n.startsWith(String(s.model).split('-')[0])).join(', ')}`);

// Antigravity's print mode refuses every command, and a refused command ends it with no answer (seen in the P3 rehearsal), so the
// changes go in the prompt. Agent settings folders are left out, as blind.mjs leaves them out of the copies it scores, from the
// status lines too: a global Git ignore hides them on one machine and lists them on another.
// git() trims its output, so the first line may have lost the leading space of its two-letter status.
const pathOf = (line) => line.replace(/^[ MTADRCU?!]{1,2} /, '').replace(/^"|"$/g, '');
const status = git(run.project, ['status', '--porcelain=v1', '-uall']).split('\n')
  .filter((l) => l && !/^(\.claude|\.cursor|\.gemini|\.agents|node_modules)\//.test(pathOf(l)));
const added = status.filter((l) => l.startsWith('?? ')).map(pathOf);
const changes = ['$ git status --short', status.join('\n') || '(nothing)', '', `$ git diff ${run.baseCommit}`, git(run.project, ['diff', run.baseCommit]) || '(no changes to tracked files)',
  ...added.flatMap((file) => ['', `New file ${file}:`, readFileSync(join(run.project, file), 'utf8')])].join('\n');
const fill = (name, values) => readFileSync(join(BENCH, 'prompts', name), 'utf8').replace(/\{\{(\w+)\}\}/g, (_, key) => values[key]);
const prompt = fill('review.md', { BASE: run.baseCommit, BRIEF: readFileSync(join(run.dir, 'TASK.md'), 'utf8').trim(), CHANGES: changes });
writeFileSync(join(run.dir, 'review-prompt.md'), prompt);

// The prompt goes last, right after -p, so it is read the same whether -p takes a value or the prompt is positional.
const args = ['--mode', 'plan', '--output-format', 'json', ...(model ? ['--model', model] : []), ...(s.effort ? ['--effort', s.effort] : []), '-p'];
const startedAt = new Date();
const r = spawnSync(command, [...prefix, ...args, prompt], { cwd: run.project, encoding: 'utf8', windowsHide: true, timeout: 30 * 60000, maxBuffer: 64 << 20 });
const endedAt = new Date();
writeFileSync(join(run.dir, 'review-agy.json'), r.stdout ?? '');
if (r.stderr) writeFileSync(join(run.dir, 'review-agy.err.txt'), r.stderr);

// The JSON is one object, or one object a line with the result last.
const parse = (text) => {
  for (const candidate of [text, ...text.split(/\r?\n/).reverse()]) {
    try {
      const value = JSON.parse(candidate);
      if (value && typeof value === 'object') return value;
    } catch {
      // Not JSON; try the next candidate.
    }
  }
  return undefined;
};
const out = parse((r.stdout ?? '').trim());
const text = String(out ? out.result ?? out.response ?? out.text ?? out.output ?? '' : r.stdout ?? '').trim();
const raw = out?.usage ?? out?.stats?.usage ?? out?.tokenUsage ?? null;
const pick = (...names) => names.map((n) => raw?.[n]).find((v) => Number.isInteger(v) && v >= 0);
const parts = raw && {
  input: pick('input_tokens', 'inputTokens', 'prompt_tokens'),
  output: pick('output_tokens', 'outputTokens', 'completion_tokens'),
  cacheRead: pick('cache_read_input_tokens', 'cache_read_tokens', 'cachedReadTokens', 'cacheReadTokens', 'cached_input_tokens'),
  cacheWrite: pick('cache_creation_input_tokens', 'cachedWriteTokens', 'cacheWriteTokens'),
  thought: pick('thoughtTokens', 'thinking_tokens', 'reasoning_tokens'),
};
const counted = parts && ['input', 'output', 'cacheRead', 'cacheWrite'].filter((k) => parts[k] !== undefined);
// As Converoom counts a turn: the vendor's own total, or else input, output and both cache counts added up.
const usage = counted?.length ? { ...parts, total: pick('total_tokens', 'totalTokens') ?? counted.reduce((sum, k) => sum + parts[k], 0) } : null;

writeFileSync(join(run.dir, 'review.json'), JSON.stringify({
  startedAt: startedAt.toISOString(), endedAt: endedAt.toISOString(), durationMs: endedAt.getTime() - startedAt.getTime(),
  exitCode: r.status, error: r.error?.message ?? null, command: [command, ...prefix, ...args, '<the prompt in review-prompt.md>'],
  modelsListed: names.length > 0,
  usage: usage && Object.fromEntries(Object.entries(usage).filter(([, v]) => v !== undefined)), rawUsage: raw,
}, null, 2) + '\n');
if (r.status !== 0 || !text) {
  throw new Error(`Antigravity gave no review (exit ${r.status ?? r.error?.message}). Its output is in ${join(run.dir, 'review-agy.json')}` +
    (r.stderr ? ` and its errors in ${join(run.dir, 'review-agy.err.txt')}` : ''));
}
writeFileSync(join(run.dir, 'review.md'), text + '\n');
const followUp = join(run.dir, 'follow-up.md');
writeFileSync(followUp, fill('follow-up.md', { REVIEW: text }));
const copied = !f['no-copy'] && toClipboard(followUp);

console.log([text, '', copied ? 'The follow-up is on your clipboard: paste it into the Claude Code session once and let it finish.'
  : `Paste the follow-up in ${followUp} into the Claude Code session once and let it finish.`,
`Review took ${Math.round((endedAt.getTime() - startedAt.getTime()) / 1000)} s; tokens ${usage ? 'reported' : 'not reported'}.`].join('\n'));
