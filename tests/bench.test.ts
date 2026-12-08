import { it, expect } from 'vitest';
import { execFile } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';

const run = promisify(execFile);
const REFERENCE = join(process.cwd(), 'bench', 'tasks', 'invoice-discounts', 'reference', 'src');
const node = (script: string, args: string[]) => run(process.execPath, [join('bench', script), ...args], { windowsHide: true });
const git = (cwd: string, args: string[]) => run('git', ['-c', 'core.autocrlf=false', ...args], { cwd, windowsHide: true });

it('scores the starting project as failing the hidden tests and the reference as passing them, from the working tree or a branch', async () => {
  const root = mkdtempSync(join(tmpdir(), 'converoom-bench-'));
  try {
    const { stdout } = await node('prepare.mjs', ['--arm', 'room', '--root', root, '--label', 'kit test']);
    const id = /^Run\s+(\S+)/m.exec(stdout)![1]!, dir = join(root, id), project = join(dir, 'project');
    expect(readFileSync(join(dir, 'TASK.md'), 'utf8')).toContain('applyPercent');
    expect(existsSync(join(project, '.bench-hidden'))).toBe(false);
    expect((await git(project, ['status', '--porcelain'])).stdout).toBe('');

    await node('score.mjs', ['--root', root, '--run', id, '--owner-minutes', '0']);
    cpSync(REFERENCE, join(project, 'src'), { recursive: true });
    await git(project, ['checkout', '-q', '-b', 'converoom/abcd-discounts']);
    await git(project, ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', 'commit', '-qam', 'Reference']);
    await git(project, ['checkout', '-q', 'main']);
    await node('score.mjs', ['--root', root, '--run', id, '--ref', 'converoom/abcd-discounts', '--turns', '9', '--note', 'branch']);
    await expect(node('score.mjs', ['--root', root, '--run', id, '--ref', 'converoom/missing'])).rejects.toThrow(/no branch or commit named converoom\/missing/);

    const [starter, branch] = readFileSync(join(root, 'results.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    expect(starter).toMatchObject({ arm: 'room', label: 'kit test', source: 'working tree', ownerMinutes: 0, changes: { files: 0 },
      visible: { pass: 5, fail: 0 }, hidden: { expected: 12, pass: 1, fail: 11, missing: 0, defects: 11 } });
    expect(branch).toMatchObject({ source: 'converoom/abcd-discounts', turns: 9, note: 'branch', changes: { files: 2 },
      visible: { pass: 5, fail: 0 }, hidden: { pass: 12, fail: 0, defects: 0, failed: [] } });
    // Scoring leaves the project as it was and removes its copies.
    expect((await git(project, ['status', '--porcelain'])).stdout).toBe('');
    expect(readdirSync(dir).sort()).toEqual(['TASK.md', 'project', 'run.json']);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

it('counts a source file that does not load as failing every hidden test it holds', async () => {
  const root = mkdtempSync(join(tmpdir(), 'converoom-bench-'));
  try {
    const { stdout } = await node('prepare.mjs', ['--arm', 'solo', '--root', root]);
    const id = /^Run\s+(\S+)/m.exec(stdout)![1]!;
    cpSync(join(REFERENCE, 'invoice.js'), join(root, id, 'project', 'src', 'invoice.js'));
    await node('score.mjs', ['--root', root, '--run', id]);
    const record = JSON.parse(readFileSync(join(root, 'results.jsonl'), 'utf8'));
    // The reference invoice.js imports applyPercent, which the starting money.js lacks, so invoice tests cannot load.
    expect(record.hidden.pass + record.hidden.fail + record.hidden.missing).toBe(12);
    expect(record.hidden.defects).toBe(12);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

it('refuses a bench root inside the Converoom repository and an unknown arm', async () => {
  await expect(node('prepare.mjs', ['--arm', 'solo', '--root', join(process.cwd(), '.artifacts', 'bench')])).rejects.toThrow(/outside the Converoom repository/);
  await expect(node('prepare.mjs', ['--arm', 'pair'])).rejects.toThrow(/Choose --arm solo, review, room/);
});
