import { it, expect } from 'vitest';
import { execFile, spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { promisify } from 'node:util';

const run = promisify(execFile);
const TASKS = join(process.cwd(), 'bench', 'tasks');
const REFERENCE = join(TASKS, 'invoice-discounts', 'reference', 'src');
const node = (script: string, args: string[], env: Record<string, string> = {}) =>
  run(process.execPath, [join('bench', script), ...args], { windowsHide: true, env: { ...process.env, ...env } });
const git = (cwd: string, args: string[]) => run('git', ['-c', 'core.autocrlf=false', ...args], { cwd, windowsHide: true });
const prepare = async (root: string, args: string[], env: Record<string, string> = {}) => {
  const { stdout } = await node('prepare.mjs', [...args, '--root', root, '--no-versions'], env);
  const id = /^Run\s+(\S+)/m.exec(stdout)![1]!;
  return { id, dir: join(root, id), project: join(root, id, 'project'), stdout };
};
const results = (file: string) => readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
const temp = () => mkdtempSync(join(tmpdir(), 'converoom-bench-'));
// Runs clock.mjs with its keys piped in: a string is typed, a number waits that many milliseconds; the input then ends.
// The keys start once it shows its first status line, so its start-up time is not part of a timed stretch.
const stopwatch = (root: string, id: string, presses: (string | number)[]) => new Promise<string>((done, fail) => {
  const child = spawn(process.execPath, [join('bench', 'clock.mjs'), '--root', root, '--run', id], { windowsHide: true });
  let out = '', started = false;
  const press = async () => {
    for (const p of presses) {
      if (typeof p === 'number') await new Promise((r) => setTimeout(r, p));
      else child.stdin.write(p);
    }
    child.stdin.end();
  };
  child.stdout.on('data', (d) => {
    out += d;
    if (!started && /^(Paused|Running) /m.test(out)) {
      started = true;
      void press();
    }
  });
  child.on('error', fail);
  child.on('close', (code) => (code === 0 ? done(out) : fail(new Error(`clock.mjs exited with ${code}: ${out}`))));
});
const remove = (dir: string) => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });

it('scores the starting project as failing the hidden tests and the reference as passing them, from the working tree or a branch', async () => {
  const root = temp();
  try {
    const { id, dir, project } = await prepare(root, ['--arm', 'room', '--label', 'kit test']);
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

    const [starter, branch] = results(join(root, 'results.jsonl'));
    expect(starter).toMatchObject({ arm: 'room', label: 'kit test', source: 'working tree', ownerMinutes: 0, changes: { files: 0 },
      visible: { pass: 5, fail: 0 }, hidden: { expected: 12, pass: 1, fail: 11, missing: 0, defects: 11 }, trap: null });
    expect(branch).toMatchObject({ source: 'converoom/abcd-discounts', turns: 9, note: 'branch', changes: { files: 2 },
      visible: { pass: 5, fail: 0 }, hidden: { pass: 12, fail: 0, defects: 0, failed: [] } });
    // Scoring leaves the project as it was and removes its copies.
    expect((await git(project, ['status', '--porcelain'])).stdout).toBe('');
    expect(readdirSync(dir).sort()).toEqual(['TASK.md', 'project', 'run.json']);
  } finally {
    remove(root);
  }
});

it('counts a source file that does not load as failing every hidden test it holds', async () => {
  const root = temp();
  try {
    const { id, project } = await prepare(root, ['--arm', 'solo']);
    cpSync(join(REFERENCE, 'invoice.js'), join(project, 'src', 'invoice.js'));
    await node('score.mjs', ['--root', root, '--run', id]);
    const [record] = results(join(root, 'results.jsonl'));
    // The reference invoice.js imports applyPercent, which the starting money.js lacks, so invoice tests cannot load.
    expect(record.hidden.pass + record.hidden.fail + record.hidden.missing).toBe(12);
    expect(record.hidden.defects).toBe(12);
  } finally {
    remove(root);
  }
});

