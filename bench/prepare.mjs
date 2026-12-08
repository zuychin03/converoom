// Prepares one benchmark run: a fresh Git project from a task's starting files, outside this repository, with the brief beside it.
import { randomBytes } from 'node:crypto';
import { copyFileSync, cpSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ARMS, BENCH, benchRoot, flags, git } from './lib.mjs';

const NEXT = {
  solo: 'Open the project folder in one agent, give it TASK.md as it is, and let it finish without help. Count each answer you give it as an intervention.',
  review: 'Do the solo steps, then ask Codex to review the changes against TASK.md, give its findings to the builder once, and let it finish.',
  room: 'In Converoom choose New room, Result Code change, the project folder, your team, and TASK.md as the goal. Approve the plan and wait for the result branch.',
};

const f = flags(process.argv.slice(2));
const task = String(f.task ?? 'invoice-discounts'), arm = String(f.arm ?? '');
if (!ARMS.includes(arm)) throw new Error(`Choose --arm ${ARMS.join(', ')}`);
const source = join(BENCH, 'tasks', task);
if (!existsSync(join(source, 'project'))) throw new Error(`No task named ${task} under ${join(BENCH, 'tasks')}`);

const root = benchRoot(f.root), stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 13);
const runId = `${stamp}-${task}-${arm}-${randomBytes(2).toString('hex')}`, dir = join(root, runId), project = join(dir, 'project');
mkdirSync(dir, { recursive: true });
cpSync(join(source, 'project'), project, { recursive: true });
copyFileSync(join(source, 'TASK.md'), join(dir, 'TASK.md'));

git(project, ['init', '-q', '-b', 'main']);
git(project, ['config', 'core.autocrlf', 'false']);
git(project, ['add', '-A']);
git(project, ['-c', 'user.name=Converoom bench', '-c', 'user.email=bench@converoom.invalid', 'commit', '-q', '-m', 'Starting project']);
const baseCommit = git(project, ['rev-parse', 'HEAD']);

const run = { runId, task, arm, label: typeof f.label === 'string' ? f.label : '', preparedAt: new Date().toISOString(), project, baseCommit };
writeFileSync(join(dir, 'run.json'), JSON.stringify(run, null, 2) + '\n');

console.log(`Run      ${runId}
Project  ${project}
Brief    ${join(dir, 'TASK.md')}
Next     ${NEXT[arm]}
Score    node bench/score.mjs --run ${runId}${arm === 'room' ? ' --ref converoom/BRANCH' : ''} --owner-minutes N --interventions N --turns N`);
