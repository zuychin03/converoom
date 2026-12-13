// Prepares one benchmark run: a fresh Git project from a task's starting files, outside this repository, with the brief beside it.
import { randomBytes } from 'node:crypto';
import { copyFileSync, cpSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ARMS, BENCH, DEPTHS, REPO, benchRoot, flags, git, readJson, toClipboard, versionOf } from './lib.mjs';

const f = flags(process.argv.slice(2));
const task = String(f.task ?? 'invoice-discounts'), arm = String(f.arm ?? '');
if (!ARMS.includes(arm)) throw new Error(`Choose --arm ${ARMS.join(', ')}`);
const source = join(BENCH, 'tasks', task);
if (!existsSync(join(source, 'project'))) throw new Error(`No task named ${task} under ${join(BENCH, 'tasks')}`);
if (f.depth !== undefined && arm !== 'room') throw new Error('Only a room has a discussion depth');
const depth = arm === 'room' ? Number(f.depth ?? 2) : null;
if (arm === 'room' && ![0, 1, 2].includes(depth)) throw new Error('Choose --depth 0, 1 or 2');

const root = benchRoot(f.root), rootArg = root === benchRoot() ? '' : ` --root "${root}"`, stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 13);
// The model and effort of each product, fixed once for the whole benchmark.
const settingsFile = join(root, 'settings.json'), settings = existsSync(settingsFile) ? readJson(settingsFile) : null;
const runId = `${stamp}-${task}-${arm}${depth === null ? '' : depth}-${randomBytes(2).toString('hex')}`, dir = join(root, runId), project = join(dir, 'project');
mkdirSync(dir, { recursive: true });
cpSync(join(source, 'project'), project, { recursive: true });
copyFileSync(join(source, 'TASK.md'), join(dir, 'TASK.md'));

git(project, ['init', '-q', '-b', 'main']);
git(project, ['config', 'core.autocrlf', 'false']);
git(project, ['add', '-A']);
git(project, ['-c', 'user.name=Converoom bench', '-c', 'user.email=bench@converoom.invalid', 'commit', '-q', '-m', 'Starting project']);
const baseCommit = git(project, ['rev-parse', 'HEAD']);

const versions = f['no-versions'] ? {} : { claude: versionOf('claude'), antigravity: versionOf('agy') };
const run = {
  runId, task, arm, depth, label: typeof f.label === 'string' ? f.label : '', preparedAt: new Date().toISOString(), project, baseCommit,
  converoom: { commit: git(REPO, ['rev-parse', 'HEAD']), dirty: git(REPO, ['status', '--porcelain', '--untracked-files=no']) !== '' },
  agents: versions, settings, node: process.version,
};
writeFileSync(join(dir, 'run.json'), JSON.stringify(run, null, 2) + '\n');

const set = (product, key) => settings?.[product]?.[key] ?? `<${product} ${key}>`;
const claude = `claude --model ${set('claude', 'model')} --effort ${set('claude', 'effort')} --permission-mode acceptEdits ` +
  '--allowedTools "Bash(npm test:*)" "Bash(node:*)" "Bash(git status:*)" "Bash(git diff:*)"';
// Claude Code's documented switch, so it cannot update itself during a task's runs; a room's Claude Code takes it from the shell
// that started Converoom.
const solo = ['In a PowerShell terminal:', `  cd "${project}"`, "  $env:DISABLE_AUTOUPDATER = '1'", `  ${claude}`,
  'Paste the brief as it is and let it finish. Count each answer you give it as an intervention.'];
// The room form lists Claude Code's models by alias (opus), while its log records the full name the settings use.
const formName = (model) => {
  const alias = /^claude-(opus|sonnet|haiku|fable)-/.exec(model)?.[1];
  return alias ? `${alias} (${model})` : model;
};
// The benchmark's test installation has its own data folder, named in settings.json as converoom.dataDir; it runs from this repository's build.
const dataDir = settings?.converoom?.dataDir;
const exportSteps = dataDir
  ? ['  From the Converoom repository, in an interactive terminal (it asks for the one-use code that the terminal running Converoom prints):',
    `  node_modules\\node\\bin\\node.exe dist\\cli.js export ROOM_ID --data-dir "${dataDir}" --output "${join(dir, 'room.json')}"`]
  : [`  converoom export ROOM_ID --output "${join(dir, 'room.json')}"`];
const steps = {
  solo,
  review: [...solo, 'When Claude Code has finished, from the Converoom repository:', `  node bench/review.mjs --run ${runId}${rootArg}`,
    'It asks Antigravity for the review and puts the follow-up on your clipboard. Paste it into the Claude Code session once and let it finish.'],
  room: ['In Converoom (Settings, Limits for new rooms: Room time limit 1 hour, the other limits at their defaults), choose New room:',
    '  Goal           the brief as it is', '  Result         Code change', `  Folder         ${project}`,
    `  Team           Claude Code (lead): ${formName(set('claude', 'model'))}, ${set('claude', 'effort')}; Antigravity: ${set('antigravity', 'model')}, ${set('antigravity', 'effort')}`,
    `  Discussion     ${DEPTHS[depth ?? 2]}`, '  Plan approval  Wait for me',
    'Approve the plan as it is and wait for the result. Then export the room:', ...exportSteps],
}[arm];
const copied = f['copy-brief'] && toClipboard(join(dir, 'TASK.md'));

console.log([
  `Run      ${runId}`, `Project  ${project}`, `Brief    ${join(dir, 'TASK.md')}${copied ? ' (on your clipboard)' : ''}`,
  ...(settings ? [] : [`Settings none: write ${settingsFile} to fix each product's model and effort`]),
  ...(run.converoom.dirty ? ['Build    the Converoom repository has uncommitted changes, so this run is not on a committed build'] : []),
  '', 'Clock    in a terminal of its own, from this repository:', `         node bench/clock.mjs --run ${runId}${rootArg}`,
  '         Space starts and pauses it. Start it before you read the brief, and run it only while you read, type, click or decide.',
  '', ...steps, '',
  `Collect  node bench/collect.mjs --run ${runId}${rootArg} --interventions N${arm === 'room' ? ` --room-export "${join(dir, 'room.json')}"` : ''}`,
].join('\n'));