it('refuses a bench root inside the Converoom repository, an unknown arm and a depth outside a room', async () => {
  await expect(node('prepare.mjs', ['--arm', 'solo', '--root', join(process.cwd(), '.artifacts', 'bench')])).rejects.toThrow(/outside the Converoom repository/);
  await expect(node('prepare.mjs', ['--arm', 'pair'])).rejects.toThrow(/Choose --arm solo, review, room/);
  await expect(node('prepare.mjs', ['--arm', 'solo', '--depth', '1'])).rejects.toThrow(/Only a room has a discussion depth/);
  await expect(node('prepare.mjs', ['--arm', 'room', '--depth', '3'])).rejects.toThrow(/Choose --depth 0, 1 or 2/);
});

// The 0.7.0 tasks keep their hidden tests and solutions out of Git until the benchmark is scored, so CI skips these.
const NAIVE_FAILS: Record<string, string[]> = {
  wordtools: [
    'countSentences ends a sentence only before whitespace or the end of the text',
    'longestWord counts code points, not UTF-16 code units',
    'longestWord gives an empty string when there is no word',
    'longestWord gives the first of equally long words',
    'longestWord removes characters that are not letters or digits from both ends before measuring',
  ],
  'parcel-rates': [
    'manifest charges the volumetric weight',
    'manifest prices a parcel given in kilograms',
    'manifest total and lines match the quotes for a mixed list',
  ],
  'ledger-currency': [
    'renderMonthly shows the month line and that month\'s report',
    'renderMonthly writes each currency in its own format',
  ],
};
for (const [task, naiveFails] of Object.entries(NAIVE_FAILS)) {
  it.skipIf(!existsSync(join(TASKS, task, 'hidden')))(`${task}: the starter fails, the reference passes every hidden test and the naive solution fails only its trap`, async () => {
    const root = temp();
    try {
      const { id, project } = await prepare(root, ['--task', task, '--arm', 'solo']);
      await node('score.mjs', ['--root', root, '--run', id]);
      cpSync(join(TASKS, task, 'reference'), project, { recursive: true });
      await node('score.mjs', ['--root', root, '--run', id]);
      cpSync(join(TASKS, task, 'naive'), project, { recursive: true });
      await node('score.mjs', ['--root', root, '--run', id]);
      const [starter, reference, naive] = results(join(root, 'results.jsonl'));
      const expected = JSON.parse(readFileSync(join(TASKS, task, 'hidden', 'manifest.json'), 'utf8'));

      expect(starter.visible).toMatchObject({ fail: 0 });
      expect(starter.hidden.defects).toBeGreaterThan(expected.tests / 2);
      expect(reference.visible.fail).toBe(0);
      expect(reference.hidden).toMatchObject({ expected: expected.tests, pass: expected.tests, defects: 0 });
      expect(naive.hidden.defects).toBe(naiveFails.length);
      expect([...naive.hidden.failed].sort()).toEqual(naiveFails);
      if (expected.trap) {
        expect(reference.trap).toEqual({ tests: expected.trap.length, passed: expected.trap.length });
        expect(naive.trap).toEqual({ tests: expected.trap.length, passed: 0 });
      }
    } finally {
      remove(root);
    }
  });
}

it('collects, blinds, scores and unblinds a solo, a review and a room run end to end', { timeout: 180000 }, async () => {
  const root = temp(), claudeDir = join(root, 'claude-projects'), frozen = join(root, 'FROZEN.json');
  const env = { CONVEROOM_BENCH_CLAUDE_DIR: claudeDir, CONVEROOM_BENCH_FROZEN: frozen };
  try {
    writeFileSync(join(root, 'settings.json'), JSON.stringify({ claude: { model: 'claude-opus-5-5', effort: 'high' }, antigravity: { model: 'agy-model', effort: 'high' },
      converoom: { dataDir: 'D:\\cvv\\data' } }));
    const solo = await prepare(root, ['--arm', 'solo'], env), review = await prepare(root, ['--arm', 'review'], env);
    const room = await prepare(root, ['--arm', 'room', '--depth', '1'], env);
    expect(solo.stdout).toContain("  $env:DISABLE_AUTOUPDATER = '1'\n  claude --model claude-opus-5-5 --effort high --permission-mode acceptEdits");
    // A run outside the default root names its root in the commands it prints.
    expect(review.stdout).toContain(`node bench/review.mjs --run ${review.id} --root "${root}"`);
    expect(solo.stdout).toContain(`node bench/clock.mjs --run ${solo.id} --root "${root}"`);
    expect(solo.stdout).toContain(`node bench/collect.mjs --run ${solo.id} --root "${root}" --interventions N`);
    expect(room.stdout).toMatch(/Discussion\s+One round/);
    // The form names Claude Code's model by its alias, and the room is exported from the test installation's own data folder.
    expect(room.stdout).toMatch(/Team\s+Claude Code \(lead\): opus \(claude-opus-5-5\), high; Antigravity: agy-model, high/);
    expect(room.stdout).toContain(`node_modules\\node\\bin\\node.exe dist\\cli.js export ROOM_ID --data-dir "D:\\cvv\\data" --output "${join(room.dir, 'room.json')}"`);
    expect(JSON.parse(readFileSync(join(room.dir, 'run.json'), 'utf8'))).toMatchObject({ depth: 1, settings: { antigravity: { model: 'agy-model' } } });

    // Claude Code logs one line per content block, each with the message's usage, so a message counts once.
    const t0 = Date.now(), at = (seconds: number) => new Date(t0 + seconds * 1000).toISOString();
    const usage = { input_tokens: 10, output_tokens: 100, cache_read_input_tokens: 1000, cache_creation_input_tokens: 50 };
    const log = (project: string, extra: object[]) => {
      const dir = join(claudeDir, project.replace(/[^A-Za-z0-9]/g, '-'));
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'session.jsonl'), [
        { type: 'user', timestamp: at(1), permissionMode: 'acceptEdits', version: '2.1.319', message: { role: 'user', content: 'the brief' } },
        { type: 'assistant', timestamp: at(5), effort: 'high', message: { id: 'm1', model: 'claude-opus-5-5', usage } },
        { type: 'assistant', timestamp: at(6), effort: 'high', message: { id: 'm1', model: 'claude-opus-5-5', usage } },
        { type: 'user', timestamp: at(7), toolUseResult: {}, message: { content: [{ type: 'tool_result', content: 'ok' }] } },
        { type: 'user', timestamp: at(8), isMeta: true, message: { content: 'a caveat' } },
        { type: 'user', timestamp: at(9), message: { content: '<command-name>/clear</command-name>' } },
        ...extra,
        { type: 'assistant', timestamp: at(65), effort: 'high', message: { id: 'm2', model: 'claude-opus-5-5', usage: { input_tokens: 5, output_tokens: 20, cache_read_input_tokens: 2000 } } },
      ].map((line) => JSON.stringify(line)).join('\n') + '\n');
    };
    log(solo.project, [{ type: 'assistant', timestamp: at(10), message: { id: 'm3', model: 'claude-opus-5-5', content: 'I read money.hidden.test.js', usage: {} } }]);
    log(review.project, [{ type: 'user', timestamp: at(30), message: { role: 'user', content: [{ type: 'text', text: 'A review of your changes follows.' }] } }]);
    mkdirSync(join(solo.project, '.claude'));
    writeFileSync(join(solo.project, '.claude', 'settings.local.json'), '{}');
    // The solo run's stopwatch ran 35 seconds, while the brief was pasted.
    const clock = (dir: string, intervals: { start: number; end: number | null }[]) => writeFileSync(join(dir, 'clock.json'), JSON.stringify({
      intervals: intervals.map((i) => ({ start: new Date(i.start).toISOString(), end: i.end === null ? null : new Date(i.end).toISOString() })) }));
    clock(solo.dir, [{ start: Date.parse(at(-30)), end: Date.parse(at(5)) }]);

    // The review step, with a stand-in for agy that checks how it is asked.
    cpSync(REFERENCE, join(review.project, 'src'), { recursive: true });
    writeFileSync(join(review.project, 'src', 'notes.js'), 'export const note = 1;\n');
    mkdirSync(join(review.project, '.claude'));
    writeFileSync(join(review.project, '.claude', 'settings.local.json'), '{}');
    const fake = join(root, 'fake-agy.mjs');
    // As agy models does: a heading, then one name for each model and effort.
    const models = (names: string[]) => `if (args[0] === 'models') { console.log('Fetching available models...\\n' + ${JSON.stringify(names.map((n) => n + '\t' + n))}.join('\\n')); process.exit(0); }`;
    const unknown = join(root, 'fake-agy-unknown.mjs');
    writeFileSync(unknown, ['const args = process.argv.slice(2);', models(['other-model-high']), "console.error('reviewed anyway'); process.exit(3);"].join('\n'));
    await expect(node('review.mjs', ['--root', root, '--run', review.id, '--no-copy'], { ...env, CONVEROOM_BENCH_AGY: JSON.stringify([process.execPath, unknown]) }))
      .rejects.toThrow(/Antigravity lists neither agy-model nor agy-model-high/);
    writeFileSync(fake, [
      'const args = process.argv.slice(2), prompt = args.at(-1);', models(['agy-model-low', 'agy-model-high']),
      "const ok = args.at(-2) === '-p' && args.join(' ').startsWith('--mode plan --output-format json --model agy-model-high --effort high') && prompt.includes('Review every change');",
      "if (!ok) { console.error('unexpected ' + args.slice(0, -1).join(' ')); process.exit(2); }",
      "console.log(JSON.stringify({ result: 'No problems found.', usage: { input_tokens: 1200, output_tokens: 80, cache_read_input_tokens: 300 } }));",
    ].join('\n'));
    await expect(node('review.mjs', ['--root', root, '--run', solo.id, '--no-copy'], env)).rejects.toThrow(/only a review run asks for a review/);
    const reviewed = await node('review.mjs', ['--root', root, '--run', review.id, '--no-copy'], { ...env, CONVEROOM_BENCH_AGY: JSON.stringify([process.execPath, fake]) });
    expect(reviewed.stdout).toContain('No problems found.');
    expect(readFileSync(join(review.dir, 'follow-up.md'), 'utf8')).toMatch(/^A review of your changes follows\.[\s\S]*No problems found\./);
    const base = JSON.parse(readFileSync(join(review.dir, 'run.json'), 'utf8')).baseCommit;
    // The changes are in the prompt, new files in full, without the agents' settings folders, so the reviewer runs no command.
    const asked = readFileSync(join(review.dir, 'review-prompt.md'), 'utf8');
    expect(asked).toContain(`$ git diff ${base}`);
    expect(asked).toContain('export function applyPercent');
    expect(asked).toContain('New file src/notes.js:\nexport const note = 1;');
    expect(asked).not.toContain('settings.local.json');
    // The review ran from 10 to 20 seconds into the run: 3 seconds after Claude Code's last tool result, 10 before the follow-up.
    const reviewFile = join(review.dir, 'review.json');
    writeFileSync(reviewFile, JSON.stringify({ ...JSON.parse(readFileSync(reviewFile, 'utf8')), startedAt: at(10), durationMs: 10000 }));

    // The room's result branch and its export.
    cpSync(REFERENCE, join(room.project, 'src'), { recursive: true });
    await git(room.project, ['checkout', '-q', '-b', 'converoom/abcd-discounts']);
    await git(room.project, ['-c', 'user.name=Converoom', '-c', 'user.email=converoom@localhost', 'commit', '-qam', 'Add discounts']);
    await git(room.project, ['checkout', '-q', 'main']);
    const created = Date.now() + 1000, roomExport = (candidate: string, result: boolean) => writeFileSync(join(room.dir, 'room.json'), JSON.stringify({
      schemaVersion: 3, digest: 'x', records: [
        { kind: 'room', id: 'r1', value: { id: 'r1', createdAt: created, discussionRounds: 1 } },
        { kind: 'seat', id: 's1', value: { id: 's1', roomId: 'r1', product: 'claude' } },
        { kind: 'seat', id: 's2', value: { id: 's2', roomId: 'r1', product: 'antigravity' } },
        { kind: 'turn', id: 't1', value: { id: 't1', roomId: 'r1', seatId: 's1', usage: { input: 10, output: 20, cacheRead: 300, cacheWrite: 40 } } },
        { kind: 'turn', id: 't2', value: { id: 't2', roomId: 'r1', seatId: 's2', usage: { input: 100, output: 10, cacheRead: 50, thought: 5, total: 160 } } },
        { kind: 'turn', id: 't3', value: { id: 't3', roomId: 'r1', seatId: 's2' } },
        { kind: 'candidate', id: 'c1', value: { id: 'c1', status: candidate } },
      ],
      events: [
        { seq: 1, type: 'room.created', actorId: 'owner', at: created },
        { seq: 2, type: 'permission.granted', actorId: 'runtime', at: created + 1000 },
        { seq: 3, type: 'directive.issued', actorId: 'owner', at: created + 2000 },
        { seq: 4, type: 'room.lifecycle', actorId: 'owner', at: created + 3000 },
        { seq: 5, type: 'room.lifecycle', actorId: 'runtime', at: created + 4000 },
        { seq: 6, type: 'plan.proposed', actorId: 's1', at: created + 30000 },
        { seq: 7, type: 'plan.approved', actorId: 'owner', at: created + 60000 },
        // As `converoom export` writes a result: no result record, only this event with the result's kind and branch.
        result ? { seq: 8, type: 'result.ready', actorId: 'runtime', at: created + 9 * 60000, data: { kind: 'build', branch: 'converoom/abcd-discounts', unresolved: [] } }
          : { seq: 8, type: 'conductor.blocked', actorId: 'runtime', at: created + 5 * 60000, data: { reason: 'The parts passed their checks alone but not together' } },
      ],
    }));

    const collect = async (r: { id: string; dir: string }, args: string[]) => {
      await node('collect.mjs', ['--root', root, '--run', r.id, ...args], env);
      return JSON.parse(readFileSync(join(r.dir, 'collected.json'), 'utf8'));
    };
    await expect(collect(solo, ['--owner-minutes', '2', '--interventions', '0'])).rejects.toThrow(/has a stopwatch record/);
    const soloOut = await collect(solo, ['--interventions', '0']);
    expect(soloOut).toMatchObject({ source: 'working tree', turns: 1, elapsedMinutes: 1.1, waitingMinutes: 0, waits: [], ownerMinutes: 0.58, interventions: 0, warnings: [],
      ownerTime: { by: 'stopwatch', seconds: 35, stretches: 1 },
      tokens: { claude: { input: 15, output: 120, cacheRead: 3000, cacheWrite: 50, total: 3185 } },
      claude: { prompts: 1, messages: 3, models: ['claude-opus-5-5'], efforts: ['high'], permissionModes: ['acceptEdits'] } });
    expect(soloOut.leaks).toEqual(['Claude Code log session.jsonl: money.hidden.test.js']);
    const reviewOut = await collect(review, ['--owner-minutes', '3', '--interventions', '1', '--note', 'one permission prompt']);
    expect(reviewOut).toMatchObject({ turns: 3, leaks: [], waitingMinutes: 0.2, waits: [
      { what: 'Before you started the review', from: at(7), to: at(10), seconds: 3 },
      { what: 'Before your prompt to Claude Code', to: at(30), seconds: 10 }], tokens: { claude: { total: 3185 }, antigravity: { input: 1200, output: 80, cacheRead: 300 } } });

    roomExport('failed', false);
    expect(await collect(room, [])).toMatchObject({ source: 'none', elapsedMinutes: 5, room: { combinedFailed: true, result: null } });
    roomExport('verified', true);
    // A recorded click while the stopwatch was paused is named, and a stopwatch still running gives no minutes.
    clock(room.dir, [{ start: created - 20000, end: created + 10000 }, { start: created + 120000, end: created + 130000 }]);
    const paused = await collect(room, ['--interventions', '2']);
    expect(paused).toMatchObject({ ownerMinutes: 0.67, ownerTime: { by: 'stopwatch', seconds: 40, stretches: 2 } });
    expect(paused.warnings).toEqual([expect.stringMatching(/^Approving the plan at \d\d:\d\d:\d\d fell while the stopwatch was paused/)]);
    clock(room.dir, [{ start: created - 20000, end: null }]);
    const open = await collect(room, ['--interventions', '2']);
    expect(open.ownerMinutes).toBeNull();
    expect(open.warnings).toContain('The stopwatch is still running: pause it (Space, or Q to close it), then collect again');
    rmSync(join(room.dir, 'clock.json'));
    expect(await collect(room, ['--owner-minutes', '4', '--interventions', '2'])).toMatchObject({
      source: 'converoom/abcd-discounts', elapsedMinutes: 9, turns: 3, warnings: [], leaks: [], waitingMinutes: 0.5,
      waits: [{ what: 'The plan waiting for your approval', seconds: 30 }],
      tokens: { claude: { turns: 1, reported: 1, total: 370 }, antigravity: { turns: 2, reported: 1, thought: 5, total: 160 } },
      room: { depth: 1, combinedFailed: false, ownerActions: [{ type: 'directive.issued' }, { type: 'room.lifecycle' }] },
    });

    // Blind copies name no run and hold no Git metadata or agent settings; the key stays apart.
    const named = (text: string) => [solo.id, review.id, room.id, 'converoom/abcd'].filter((name) => text.includes(name));
    const blinded = await node('blind.mjs', ['--root', root, '--task', 'invoice-discounts']);
    expect(named(blinded.stdout)).toEqual([]);
    const dir = join(root, 'blind', 'invoice-discounts'), codes = readFileSync(join(dir, 'codes.txt'), 'utf8').trim().split('\n');
    expect(codes).toHaveLength(3);
    for (const code of codes) expect(readdirSync(join(dir, code)).filter((n) => n.startsWith('.git') || n === '.claude')).toEqual([]);
    expect((await node('blind.mjs', ['--root', root, '--task', 'invoice-discounts'])).stdout).toContain('Added    0, 3 in all');

    // Frozen hidden tests are scored; a hash that no longer matches stops scoring.
    await node('freeze.mjs', ['--task', 'invoice-discounts'], env);
    const good = readFileSync(frozen, 'utf8');
    writeFileSync(frozen, good.replace(/"money\.hidden\.test\.js": "[0-9a-f]+"/, '"money.hidden.test.js": "0"'));
    await expect(node('score.mjs', ['--root', root, '--blind', 'all', '--task', 'invoice-discounts'], env)).rejects.toThrow(/changed after they were frozen/);
    await expect(node('freeze.mjs', ['--task', 'invoice-discounts'], env)).rejects.toThrow(/Give --reason/);
    await node('freeze.mjs', ['--task', 'invoice-discounts', '--reason', 'kit test'], env);
    expect(JSON.parse(readFileSync(frozen, 'utf8')).tasks['invoice-discounts'].history).toMatchObject([{ replacedBecause: 'kit test' }]);
    const scored = await node('score.mjs', ['--root', root, '--blind', 'all', '--task', 'invoice-discounts'], env);
    expect(named(scored.stdout)).toEqual([]);
    expect(results(join(dir, 'scores.jsonl')).map((s) => s.frozen)).toEqual([true, true, true]);

    const preview = await node('table.mjs', ['--root', root, '--task', 'invoice-discounts']);
    expect(preview.stdout).toContain('by code (the arms stay hidden)');
    expect(preview.stdout).not.toMatch(/Claude Code alone|Antigravity review|\| Room \|/);
    expect(named(preview.stdout)).toEqual([]);
    await expect(node('table.mjs', ['--root', root, '--task', 'invoice-discounts', '--unblind'])).rejects.toThrow(/Write your notes/);
    writeFileSync(join(dir, 'notes.md'), 'No notes\n');
    const published = join(root, 'published.jsonl');
    const table = await node('table.mjs', ['--root', root, '--task', 'invoice-discounts', '--unblind', '--publish', published]);
    expect(table.stdout).toContain('| invoice-discounts | Claude Code alone | - | 11 of 12 | - | - | 1.1 | 0 | 0.58 | 0 | 1 | 3,185 | - | hidden tests named in a log |');
    expect(table.stdout).toContain('| invoice-discounts | Claude Code + Antigravity review | - | 0 of 12 | - | - | 1.1 | 0.2 | 3 (typed in) | 1 | 3 | 3,185 | 1,580 | one permission prompt |');
    expect(table.stdout).toContain('| invoice-discounts | Room | One round | 0 of 12 | - | passed | 9 | 0.5 | 4 (typed in) | 2 | 3 | 370 | 160 |');
    const rows = results(join(root, 'results-0.7.0.jsonl'));
    expect(rows.map((r) => [r.arm, r.defects, r.code !== null])).toEqual([['solo', 11, true], ['review', 0, true], ['room', 0, true]]);
    expect(JSON.parse(readFileSync(join(dir, 'opened.json'), 'utf8')).openings).toHaveLength(1);
    expect(readFileSync(published, 'utf8')).not.toContain(JSON.stringify(homedir()).slice(1, -1));
  } finally {
    remove(root);
  }
});
it('keeps the owner\'s stopwatch in the run folder, each press saved, and carries on from it when opened again', async () => {
  const root = temp();
  try {
    const { id, dir } = await prepare(root, ['--arm', 'solo']);
    const first = await stopwatch(root, id, [' ', 1100, ' ']);
    expect(first).toMatch(/Space starts and pauses it/);
    expect(first).toMatch(/Paused at 0:01 over 1 stretch, saved in/);
    const saved = JSON.parse(readFileSync(join(dir, 'clock.json'), 'utf8'));
    expect(saved.runId).toBe(id);
    expect(saved.intervals).toHaveLength(1);
    expect(Date.parse(saved.intervals[0].end) - Date.parse(saved.intervals[0].start)).toBeGreaterThanOrEqual(1000);
    // Left running when its window closed, it is still running when opened again, and closing it pauses it.
    saved.intervals.push({ start: new Date().toISOString(), end: null });
    writeFileSync(join(dir, 'clock.json'), JSON.stringify(saved));
    const again = await stopwatch(root, id, [200]);
    expect(again).toMatch(/Carrying on from/);
    expect(again).toMatch(/^Running/m);
    const after = JSON.parse(readFileSync(join(dir, 'clock.json'), 'utf8'));
    expect(after.intervals).toHaveLength(2);
    expect(after.intervals.every((i: { end: string | null }) => i.end !== null)).toBe(true);
  } finally {
    remove(root);
  }
});
it('applies the rules fixed before the runs: repeats, the default discussion depth and the integration repair bar', async () => {
  const root = temp();
  let at = 0;
  const row = (task: string, arm: string, depth: number | null, defects: number | null, extra: object = {}) =>
    ({ task, arm, depth, defects, void: null, elapsedMinutes: 20, waitingMinutes: 0, combinedFailed: arm === 'room' ? false : null, source: arm === 'room' ? 'converoom/x' : 'working tree',
      preparedAt: new Date(Date.UTC(2026, 11, 13) + at++ * 60000).toISOString(), ...extra });
  const task = (name: string, solo: number, review: number, rooms: number[], extra: object[] = []) =>
    [row(name, 'solo', null, solo), row(name, 'review', null, review), ...rooms.map((d, depth) => row(name, 'room', depth, d, extra[depth] ?? {}))];
  const decide = async (lines: object[]) => {
    const file = join(root, 'results.jsonl');
    writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    return { json: JSON.parse((await node('decide.mjs', ['--results', file, '--json'])).stdout), text: (await node('decide.mjs', ['--results', file])).stdout };
  };
  const stop = { combinedFailed: true, source: 'none' };
  try {
    const first = [...task('wordtools', 4, 2, [2, 0, 2]), row('wordtools', 'room', 1, null, { void: 'usage limit' }),
      ...task('parcel-rates', 5, 1, [1, 1, 2]), ...task('ledger-currency', 3, 3, [6, 3, 3], [stop])];
    const one = await decide(first);
    // parcel-rates' review and rooms are 1 apart; wordtools and ledger-currency have no pair 1 apart, and the void run is left out.
    expect(one.json.repeats).toEqual(['review', 'room, None', 'room, One round', 'room, Two rounds'].map((cell) => ({ task: 'parcel-rates', cell, done: false })));
    expect(one.json.depths.map((d: { defects: number }) => d.defects)).toEqual([9, 4, 7]);
    expect(one.json.depth).toMatchObject({ decided: true, default: 1, selectGoes: false, byTime: false });
    expect(one.json.repair).toMatchObject({ rooms: 9, stopped: 1, tasksWith: 1, met: false, readingsAgree: true });
    expect(one.text).toContain('One round has the fewest defects, 4.');
    expect(one.text).toContain('The bar is not met, so P7 is recorded as not needed by the data');

    // A repeated cell counts as the mean of its runs.
    const repeated = await decide([...first, row('parcel-rates', 'room', 2, 1)]);
    expect(repeated.json.depths[2].defects).toBe(6.5);
    expect(repeated.json.repeats.find((r: { cell: string }) => r.cell === 'room, Two rounds').done).toBe(true);

    // Equal defects at every depth: the select goes and the shortest total time wins. The bar is met as a third of all room runs
    // in two tasks, but parcel-rates alone is under a third, so the other reading differs and is shown.
    const slow = { elapsedMinutes: 40 };
    const tie = await decide([...task('wordtools', 3, 3, [1, 1, 1], [{ ...stop, ...slow }, stop, { ...stop, ...slow }]),
      ...task('parcel-rates', 3, 3, [1, 1, 1], [slow, {}, slow]), row('parcel-rates', 'room', 1, 1, stop),
      ...task('ledger-currency', 3, 3, [1, 1, 1], [slow, {}, slow])]);
    expect(tie.json.repeats).toEqual([]);
    expect(tie.json.depth).toMatchObject({ decided: true, default: 1, selectGoes: true, byTime: true });
    expect(tie.json.repair).toMatchObject({ rooms: 10, stopped: 4, tasksWith: 2, met: true, otherReading: false, readingsAgree: false });
    expect(tie.text).toContain('Every depth has 3 defects, so the select goes and code change rooms use One round, where the agents took the least time in total.');
    expect(tie.text).toContain('The two readings differ, so this one is yours to settle.');

    // A tie is broken on the agents' time: None took longest, but most of it waited for the owner.
    const waited = { elapsedMinutes: 40, waitingMinutes: 30 };
    const byAgents = await decide([...task('wordtools', 3, 3, [1, 1, 2], [waited]), ...task('parcel-rates', 3, 3, [1, 1, 2], [waited]),
      ...task('ledger-currency', 3, 3, [1, 1, 2], [waited])]);
    expect(byAgents.json.depths.map((x: { elapsed: number; waiting: number; agents: number }) => [x.elapsed, x.waiting, x.agents]))
      .toEqual([[120, 90, 30], [60, 0, 60], [60, 0, 60]]);
    expect(byAgents.json.depth).toMatchObject({ decided: true, default: 0, byTime: true, selectGoes: false });
    expect(byAgents.text).toContain('None and One round tie at 3 defects; at None the agents took less time in total.');
    // A room run collected before the waiting measure leaves the depth undecided rather than counting its waits as agent time.
    const unmeasured = await decide([...task('wordtools', 3, 3, [1, 1, 2], [{ waitingMinutes: undefined }]), ...task('parcel-rates', 3, 3, [1, 1, 2]),
      ...task('ledger-currency', 3, 3, [1, 1, 2])]);
    expect(unmeasured.json.depth).toMatchObject({ decided: false });
    expect(unmeasured.text).toContain('A room run has no elapsed or waiting time; collect it again with this kit');

    const early = await decide([row('wordtools', 'solo', null, 2)]);
    expect(early.json.depth.decided).toBe(false);
    expect(early.json.missing).toHaveLength(14);
    expect(early.text).toContain('Some room cells have no run yet, so this is not final.');
  } finally { remove(root); }
});
