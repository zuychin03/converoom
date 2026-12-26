import { test, expect, type APIRequestContext, type BrowserContext, type Locator, type Page, type Route, type TestInfo } from '@playwright/test';
import { AxeBuilder } from '@axe-core/playwright';
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { restore } from '../apps/cli/src/restore.js';
import { PANEL_HTML } from '../packages/mcp/src/panel.js';

// V2: the new interface, each flow at 1280 px and 360 px with the accessibility checks. The fixture server has no scheduler,
// so a room's stage is seeded through its control port and the page's own commands are real.
const CONTROL = 'http://127.0.0.1:43318';
const axe = async (page: Page) => {
  expect((await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze()).violations).toEqual([]);
  // Only the parts of the app scroll. Hidden text that is placed outside them lets the window scroll past the end of the page.
  expect(await page.evaluate(() => (document.querySelector('.page-scroll') ? document.documentElement.scrollHeight - document.documentElement.clientHeight : 0))).toBe(0);
};
const watch = (page: Page) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error' && m.text().includes('Content Security Policy')) errors.push(m.text()); });
  return errors;
};
// The server takes ten pairings a minute, so these flows pair per worker, not per test. It also allows one browser session 240
// requests of a path a minute, and a worker's flows through one session reach that for /api/state on a fast CI runner (measured:
// 138 in the busiest minute of a 9 minute run, so about 260 in a 4 minute one). Each worker pairs three sessions and the flows take turns.
const SESSIONS = 3;
let turn = 0;
const flow = test.extend<object, { pairedStates: Array<Awaited<ReturnType<BrowserContext['storageState']>>> }>({
  pairedStates: [async ({ browser }, use) => {
    const states: Array<Awaited<ReturnType<BrowserContext['storageState']>>> = [];
    for (let i = 0; i < SESSIONS; i++) {
      const context = await browser.newContext({ baseURL: 'http://127.0.0.1:43317' });
      const page = await context.newPage();
      const code = ((await (await fetch(CONTROL + '/pair', { method: 'POST' })).json()) as { code: string }).code;
      await page.goto('/');
      await page.getByLabel('Pairing code').fill(code);
      await page.getByRole('button', { name: 'Connect to Converoom' }).click();
      await page.getByRole('complementary', { name: 'Rooms' }).waitFor({ state: 'attached' });
      states.push(await context.storageState());
      await context.close();
    }
    await use(states);
  }, { scope: 'worker' }],
  storageState: async ({ pairedStates }, use) => { await use(pairedStates[turn++ % SESSIONS]); },
});
flow.beforeEach(async ({ request }) => {
  expect((await request.post(CONTROL + '/fresh')).ok()).toBe(true);
});
type Seed = { stage: 'discuss' | 'plan' | 'build' | 'held' | 'result' | 'answer' | 'debate' | 'debate-done'; goal?: string; timerMs?: number; waiting?: boolean; blocked?: string; ask?: boolean; later?: number;
  written?: boolean; people?: boolean; chat?: boolean; wake?: boolean; paused?: boolean; context?: boolean; tool?: boolean; woken?: boolean;
  stuck?: 'stopping' | 'unconfirmed' | 'stopped'; guest?: boolean; lost?: boolean; newChecks?: boolean; reviewing?: boolean; checking?: boolean; says?: string };
const seed = async (request: APIRequestContext, data: Seed) => {
  // It makes a Git project, which takes seconds on a busy computer.
  const answer = await request.post(CONTROL + '/conducted', { data, timeout: 30000 });
  // A seed the fixture could not make says why (R42).
  if (!answer.ok()) throw new Error(`The fixture could not seed the room (${answer.status()}): ${await answer.text()}`);
  return await answer.json() as { roomId: string; folder?: string; planId?: string; turnId?: string; attemptId?: string };
};
const narrow = (info: TestInfo) => info.project.name === 'mobile';
const shot = (page: Page, info: TestInfo, name: string) => page.screenshot({ path: `.artifacts/screenshots/new-${info.project.name}-${name}.png`, fullPage: true });
const records = (page: Page, roomId = '') => page.evaluate(async (id) => (await fetch('/api/state' + (id ? '?room=' + id : ''))).json(), roomId) as
  Promise<Record<string, Array<Record<string, unknown>>> & { about: Record<string, string> }>;
const openRoom = async (page: Page, roomId: string, title: string) => {
  await page.goto('/?room=' + roomId);
  await expect(page.getByRole('heading', { level: 1, name: title })).toBeVisible();
};
const openRoomFromList = async (page: Page, info: TestInfo, title: string) => {
  if (narrow(info)) await page.getByRole('button', { name: 'All rooms' }).click();
  await page.getByRole('complementary', { name: 'Rooms' }).getByRole('button', { name: new RegExp(title) }).click();
  await expect(page.getByRole('heading', { level: 1, name: title })).toBeVisible();
};
const openSettings = async (page: Page, info: TestInfo) => {
  if (narrow(info)) await page.getByRole('button', { name: 'All rooms' }).click();
  await page.getByRole('complementary', { name: 'Rooms' }).getByRole('button', { name: /^Settings/ }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toBeVisible();
};
const openNewRoom = async (page: Page, info: TestInfo) => {
  if (narrow(info)) await page.getByRole('button', { name: 'All rooms' }).click();
  await page.getByRole('complementary', { name: 'Rooms' }).getByRole('button', { name: 'New room', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'New room' })).toBeVisible();
};
const chips = (page: Page) => page.locator('.rp-actions .status');
const openTips = (page: Page) => page.locator('.tip-box:not([hidden])');
// A tip's arrow-key hint is in the page but hidden until Tab enters its group, so a tip is read as it is seen.
const seen = { useInnerText: true };
// The document itself clips what is too wide, and a page scrolls inside its column, so each of them is asked.
const fits = (page: Page) => page.evaluate(() => [document.documentElement, ...document.querySelectorAll('.page, .page-scroll, .rail, .rail-list, dialog[open]')]
  .every((el) => el.scrollWidth <= el.clientWidth));
// A control pressed as a person without a mouse presses it, and what the page then says to a screen reader.
const press = async (page: Page, control: Locator, key = 'Enter') => {
  await control.focus();
  await page.keyboard.press(key);
};
const told = (page: Page) => page.locator('.rp-actions > [role=status]');
// One command's answer waits until it is let go, so the page can be seen while the command is under way.
const hold = async (page: Page, command: string) => {
  let release = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/api/commands', async (route) => {
    if (route.request().postDataJSON()?.name === command) await gate;
    await route.fallback();
  });
  return release;
};
// Converoom stops answering for the state, as it can right after a command. What this gives back ends that.
const away = async (page: Page) => {
  await page.route('**/api/state*', (route) => route.abort());
  return () => page.unroute('**/api/state*');
};
const AWAY = 'Converoom does not answer. Check that it is running. This page may be out of date.';
// A context made in a flow would take the paired session with it, so another person's browser starts with none.
const UNPAIRED = { cookies: [], origins: [] };
// What the page sent for one command, without the key each call carries.
const sentOf = (page: Page, command: string) => {
  const sent: unknown[] = [];
  page.on('request', (r) => {
    if (new URL(r.url()).pathname === '/api/commands' && r.postDataJSON()?.name === command) sent.push({ ...r.postDataJSON().args, clientKey: undefined });
  });
  return sent;
};

flow('starts the first room from the form that is the page, at desktop and mobile', async ({ page, request }, info) => {
  const errors = watch(page), goalText = 'Tidy the album routes ' + info.project.name;
  expect((await request.post(CONTROL + '/agents')).ok()).toBe(true);
  const { project } = await (await request.get(CONTROL + '/folders')).json() as { project: string };
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1, name: 'New room' })).toBeVisible();
  await expect(page.getByText('Enter a goal, choose what the room gives you, and start it. For an answer or a code change the team writes a plan for your approval first.')).toBeVisible();
  const rail = page.getByRole('complementary', { name: 'Rooms' });
  if (narrow(info)) await expect(rail).toBeHidden();
  else {
    await expect(rail.getByText('Rooms you start appear here.')).toBeVisible();
    await expect(rail.getByRole('button', { name: 'New room' })).toHaveCount(0);
  }
  await expect(page.getByRole('button', { name: 'Cancel' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^All rooms/ })).toHaveCount(0);
  const goal = page.getByRole('textbox', { name: 'Goal' }), folder = page.getByRole('textbox', { name: /^Project folder/ });
  const outcome = page.locator('#folder-outcome'), start = page.getByRole('button', { name: 'Start room' });

  // Start room waits for a goal, and a code change needs a Git project.
  await expect(start).toBeDisabled();
  await goal.fill(goalText);
  await expect(start).toBeEnabled();
  await expect(outcome).toHaveText('');
  await expect(folder).toHaveAccessibleName('Project folder (optional)');
  await page.getByRole('radio', { name: /^Code change/ }).check();
  await expect(folder).toHaveAccessibleName('Project folder');
  await expect(outcome).toHaveText('Required for a code change');
  await folder.fill('notes');
  await expect(outcome).toHaveText('Choose a Git project folder');
  await start.click();
  await expect(folder).toBeFocused();
  await expect(folder).toHaveAttribute('aria-invalid', 'true');
  await expect(page).toHaveURL(/\/$/);
  await folder.fill('');
  await expect(outcome).toHaveText('Required for a code change');
  // What is typed while the folder chooser is open stays.
  let choose = () => {}, open = true;
  const chosen = new Promise<void>((done) => { choose = done; });
  await page.route('**/api/commands', async (route) => {
    if ((route.request().postDataJSON() as { name: string }).name !== 'folder_pick') return route.fallback();
    if (open) return route.fulfill({ status: 409, json: { error: { code: 'chooser_open', message: 'A folder chooser is already open on this computer. Choose or cancel there first' } } });
    await chosen;
    await route.fallback();
  });
  await page.getByRole('button', { name: 'Choose folder' }).click();
  await expect(page.getByRole('alert')).toHaveText('No folder was chosen. A folder chooser is already open on this computer. Choose or cancel there first.');
  open = false;
  await page.getByRole('button', { name: 'Choose folder' }).click();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await goal.fill(goalText + ' and its tests');
  choose();
  await expect(folder).toHaveValue(project);
  await expect(goal).toHaveValue(goalText + ' and its tests');
  await goal.fill(goalText);
  await expect(outcome).toHaveText('Result: a local branch');
  await expect(folder).not.toHaveAttribute('aria-invalid', 'true');

  // The team comes from discovery: ready agents can be picked, the others say why not.
  const rows = page.locator('.team-row');
  await expect(rows).toHaveCount(4);
  await expect(page.getByText('Suggested team', { exact: true })).toBeVisible();
  await expect(page.getByLabel('Agent 1')).toHaveValue('claude');
  await expect(page.getByLabel('Agent 2').locator('option', { hasText: 'Cursor (sign in needed)' })).toBeDisabled();
  await expect(page.getByLabel('Agent 2').locator('option', { hasText: 'Grok Build (not installed)' })).toBeDisabled();
  // Cursor is not in this team, so its sign-in does not hold it up.
  await expect(page.locator('.team-note')).toHaveCount(0);
  const models = page.getByRole('button', { name: 'Model and effort' });
  await expect(models).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByLabel('Codex model')).toBeHidden();
  await models.click();
  await expect(models).toHaveAttribute('aria-expanded', 'true');
  await page.getByLabel('Codex model').selectOption('gpt-mini');
  await page.getByLabel('Codex effort').selectOption({ label: 'Max' });
  await models.click();
  await expect(page.getByText('Suggested team', { exact: true })).toHaveCount(0);
  await expect(rows.nth(1).locator('.row-sum')).toHaveText('gpt-mini · Max');
  await page.getByRole('radio', { name: 'Codex leads' }).check();
  const add = page.getByRole('button', { name: 'Add agent' });
  // The row that was added takes the focus, so it is read out. Removing one gives it to Add agent, not to the next row's Remove.
  await press(page, add);
  await expect(rows).toHaveCount(5);
  await expect(add).toBeDisabled();
  await expect(page.getByLabel('Agent 5')).toBeFocused();
  await press(page, page.getByRole('button', { name: /^Remove / }).last());
  await expect(add).toBeFocused();
  await press(page, page.getByRole('button', { name: 'Remove Antigravity' }));
  await expect(rows).toHaveCount(3);
  await expect(add).toBeFocused();
  // The team changed, so it can be saved, and the name is asked for in place. Escape and Cancel give the focus back to Save team.
  const saveTeam = page.getByRole('button', { name: 'Save team' });
  await press(page, saveTeam);
  await expect(page.getByRole('textbox', { name: 'Team name' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(saveTeam).toBeFocused();
  await page.keyboard.press('Enter');
  await press(page, page.locator('.save-team').getByRole('button', { name: 'Cancel' }));
  await expect(saveTeam).toBeFocused();
  await page.keyboard.press('Enter');
  await page.getByRole('textbox', { name: 'Team name' }).fill('Fixture three');
  await page.keyboard.press('Enter');
  await expect(saveTeam).toHaveCount(0);
  await expect(models).toBeFocused();
  await expect(page.locator('.form > [role=status]')).toHaveText('Team saved');
  await expect(page.getByRole('combobox', { name: 'Saved teams' }).locator('option:checked')).toHaveText('Fixture three');
  expect((await records(page)).teams).toMatchObject([{ name: 'Fixture three', seats: [{ product: 'claude' }, { product: 'codex', model: 'gpt-mini', effort: 'max', lead: true }, { product: 'opencode' }] }]);
  await page.getByRole('combobox', { name: 'Plan approval' }).selectOption({ label: 'Approve itself after 15 minutes' });
  // 0.7.0: the depth of discussion sits beside Plan approval and starts at two rounds.
  const depth = page.getByRole('combobox', { name: 'Discussion' });
  await expect(depth).toHaveValue('2');
  await expect(depth.locator('option')).toHaveText(['None', 'One round', 'Two rounds']);
  await depth.selectOption({ label: 'None' });

  // Settings and back: the form keeps what was entered. The focus goes to its title, or to the button in the form that opened Settings.
  const settings = page.locator(narrow(info) ? '.page-top' : '.rail-foot').getByRole('button', { name: 'Settings' });
  await settings.click();
  await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toBeFocused();
  await expect(page.getByRole('button', { name: /^All rooms/ })).toHaveCount(0);
  await page.getByRole('button', { name: 'Back to new room' }).click();
  await expect(goal).toHaveValue(goalText);
  await expect(folder).toHaveValue(project);
  await expect(rows).toHaveCount(3);
  await expect(narrow(info) ? settings : page.getByRole('heading', { level: 1, name: 'New room' })).toBeFocused();
  await expect(page.getByRole('combobox', { name: 'Plan approval' })).toHaveValue('900000');
  await expect(depth).toHaveValue('0');
  await page.mouse.click(2, 2);
  expect(await fits(page)).toBe(true);
  await axe(page);
  await shot(page, info, 'first-run');

  // A start that failed says so beside its button, which stays in sight, and what was entered stays.
  await page.route('**/api/commands', (route) => (route.request().postDataJSON()?.name === 'room_open'
    ? route.fulfill({ status: 500, json: { error: { code: 'fixture', message: 'The server failed' } } }) : route.fallback()));
  await press(page, start);
  const refused = page.locator('.form-actions').getByRole('alert');
  await expect(refused).toHaveText('The room was not started. The server failed.');
  await expect(refused).toBeInViewport({ ratio: 1 });
  await expect(start).toBeFocused();
  await expect(goal).toHaveValue(goalText);
  await axe(page);
  await page.unroute('**/api/commands');
  // Without an answer it is not said that no room was started.
  await page.route('**/api/commands', (route) => (route.request().postDataJSON()?.name === 'room_open' ? route.abort() : route.fallback()));
  await press(page, start);
  await expect(refused).toHaveText('The room may not have been started. Converoom does not answer. Check that it is running. Look in the rooms list before you try again.');
  // The fields keep still while a room starts, so a start from the goal takes the focus to the button that works.
  await goal.press('Control+Enter');
  await expect(start).not.toHaveAttribute('aria-busy', 'true');
  await expect(refused).toBeVisible();
  await expect(start).toBeFocused();
  await page.unroute('**/api/commands');
  // The page can hear of the new room before the command answers. The form stays until its room opens.
  let answer = () => {};
  const answered = new Promise<void>((resolve) => { answer = resolve; });
  await page.route('**/api/commands', async (route) => {
    if (route.request().postDataJSON()?.name !== 'room_open') return route.fallback();
    const response = await route.fetch();
    await answered;
    await route.fulfill({ response });
  });
  await start.click();
  await expect(page.locator('.rail-row')).toHaveCount(1);
  await expect(page.getByRole('heading', { level: 1, name: 'New room' })).toBeVisible();
  await expect(start).toHaveAttribute('aria-busy', 'true');
  answer();
  const title = page.getByRole('heading', { level: 1, name: goalText });
  await expect(title).toBeFocused();
  await page.unroute('**/api/commands');
  // With no discussion the room goes from its start to the lead's plan, and the strip shows the first stage skipped.
  await expect(chips(page)).toHaveText(['Planning']);
  if (narrow(info)) await expect(page.locator('.step-list summary')).toHaveText('PlanStage 2 of 6');
  else {
    const strip = page.getByRole('group', { name: 'Stage 2 of 6: Plan' }).locator('.step');
    await expect(strip.first()).toHaveClass(/\bskip\b/);
    await expect(strip.first().locator('.step-btn')).toHaveText('Discuss, skipped');
    await expect(strip.first().locator('.tip-box')).toContainText('Skipped: this room was started with no discussion.');
  }
  await expect(page.getByRole('region', { name: 'Discussion' }).locator('.fold-meta')).toHaveText('No discussion');
  await shot(page, info, 'no-discussion');
  const roomId = new URL(page.url()).searchParams.get('room')!;
  const state = await records(page, roomId);
  expect(state.rooms.find((r) => r.id === roomId)).toMatchObject({ flow: 2, goal: goalText, resultType: 'build', planTimerMs: 900000, projectDir: project, discussionRounds: 0 });
  // The state also names agents of other rooms that have not confirmed a stop.
  expect(state.seats.filter((s) => s.roomId === roomId).map((s) => [s.product, s.role, s.profile ?? null]).sort()).toEqual(
    [['claude', 'member', null], ['codex', 'host', { model: 'gpt-mini', effort: 'max' }], ['opencode', 'member', null]]);
  await expect(page.locator('.team').getByRole('button')).toHaveCount(3);
  if (!narrow(info)) await expect(rail.getByRole('button', { name: new RegExp(goalText) })).toHaveAttribute('aria-current', 'page');
  // The next room starts from the last used team, and its own saved teams are offered.
  if (narrow(info)) await page.getByRole('button', { name: 'All rooms' }).click();
  await page.getByRole('button', { name: 'New room' }).click();
  await expect(page.getByRole('combobox', { name: 'Saved teams' })).toHaveValue('last');
  await expect(rows).toHaveCount(3);
  await expect(page.getByRole('radio', { name: 'Codex leads' })).toBeChecked();
  await expect(page.getByRole('combobox', { name: 'Saved teams' }).locator('option')).toHaveText(['Last used team', 'Fixture three']);
  await expect(goal).toHaveValue('');
  // The depth is not remembered: each new room starts at two rounds.
  await expect(depth).toHaveValue('2');
  await shot(page, info, 'new-room');
  await models.click();
  await expect(page.getByLabel('Codex model')).toHaveValue('gpt-mini');
  expect(await fits(page)).toBe(true);
  await axe(page);
  await shot(page, info, 'new-room-models');
  // A saved team that is picked can be deleted, once asked. The last used team is not a saved one, so it has no such control.
  const saved = page.getByRole('combobox', { name: 'Saved teams' }), drop = page.getByRole('button', { name: 'Delete team' }), asked = page.getByRole('alertdialog');
  await expect(drop).toHaveCount(0);
  // A team that is changed is no longer the one that was picked, so that one can be picked again.
  await page.getByLabel('Codex model').selectOption({ index: 0 });
  await expect(saved.locator('option:checked')).toHaveText('Saved teams');
  await saved.selectOption({ label: 'Last used team' });
  await expect(page.getByLabel('Codex model')).toHaveValue('gpt-mini');
  await saved.selectOption({ label: 'Fixture three' });
  await expect(page.getByRole('button', { name: 'Save team' })).toHaveCount(0);
  await expect(drop).toHaveClass('text-button');
  await drop.click();
  await expect(asked).toHaveText(/^Delete the saved team Fixture three\?\s*Rooms started with it keep their team\./);
  expect(await asked.evaluate((d) => d.matches(':modal'))).toBe(true);
  await expect(asked.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await axe(page);
  await asked.getByRole('button', { name: 'Cancel' }).click();
  await expect(drop).toBeFocused();
  expect((await records(page)).teams).toHaveLength(1);
  expect(await fits(page)).toBe(true);
  await shot(page, info, 'delete-team');
  const deleted = sentOf(page, 'team_delete'), teamId = String((await records(page)).teams[0]!.id), deleting = await hold(page, 'team_delete');
  await drop.click();
  await asked.getByRole('button', { name: 'Delete team' }).click();
  await expect(drop).toHaveAttribute('aria-busy', 'true');
  deleting();
  await expect(drop).toHaveCount(0);
  await expect(saved).toBeFocused();
  expect(deleted).toEqual([{ teamId }]);
  expect((await records(page)).teams).toEqual([]);
  // The team in the form stays as it was and can be saved again. The room that was started with it keeps its own.
  await expect(saved.locator('option')).toHaveText(['Saved teams', 'Last used team']);
  await expect(rows).toHaveCount(3);
  await expect(page.getByRole('button', { name: 'Save team' })).toBeVisible();
  expect((await records(page, roomId)).seats.filter((seat) => seat.roomId === roomId)).toHaveLength(3);
  await axe(page);
  // Someone who goes on to another field while the team is saved stays there.
  const saving = await hold(page, 'team_save');
  await press(page, page.getByRole('button', { name: 'Save team' }));
  await expect(page.locator('.save-team').getByRole('button', { name: 'Save' })).toBeDisabled();
  const team = page.getByRole('textbox', { name: 'Team name' });
  // Picking a team drops the name that was asked for, because there is nothing left to save.
  await team.fill('Dropped');
  await saved.selectOption({ label: 'Last used team' });
  await expect(team).toHaveCount(0);
  await page.getByLabel('Codex model').selectOption({ index: 0 });
  await press(page, page.getByRole('button', { name: 'Save team' }));
  await expect(team).toHaveValue('');
  await team.fill('Fixture again');
  // The name stays while another page is open, and does not take the focus when this one is opened again.
  await openSettings(page, info);
  await openNewRoom(page, info);
  await expect(team).toHaveValue('Fixture again');
  await expect(team).not.toBeFocused();
  await team.focus();
  // A second Enter does not save it twice.
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  // Another team that is picked meanwhile leaves the name alone, since it is being saved.
  await saved.selectOption({ label: 'Last used team' });
  await expect(team).toHaveValue('Fixture again');
  // Nothing starts or drops the form while its team is saved.
  await goal.fill('Not started');
  await expect(page.getByRole('button', { name: 'Start room' })).toBeDisabled();
  await expect(page.locator('.form-actions').getByRole('button', { name: 'Cancel' })).toBeDisabled();
  await goal.press('Control+Enter');
  await expect(page.getByRole('button', { name: 'Start room' })).not.toHaveAttribute('aria-busy', 'true');
  saving();
  await expect(page.locator('.form > [role=status]')).toHaveText('Team saved');
  expect((await records(page)).teams).toMatchObject([{ name: 'Fixture again' }]);
  await expect(goal).toBeFocused();
  // Cancel returns to where the form was opened from: the room, or the rooms list of a narrow window.
  await page.getByRole('button', { name: 'Cancel' }).click();
  if (narrow(info)) await expect(rail.locator('.rail-row')).toHaveCount(1);
  else await expect(title).toBeVisible();
  await axe(page);
  expect(errors).toEqual([]);
});

flow('approves a plan and sees its parts start, at desktop and mobile', async ({ page, request }, info) => {
  const errors = watch(page), goal = 'Approve plan ' + info.project.name;
  const { roomId } = await seed(request, { stage: 'plan', goal });
  await openRoom(page, roomId, goal);
  await expect(chips(page)).toHaveText(['Needs you']);
  const card = page.getByRole('region', { name: 'Plan waiting for you' });
  await expect(card.getByRole('heading', { name: 'Plan from Claude Code' })).toBeVisible();
  await expect(card).toContainText('A theme setting with System, Light and Dark, saved per browser.');
  const parts = card.locator('.rows > li');
  await expect(parts).toHaveCount(2);
  await expect(parts.first()).toContainText('Theme store and early script');
  await expect(parts.first().locator('.row-cell').first()).toContainText('Codex');
  await expect(parts.first().locator('.row-cell').nth(1)).toContainText('Claude Code');
  await parts.nth(1).locator('summary').click();
  await expect(parts.nth(1)).toContainText('A three-way control wired to the store.');
  await expect(parts.nth(1).locator('.paths')).toHaveText('notes.txtAfter part 1');
  await expect(card.locator('.checks code')).toHaveText(['npm ci', 'npm test']);
  await expect(card.locator('.grants')).toHaveText('Approving starts the builders. Each works in its own copy of the project, where any command it starts runs ' +
    'without asking you; anything outside its copy still asks. The checks run on this computer. Your folder stays as it is, and the result is a new branch.');
  await expect(card.locator('.timer-off')).toHaveCount(0);
  // Nothing on the card counts down: this room waits for its owner.
  await expect(card.getByRole('button', { name: 'Wait for me' })).toHaveCount(0);
  await expect(page.locator('.say')).toHaveCount(0);
  await expect(page.locator('.fold')).toHaveCount(1);
  await page.locator('.fold summary').click();
  await expect(page.locator('.fold .entry')).toHaveCount(4);
  await expect(page.locator('.fold-meta').last()).toHaveText('4 messages · 2 rounds');
  if (!narrow(info)) await expect(page.getByRole('complementary', { name: 'Rooms' }).locator('.rail-row')).toContainText(['Needs you']);
  expect(await fits(page)).toBe(true);
  await axe(page);
  await shot(page, info, 'plan');
  // A second press while the first is under way sends nothing, so it cannot end in an error.
  const approving = await hold(page, 'plan_approve'), approved = sentOf(page, 'plan_approve');
  await press(page, card.getByRole('button', { name: 'Approve plan' }));
  await page.keyboard.press('Enter');
  approving();
  await expect(card).toBeHidden();
  expect(approved).toHaveLength(1);
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(chips(page)).toHaveText(['Building']);
  const block = page.getByRole('region', { name: 'Parts' });
  await expect(block.locator('.fold-meta')).toHaveText('0 of 2 accepted');
  await expect(block.getByText('Waiting its turn')).toHaveCount(2);
  await expect(page.locator('.fold .section-label')).toHaveText(['Plan', 'Discussion']);
  await expect(page.getByRole('textbox', { name: 'Message the team' })).toBeVisible();
  expect((await records(page, roomId)).plans[0]).toMatchObject({ status: 'approved' });
  await axe(page);
  expect(errors).toEqual([]);
});

flow('sends a plan back with a comment and holds its timer meanwhile, at desktop and mobile', async ({ page, request }, info) => {
  const errors = watch(page), goal = 'Return plan ' + info.project.name;
  const { roomId } = await seed(request, { stage: 'plan', goal, timerMs: 900000 });
  await openRoom(page, roomId, goal);
  const card = page.getByRole('region', { name: 'Plan waiting for you' }), sendBack = card.locator('.card-actions.first').getByRole('button', { name: 'Send back' });
  await expect(card.getByRole('button', { name: /^Approves itself in 1[34]:\d\d$/ })).toBeVisible();
  // While the timer is not held it is said to run, and the reason stays in sight on a page that is scrolled down.
  const size = page.viewportSize()!, scroller = page.locator('.page-scroll'), notice = page.getByRole('alert');
  await page.setViewportSize({ width: size.width, height: 420 });
  await page.route('**/api/commands', (route) => (['plan_hold', 'plan_return'].includes(route.request().postDataJSON()?.name)
    ? route.fulfill({ status: 500, json: { error: { code: 'fixture', message: 'The server failed' } } }) : route.fallback()));
  await sendBack.scrollIntoViewIfNeeded();
  expect(await scroller.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  await sendBack.click();
  await expect(notice).toHaveText('The timer still runs, so the plan can approve itself. The server failed.');
  await expect(notice).toBeInViewport({ ratio: 1 });
  await expect(card.getByRole('textbox', { name: 'What should change' })).toBeInViewport();
  await expect(card.getByRole('button', { name: /^Approves itself in/ })).toHaveCount(1);
  await expect(card.getByText(/^Timer held/)).toHaveCount(0);
  await shot(page, info, 'plan-hold-failed');
  // A comment that is refused as well does not hide that the timer runs.
  await card.getByRole('textbox', { name: 'What should change' }).fill('Measure memory');
  await card.getByRole('button', { name: 'Send back' }).click();
  await expect(notice).toHaveText('The plan was not sent back. The server failed. The timer still runs, so the plan can approve itself.');
  await expect(card.getByRole('textbox', { name: 'What should change' })).toHaveValue('Measure memory');
  // It is said again after another page, because the timer still runs.
  await openSettings(page, info);
  await openRoomFromList(page, info, goal);
  await expect(notice).toHaveCount(0);
  await card.getByRole('button', { name: 'Send back' }).click();
  await expect(notice).toHaveText('The plan was not sent back. The server failed. The timer still runs, so the plan can approve itself.');
  // Converoom goes away as well. The bar says both, and Cancel has no hold to let go of.
  const back = await away(page), asked = sentOf(page, 'plan_hold');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(notice).toHaveText('The plan was not sent back. The server failed. The timer still runs, so the plan can approve itself. ' + AWAY);
  await card.getByRole('button', { name: 'Cancel' }).click();
  await expect(notice).toHaveText(AWAY);
  await expect(sendBack).toBeFocused();
  expect(asked).toEqual([]);
  await back();
  await page.unroute('**/api/commands');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(notice).toHaveCount(0);
  await page.setViewportSize(size);
  await sendBack.click();
  const comment = card.getByRole('textbox', { name: 'What should change' });
  await expect(comment).toBeFocused();
  await expect(card.getByText('Timer held while you write')).toBeVisible();
  await expect(card.getByRole('button', { name: 'Approve plan' })).toBeHidden();
  await expect.poll(async () => typeof (await records(page, roomId)).plans[0]!.heldAt).toBe('number');
  await axe(page);
  await shot(page, info, 'plan-send-back');
  await card.getByRole('button', { name: 'Cancel' }).click();
  await expect(sendBack).toBeFocused();
  await expect(card.getByRole('button', { name: /^Approves itself in/ })).toBeVisible();
  await expect.poll(async () => (await records(page, roomId)).plans[0]!.heldAt).toBeUndefined();
  await sendBack.click();
  await expect(comment).toBeFocused();
  await expect(card.getByRole('button', { name: 'Send back' })).toBeDisabled();
  await comment.fill('Measure memory too');
  await card.getByRole('button', { name: 'Send back' }).click();
  await expect(card).toBeHidden();
  await expect(chips(page)).toHaveText(['Planning']);
  await expect(page.getByRole('region', { name: 'Discussion' }).locator('.entry')).toHaveCount(4);
  expect((await records(page, roomId)).plans[0]).toMatchObject({ status: 'returned', returnComment: 'Measure memory too' });
  await axe(page);
  // What the bar says of a timer leaves with its plan, as when the plan is approved in another window.
  const twin = await seed(request, { stage: 'plan', goal: goal + ' twice', timerMs: 900000 });
  await openRoom(page, twin.roomId, goal + ' twice');
  await page.route('**/api/commands', (route) => (route.request().postDataJSON()?.name === 'plan_hold'
    ? route.fulfill({ status: 500, json: { error: { code: 'fixture', message: 'The server failed' } } }) : route.fallback()));
  await sendBack.click();
  await expect(notice).toHaveText('The timer still runs, so the plan can approve itself. The server failed.');
  const other = await page.context().newPage();
  await openRoom(other, twin.roomId, goal + ' twice');
  await other.getByRole('button', { name: 'Approve plan' }).click();
  await expect(chips(other)).toHaveText(['Building']);
  await other.close();
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(card).toHaveCount(0);
  await expect(notice).toHaveCount(0);
  expect(errors).toEqual([]);
});

flow('turns the approval timer off with Wait for me, at desktop and mobile', async ({ page, request }, info) => {
  const errors = watch(page), goal = 'Wait for me ' + info.project.name;
  const { roomId } = await seed(request, { stage: 'plan', goal, timerMs: 300000 });
  await openRoom(page, roomId, goal);
  const card = page.getByRole('region', { name: 'Plan waiting for you' }), line = card.locator('.clock-wait');
  await expect(line).toHaveText('');
  const wait = card.getByRole('button', { name: 'Wait for me' }), turning = await hold(page, 'plan_wait');
  await wait.click();
  // While it works it does not look as if it could be pressed, also under the pointer.
  await expect(wait).toHaveAttribute('aria-busy', 'true');
  await expect.poll(() => wait.evaluate((el) => [getComputedStyle(el).opacity, getComputedStyle(el).cursor])).toEqual(['0.42', 'progress']);
  // With the keyboard on it, it is less faint, because its ring fades with it.
  await page.keyboard.press('Tab');
  await page.keyboard.press('Shift+Tab');
  await expect(wait).toBeFocused();
  await expect(wait).toHaveCSS('opacity', '0.65');
  turning();
  await expect(line).toHaveText('Auto-approval is off. Waits for you');
  await expect(card.getByRole('heading', { name: 'Plan from Claude Code' })).toBeFocused();
  await expect(card.getByRole('button', { name: 'Wait for me' })).toHaveCount(0);
  await expect(card.getByRole('button', { name: /^Approves itself in/ })).toHaveCount(0);
  expect((await records(page, roomId)).plans[0]!.autoApproveAt).toBeUndefined();
  // The choice survives Send back and Cancel, and a reload.
  await card.locator('.card-actions.first').getByRole('button', { name: 'Send back' }).click();
  await card.getByRole('button', { name: 'Cancel' }).click();
  await expect(line).toContainText('Waits for you');
  await axe(page);
  await shot(page, info, 'plan-wait');
  await page.reload();
  await expect(line).toContainText('Waits for you');
  await expect(card.getByRole('button', { name: 'Approve plan' })).toBeVisible();
  expect(errors).toEqual([]);
});

flow('keeps a plan with check commands never approved for this folder waiting, and says why, at desktop and mobile', async ({ page, request }, info) => {
  const errors = watch(page), goal = 'New checks ' + info.project.name;
  const { roomId } = await seed(request, { stage: 'plan', goal, timerMs: 300000, newChecks: true });
  await openRoom(page, roomId, goal);
  const card = page.getByRole('region', { name: 'Plan waiting for you' });
  await expect(card.locator('.clock-wait')).toHaveText('Auto-approval is off. Waits for you');
  await expect(card.getByRole('button', { name: /^Approves itself in/ })).toHaveCount(0);
  await expect(card.getByRole('button', { name: 'Wait for me' })).toHaveCount(0);
  await expect(card.locator('.timer-off')).toHaveText('The timer is off for this plan, because you have not approved npm ci and npm test for this folder before. ' +
    'Approve this plan yourself, and later plans with the same checks can approve themselves.');
  expect((await records(page, roomId)).plans[0]).toMatchObject({ unapprovedChecks: ['npm ci', 'npm test'] });
  expect(await fits(page)).toBe(true);
  await axe(page);
  await shot(page, info, 'plan-new-checks');
  expect(errors).toEqual([]);
});

flow('answers a request for a risky action with Deny or Allow once, at desktop and mobile', async ({ page, request }, info) => {
  const errors = watch(page), goal = 'Request ' + info.project.name;
  const { plain } = await (await request.get(CONTROL + '/folders')).json() as { plain: string };
  const first = await seed(request, { stage: 'build', goal, ask: true });
  await openRoom(page, first.roomId, goal);
  await expect(chips(page)).toHaveText(['Building', '1 request']);
  const card = page.getByRole('region', { name: 'Request waiting for you' });
  await expect(card.getByRole('heading', { name: 'Codex asks to read outside the project' })).toBeVisible();
  await expect(card.locator('.ask-scope')).toHaveText(plain + (plain.includes('\\') ? '\\' : '/') + 'colours.json');
  await expect(card.locator('.ask-why')).toHaveText('Read the shared colour tokensCodex, for part 1: Theme store and early script');
  await expect(card.locator('.card-actions p')).toHaveText(/^If you do not answer in 0[01]:\d\d, part 1 continues without this file\.$/);
  const parts = page.getByRole('region', { name: 'Parts' });
  await expect(parts.locator('.rows > li').first().locator('.state')).toHaveText('Needs you');
  await expect(page.locator('.team').getByRole('button', { name: /Codex/ })).toContainText('waits for you');
  if (!narrow(info)) await expect(page.getByRole('complementary', { name: 'Rooms' }).locator('.rail-row .state')).toHaveText(['Building · 1 request']);
  expect(await fits(page)).toBe(true);
  await axe(page);
  await shot(page, info, 'request');
  const requestId = String((await records(page, first.roomId)).permissions[0]!.id);
  // An answer that failed says so, until the next one goes through.
  await page.route('**/api/commands', (route) => route.fulfill({ status: 500, json: { error: { code: 'fixture', message: 'The server failed' } } }), { times: 1 });
  await card.getByRole('button', { name: 'Allow once' }).click();
  await expect(page.locator('.error-bar')).toHaveText('Your answer was not sent. The server failed.');
  await card.getByRole('button', { name: 'Allow once' }).click();
  await expect(card).toBeHidden();
  await expect(page.locator('.error-bar')).toHaveCount(0);
  await expect(chips(page)).toHaveText(['Building']);
  await expect(parts.locator('.rows > li').first().locator('.state')).toContainText('Building');
  expect((await records(page, first.roomId)).permissions.find((p) => p.id === requestId)).toMatchObject({ status: 'granted' });

  const second = await seed(request, { stage: 'build', goal: goal + ' again', ask: true });
  await openRoom(page, second.roomId, goal + ' again');
  await card.getByRole('button', { name: 'Deny' }).click();
  await expect(card).toBeHidden();
  expect((await records(page, second.roomId)).permissions[0]).toMatchObject({ status: 'denied' });
  expect(errors).toEqual([]);
});

// The page may run no style of its own making, so a formula and a diagram are where its policy would show.
flow('draws what an agent writes in Markdown, with a formula and a diagram, under the page\'s own policy', async ({ page, request }, info) => {
  const errors = watch(page), mermaid = (code: string) => '\n\n```mermaid\n' + code + '\n```';
  const { roomId } = await seed(request, { stage: 'discuss', goal: 'Choose where the photos live',
    says: 'Two places:\n\n| Place | First load |\n|:--|--:|\n| Browser | 0.8 s |\n| Server | 3.4 s |\n\n$$n = \\frac{20}{45}$$' + mermaid('flowchart LR\n  A[Photo added] --> B[Browser store]') + mermaid('flowchart LR\n  A[ --> B') });
  await openRoom(page, roomId, 'Choose where the photos live');
  const entry = page.locator('.entry').filter({ hasText: 'Two places' }), picture = entry.getByRole('img', { name: 'Diagram: Photo added, Browser store' });
  await expect(entry.getByRole('cell', { name: '3.4 s' })).toBeVisible();
  await expect(entry.locator('math mfrac')).toBeVisible();
  await expect(picture).toBeVisible();
  expect(await picture.evaluate((image: HTMLImageElement) => image.decode().then(() => image.naturalWidth))).toBeGreaterThan(150);
  // One with a mistake shows its source, and says where to look.
  await expect(entry.getByText('This diagram could not be drawn, because of a mistake on line 2.')).toBeVisible();
  await axe(page);
  expect(await fits(page)).toBe(true);
  await shot(page, info, 'formats');
  await entry.getByRole('button', { name: 'Show the source' }).click();
  await expect(picture).toHaveCount(0);
  await expect(entry.getByText('A[Photo added] --> B[Browser store]')).toBeVisible();
  await expect(entry.getByRole('button', { name: 'Show the diagram' })).toBeFocused();
  expect(errors).toEqual([]);
});
flow('reads the discussion, messages the team and pauses the room, at desktop and mobile', async ({ page, request }, info) => {
  const errors = watch(page), goal = 'Barge in ' + info.project.name;
  const { roomId } = await seed(request, { stage: 'discuss', goal });
  await openRoom(page, roomId, goal);
  await expect(chips(page)).toHaveText(['Discussing']);
  const talk = page.getByRole('region', { name: 'Discussion' });
  await expect(talk.locator('.fold-meta')).toHaveText('Round 2 of 2');
  await expect(talk.locator('.entry')).toHaveCount(4);
  await expect(talk.locator('.entry').first()).toContainText('Claude Code');
  await expect(talk.locator('.entry').first()).toContainText('Round 1');
  await expect(talk.locator('.entry').last()).toContainText('Round 2');
  // The lead's first view: how long its turn ran and the tokens Claude Code reported. The others' turns reported nothing.
  await expect(talk.locator('.entry-meta')).toHaveText(['Round 1 · 1 min · 47,065 tokens', 'Round 1', 'Round 1', 'Round 2']);
  await expect(talk.locator('.round .state')).toHaveText([/^Codex is writing0\d:\d\d$/, /^OpenCode is writing0\d:\d\d$/]);
  await expect(page.locator('.fold')).toHaveCount(0);
  const box = page.getByRole('textbox', { name: 'Message the team' }), send = page.getByRole('button', { name: 'Send' });
  await expect(send).not.toHaveClass(/primary/);
  // The field's tip opens above it and leaves at the first keystroke.
  await box.click();
  await expect(openTips(page)).toHaveText('The agents read it before their next step.', seen);
  const tip = (await openTips(page).boundingBox())!, field = (await box.boundingBox())!;
  expect(tip.y + tip.height).toBeLessThanOrEqual(field.y);
  await page.keyboard.type('Keep the early script under 1 kB');
  await expect(openTips(page)).toHaveCount(0);
  await expect(send).toHaveClass(/primary/);
  expect(await fits(page)).toBe(true);
  await axe(page);
  await shot(page, info, 'discuss');
  // What is typed and not sent stays while another page is open.
  const rail = page.getByRole('complementary', { name: 'Rooms' }), list = async () => { if (narrow(info)) await page.getByRole('button', { name: /^All rooms/ }).click(); };
  await list();
  await rail.getByRole('button', { name: /^Settings/ }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toBeVisible();
  await list();
  await rail.locator('.rail-row').filter({ hasText: goal }).click();
  await expect(box).toHaveValue('Keep the early script under 1 kB');
  await send.click();
  await expect(box).toHaveValue('');
  expect((await records(page, roomId)).directives).toMatchObject([{ text: 'Keep the early script under 1 kB', mode: 'steer_next' }]);
  await page.getByRole('button', { name: 'Pause' }).click();
  await expect(chips(page)).toHaveText(['Paused']);
  await expect(box).toHaveCount(0);
  await page.getByRole('button', { name: 'Resume' }).click();
  await expect(chips(page)).toHaveText(['Discussing']);
  expect(errors).toEqual([]);
});

flow('shows a part under way as paused while its room is paused, at desktop and mobile', async ({ page, request }, info) => {
  const errors = watch(page), goal = 'Paused part ' + info.project.name;
  const { roomId } = await seed(request, { stage: 'build', goal });
  await openRoom(page, roomId, goal);
  const states = page.getByRole('region', { name: 'Parts' }).locator('.rows > li > details > summary .state');
  await expect(states).toHaveText([/^Building/, 'Waiting its turn']);
  await page.getByRole('button', { name: 'Pause', exact: true }).click();
  await expect(chips(page)).toHaveText(['Paused']);
  // R40: the part's turn was stopped and the room stands still, so its row says so, with no clock.
  await expect(states).toHaveText(['Paused', 'Waiting its turn']);
  await expect(states.first().locator('.num')).toHaveCount(0);
  expect(await fits(page)).toBe(true);
  await axe(page);
  await shot(page, info, 'part-paused');
  await page.getByRole('button', { name: 'Resume', exact: true }).click();
  await expect(chips(page)).toHaveText(['Building']);
  await expect(states.first()).toHaveText(/^Building/);
  expect(errors).toEqual([]);
});

flow('stops a part\'s review once asked, so its reviewer is not asked again, at desktop and mobile', async ({ page, request }, info) => {
  const errors = watch(page), goal = 'Review stop ' + info.project.name;
  const { roomId } = await seed(request, { stage: 'build', goal, reviewing: true });
  await openRoom(page, roomId, goal);
  const rows = page.getByRole('region', { name: 'Parts' }).locator('.rows > li');
  await expect(rows.locator('summary .state')).toHaveText([/^Accepted/, 'In review']);
  await rows.nth(1).locator('summary').click();
  const stop = rows.nth(1).getByRole('button', { name: 'Stop review', exact: true });
  // An accepted part has no review to stop.
  await expect(rows.first().getByRole('button', { name: 'Stop review', exact: true })).toHaveCount(0);
  await stop.click();
  const dialog = page.getByRole('alertdialog');
  await expect(dialog.getByRole('heading')).toHaveText('Stop Codex\'s review of part 2?');
  await expect(dialog).toContainText('It will not be asked again, so the part counts as Not reviewed, and the room asks you before it makes the branch.');
  expect(await fits(page)).toBe(true);
  await axe(page);
  await shot(page, info, 'review-stop');
  await dialog.getByRole('button', { name: 'Stop review', exact: true }).click();
  await expect(stop).toHaveCount(0);
  const state = await records(page, roomId);
  expect(state.conductors![0]).toMatchObject({ parts: { p2: { status: 'reviewing', reviewSkipped: true } } });
  expect(state.events!.filter((e) => e.type === 'review.skipped')).toHaveLength(1);
  expect(errors).toEqual([]);
});

flow('shows a part at rest while its room is stopped, at desktop and mobile', async ({ page, request }, info) => {
  const errors = watch(page), goal = 'Cut off check ' + info.project.name;
  const { roomId } = await seed(request, { stage: 'build', goal, checking: true, blocked: 'Converoom stopped while a build step was running, so it is not known whether that step finished. Try again runs it again.' });
  await openRoom(page, roomId, goal);
  const state = page.getByRole('region', { name: 'Parts' }).locator('.rows > li').nth(1).locator('summary .state');
  await expect(state).toHaveText('Stopped');
  await expect(state).toHaveClass(/state-closed/);
  expect(await fits(page)).toBe(true);
  await axe(page);
  await shot(page, info, 'stopped-check');
  await page.getByRole('region', { name: 'Room stopped' }).getByRole('button', { name: 'Try again' }).click();
  await expect(state).toHaveText('Checking');
  await expect(state).toHaveClass(/state-live/);
  expect(errors).toEqual([]);
});

flow('carries on a part that waits and restarts a stopped room, at desktop and mobile', async ({ page, request }, info) => {
  const errors = watch(page), goal = 'Waiting part ' + info.project.name;
  const { roomId } = await seed(request, { stage: 'build', goal, waiting: true, blocked: 'The parts passed their checks alone but not together, so no branch was made.' });
  await openRoom(page, roomId, goal);
  await expect(chips(page)).toHaveText(['Needs you']);
  const stopped = page.getByRole('region', { name: 'Room stopped' });
  await expect(stopped).toContainText('The parts passed their checks alone but not together, so no branch was made.');
  // While the room is stopped, only Try again asks for the owner. What waits below it says so once the room goes on.
  const parts = page.getByRole('region', { name: 'Parts' }), part = parts.locator('.rows > li').first(), builder = page.locator('.team').getByRole('button', { name: /Codex/ });
  await expect(part.locator('summary .state')).toHaveText('Stopped');
  await expect(part.locator('.row-body')).toContainText('Its turn was cancelled.');
  await expect(part.locator('.row-actions')).toHaveCount(0);
  await expect(parts.locator('.rows > li').nth(1).locator('summary .state')).toHaveText('Waiting its turn');
  await expect(builder).not.toContainText('waits for you');
  expect(await fits(page)).toBe(true);
  await axe(page);
  await shot(page, info, 'waiting-part');
  await stopped.getByRole('button', { name: 'Try again' }).click();
  await expect(stopped).toBeHidden();
  // The room still waits for its part, so its state reads the same, and a screen reader is told that it goes on.
  await expect(told(page)).toHaveText('Trying again');
  await expect(part.locator('summary .state')).toHaveText('Needs you');
  await expect(builder).toContainText('waits for you');
  // A real lead's brief can be longer than the screen, so why the part waits and what the owner can press come before it.
  const inRow = part.locator('.row-body > *');
  await expect(inRow.nth(0)).toHaveText(/^Its turn was cancelled\./);
  await expect(inRow.nth(0).getByRole('button')).toHaveText(['Leave out', 'Carry on']);
  await expect(inRow.nth(1)).toHaveText('A small store that reads and saves the choice.');
  // Carry on asks nothing first. Its copy is gone in this fixture, and that no longer costs the owner the part: it is built again.
  await expect(part.locator('.row-actions button')).toHaveText(['Leave out', 'Carry on']);
  const sent = sentOf(page, 'conductor_retry'), carrying = await hold(page, 'conductor_retry');
  await part.getByRole('button', { name: 'Carry on' }).click();
  await expect(part.getByRole('button', { name: 'Carry on' })).toHaveAttribute('aria-busy', 'true');
  await expect(part.getByRole('button', { name: 'Leave out' })).toBeDisabled();
  // Another room's plan can use the same part id. Its part has its own buttons.
  const other = 'Second room ' + info.project.name;
  await seed(request, { stage: 'build', goal: other, waiting: true });
  await openRoomFromList(page, info, other);
  await expect(part.getByRole('button', { name: 'Carry on' })).toBeEnabled();
  await expect(part.getByRole('button', { name: 'Carry on' })).not.toHaveAttribute('aria-busy', 'true');
  await expect(part.getByRole('button', { name: 'Leave out' })).toBeEnabled();
  await openRoomFromList(page, info, goal);
  await expect(part.getByRole('button', { name: 'Carry on' })).toHaveAttribute('aria-busy', 'true');
  carrying();
  await expect(part.locator('summary .state')).toHaveText('Building');
  expect(sent).toEqual([{ roomId, partId: 'p1' }]);
  expect((await records(page, roomId)).conductors![0]).toMatchObject({ parts: { p1: { status: 'working', again: true } } });
  expect(errors).toEqual([]);
});

flow('holds a result with a part no agent reviewed and makes the branch at the owner\'s word, at desktop and mobile', async ({ page, request }, info) => {
  const errors = watch(page), goal = 'Held result ' + info.project.name;
  const { roomId } = await seed(request, { stage: 'held', goal });
  await openRoom(page, roomId, goal);
  await expect(chips(page)).toHaveText(['Needs you']);
  const held = page.getByRole('region', { name: 'Result waits for you' });
  await expect(held.getByRole('heading', { name: 'A part was not reviewed' })).toBeVisible();
  await expect(held).toContainText('no agent reviewed part 1 (Theme store and early script).');
  const parts = page.getByRole('region', { name: 'Parts' }), rows = parts.locator('.rows > li');
  await expect(parts.locator('.block-head .fold-meta')).toHaveText('2 of 2 accepted · 1 not reviewed');
  await expect(rows.first().locator('summary .row-cell > .state')).toHaveText('AcceptedNot reviewed');
  await expect(rows.nth(1).locator('summary .row-cell > .state')).toHaveText('AcceptedChange reviewed');
  expect(await fits(page)).toBe(true);
  await axe(page);
  await shot(page, info, 'held-result');
  await held.getByRole('button', { name: 'Request changes' }).click();
  await held.getByRole('button', { name: 'Cancel' }).click();
  await expect(held.getByRole('button', { name: 'Request changes' })).toBeFocused();
  const exporting = await hold(page, 'result_export_anyway'), menu = page.getByRole('button', { name: 'Room actions' });
  await held.getByRole('button', { name: 'Export anyway' }).click();
  // The room cannot be closed under a branch that is being made.
  await menu.click();
  await expect(page.getByRole('menuitem', { name: 'Close room' })).toBeDisabled();
  await page.keyboard.press('Escape');
  exporting();
  await expect(held).toBeHidden();
  await expect(chips(page)).toHaveText(['Checking']);
  const con = (await records(page, roomId)).conductors!.find((c) => c.roomId === roomId)!;
  expect(con).toMatchObject({ exportAnyway: { by: expect.any(String) } });
  expect(con).not.toHaveProperty('hold');
  expect(errors).toEqual([]);
});

flow('reads a result with its checks and changes and closes the room once asked, at desktop and mobile', async ({ page, request, context }, info) => {
  const errors = watch(page), goal = 'Read result ' + info.project.name;
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const { roomId } = await seed(request, { stage: 'result', goal });
  // The state carries the latest events only, so the discussion is read back. Like the changes, it does not load at first here.
  let away = true;
  await page.route('**/api/state?room=*', async (route) => {
    const state = await (await route.fetch()).json() as { events: { type: string; roomId: string; seq: number }[] };
    const talked = state.events.filter((e) => e.roomId === roomId && e.type === 'discussion.round').map((e) => e.seq);
    await route.fulfill({ json: { ...state, events: state.events.filter((e) => e.roomId !== roomId || e.seq > Math.max(0, ...talked)) } });
  });
  await page.route('**/api/rooms/*/events?before=*', (route) => (away ? route.abort() : route.fallback()));
  await page.route('**/api/commands', async (route) => {
    if ((route.request().postDataJSON() as { name: string }).name !== 'artefact_diff') return route.fallback();
    if (away) return route.abort();
    // One more file, with a long run of lines that did not change.
    const long = Array.from({ length: 30 }, (_, i) => `Line ${i + 1}`), answer = await (await route.fetch()).json() as { result: { files: unknown[] } };
    answer.result.files.push({ path: 'docs/long.md', change: 'modified', before: long.join('\n') + '\n', after: [...long.slice(0, 25), 'New line', ...long.slice(26)].join('\n') + '\n' });
    await route.fulfill({ json: answer });
  });
  await openRoom(page, roomId, goal);
  const changed = page.getByRole('region', { name: 'Result' }).locator('.facts > div').filter({ hasText: 'Changes' }).locator('dd');
  const talk = page.locator('.fold').filter({ has: page.locator('.section-label', { hasText: 'Discussion' }) });
  await expect(changed).toHaveText('Not loadedTry again');
  await expect(page.getByRole('button', { name: 'View changes' })).toHaveCount(0);
  await expect(talk.locator('summary')).toHaveText('DiscussionNot loaded');
  await talk.locator('summary').click();
  await expect(talk.locator('.fold-body')).toHaveText('The discussion did not loadTry again');
  expect(await fits(page)).toBe(true);
  await axe(page);
  await shot(page, info, 'result-not-loaded');
  await changed.getByRole('button', { name: 'Try again' }).click();
  await expect(changed).toHaveText('Not loadedTry again');
  away = false;
  await changed.getByRole('button', { name: 'Try again' }).click();
  await talk.getByRole('button', { name: 'Try again' }).click();
  await expect(talk.locator('.entry').first()).toBeVisible();
  await talk.locator('summary').click();
  await expect(chips(page)).toHaveText(['Ready to review']);
  if (narrow(info)) await expect(page.locator('.step-list summary')).toHaveText('ResultAll 6 stages done');
  else await expect(page.getByRole('group', { name: 'All six stages are done' }).locator('.step.done')).toHaveCount(6);
  const card = page.getByRole('region', { name: 'Result' }), branch = 'converoom/' + roomId.slice(0, 4) + '-dark-mode-toggle';
  await expect(card.locator('.facts code')).toHaveText(branch);
  await expect(card.locator('.facts > div').filter({ hasText: 'Parts' }).locator('dd')).toHaveText('1 accepted1 left out');
  await expect(card.locator('.facts > div').filter({ hasText: 'Changes' }).locator('dd')).toHaveText('2 files+2-12 lines added, 1 removed');
  await expect(card.locator('.summary p')).toHaveText(['The gallery has a theme setting with System, Light and Dark.', 'Left out: the toggle on the settings page.']);
  await card.getByRole('button', { name: 'Copy branch name' }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(branch);
  const checks = card.getByRole('button', { name: '2 passed' }), list = card.getByRole('list', { name: 'Checks run on the result' });
  await expect(list).toBeHidden();
  await checks.click();
  await expect(checks).toHaveAttribute('aria-expanded', 'true');
  await expect(list.getByRole('listitem')).toHaveText(['npm ciPassed38 s', 'npm testPassed24 s']);
  const view = card.getByRole('button', { name: 'View changes' });
  await expect(view).toHaveClass(/primary/);
  await view.click();
  const hide = card.getByRole('button', { name: 'Hide changes' });
  await expect(hide).toHaveAttribute('aria-expanded', 'true');
  await expect(hide).not.toHaveClass(/primary/);
  await expect(card.getByRole('region', { name: 'README.md' })).toContainText('Dark mode: System, Light and Dark');
  // The lines that were left out take the focus from their button.
  const long = card.getByRole('region', { name: 'docs/long.md' }), folded = long.getByRole('button', { name: 'Show 22 unchanged lines' });
  await press(page, folded);
  await expect(folded).toHaveCount(0);
  await expect(long.getByRole('row').filter({ hasText: /Line 1$/ })).toBeFocused();
  await expect(page.locator('.fold .section-label')).toHaveText(['Parts', 'Plan', 'Discussion']);
  await expect(page.locator('.fold-meta').filter({ hasText: 'accepted' })).toHaveText('1 accepted · 1 left out');
  await expect(page.locator('.say')).toHaveCount(0);
  await page.mouse.click(2, 2);
  expect(await fits(page)).toBe(true);
  await axe(page);
  await shot(page, info, 'result');

  // Close room asks once in a modal dialog, and the focus returns to what opened it.
  const close = card.getByRole('button', { name: 'Close room' }), dialog = page.getByRole('alertdialog');
  await close.click();
  await expect(dialog).toHaveText(/^Close this room\?\s*The branch stays in your project\./);
  expect(await dialog.evaluate((d) => d.matches(':modal'))).toBe(true);
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await axe(page);
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(close).toBeFocused();
  // A comment that was begun leaves with the room, also when the room is closed from its menu.
  await card.getByRole('button', { name: 'Request changes' }).click();
  await card.getByRole('textbox', { name: 'What should change' }).fill('Not sent');
  await page.getByRole('button', { name: 'Room actions' }).click();
  await page.getByRole('menuitem', { name: 'Close room' }).click();
  await page.keyboard.press('Tab');
  await expect(dialog.getByRole('button', { name: 'Close room' })).toBeFocused();
  const closing = await hold(page, 'room_close');
  await page.keyboard.press('Enter');
  // Nothing is asked of a room that is being closed.
  await expect(card.getByRole('button', { name: 'Request changes' }).last()).toBeDisabled();
  closing();
  await expect(chips(page)).toHaveText(['Closed']);
  await expect(card.getByRole('textbox', { name: 'What should change' })).toHaveCount(0);
  await expect(card.getByRole('button', { name: 'Close room' })).toHaveCount(0);
  await expect(card.getByRole('button', { name: 'Request changes' })).toHaveCount(0);
  if (narrow(info)) await page.getByRole('button', { name: 'All rooms' }).click();
  const closed = page.getByRole('button', { name: /^Closed/ });
  await expect(closed).toHaveText('Closed1');
  await closed.click();
  await expect(page.getByRole('complementary', { name: 'Rooms' }).locator('.rail-row .state')).toHaveText(['Closed']);
  expect(errors).toEqual([]);
});

flow('requests changes on a written answer, which has no branch, checks or changes, at desktop and mobile', async ({ page, request }, info) => {
  const errors = watch(page), goal = 'Request changes ' + info.project.name;
  // The room has run long since its discussion, which the page reads back to.
  const { roomId } = await seed(request, { stage: 'answer', goal, later: 2100 });
  await openRoom(page, roomId, goal);
  await expect(chips(page)).toHaveText(['Ready to review']);
  await expect(page.locator('.fold').filter({ hasText: 'Discussion' }).locator('.fold-meta')).toHaveText('4 messages · 2 rounds');
  await expect(page.locator('.rp-folder')).toHaveCount(0);
  const card = page.getByRole('region', { name: 'Result' });
  await expect(card.locator('.facts dt')).toHaveText(['Parts']);
  // An answer room's parts are written, not reviewed.
  await expect(card.locator('.facts dd')).toHaveText(['2 written']);
  await expect(card.locator('.summary p')).toHaveText(['The gallery has a theme setting with System, Light and Dark.', 'Use the saved choice first.']);
  await expect(card.getByRole('button', { name: 'View changes' })).toHaveCount(0);
  await expect(card.locator('.checks')).toHaveCount(0);
  const ask = card.getByRole('button', { name: 'Request changes' });
  await ask.click();
  const comment = card.getByRole('textbox', { name: 'What should change' });
  await expect(comment).toBeFocused();
  await axe(page);
  await card.getByRole('button', { name: 'Cancel' }).click();
  await expect(ask).toBeFocused();
  await ask.click();
  await comment.press('Control+Enter');
  await expect(comment).toBeEditable();
  await comment.fill('Compare a third cache');
  await comment.press('Control+Enter');
  await expect(card).toBeHidden();
  await expect(chips(page)).toHaveText(['Planning']);
  const events = (await records(page, roomId)).events;
  expect(events.find((e) => e.type === 'result.changes_requested')).toMatchObject({ data: { comment: 'Compare a third cache' } });
  await axe(page);
  // The room is closed before the change is made. The last answer stays and says so, and no stage is shown as under way.
  await page.getByRole('button', { name: 'Room actions' }).click();
  await page.getByRole('menuitem', { name: 'Stop and close' }).click();
  const dialog = page.getByRole('alertdialog');
  await expect(dialog).toHaveText(/^Stop the agents and close this room\?\s*No new answer will be written\. The last result stays in this room\./);
  await dialog.getByRole('button', { name: 'Stop and close' }).click();
  await expect(chips(page)).toHaveText(['Closed']);
  await expect(card).toContainText('This is the last result. The changes you asked for after it were not made.');
  await expect(card.locator('.summary p')).toHaveText(['The gallery has a theme setting with System, Light and Dark.', 'Use the saved choice first.']);
  await expect(ask).toHaveCount(0);
  // The room no longer holds how the parts of the last plan ended, so it does not list them.
  await expect(page.locator('.folds .fold > summary .section-label')).toHaveText(['Plan', 'Discussion']);
  if (narrow(info)) {
    await expect(page.locator('.step-list')).toHaveClass(/\bidle\b/);
    await expect(page.locator('.step-list summary .of')).toHaveText('Closed at stage 2 of 5');
    await page.locator('.step-list summary').click();
    await expect(page.locator('.step-list li .of')).toHaveText(['Done', 'Closed here', 'Not reached', 'Not reached', 'Not reached']);
  } else {
    await expect(page.getByRole('group', { name: 'Closed at stage 2 of 5: Plan' })).toBeVisible();
    // Closed rooms are folded away, so the fold is marked until it is opened, and then the row is.
    const fold = page.locator('.rail-closed');
    await expect(fold).toHaveAttribute('aria-current', 'true');
    await fold.click();
    await expect(page.locator(`.rail-row[data-room="${roomId}"]`)).toHaveAttribute('aria-current', 'page');
    await expect(fold).not.toHaveAttribute('aria-current');
  }
  expect(await fits(page)).toBe(true);
  await axe(page);
  await shot(page, info, 'closed-earlier-result');
  expect(errors).toEqual([]);
});

flow('reads a debate result with each agent\'s position and mark and asks one more round, at desktop and mobile', async ({ page, request }, info) => {
  const errors = watch(page), goal = 'Debate result ' + info.project.name;
  const { roomId } = await seed(request, { stage: 'debate-done', goal });
  await openRoom(page, roomId, goal);
  await expect(chips(page)).toHaveText(['Ready to review']);
  if (narrow(info)) await expect(page.locator('.step-list summary')).toHaveText('ResultAll 5 stages done');
  else {
    const steps = page.getByRole('group', { name: 'All five stages are done' });
    await expect(steps.locator('.step.done')).toHaveCount(5);
    await expect(steps.locator('.step-btn')).toHaveText([/^Discuss/, /^Positions/, /^Summary/, /^Sign-off/, /^Result/]);
  }
  await expect(page.locator('.rp-folder')).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Plan waiting for you' })).toHaveCount(0);
  const card = page.getByRole('region', { name: 'Result' });
  await expect(card.locator('.tag.advisory')).toHaveText('Advisory');
  await expect(card.locator('.summary .entry-meta')).toHaveText('Revised after corrections');
  // The agents write Markdown, which reads formatted: no asterisks, and a list is a list.
  await expect(card.locator('.summary .md strong').first()).toHaveText('Recommendation:');
  await expect(card.locator('.summary .md li')).toHaveText(['Checked: the settings page reads the theme store.', 'Assumed: every browser reports the system theme.']);
  await expect(card.locator('.summary')).not.toContainText('**');
  expect(await card.locator('.summary .md ul').evaluate((el) => getComputedStyle(el).listStyleType)).toBe('disc');
  const rows = card.locator('.positions .rows > li');
  await expect(rows.locator('.who')).toHaveText(['Claude Code', 'Codex', 'OpenCode']);
  await expect(rows.locator('.pos-rec')).toHaveText(['Gave its view as a message', 'Ship one theme setting with System as the default.', 'Ship it after the early script is measured.']);
  await expect(rows.locator('summary .state')).toHaveText(['Wrote the summary', 'Accurate summary', 'Correction']);
  // A correction opens its row, so what the agent says the summary got wrong is in view.
  await expect(rows.nth(2).locator('details')).toHaveAttribute('open', '');
  await expect(rows.nth(2).locator('.pos-note')).toHaveText('Its correction: I said measure the script first, not that it is fine.');
  await rows.nth(1).locator('summary').click();
  await expect(rows.nth(1).locator('.row-body li')).toHaveText(['The settings page reuses its control.', 'No screen needs its own dark styles.']);
  await expect(rows.nth(1).locator('.row-body')).toContainText('Checked: The settings page reads the theme store.');
  await expect(rows.nth(1).locator('.row-body')).toContainText('Assumed: Every supported browser reports the system theme.');
  await expect(card.locator('.card-actions button')).toHaveText(['Close room', 'Start a build room', 'One more round']);
  await page.mouse.click(2, 2);
  expect(await fits(page)).toBe(true);
  await axe(page);
  await shot(page, info, 'debate-result');
  // 320 px is a 1280 px window at 400% zoom.
  const size = page.viewportSize()!;
  await page.setViewportSize({ width: 320, height: 256 });
  expect(await fits(page)).toBe(true);
  await page.setViewportSize(size);

  // One more round asks the agents a question, and Ask waits for it.
  const more = card.getByRole('button', { name: 'One more round' }), question = card.getByRole('textbox', { name: 'Your follow-up question' });
  await more.click();
  await expect(question).toBeFocused();
  await expect(card.getByRole('button', { name: 'Ask' })).toBeDisabled();
  await card.getByRole('button', { name: 'Cancel' }).click();
  await expect(more).toBeFocused();
  await more.click();
  await question.fill('Would a theme per page change your view?');
  await axe(page);
  const asking = await hold(page, 'result_request_changes');
  await card.getByRole('button', { name: 'Ask' }).click();
  // The question and its working button are still there after a visit elsewhere, and do not take the focus.
  await openSettings(page, info);
  await openRoomFromList(page, info, goal);
  await expect(question).toHaveValue('Would a theme per page change your view?');
  await expect(question).not.toBeFocused();
  await expect(card.getByRole('button', { name: 'Ask' })).toHaveAttribute('aria-busy', 'true');
  asking();
  await expect(card).toBeHidden();
  await expect(chips(page)).toHaveText(['Giving positions']);
  await expect(page.getByRole('region', { name: 'Discussion' }).locator('.fold-meta')).toHaveText('Follow-up round');
  const state = await records(page, roomId);
  expect(state.events.find((e) => e.type === 'debate.followup')).toMatchObject({ data: { round: 1, question: 'Would a theme per page change your view?' } });
  expect(state.turns.filter((turn) => turn.roomId === roomId && turn.status === 'queued')).toHaveLength(3);
  expect(errors).toEqual([]);
});

flow('starts a build room from a debate\'s summary with the form filled in, at desktop and mobile', async ({ page, request }, info) => {
  const errors = watch(page), goal = 'Debate to build ' + info.project.name;
  expect((await request.post(CONTROL + '/agents')).ok()).toBe(true);
  const { project } = await (await request.get(CONTROL + '/folders')).json() as { project: string };
  const { roomId } = await seed(request, { stage: 'debate-done', goal });
  await openRoom(page, roomId, goal);
  await page.getByRole('region', { name: 'Result' }).getByRole('button', { name: 'Start a build room' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'New room' })).toBeVisible();
  await expect(page.getByRole('radio', { name: /^Code change/ })).toBeChecked();
  await expect(page.getByRole('textbox', { name: 'Goal' })).toHaveValue(goal + '\n\nFrom the debate room\'s summary:\n**Recommendation:** ship one theme setting with System as the default, ' +
    'after the early script is measured.\n\nStrongest objection: a large early script delays the first paint.\n\n- Checked: the settings page reads the theme store.\n' +
    '- Assumed: every browser reports the system theme.\n\nNext step: measure the early script.');
  // The debate's own team and lead, ready to build.
  await expect(page.locator('.team-row')).toHaveCount(3);
  await expect(page.getByLabel('Agent 1')).toHaveValue('claude');
  await expect(page.getByRole('radio', { name: 'Claude Code leads' })).toBeChecked();
  await expect(page.getByRole('combobox', { name: 'Plan approval' })).toBeVisible();
  // A code change needs a Git project, so Start room asks for one.
  const folder = page.getByRole('textbox', { name: 'Project folder', exact: true }), outcome = page.locator('#folder-outcome');
  await expect(folder).toHaveAttribute('required', '');
  await expect(outcome).toHaveText('Required for a code change');
  await expect(outcome).not.toHaveClass(/state-warn/);
  await page.getByRole('button', { name: 'Start room' }).click();
  await expect(folder).toBeFocused();
  await expect(folder).toHaveAttribute('aria-invalid', 'true');
  await expect(outcome).toHaveClass(/state-warn/);
  await page.mouse.click(2, 2);
  expect(await fits(page)).toBe(true);
  await axe(page);
  await shot(page, info, 'debate-build');
  // The same summary's form opens again as it was left.
  const build = page.getByRole('region', { name: 'Result' }).getByRole('button', { name: 'Start a build room' }), ask = page.getByRole('alertdialog');
  await page.getByRole('radio', { name: 'Codex leads' }).check();
  await openRoomFromList(page, info, goal);
  await build.click();
  await expect(page.getByRole('radio', { name: 'Codex leads' })).toBeChecked();
  // What was entered for another room is replaced only once that is confirmed, also when it is only a choice.
  const text = page.getByRole('textbox', { name: 'Goal' });
  await page.locator('.form-actions').getByRole('button', { name: 'Cancel' }).click();
  await openNewRoom(page, info);
  await page.getByRole('radio', { name: /^Code change/ }).check();
  await page.getByRole('combobox', { name: 'Discussion' }).selectOption({ label: 'One round' });
  await openRoomFromList(page, info, goal);
  await build.click();
  await expect(ask).toHaveText(/^Replace your unfinished new room\?/);
  await ask.getByRole('button', { name: 'Cancel' }).click();
  await openNewRoom(page, info);
  await expect(page.getByRole('combobox', { name: 'Discussion' })).toHaveValue('1');
  await text.fill('Something else');
  await openRoomFromList(page, info, goal);
  await build.click();
  await expect(ask).toHaveText(/^Replace your unfinished new room\?\s*What you entered in New room will be lost\./);
  expect(await fits(page)).toBe(true);
  await axe(page);
  await shot(page, info, 'debate-replace');
  await ask.getByRole('button', { name: 'Cancel' }).click();
  await expect(build).toBeFocused();
  await openNewRoom(page, info);
  await expect(text).toHaveValue('Something else');
  await openRoomFromList(page, info, goal);
  await build.click();
  // A room that starts meanwhile only joins the list, because the form on screen is by then another room's.
  await ask.getByRole('button', { name: 'Cancel' }).click();
  await openNewRoom(page, info);
  await page.getByRole('radio', { name: /^Written answer/ }).check();
  await page.getByRole('textbox', { name: /^Project folder/ }).fill('');
  const starting = await hold(page, 'room_open');
  await page.getByRole('button', { name: 'Start room' }).click();
  await openRoomFromList(page, info, goal);
  await build.click();
  await ask.getByRole('button', { name: 'Replace' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'New room' })).toBeFocused();
  // It can be filled in meanwhile, and its own Start room waits for the other one.
  const own = page.getByRole('button', { name: 'Start room' });
  await expect(page.locator('.form-body')).not.toHaveAttribute('inert');
  await expect(own).toBeDisabled();
  await expect(own).not.toHaveAttribute('aria-busy', 'true');
  starting();
  await expect(page.locator('.rail-row').filter({ hasText: 'Something else' })).toHaveCount(1);
  await expect(own).toBeEnabled();
  await page.waitForTimeout(500);
  await expect(page.getByRole('heading', { level: 1, name: 'New room' })).toHaveCount(1);
  await expect(text).toHaveValue(new RegExp('^' + goal + '\\s+From the debate room'));
  await expect(page.getByRole('radio', { name: 'Claude Code leads' })).toBeChecked();
  await page.getByRole('button', { name: 'Choose folder' }).click();
  await expect(outcome).toHaveText('Result: a local branch');
  await page.getByRole('button', { name: 'Start room' }).click();
  await expect(chips(page)).toHaveText(['Discussing']);
  const id = new URL(page.url()).searchParams.get('room')!;
  expect(id).not.toBe(roomId);
  expect((await records(page, id)).rooms.find((r) => r.id === id)).toMatchObject({ resultType: 'build', projectDir: project });
  expect(errors).toEqual([]);
});

flow('starts a debate room with no plan approval, reading a folder that is not a Git project, at desktop and mobile', async ({ page, request }, info) => {
  const errors = watch(page), goal = 'Debate the cache ' + info.project.name;
  expect((await request.post(CONTROL + '/agents')).ok()).toBe(true);
  const { plain } = await (await request.get(CONTROL + '/folders')).json() as { plain: string };
  await page.goto('/');
  await expect(page.getByText('Enter a goal, choose what the room gives you, and start it. For an answer or a code change the team writes a plan for your approval first.')).toBeVisible();
  const picker = page.getByRole('group', { name: 'Result' }), approval = page.getByRole('combobox', { name: 'Plan approval' });
  await expect(picker.getByRole('radio')).toHaveCount(3);
  await expect(page.getByRole('radio', { name: /^Written answer/ })).toBeChecked();
  await expect(approval).toBeVisible();
  await page.getByRole('radio', { name: /^Debate summary/ }).check();
  await expect(approval).toHaveCount(0);
  // A debate always has two rounds, so it offers no choice.
  await expect(page.getByRole('combobox', { name: 'Discussion' })).toHaveCount(0);
  await page.getByRole('textbox', { name: 'Goal' }).fill(goal);
  // Any folder that exists can be read; one that does not stops the start.
  const folder = page.getByRole('textbox', { name: 'Project folder (optional)' }), outcome = page.locator('#folder-outcome');
  await expect(folder).not.toHaveAttribute('required', '');
  await folder.fill(plain + (plain.includes('\\') ? '\\' : '/') + 'nowhere');
  await expect(outcome).toHaveText('That folder does not exist');
  await page.getByRole('button', { name: 'Start room' }).click();
  await expect(folder).toBeFocused();
  await expect(folder).toHaveAttribute('aria-invalid', 'true');
  await folder.fill(plain);
  await expect(outcome).toHaveText('Agents can read this folder');
  await expect(folder).not.toHaveAttribute('aria-invalid', 'true');
  await page.mouse.click(2, 2);
  expect(await fits(page)).toBe(true);
  await axe(page);
  await shot(page, info, 'new-debate');
  await page.getByRole('button', { name: 'Start room' }).click();
  await expect(page.getByRole('heading', { level: 1, name: goal })).toBeFocused();
  await expect(chips(page)).toHaveText(['Discussing']);
  if (narrow(info)) await expect(page.locator('.step-list summary')).toHaveText('DiscussStage 1 of 5');
  else await expect(page.getByRole('group', { name: 'Stage 1 of 5: Discuss' }).locator('.step')).toHaveCount(5);
  const roomId = new URL(page.url()).searchParams.get('room')!, room = (await records(page, roomId)).rooms.find((r) => r.id === roomId)!;
  expect(room).toMatchObject({ resultType: 'debate', projectDir: plain });
  expect([room.repoId, room.planTimerMs]).toEqual([undefined, undefined]);
  // The next room starts as the last one did.
  if (narrow(info)) await page.getByRole('button', { name: 'All rooms' }).click();
  await page.getByRole('button', { name: 'New room' }).click();
  await expect(page.getByRole('radio', { name: /^Debate summary/ })).toBeChecked();
  await axe(page);
  expect(errors).toEqual([]);
});

flow('shows a browser participant a shared debate room\'s advisory result with each agent\'s position, at desktop and mobile', async ({ page, request, browser }, info) => {
  const errors = watch(page), goal = 'Shared debate ' + info.project.name, name = 'Debate guest ' + info.project.name;
  const { roomId } = await seed(request, { stage: 'debate-done', goal });
  const member = async (action: string) => (await (await request.post(CONTROL + '/member', { data: { roomId, action, name } })).json()) as { code?: string };
  const { code } = await member('invite');
  const context = await browser.newContext({ viewport: page.viewportSize()!, storageState: UNPAIRED });
  const shared = await context.newPage();
  shared.on('pageerror', (e) => errors.push(e.message));
  shared.on('console', (m) => { if (m.type() === 'error' && m.text().includes('Content Security Policy')) errors.push(m.text()); });
  try {
    await shared.goto(ADDRESS + '/shared');
    await shared.getByLabel('Room ID').fill(roomId);
    await shared.getByLabel('One-use code').fill(code!);
    await shared.getByRole('button', { name: 'Join room' }).click();
    await expect(shared.getByRole('heading', { name: 'Waiting to be let in' })).toBeVisible();
    await member('confirm');
    await expect(shared.getByRole('heading', { level: 1, name: goal })).toBeVisible({ timeout: 15000 });
    if (narrow(info)) await expect(shared.locator('.step-list summary')).toHaveText('ResultAll 5 stages done');
    else await expect(shared.getByRole('group', { name: 'All five stages are done' }).locator('.step.done')).toHaveCount(5);
    const card = shared.getByRole('region', { name: 'Result' });
    await expect(card.locator('.tag.advisory')).toHaveText('Advisory');
    await expect(card.locator('.summary .md strong').first()).toHaveText('Recommendation:');
    await expect(card.locator('.summary .entry-meta')).toHaveText('Revised after corrections');
    const rows = card.locator('.positions .rows > li');
    await expect(rows.locator('.who')).toHaveText(['Claude Code', 'Codex', 'OpenCode']);
    await expect(rows.locator('summary .state')).toHaveText(['Wrote the summary', 'Accurate summary', 'Correction']);
    await expect(rows.nth(2).locator('.pos-note')).toHaveText('Its correction: I said measure the script first, not that it is fine.');
    // The owner's decisions stay the owner's: a participant has no follow-up, build room or close.
    for (const label of ['One more round', 'Start a build room', 'Close room']) await expect(shared.getByRole('button', { name: label, exact: true })).toHaveCount(0);
    expect(await fits(shared)).toBe(true);
    await axe(shared);
    await shared.screenshot({ path: `.artifacts/screenshots/new-${info.project.name}-debate-participant.png`, fullPage: true });
  } finally {
    await context.close();
  }
  expect(errors).toEqual([]);
});

flow('lists the agents and connects their chats, saves the limits and the commit author, and switches the theme in Settings, at desktop and mobile', async ({ page, request }, info) => {
  const errors = watch(page), goal = 'Settings ' + info.project.name;
  expect((await request.post(CONTROL + '/agents?needs=opencode')).ok()).toBe(true);
  await seed(request, { stage: 'plan', goal });
  await page.goto('/?view=settings');
  await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toBeVisible();
  await expect(page).toHaveTitle('(1) Settings · Converoom');
  const agents = page.getByRole('region', { name: 'Agents' });
  await expect(agents.locator('.set-row .who')).toHaveText(['Claude Code', 'Codex', 'OpenCode', 'Antigravity', 'Cursor', 'Grok Build']);
  // Beside each installed agent's readiness: whether its own chat is connected to Converoom, as discovery says it.
  await expect(agents.locator('.set-row .agent-states')).toHaveText(['ReadyChat connected', 'ReadyChat connected', 'Sign in neededChat not connected', 'ReadyChat connected',
    'Sign in neededChat not connected', 'Not installed']);
  // Sign in, Update and Check again start real programs, and Connect chats writes the agents' own settings files, so their
  // commands are answered here instead of by the server.
  const sent: Array<{ name: string; args: Record<string, unknown> }> = [];
  let offline = false;
  await page.route('**/api/commands', (route) => {
    const { name, args } = route.request().postDataJSON() as { name: string; args: Record<string, unknown> };
    if (!name.startsWith('adapter_')) return route.fallback();
    sent.push({ name, args: { ...args, clientKey: undefined } });
    return route.fulfill({ json: { result: name === 'adapter_update' ? { results: [offline ? { product: 'codex', ok: false, output: 'The network is not there' } : { product: 'codex', ok: true, before: '1.0.5', after: '1.0.6' }] }
      : name === 'adapter_autoconnect' ? { connected: ['opencode'], alreadyConnected: ['claude', 'codex', 'antigravity'], notInstalled: ['grok'],
        failed: [{ product: 'cursor', message: 'Its settings file could not be read' }] } : {} } });
  });
  await agents.locator('.set-row').filter({ hasText: 'OpenCode' }).getByRole('button', { name: 'Sign in' }).click();
  await agents.locator('.set-row').filter({ hasText: 'Codex' }).getByRole('button', { name: 'Update' }).click();
  const codex = agents.locator('.set-row').filter({ hasText: 'Codex' });
  await expect(codex).toContainText('Updated');
  // What the last update said leaves with the next one, so it never stands beside an error.
  offline = true;
  await codex.getByRole('button', { name: 'Update' }).click();
  await expect(page.locator('.error-bar')).toHaveText('Codex was not updated. The network is not there.');
  await expect(codex).not.toContainText('Updated');
  // One control connects the chats of the installed agents that are not connected yet, and says which agent it could not connect.
  const connect = agents.getByRole('button', { name: 'Connect chats' });
  await connect.hover();
  await expect(openTips(page)).toHaveText('Registers Converoom and its room skill with OpenCode and Cursor, so a room can be opened from each agent\'s own chat. ' +
    'Their other settings stay as they are. Restart each agent\'s connection afterwards.', seen);
  await connect.click();
  await expect(page.getByRole('alert')).toContainText('Chats not connected: Cursor (Its settings file could not be read).');
  expect(await fits(page)).toBe(true);
  await axe(page);
  await shot(page, info, 'settings-chats');
  await agents.getByRole('button', { name: 'Check again' }).click();
  await expect.poll(() => sent).toEqual([{ name: 'adapter_sign_in', args: { product: 'opencode' } }, { name: 'adapter_update', args: { product: 'codex' } },
    { name: 'adapter_update', args: { product: 'codex' } }, { name: 'adapter_autoconnect', args: {} }, { name: 'adapter_discover', args: { refresh: true } }]);
  // The stand-in stays until the last answer has been taken, so no real command can follow it to the server.
  await expect(agents.getByRole('button', { name: 'Check again' })).toBeEnabled();
  await expect(agents.getByRole('button', { name: 'Check again' })).toBeFocused();
  await expect(agents.locator('.set-head [role=status]')).toHaveText('Agents checked');
  // Each agent's own controls sit in a group with its name, because their words are the same in every row.
  await expect(agents.getByRole('group', { name: 'Codex' }).getByRole('button')).toHaveText(['Update']);
  await page.unroute('**/api/commands');
  await expect(agents.locator('.set-row').filter({ hasText: 'Cursor' }).getByRole('button')).toHaveText(['Sign in']);

  const limits = page.getByRole('region', { name: 'Limits' });
  const turn = limits.getByRole('spinbutton', { name: 'Turn limit minutes' }), rework = limits.getByRole('spinbutton', { name: 'Rework rounds' });
  const wait = limits.getByRole('spinbutton', { name: 'Request limit minutes' });
  const roomLimit = limits.getByRole('combobox', { name: 'Room time limit' });
  await expect(turn).toHaveValue('60');
  await expect(wait).toHaveValue('2');
  await expect(rework).toHaveValue('2');
  await expect(roomLimit).toHaveValue('0');
  // Leaving the field saves, so a refusal says that it is about that.
  await page.route('**/api/commands', (route) => route.fulfill({ status: 500, json: { error: { code: 'fixture', message: 'The server failed' } } }), { times: 1 });
  await turn.fill('45');
  await turn.blur();
  await expect(page.locator('.error-bar')).toHaveText('Your change was not saved. The server failed.');
  const saved = limits.locator('li').filter({ has: page.getByRole('spinbutton', { name: 'Turn limit minutes' }) }).getByRole('status');
  const refused = limits.locator('li').filter({ has: page.getByRole('spinbutton', { name: 'Turn limit minutes' }) }).getByText('Not saved');
  await expect(turn).toHaveValue('45');
  await expect(saved).toHaveText('');
  await expect(refused).toBeVisible();
  await expect(turn).toHaveAccessibleDescription('Not saved');
  expect(await fits(page)).toBe(true);
  await axe(page);
  await shot(page, info, 'settings-not-saved');
  // Leaving the field again does not ask again, and the row says it as well after a visit elsewhere. Enter tries it again.
  const asked = sentOf(page, 'preferences_set');
  await turn.focus();
  await turn.blur();
  await openNewRoom(page, info);
  await openSettings(page, info);
  await expect(turn).toHaveValue('45');
  await expect(refused).toBeVisible();
  await expect(page.locator('.error-bar')).toHaveCount(0);
  expect(asked).toEqual([]);
  await turn.press('Enter');
  await expect(saved).toHaveText('Saved', { timeout: 15000 });
  await expect(refused).toHaveCount(0);
  expect(asked).toHaveLength(1);
  await expect(page.locator('.error-bar')).toHaveCount(0);
  // One that was saved although its answer got lost does not stay "Not saved" once the page shows it.
  await page.route('**/api/commands', async (route) => { await route.fetch(); await route.abort(); }, { times: 1 });
  await turn.fill('40');
  await turn.press('Enter');
  await expect(page.locator('.error-bar')).toContainText('may not have been saved');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(refused).toHaveCount(0, { timeout: 15000 });
  await expect(turn).toHaveValue('40');
  await page.locator('.error-bar').getByRole('button', { name: 'Dismiss error' }).click();
  // What is typed while a limit is saved stays, and Saved waits for it.
  const release = await hold(page, 'preferences_set');
  await turn.fill('50');
  await turn.press('Enter');
  await turn.fill('45');
  release();
  await expect.poll(async () => (await records(page)).preferences).toMatchObject([{ maxTurnMs: 3000000 }]);
  await page.waitForTimeout(300);
  await expect(turn).toHaveValue('45');
  await expect(saved).toHaveText('');
  await turn.blur();
  await expect(saved).toHaveText('Saved');
  await page.unroute('**/api/commands');
  await rework.fill('1');
  await rework.blur();
  await wait.fill('10');
  await wait.blur();
  await roomLimit.selectOption({ label: '2 hours' });
  await expect.poll(async () => (await records(page)).preferences).toMatchObject([{ maxTurnMs: 2700000, maxRequestMs: 600000, maxReworks: 1, maxDurationMs: 7200000 }]);
  // A value outside its range is not saved, and the field says what it takes.
  await rework.fill('9');
  await rework.press('Enter');
  await expect(limits.getByRole('alert')).toHaveText('Enter 0 to 5');
  await expect(rework).toBeFocused();
  await expect(rework).toHaveAttribute('aria-invalid', 'true');
  await expect(rework).toHaveAccessibleDescription('Enter 0 to 5');
  expect(await fits(page)).toBe(true);
  await axe(page);
  await shot(page, info, 'settings-limit-error');
  await rework.fill('1');
  await expect(limits.getByRole('alert')).toHaveCount(0);
  // A fraction is no limit, and it is not rounded to one.
  await turn.fill('0.6');
  await turn.blur();
  await expect(limits.getByRole('alert')).toHaveText('Enter 1 to 1440 minutes');
  await turn.fill('');
  await turn.blur();
  await expect(limits.getByRole('alert')).toHaveText('Enter 1 to 1440 minutes');
  await wait.fill('61');
  await wait.blur();
  await expect(limits.getByRole('alert')).toHaveText(['Enter 1 to 1440 minutes', 'Enter 1 to 60 minutes']);
  expect((await records(page)).preferences).toMatchObject([{ maxTurnMs: 2700000, maxRequestMs: 600000, maxReworks: 1 }]);
  await page.reload();
  await expect(turn).toHaveValue('45');
  await expect(wait).toHaveValue('10');
  await expect(roomLimit).toHaveValue('7200000');
  await roomLimit.selectOption({ label: 'Off' });
  await expect.poll(async () => (await records(page)).preferences[0]!.maxDurationMs).toBeNull();

  // The commit author of a result's branch: both fields are saved together once the row is left or Enter is pressed.
  const results = page.getByRole('region', { name: 'Results' }), authors = sentOf(page, 'export_author_update');
  const authorName = results.getByRole('textbox', { name: 'Commit author name' }), authorEmail = results.getByRole('textbox', { name: 'Commit author email' });
  const author = async () => (await records(page)).settings.find((row) => row.id === 'export_author');
  await expect(authorName).toHaveValue('');
  await expect(authorName).toHaveAttribute('placeholder', 'Converoom');
  await expect(authorEmail).toHaveAttribute('placeholder', 'converoom@localhost');
  // The browser can fill in the owner's own name and address.
  await expect(authorName).toHaveAttribute('autocomplete', 'name');
  await expect(authorEmail).toHaveAttribute('autocomplete', 'email');
  await authorName.fill('Mira Okafor');
  // Moving to the other field of the row saves nothing yet, and a name without an address is not sent.
  await authorEmail.fill('not an address');
  await authorEmail.press('Enter');
  await expect(results.getByRole('alert')).toHaveText('Enter a name and an email address, or leave both empty');
  await expect(authorEmail).toHaveAttribute('aria-invalid', 'true');
  expect(authors).toEqual([]);
  await axe(page);
  await authorEmail.fill('mira@example.test');
  await authorEmail.blur();
  await expect(results.getByRole('status')).toHaveText('Saved');
  await expect(results.getByRole('alert')).toHaveCount(0);
  // Saved leaves with the next change of the row.
  await authorEmail.fill('not an address');
  await authorEmail.press('Enter');
  await expect(results.getByRole('alert')).toHaveCount(1);
  await expect(results.getByRole('status')).toHaveText('');
  await authorEmail.fill('mira@example.test');
  await expect(results.getByRole('alert')).toHaveCount(0);
  await authorEmail.blur();
  expect(authors).toEqual([{ name: 'Mira Okafor', email: 'mira@example.test' }]);
  expect(await author()).toMatchObject({ name: 'Mira Okafor', email: 'mira@example.test' });
  await results.getByRole('button', { name: 'Commit author' }).click();
  await expect(openTips(page)).toHaveText('A result\'s branch gets one commit, authored and committed as this person. Leave both empty to use Converoom <converoom@localhost>.', seen);
  await page.keyboard.press('Escape');
  // Emptying both goes back to Converoom's own name, which the engine takes as an update that names neither.
  await page.reload();
  await expect(authorName).toHaveValue('Mira Okafor');
  await expect(authorEmail).toHaveValue('mira@example.test');
  await authorName.fill('');
  await authorName.press('Enter');
  await expect(results.getByRole('alert')).toHaveCount(1);
  await authorEmail.fill('');
  await authorEmail.press('Enter');
  await expect(results.getByRole('status')).toHaveText('Saved');
  await expect(results.getByRole('alert')).toHaveCount(0);
  expect(authors.at(-1)).toEqual({});
  expect(await author()).toBeUndefined();

  // A limit's tip opens above its label, so the next row stays clear.
  await limits.getByRole('button', { name: 'Rework rounds' }).click();
  await expect(openTips(page)).toHaveText('How many times a rejected part goes back to its builder before it is left out of the result.', seen);
  const tip = (await openTips(page).boundingBox())!, label = (await limits.getByRole('button', { name: 'Rework rounds' }).boundingBox())!;
  expect(tip.y + tip.height).toBeLessThanOrEqual(label.y);
  expect(tip.x).toBeGreaterThanOrEqual(0);
  expect(tip.x + tip.width).toBeLessThanOrEqual(page.viewportSize()!.width);
  await shot(page, info, 'settings');
  await page.keyboard.press('Escape');
  await expect(openTips(page)).toHaveCount(0);

  const about = page.getByRole('region', { name: 'About' }), state = await records(page);
  await expect(about.locator('.set-row').filter({ hasText: 'Version' }).locator('code')).toHaveText(state.about.version!);
  await expect(about.locator('.set-row').filter({ hasText: 'Data folder' }).locator('code')).toHaveText(state.about.dataDir!);
  // No store of an earlier version sits in this data folder, so nothing is said of one. With one there, the state names its
  // file and its rooms, which is stood in for here.
  const earlier = about.locator('.set-row').filter({ hasText: 'Earlier rooms' });
  await expect(earlier).toHaveCount(0);
  await page.route('**/api/state*', async (route) => {
    const response = await route.fetch(), body = await response.json() as { about: Record<string, unknown> };
    body.about.earlier = { file: 'converoom.sqlite', rooms: 12 };
    await route.fulfill({ response, json: body });
  });
  await page.reload();
  await expect(earlier.locator('code')).toHaveText('12 rooms in converoom.sqlite');
  await earlier.getByRole('button', { name: 'Earlier rooms' }).click();
  await expect(openTips(page)).toHaveText('Rooms from a version before 0.5.0. They are untouched in this file in the data folder, and the README says how to read them.', seen);
  await page.keyboard.press('Escape');
  expect(await fits(page)).toBe(true);
  await axe(page);
  await shot(page, info, 'settings-earlier');
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  await page.reload();
  await expect(earlier).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Connections' }).getByRole('button', { name: 'No one connected' })).toBeVisible();
  expect(await fits(page)).toBe(true);
  await axe(page);
  const theme = page.getByRole('group', { name: 'Theme' });
  await expect(theme.getByRole('button', { name: 'Dark' })).toHaveAttribute('aria-pressed', 'true');
  await theme.getByRole('button', { name: 'Light' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await expect(theme.getByRole('button', { name: 'Light' })).toHaveAttribute('aria-pressed', 'true');
  await axe(page);
  await shot(page, info, 'settings-light');
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  expect(errors).toEqual([]);
});

flow('opens tips by keyboard, by tap and by hover, one at a time and inside the window, at desktop and mobile', async ({ page, request }, info) => {
  const errors = watch(page), goal = 'Tips ' + info.project.name;
  const { roomId } = await seed(request, { stage: 'plan', goal, timerMs: 900000 });
  await openRoom(page, roomId, goal);
  const hint = 'Use the Left and Right arrow keys to move.';
  const focused = () => page.evaluate(() => document.activeElement?.className ?? '');
  // Tab enters the team as one stop, and its first tip says once how to move inside it.
  await page.locator('.rp-title').focus();
  for (let i = 0; i < 12 && !(await focused()).includes('mate-btn'); i++) await page.keyboard.press('Tab');
  await expect(openTips(page)).toHaveText('Model opus, effort high. Leads: writes the plan and the result summary. ' + hint, seen);
  await page.keyboard.press('ArrowRight');
  await expect(openTips(page)).toHaveText('Default model and effort.', seen);
  await expect(page.locator('.team').getByRole('button', { name: /Codex/ })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(openTips(page)).toHaveCount(0);
  await expect(page.locator('.team').getByRole('button', { name: /Codex/ })).toBeFocused();
  await page.keyboard.press('End');
  await expect(page.locator('.team').getByRole('button', { name: /OpenCode/ })).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Tab');
  await expect(page.locator('.team').getByRole('button', { name: /OpenCode/ })).toBeFocused();
  await expect(openTips(page)).toHaveText('Default model and effort.', seen);
  if (!narrow(info)) {
    await page.keyboard.press('Tab');
    const strip = page.getByRole('group', { name: 'Stage 3 of 6: Your OK' });
    await expect(strip.getByRole('button', { name: 'Your OK' })).toBeFocused();
    await expect(strip.getByRole('button', { name: 'Your OK' })).toHaveAttribute('aria-current', 'step');
    await expect(openTips(page)).toHaveText('Building starts when you approve the plan, or when an auto-approval timer you set runs out. ' + hint, seen);
    await page.keyboard.press('ArrowLeft');
    await expect(strip.getByRole('button', { name: /^Plan/ })).toBeFocused();
    await expect(openTips(page)).toHaveText('The lead turns the discussion into a plan.', seen);
  }
  // A tap opens a tip, a second tap closes it, and a tap elsewhere closes it too.
  const card = page.getByRole('region', { name: 'Plan waiting for you' }), checks = card.getByRole('button', { name: 'Checks' });
  await checks.click();
  await expect(openTips(page)).toHaveText('Run on every part in a fresh copy of the project. Approving the plan approves these commands.', seen);
  expect(await checks.getAttribute('aria-describedby')).toBe(await openTips(page).getAttribute('id'));
  const box = (await openTips(page).boundingBox())!, size = page.viewportSize()!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(size.width);
  expect(box.y + box.height).toBeLessThanOrEqual((await checks.boundingBox())!.y);
  await axe(page);
  await shot(page, info, 'tip');
  await checks.click();
  await expect(openTips(page)).toHaveCount(0);
  await checks.click();
  await expect(openTips(page)).toHaveCount(1);
  await card.getByRole('heading', { name: 'Plan from Claude Code' }).click();
  await expect(openTips(page)).toHaveCount(0);
  // One that was tapped leaves with the focus, too.
  await checks.click();
  const tapped = page.locator(`[id="${await checks.getAttribute('aria-describedby')}"]`);
  await expect(tapped).toBeVisible();
  await page.keyboard.press('Tab');
  await expect(checks).not.toBeFocused();
  await expect(tapped).toBeHidden();
  await page.keyboard.press('Escape');
  // A hover tip stays while the pointer moves from its trigger onto the tip.
  const timer = card.getByRole('button', { name: /^Approves itself in/ });
  await timer.hover();
  await expect(openTips(page)).toContainText('At 00:00 the plan is approved and building starts. This room was started with a 15 minute timer.');
  await openTips(page).hover();
  await page.waitForTimeout(400);
  await expect(openTips(page)).toHaveCount(1);
  await card.getByRole('heading', { name: 'Plan from Claude Code' }).hover();
  await expect(openTips(page)).toHaveCount(0);
  // A click leaves the focus on its trigger. That keeps no tip open once the pointer has gone.
  await checks.click();
  await checks.click();
  await expect(checks).toBeFocused();
  await card.getByRole('heading', { name: 'Plan from Claude Code' }).hover();
  await checks.hover();
  await expect(openTips(page)).toHaveCount(1);
  await card.getByRole('heading', { name: 'Plan from Claude Code' }).hover();
  await expect(openTips(page)).toHaveCount(0);
  // The name of an icon-only button is a tip for the eye only: its label already says it.
  const menu = page.getByRole('button', { name: 'Room actions' });
  await menu.hover();
  await expect(openTips(page)).toHaveText('Room actions', seen);
  await expect(openTips(page)).toHaveAttribute('aria-hidden', 'true');
  expect(await menu.getAttribute('aria-describedby')).toBeNull();
  expect(errors).toEqual([]);
});

flow('names the stage, lists the rooms and keeps Back and Forward in the app, at desktop and mobile', async ({ page, request }, info) => {
  const errors = watch(page), a = 'Stage room A ' + info.project.name, b = 'Stage room B ' + info.project.name;
  const first = await seed(request, { stage: 'plan', goal: a }), second = await seed(request, { stage: 'plan', goal: b });
  // A view the new interface does not have opens the room.
  await page.goto('/?view=approvals&room=' + first.roomId);
  await expect(page.getByRole('heading', { level: 1, name: a })).toBeVisible();
  await expect(page).toHaveTitle('(2) ' + a + ' · Converoom');
  const rail = page.getByRole('complementary', { name: 'Rooms' }), title = page.locator('.rp-title');
  const back = page.getByRole('button', { name: 'All rooms. 1 other room needs you' });
  if (narrow(info)) {
    // The six bars are only a picture here: the line under them names the stage and opens the list.
    await expect(page.locator('.steps')).toHaveAttribute('aria-hidden', 'true');
    const line = page.locator('.step-list summary');
    await expect(line).toHaveText('Your OKStage 3 of 6');
    await line.click();
    await expect(page.locator('.step-list li')).toHaveText([/^DiscussDone/, /^PlanDone/, /^Your OKNowBuilding starts when you approve the plan/, /^BuildNext/, /^CheckNext/, /^ResultNext/]);
    expect(await fits(page)).toBe(true);
    await axe(page);
    await shot(page, info, 'stage-list');
    await expect(rail).toBeHidden();
    await expect(back.locator('.back-need')).toHaveText('1');
    await expect(page.locator('.skip-link')).toHaveCount(1);
    await back.click();
    await expect(rail).toBeVisible();
    await expect(title).toBeHidden();
    await expect(page.locator('.skip-link')).toHaveCount(0);
    await expect(rail.locator('.rail-row').filter({ hasText: a })).toBeFocused();
    await expect(rail.locator('.rail-row .state')).toHaveText(['Needs you', 'Needs you']);
    expect(await rail.getByRole('button', { name: 'New room' }).evaluate((el) => getComputedStyle(el).backgroundColor)).not.toBe('rgba(0, 0, 0, 0)');
    await axe(page);
    await shot(page, info, 'list');
  } else {
    await expect(back).toBeHidden();
    await expect(rail.locator('.rail-row')).toHaveCount(2);
    await expect(rail.locator('.rail-row').filter({ hasText: a })).toHaveAttribute('aria-current', 'page');
    await expect(page.locator('.step-list')).toBeHidden();
    await expect(page.locator('.steps')).not.toHaveAttribute('aria-hidden', 'true');
  }
  // Opening a room moves the focus to its title.
  await rail.locator('.rail-row').filter({ hasText: b }).click();
  await expect(title).toHaveText(b);
  await expect(title).toBeFocused();
  expect(new URL(page.url()).searchParams.get('room')).toBe(second.roomId);
  // So does a press on the row of the room that is already open.
  if (!narrow(info)) {
    await rail.locator('.rail-row').filter({ hasText: b }).click();
    await expect(title).toBeFocused();
  }
  // While nothing answers, the page stays and a bar above it says so. It goes once Converoom answers again.
  const wake = () => page.evaluate(() => window.dispatchEvent(new Event('focus'))), bar = page.locator('.error-bar');
  await page.route('**/api/state*', (route) => route.abort());
  await wake();
  await expect(bar).toHaveText('Converoom does not answer. Check that it is running. This page may be out of date.');
  await expect(title).toHaveText(b);
  expect(await fits(page)).toBe(true);
  await axe(page);
  await shot(page, info, 'server-away');
  await page.unroute('**/api/state*');
  await wake();
  await expect(bar).toHaveCount(0);
  if (narrow(info)) await page.getByRole('button', { name: /^All rooms/ }).click();
  await rail.getByRole('button', { name: 'New room' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'New room' })).toBeFocused();
  expect(new URL(page.url()).searchParams.get('view')).toBe('new');
  if (narrow(info)) await expect(page.getByRole('button', { name: 'All rooms. 2 rooms need you' })).toBeVisible();
  await page.getByRole('textbox', { name: 'Goal' }).fill('A draft that stays');
  // Every way out of the form keeps what was entered.
  await page.goBack();
  if (narrow(info)) await expect(rail).toBeVisible();
  else await expect(title).toHaveText(b);
  await page.goForward();
  await expect(page.getByRole('textbox', { name: 'Goal' })).toHaveValue('A draft that stays');
  await page.route('**/api/session', (route) => route.abort());
  await page.reload();
  await expect(page.getByRole('alert')).toHaveText('Converoom does not answer. Check that it is running.');
  await expect(page.getByText('Opening Converoom…')).toBeHidden();
  await axe(page);
  await shot(page, info, 'no-answer');
  await page.unroute('**/api/session');
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'New room' })).toBeVisible();
  await axe(page);
  expect(errors).toEqual([]);
});

flow('works the room actions menu by keyboard and stops a running room once asked, at desktop and mobile', async ({ page, request, context }, info) => {
  const errors = watch(page), goal = 'Room menu ' + info.project.name;
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const { roomId, folder } = await seed(request, { stage: 'build', goal });
  await openRoom(page, roomId, goal);
  const button = page.getByRole('button', { name: 'Room actions' }), menu = page.getByRole('menu', { name: 'Room actions' });
  const item = (name: string) => menu.getByRole('menuitem', { name });
  await expect(button).toHaveAttribute('aria-expanded', 'false');
  await button.click();
  await expect(button).toHaveAttribute('aria-expanded', 'true');
  await expect(menu.getByRole('menuitem')).toHaveText(['Open folder', 'Copy room link', 'Share room', 'Limits', 'Stop and close']);
  await expect(item('Open folder')).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(item('Copy room link')).toBeFocused();
  // A room with a project folder can be shared too: nothing of the project is sent to the people in it.
  await page.keyboard.press('ArrowDown');
  await expect(item('Share room')).toBeFocused();
  await expect(item('Share room')).not.toHaveAttribute('aria-disabled', 'true');
  await expect(menu).toBeVisible();
  await expect(page.locator('.fold').filter({ hasText: 'People' })).toHaveCount(0);
  await page.keyboard.press('End');
  await expect(item('Stop and close')).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(item('Open folder')).toBeFocused();
  expect(await fits(page)).toBe(true);
  await axe(page);
  await shot(page, info, 'menu');
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await expect(button).toBeFocused();
  await button.click();
  await page.keyboard.press('Tab');
  await expect(menu).toBeHidden();
  await button.click();
  await page.locator('.rp-goal, .rp-title').first().click();
  await expect(menu).toBeHidden();
  await button.click();
  await item('Open folder').click();
  await expect.poll(async () => ((await (await request.get(CONTROL + '/folders')).json()) as { opened: string[] }).opened.length).toBe(1);
  expect(folder).toBeTruthy();
  await button.click();
  await item('Copy room link').click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('http://127.0.0.1:43317/?room=' + roomId);
  // Stop and close asks once, over the page, and Cancel returns to the button.
  await button.click();
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('alertdialog');
  await expect(dialog).toHaveText(/^Stop the agents and close this room\?\s*No branch will be made\./);
  expect(await dialog.evaluate((d) => d.matches(':modal'))).toBe(true);
  await expect(button).toHaveAttribute('aria-expanded', 'false');
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await shot(page, info, 'confirm');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(button).toBeFocused();
  await button.click();
  await item('Stop and close').click();
  await dialog.getByRole('button', { name: 'Stop and close' }).click();
  await expect(chips(page)).toHaveText(['Closed']);
  await expect(page.getByRole('button', { name: 'Pause' })).toHaveCount(0);
  await expect(page.locator('.say')).toHaveCount(0);
  await button.click();
  await expect(menu.getByRole('menuitem')).toHaveText(['Open folder', 'Copy room link']);
  expect(['completed', 'cancelled']).toContain((await records(page)).rooms.find((r) => r.id === roomId)!.lifecycle);
  expect(errors).toEqual([]);
});

flow('says why a Git project is refused and blocks the start until the folder changes, at desktop and mobile', async ({ page, request }, info) => {
  const errors = watch(page);
  expect((await request.post(CONTROL + '/agents')).ok()).toBe(true);
  const { secret, plain } = await (await request.get(CONTROL + '/folders')).json() as { secret: string; plain: string };
  await page.goto('/');
  const goal = page.getByRole('textbox', { name: 'Goal' }), folder = page.getByRole('textbox', { name: /^Project folder/ });
  const outcome = page.locator('#folder-outcome'), reason = page.locator('#folder-reason');
  await goal.fill('Read the refused folder ' + info.project.name);
  await page.getByRole('radio', { name: /^Code change/ }).check();
  // The folder is a Git project, but it tracks a .env file, and the engine's own reason says so.
  await folder.fill(secret);
  await expect(outcome).toHaveText('This folder needs a change');
  await expect(reason).toContainText('Git tracks .env');
  await expect(folder).toHaveAttribute('aria-describedby', 'folder-reason');
  expect(await fits(page)).toBe(true);
  await axe(page);
  await shot(page, info, 'folder-reason');
  await page.getByRole('button', { name: 'Start room' }).click();
  await expect(folder).toBeFocused();
  await expect(folder).toHaveAttribute('aria-invalid', 'true');
  await expect(folder).toHaveAttribute('aria-describedby', 'folder-outcome folder-reason');
  await expect(page.getByRole('heading', { level: 1, name: 'New room' })).toBeVisible();
  expect((await records(page)).rooms.filter((r) => r.flow === 2)).toEqual([]);
  await folder.fill('');
  await expect(reason).toHaveCount(0);
  await expect(outcome).toHaveText('Required for a code change');
  // A written answer needs no folder, so choosing it ends the folder's error.
  await page.getByRole('radio', { name: /^Written answer/ }).check();
  await expect(outcome).toHaveText('');
  await expect(folder).not.toHaveAttribute('aria-invalid', 'true');
  await axe(page);
  // Someone who leaves the form while its folder is looked at has no field to see, so the page they are on says it.
  await page.getByRole('radio', { name: /^Code change/ }).check();
  const looking = await hold(page, 'project_check');
  await folder.fill(plain);
  await page.getByRole('button', { name: 'Start room' }).click();
  if (narrow(info)) await page.getByRole('button', { name: 'Settings' }).click();
  else await page.locator('.rail-foot').getByRole('button', { name: 'Settings' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toBeVisible();
  looking();
  await expect(page.locator('.error-bar')).toHaveText('New room: The room was not started. Choose a Git project folder.');
  await page.getByRole('button', { name: 'Back to new room' }).click();
  await page.getByRole('radio', { name: /^Written answer/ }).check();
  // A folder that was put right outside Converoom is looked at again when the room starts.
  const late = join(plain, 'late-' + info.project.name);
  await folder.fill(late);
  await expect(outcome).toHaveText('That folder does not exist');
  await mkdir(late);
  await page.getByRole('button', { name: 'Start room' }).click();
  await expect(page.locator('.rp-title')).toBeVisible();
  expect((await records(page)).rooms.filter((r) => r.flow === 2)).toHaveLength(1);
  expect(errors).toEqual([]);
});

// P5, the owner's side of sharing. These two sections had no mockup, so each is also saved whole for review.
const whole = async (page: Page, name: string) => {
  const size = page.viewportSize()!;
  await page.setViewportSize({ width: size.width, height: 2000 });
  await page.screenshot({ path: `.artifacts/screenshots/p5-${name}-${size.width}.png` });
  await page.setViewportSize(size);
};
const peopleFold = (page: Page) => page.locator('.fold').filter({ has: page.locator('summary .section-label', { hasText: 'People' }) });

flow('shares a room from its menu, creates a one-use invitation and withdraws it, at desktop and mobile', async ({ page, request, context }, info) => {
  const errors = watch(page), goal = 'Share room ' + info.project.name;
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const { roomId } = await seed(request, { stage: 'plan', goal, written: true });
  await openRoom(page, roomId, goal);
  const fold = peopleFold(page);
  await expect(fold).toHaveCount(0);
  await page.getByRole('button', { name: 'Room actions' }).click();
  await page.getByRole('menuitem', { name: 'Share room' }).click();
  // The fold opens with the invite control, and the focus is in it.
  await expect(fold).toHaveAttribute('open', '');
  const name = fold.getByRole('textbox', { name: 'Name' }), create = fold.getByRole('button', { name: 'Create invitation' });
  await expect(name).toBeFocused();
  // An invitation says where to go: the shared listener's address, beside the room ID.
  await expect(fold.locator('.people-top code')).toHaveText(['https://room.example.ts.net:43319/shared', roomId]);
  // A copy the browser refuses says so in words of the page, not in the browser's.
  await page.evaluate(() => { navigator.clipboard.writeText = () => { Reflect.deleteProperty(navigator.clipboard, 'writeText'); return Promise.reject(new DOMException('Document is not focused.', 'NotAllowedError')); }; });
  await fold.getByRole('button', { name: 'Copy address' }).click();
  await expect(page.locator('.error-bar')).toHaveText('Nothing was copied. Select the text and copy it yourself.');
  await page.getByRole('button', { name: 'Dismiss error' }).click();
  await fold.getByRole('button', { name: 'Copy address' }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('https://room.example.ts.net:43319/shared');
  await fold.getByRole('button', { name: 'Copy room ID' }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(roomId);
  await expect(create).toBeDisabled();
  await name.fill('Lena Fischer');
  await expect(create).toBeEnabled();
  await fold.getByRole('combobox', { name: 'Role' }).selectOption('observer');
  // Enter sends the form, and a second Enter while it is under way sends nothing.
  const inviting = await hold(page, 'membership_invite'), invited = sentOf(page, 'membership_invite');
  await press(page, name);
  await page.keyboard.press('Enter');
  inviting();
  const fresh = fold.getByRole('group', { name: 'New invitation' }), code = fresh.getByTestId('invitation-code');
  await expect(code).toHaveText(/^[\w-]{40,}$/);
  await expect(fresh.locator('.muted')).toHaveText(/^For Lena Fischer · Expires in 0\d:\d\d$/);
  await expect(fold.getByRole('button', { name: 'Invite someone' })).toBeFocused();
  await expect(told(page)).toHaveText('Invitation created');
  expect(invited).toHaveLength(1);
  await fresh.getByRole('button', { name: 'Copy code' }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(await code.innerText());
  await expect(name).toHaveCount(0);
  const row = fold.getByRole('list', { name: 'People' }).getByRole('listitem').filter({ hasText: 'Lena Fischer' });
  await expect(row.locator('.tag')).toHaveText('Observer');
  await expect(row.locator('.state')).toHaveText(/^InvitedExpires in 0\d:\d\d$/);
  await expect(fold.locator('summary .fold-meta')).toHaveText('1 invitation');
  expect((await records(page, roomId)).invitations).toMatchObject([{ displayName: 'Lena Fischer', role: 'observer', status: 'available' }]);
  await fresh.getByRole('button', { name: 'One-use code' }).click();
  await expect(openTips(page)).toHaveText('Shown once. It stops working after ten minutes, when it is used, or when you withdraw it.', seen);
  await page.keyboard.press('Escape');
  expect(await fits(page)).toBe(true);
  await axe(page);
  await whole(page, 'share');
  await fresh.getByRole('button', { name: 'Hide' }).click();
  await expect(code).toHaveCount(0);
  // Withdrawing acts in place. The fold stays, since the room has been shared.
  await row.getByRole('group', { name: 'Lena Fischer' }).getByRole('button', { name: 'Withdraw' }).click();
  await expect(row).toHaveCount(0);
  await expect(fold.locator('summary')).toBeFocused();
  await expect(told(page)).toHaveText('Invitation withdrawn');
  expect((await records(page, roomId)).invitations).toMatchObject([{ status: 'revoked' }]);
  await expect(fold.locator('summary .fold-meta')).toHaveText('');
  // A code that is still shown leaves with its invitation.
  await fold.getByRole('button', { name: 'Invite someone' }).click();
  await name.fill('Lena Fischer');
  const again = await hold(page, 'membership_invite');
  await name.press('Enter');
  // The form is as it was after a visit elsewhere, with its working button, and closes once the code is there.
  await openSettings(page, info);
  await openRoomFromList(page, info, goal);
  await expect(name).toHaveValue('Lena Fischer');
  await expect(name).not.toBeFocused();
  await expect(name).toHaveCSS('cursor', 'progress');
  await expect(create).toHaveAttribute('aria-busy', 'true');
  again();
  await expect(code).toHaveText(/^[\w-]{40,}$/);
  await expect(name).toHaveCount(0);
  // The code is shown only once, so it is in sight when the room is opened again.
  await openSettings(page, info);
  await openRoomFromList(page, info, goal);
  await expect(code).toBeVisible();
  await row.getByRole('group', { name: 'Lena Fischer' }).getByRole('button', { name: 'Withdraw' }).click();
  await expect(row).toHaveCount(0);
  await expect(code).toHaveCount(0);
  await fold.getByRole('button', { name: 'Invite someone' }).click();
  await expect(name).toBeFocused();
  await fold.getByRole('button', { name: 'Cancel' }).click();
  await expect(name).toHaveCount(0);
  await expect(fold.getByRole('button', { name: 'Invite someone' })).toBeFocused();
  await page.reload();
  await expect(fold).toHaveCount(1);
  await axe(page);
  expect(errors).toEqual([]);
});

flow('shows the people of a shared room with their agents and consent, confirms one and removes one once asked, at desktop and mobile', async ({ page, request }, info) => {
  const errors = watch(page), goal = 'People ' + info.project.name;
  const { roomId } = await seed(request, { stage: 'plan', goal, written: true, people: true });
  await openRoom(page, roomId, goal);
  const fold = peopleFold(page), meta = fold.locator('summary .fold-meta');
  await expect(meta).toHaveText('2 people · 1 invitation · 1 file');
  await fold.locator('summary').click();
  const list = fold.getByRole('list', { name: 'People' }), person = (who: string) => list.getByRole('listitem').filter({ hasText: who });
  const mira = person('Mira Okafor'), tomas = person('Tomas Reyes'), lena = person('Lena Fischer');
  await expect(mira.locator('.tag')).toHaveText('Participant');
  await expect(mira.locator('.state')).toHaveText('Active');
  await mira.locator('.tag').click();
  await expect(openTips(page)).toHaveText('ID fixture-owner-1-' + roomId + ', join number 1', seen);
  await page.keyboard.press('Escape');
  // Her agent's seat, and the standing consent she gave for it.
  await expect(mira.locator('.review-line')).toHaveText('Mira\'s Codex3 turns · 60 s each · asked by you');
  await expect(tomas.locator('.tag')).toHaveText('Observer');
  await expect(tomas.locator('.state')).toHaveText('Needs you');
  await expect(tomas.getByRole('button', { name: 'Recovery code' })).toHaveCount(0);
  await expect(lena.locator('.state')).toHaveText(/^InvitedExpires in 0\d:\d\d$/);
  const files = fold.getByRole('list', { name: 'Shared files' }).getByRole('listitem');
  await expect(files).toHaveCount(1);
  await expect(files.first().locator('.person-head')).toContainText('review.mdYou44 bytes');
  await files.first().getByRole('button', { name: 'Read' }).click();
  await expect(files.first().locator('.file-text')).toContainText('Keep the early script small.');
  expect(await fits(page)).toBe(true);
  await axe(page);
  await whole(page, 'people');
  await files.first().getByRole('button', { name: 'Hide' }).click();
  await expect(files.first().locator('.file-text')).toHaveCount(0);

  // Confirming is taken back by removing, so it acts in place. Someone else could have used the code, so what to check first is on the page.
  await expect(tomas.locator('.person-check')).toHaveText('Check that this is what they see before you confirm them.');
  await expect(tomas.locator('.paths')).toHaveText('ID fixture-owner-2-' + roomId + 'Join number 1');
  await expect(mira.locator('.paths')).toHaveCount(0);
  const confirm = tomas.getByRole('group', { name: 'Tomas Reyes' }).getByRole('button', { name: 'Confirm' });
  await confirm.hover();
  await expect(openTips(page)).toHaveText('Lets them into the room. It does not let their agents run.', seen);
  await confirm.click();
  await expect(tomas.locator('.state')).toHaveText('Active');
  await expect(fold.locator('summary')).toBeFocused();
  await expect(told(page)).toHaveText('Tomas Reyes confirmed');
  // Removing a person cannot be taken back, so it asks in the modal dialog.
  const remove = mira.getByRole('button', { name: 'Remove' }), dialog = page.getByRole('alertdialog');
  await remove.click();
  await expect(dialog).toHaveText(/^Remove Mira Okafor from this room\?\s*Work their agents have running stays uncertain until their machine confirms it stopped\./);
  expect(await dialog.evaluate((d) => d.matches(':modal'))).toBe(true);
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await axe(page);
  await page.keyboard.press('Escape');
  await expect(remove).toBeFocused();
  expect((await records(page, roomId)).members.find((m) => m.displayName === 'Mira Okafor')).toMatchObject({ status: 'active' });
  await remove.click();
  await dialog.getByRole('button', { name: 'Remove' }).click();
  await expect(mira.locator('.state')).toHaveText('Removed');
  await expect(mira.getByRole('button', { name: 'Remove' })).toHaveCount(0);
  await expect(mira.locator('.review-line')).toHaveCount(0);
  await expect(meta).toHaveText('1 person · 1 invitation · 1 file');
  expect((await records(page, roomId)).members.find((m) => m.displayName === 'Mira Okafor')).toMatchObject({ status: 'revoked' });
  // A recovery code is a new one-use code for someone already in the room.
  await tomas.getByRole('button', { name: 'Recovery code' }).click();
  await expect(fold.getByTestId('invitation-code')).toHaveText(/^[\w-]{40,}$/);
  await expect(meta).toHaveText('1 person · 2 invitations · 1 file');
  await expect(list.locator('.state').filter({ hasText: 'Recovery code' })).toHaveCount(1);

  // A shared file cannot be changed, so sharing asks too.
  await fold.getByRole('button', { name: 'Share a file' }).click();
  const add = fold.getByRole('group', { name: 'Share a file' });
  await expect(add.getByRole('textbox', { name: 'File name' })).toBeFocused();
  await add.getByRole('textbox', { name: 'File name' }).fill('notes.md');
  await add.getByRole('textbox', { name: 'Text' }).fill('Measure memory too.');
  await press(page, add.getByRole('button', { name: 'Cancel' }));
  await expect(fold.getByRole('button', { name: 'Share a file' })).toBeFocused();
  await page.keyboard.press('Enter');
  // Cancel drops what was typed.
  await expect(add.getByRole('textbox', { name: 'Text' })).toHaveValue('');
  await add.getByRole('textbox', { name: 'Text' }).fill('Measure memory too.');
  await add.getByRole('textbox', { name: 'Text' }).press('Control+Enter');
  await expect(dialog).toHaveText(/^Share notes\.md \(19 bytes\) with everyone in this room\?\s*It cannot be changed afterwards\./);
  // The form keeps still while the file is shared, also after its page was left and opened again.
  let share = () => {};
  const gate = new Promise<void>((resolve) => { share = resolve; });
  await page.route('**/api/artefacts', async (route) => {
    await gate;
    await route.fallback();
  });
  await dialog.getByRole('button', { name: 'Share', exact: true }).click();
  if (narrow(info)) await page.getByRole('button', { name: 'All rooms' }).click();
  await page.getByRole('complementary', { name: 'Rooms' }).getByRole('button', { name: /^Settings/ }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toBeVisible();
  await openRoomFromList(page, info, goal);
  await expect(add.getByRole('textbox', { name: 'Text' })).toBeVisible();
  await expect(add.getByRole('textbox', { name: 'Text' })).toHaveValue('Measure memory too.');
  await expect(add.getByRole('textbox', { name: 'Text' })).toHaveAttribute('readonly', '');
  await expect(add.getByRole('button', { name: 'Share', exact: true })).toHaveAttribute('aria-busy', 'true');
  share();
  await expect(files).toHaveCount(2);
  await expect(add).toHaveCount(0);
  await expect(meta).toHaveText('1 person · 2 invitations · 2 files');
  await axe(page);
  expect(errors).toEqual([]);
});

flow('backs up from Settings to the backups folder and to a chosen one, and shows the command that restores it, at desktop and mobile', async ({ page, request, context }, info) => {
  const errors = watch(page), sent = sentOf(page, 'backup_request');
  const { elsewhere } = await (await request.get(CONTROL + '/folders')).json() as { elsewhere: string };
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto('/?view=settings');
  const backups = page.getByRole('region', { name: 'Backups' }), now = backups.getByRole('button', { name: 'Back up now' }), away = backups.getByRole('button', { name: 'Back up to a folder' });
  await expect(backups.locator('.set-row')).toHaveText(['No backup yet']);
  await expect(backups.locator('.quiet-line')).toHaveText('A backup is private and not encrypted, and one on this disk does not help when the disk fails.');
  await axe(page);

  await now.click();
  await expect(backups.getByRole('status').first()).toHaveText('Backed up');
  const saved = async () => (await records(page)).about.backup as unknown as { path: string; at: number; restore: string };
  const own = await saved(), rows = backups.locator('.set-row');
  expect(own.path.startsWith((await records(page)).about.dataDir!)).toBe(true);
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toContainText('Last backup');
  await expect(rows.nth(0)).toContainText(/\d\d\/\d\d\/\d{4}, \d\d:\d\d [ap]m/i);
  await expect(rows.nth(0).locator('code')).toHaveText(own.path);
  await expect(rows.nth(1).locator('code')).toHaveText(own.restore);
  await backups.getByRole('button', { name: 'Restore', exact: true }).click();
  await expect(openTips(page)).toHaveText('Stop Converoom with converoom stop, then run this in a terminal. Rooms that are here by then move to the backups folder first. ' +
    'Your agents need connecting again afterwards.', seen);
  await page.keyboard.press('Escape');
  await backups.getByRole('button', { name: 'Copy restore command' }).click();
  await expect(backups.getByText('Restore command copied')).toBeAttached();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(own.restore);
  expect(await fits(page)).toBe(true);
  await axe(page);
  await shot(page, info, 'settings-backups');

  // The chooser opens on the computer, so its answer is stood in for: cancelled, a folder that has gone, then one outside the data folder.
  let picked: Record<string, unknown> = { cancelled: true };
  await page.route('**/api/commands', (route) => (route.request().postDataJSON() as { name: string }).name === 'folder_pick' ? route.fulfill({ json: { result: picked } }) : route.fallback());
  await away.click();
  await expect(away).toBeEnabled();
  expect(sent).toEqual([{}]);
  picked = { path: join(elsewhere, 'unplugged') };
  await away.click();
  await expect(page.locator('.error-bar')).toContainText(`There is no folder at ${join(elsewhere, 'unplugged')}. Choose another folder.`);
  await expect(rows.nth(0).locator('code')).toHaveText(own.path);
  await axe(page);
  await shot(page, info, 'settings-backups-refused');
  picked = { path: elsewhere };
  await away.click();
  await expect.poll(async () => (await saved()).path.startsWith(join(elsewhere, 'converoom-backup-'))).toBe(true);
  await expect(page.locator('.error-bar')).toHaveCount(0);
  await expect(rows.nth(0).locator('code')).toHaveText((await saved()).path);
  expect(sent.slice(1)).toEqual([{ folder: join(elsewhere, 'unplugged') }, { folder: elsewhere }]);
  await page.reload();
  await expect(rows.nth(0).locator('code')).toHaveText((await saved()).path);

  // What the page made is a backup the command line restores.
  const target = await mkdtemp(join(tmpdir(), 'converoom-restored-'));
  try {
    expect((await restore((await saved()).path, target, false))[0]).toMatch(/^Restored \d+ rooms? from /);
    expect(await readdir(target)).toContain('converoom2.sqlite');
  } finally { await rm(target, { recursive: true, force: true }); }
  expect(errors).toEqual([]);
});

flow('says why a room was closed when the event that closed it does, at desktop and mobile', async ({ page, request }, info) => {
  const errors = watch(page), goal = 'Closed by a restore ' + info.project.name, { roomId } = await seed(request, { stage: 'build', goal });
  const reason = 'Restored from a backup that was made while this room was still open. The agents\' working copies are not in a backup, so the room could not go on';
  expect((await request.post(CONTROL + '/close', { data: { roomId, reason } })).ok()).toBe(true);
  await openRoom(page, roomId, goal);
  await expect(chips(page)).toHaveText(['Closed']);
  await expect(page.locator('.closed-why')).toHaveText(reason);
  expect(await fits(page)).toBe(true);
  await axe(page);
  await shot(page, info, 'closed-why');
  // The owner's own Close room gives no reason, and then nothing is said.
  const other = await seed(request, { stage: 'build', goal: goal + ' two' });
  expect((await request.post(CONTROL + '/close', { data: { roomId: other.roomId } })).ok()).toBe(true);
  await openRoom(page, other.roomId, goal + ' two');
  await expect(chips(page)).toHaveText(['Closed']);
  await expect(page.locator('.closed-why')).toHaveCount(0);
  expect(errors).toEqual([]);
});

flow('lists the connections in Settings with their state and budget and works each action, at desktop and mobile', async ({ page, request }, info) => {
  const errors = watch(page), goal = 'Connections ' + info.project.name;
  const { roomId: copyId, chat: chatId } = await (await request.post(CONTROL + '/connections')).json() as { roomId: string; chat: string };
  await seed(request, { stage: 'plan', goal });
  await page.goto('/?view=settings');
  const section = page.getByRole('region', { name: 'Connections' }), rows = section.locator('.conn');
  const row = (agent: string) => rows.filter({ has: page.locator('.who', { hasText: new RegExp('^' + agent + '$') }) });
  // A removed connection can do nothing more, so it is not listed.
  await expect(rows.locator('.who')).toHaveText(['Codex', 'Claude Code', 'OpenCode', 'Cursor']);
  const chat = row('Codex'), managed = row('Claude Code');
  await expect(chat.locator('.person-head .state')).toHaveText('Connected');
  await expect(chat.locator('.paths')).toHaveText('https://room.example.ts.net:43319Room room-a1b2c3d4');
  await expect(chat.getByRole('button', { name: 'Joins from its own chat' })).toBeVisible();
  await expect(chat.locator('.record code')).toHaveText('converoom connect codex --remote-connection ' + chatId);
  await expect(managed.locator('.review-line').first()).toHaveText(/^Started by Converoom\s*5 turns · 120 s each$/, seen);
  // P5: his standing consent for that room sits under the connection whose agent Converoom starts, and under no other.
  const standing = section.getByRole('group', { name: 'Standing consent' });
  await expect(standing).toHaveCount(1);
  await expect(managed.getByRole('checkbox', { name: 'My agent takes its turns without asking' })).not.toBeChecked();
  await expect(standing.locator('.records dt')).toHaveText(['On this computer', 'In the room'], { ...seen, ignoreCase: true });
  await expect(standing.locator('.records dd')).toHaveText(['0 of 5 turns used', 'Not allowed to run'], seen);
  await expect(managed.getByRole('button', { name: 'Let Converoom start it' })).toHaveCount(0);
  await expect(row('Cursor').locator('.person-head .state')).toHaveText('Not approved yet');
  await expect(row('Cursor').getByRole('button', { name: 'Refresh' })).toHaveCount(0);
  await row('OpenCode').getByRole('button', { name: 'Interrupted' }).click();
  await expect(openTips(page)).toHaveText('The connection stopped part way. Look at any work it left, disconnect it and connect again. Nothing is retried by itself.', seen);
  await page.keyboard.press('Escape');
  // A turn asked of the owner's agent, and the accepted turn that waits to run, both wait here.
  const proposal = managed.getByRole('region', { name: 'Turn request' }), waiting = managed.getByRole('region', { name: 'Request waiting for you' });
  await expect(proposal.locator('.ask-scope')).toHaveText('Review the cache plan and say what you would change');
  await expect(proposal.locator('.ask-why')).toHaveText("From the room's owner · up to 60 s", seen);
  await expect(proposal.locator('.card-end')).toHaveText(/^Expires in 0\d:\d\d$/);
  await proposal.locator('summary').click();
  await expect(proposal.locator('pre')).toHaveText('The room compares two caches.');
  await expect(waiting.locator('.ask-scope')).toHaveText('Compare the two cache designs in public');
  // Context that the owner's own agent asks to share with that room waits under its connection, and is decided on it.
  const context = chat.getByRole('region', { name: 'Context import waiting for you' });
  await expect(context.getByRole('heading', { name: 'Codex asks to share an earlier conversation' })).toBeVisible();
  await expect(context.locator('.ask-what strong')).toHaveText('Notes for the shared room');
  await expect(context.locator('.card-actions p')).toHaveText('Once approved, everyone in the shared room at https://room.example.ts.net:43319 can read the excerpt and summary.');
  await expect(page).toHaveTitle('(4) Settings · Converoom');
  if (!narrow(info)) await expect(page.getByRole('button', { name: 'Settings. 3 requests from other people\'s rooms need you' })).toHaveText('Settings3');
  else {
    // A narrow window has no Settings in sight, so the way back to the list says what waits there.
    await openRoomFromList(page, info, goal);
    await expect(page.getByRole('button', { name: 'All rooms. 3 requests from other people\'s rooms need you' })).toBeVisible();
    await openSettings(page, info);
    await expect(rows).toHaveCount(4);
  }
  expect(await fits(page)).toBe(true);
  await axe(page);
  await whole(page, 'connections');

  // Allowing the accepted turn is the same grant the old Approvals view sent.
  await waiting.getByRole('button', { name: 'Allow once' }).click();
  await expect(waiting).toHaveCount(0);
  await expect(proposal.getByRole('heading', { name: 'Turn request' })).toBeFocused();
  expect((await records(page, copyId)).permissions.filter((p) => p.roomId === copyId)).toMatchObject([{ status: 'granted' }]);
  // What the agent asks for while that turn runs is named as in a room: the tool and exactly what it is for.
  const turnId = (await records(page, copyId)).turns.find((t) => t.roomId === copyId)!.id;
  expect((await request.post(CONTROL + '/tool-ask', { data: { roomId: copyId, turnId, start: true } })).ok()).toBe(true);
  await expect(waiting.getByRole('heading', { name: 'Claude Code asks to use docs: search' })).toBeVisible();
  await expect(waiting.locator('.ask-why')).toContainText('Search the design docs again');
  await expect(waiting.locator('.card-actions p')).toHaveText(/^If you do not answer in 0[12]:\d\d, Claude Code continues without it\.$/);
  expect(await fits(page)).toBe(true);
  await axe(page);
  await waiting.getByRole('button', { name: 'Deny' }).click();
  await expect(waiting).toHaveCount(0);
  await expect(section.locator('.set-head [role=status]')).toHaveText('Request denied');
  // Approve, Decline, Save and Refresh reach the other person's Converoom, so the server's answer is stood in for here.
  const sent: Array<{ name: string; args: Record<string, unknown> }> = [];
  await page.route('**/api/commands', (route) => {
    const { name, args } = route.request().postDataJSON() as { name: string; args: Record<string, unknown> };
    if (!name.startsWith('remote_')) return route.fallback();
    sent.push({ name, args: { ...args, clientKey: undefined } });
    return route.fulfill({ json: { result: {} } });
  });
  // The card names the agent, and says what approving does not do yet.
  await expect(proposal.getByRole('heading')).toHaveText(/^Turn request for \S/);
  await expect(proposal.locator('.card-actions .start')).toHaveText('Once you approve it, the turn still waits for you to allow it.');
  await proposal.getByRole('button', { name: 'Approve prompt' }).click();
  await proposal.getByRole('button', { name: 'Decline' }).click();
  await chat.getByRole('button', { name: 'Let Converoom start it' }).click();
  const enable = chat.getByRole('group', { name: 'Let Converoom start it' }), turns = enable.getByRole('spinbutton', { name: 'Turns' });
  await expect(turns).toBeFocused();
  await press(page, enable.getByRole('button', { name: 'Cancel' }));
  await expect(chat.getByRole('button', { name: 'Let Converoom start it' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(turns).toBeFocused();
  await expect(turns).toHaveValue('3');
  await expect(enable.getByRole('spinbutton', { name: 'Seconds a turn' })).toHaveValue('60');
  await turns.fill('99');
  await expect(enable.getByRole('button', { name: 'Save' })).toBeDisabled();
  await turns.fill('4');
  await enable.getByRole('spinbutton', { name: 'Seconds a turn' }).fill('90');
  await axe(page);
  // The form and its numbers stay while another page is open.
  await openNewRoom(page, info);
  await openSettings(page, info);
  await expect(turns).toHaveValue('4');
  await expect(enable.getByRole('spinbutton', { name: 'Seconds a turn' })).toHaveValue('90');
  await turns.press('Enter');
  await expect(enable).toHaveCount(0);
  await expect(chat.getByRole('button', { name: 'Let Converoom start it' })).toBeFocused();
  await chat.getByRole('button', { name: 'Refresh' }).click();
  const digest = 'd'.repeat(64);
  await expect.poll(() => sent).toEqual([{ name: 'remote_turn_accept', args: { proposalId: 'proposal-1', digest } }, { name: 'remote_turn_decline', args: { proposalId: 'proposal-1', digest } },
    { name: 'remote_connection_enable', args: { connectionId: chatId, maxTurns: 4, maxTurnMs: 90000 } }, { name: 'remote_refresh', args: { connectionId: chatId } }]);
  await page.unroute('**/api/commands');
  // A room that does not answer is said, though the command itself succeeds.
  await page.route('**/api/commands', (route) => (route.request().postDataJSON()?.name === 'remote_refresh' ? route.fulfill({ json: { result: { status: 'disconnected' } } }) : route.fallback()));
  const refreshing = await hold(page, 'remote_refresh'), form = section.getByRole('group', { name: 'Connect to a room' });
  await chat.getByRole('button', { name: 'Refresh' }).click();
  // A form waits for its own command only.
  await section.getByRole('button', { name: 'Connect', exact: true }).click();
  await form.getByRole('textbox', { name: 'Address' }).fill('https://room.example.ts.net');
  await form.getByRole('button', { name: 'Cancel' }).click();
  await expect(form).toHaveCount(0);
  refreshing();
  await expect(page.locator('.error-bar')).toHaveText(/^The Codex [0-9A-F]{4} connection was not refreshed\. The room does not answer\. Its computer may be off, or you are no longer in the room\.$/);
  await expect(section.locator('.set-head [role=status]')).not.toHaveText('Connected');
  await page.locator('.error-bar').getByRole('button', { name: 'Dismiss error' }).click();
  await expect(page.locator('.error-bar')).toHaveCount(0);
  await page.unroute('**/api/commands');
  // An agent that joins from its own chat takes the turn itself, so its owner can only decline it.
  const wake = () => page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.route('**/api/state*', async (route) => {
    const state = await (await route.fetch()).json() as { remoteProposals: { id: string }[] };
    await route.fulfill({ json: { ...state, remoteProposals: [...state.remoteProposals, { ...state.remoteProposals[0]!, id: 'proposal-2', connectionId: chatId }] } });
  });
  await wake();
  const own = chat.getByRole('region', { name: 'Turn request' }).locator('.card-actions');
  await expect(own.locator('.start')).toHaveText('Codex takes this turn itself, in its own chat.');
  await expect(own.getByRole('button')).toHaveText(['Decline']);
  await axe(page);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  await wake();
  await expect(own).toHaveCount(0);

  // Approving sends the excerpt to the other person's Converoom, so only its command is checked. Declining stays on this computer and runs for real.
  const decided: unknown[] = [];
  await page.route('**/api/commands', (route) => {
    const { name, args } = route.request().postDataJSON() as { name: string; args: Record<string, unknown> };
    if (name !== 'remote_context_decide' || args.approve !== true) return route.fallback();
    decided.push({ name, approve: args.approve, requestId: typeof args.requestId });
    return route.fulfill({ json: { result: {} } });
  });
  await context.getByRole('button', { name: 'Approve' }).click();
  await expect.poll(() => decided).toEqual([{ name: 'remote_context_decide', approve: true, requestId: 'string' }]);
  await expect(context.getByRole('button', { name: 'Approve' })).toBeEnabled();
  await page.unroute('**/api/commands');
  await context.getByRole('button', { name: 'Decline' }).click();
  await expect(context).toHaveCount(0);
  await expect(proposal.getByRole('heading', { name: 'Turn request' })).toBeFocused();
  expect((await records(page)).contextRequests).toMatchObject([{ status: 'declined' }]);
  // Disconnecting removes the room's credentials from this computer, so it asks first. This one runs for real.
  const disconnect = chat.getByRole('button', { name: 'Disconnect' }), dialog = page.getByRole('alertdialog');
  await disconnect.click();
  await expect(dialog).toHaveText(/^Disconnect Codex from this room\?\s*Its credentials are removed from this computer\./);
  expect(await dialog.evaluate((d) => d.matches(':modal'))).toBe(true);
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await axe(page);
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(disconnect).toBeFocused();
  await disconnect.click();
  await dialog.getByRole('button', { name: 'Disconnect' }).click();
  await expect(rows.locator('.who')).toHaveText(['Claude Code', 'OpenCode', 'Cursor']);
  await expect(section.getByRole('heading', { name: 'Connections' })).toBeFocused();
  await expect(section.locator('.set-head [role=status]')).toHaveText('Codex disconnected');
  expect((await records(page)).remoteConnections.find((c) => c.id === chatId)).toMatchObject({ status: 'revoked' });
  expect(errors).toEqual([]);
});

flow('prepares a connection to another person\'s room in Settings, up to the approval in their browser, at desktop and mobile', async ({ page, request }, info) => {
  const errors = watch(page), goal = 'Connect ' + info.project.name;
  await seed(request, { stage: 'plan', goal });
  await page.goto('/?view=settings');
  const section = page.getByRole('region', { name: 'Connections' }), connect = section.getByRole('button', { name: 'Connect', exact: true });
  await expect(section.getByRole('button', { name: 'No one connected' })).toBeVisible();
  await connect.hover();
  await expect(openTips(page)).toContainText('Join the room in its owner\'s Converoom first');
  await connect.click();
  const form = section.getByRole('group', { name: 'Connect to a room' }), origin = form.getByRole('textbox', { name: 'Address' });
  const prepare = form.getByRole('button', { name: 'Prepare connection' });
  await expect(origin).toBeFocused();
  await expect(connect).toHaveCount(0);
  await expect(form.getByRole('combobox', { name: 'Agent' }).locator('option')).toHaveText(['Codex', 'Cursor', 'Claude Code', 'OpenCode', 'Antigravity', 'Kiro', 'Qoder', 'Grok Build']);
  // The address as its owner copies it, which ends in /shared.
  await origin.fill('https://room.example.ts.net:43319/shared');
  await expect(prepare).toBeDisabled();
  await form.getByRole('textbox', { name: 'Room ID' }).fill('room-of-someone-else');
  await expect(prepare).toBeEnabled();
  await form.getByRole('combobox', { name: 'Agent' }).selectOption('claude');
  expect(await fits(page)).toBe(true);
  await axe(page);
  await whole(page, 'connect');
  // The real command listens on port 50181, or a port the system picks, for the approval to come back, and what follows happens
  // in the other person's Converoom. Both are out of reach of this flow, so the server's answers are stood in for.
  const sent: unknown[] = [];
  let refuse = true, answered = Promise.resolve();
  await page.route('**/api/commands', async (route) => {
    const { name, args } = route.request().postDataJSON() as { name: string; args: Record<string, unknown> };
    if (name !== 'remote_connection_prepare') return route.fallback();
    sent.push({ ...args, clientKey: undefined });
    await answered;
    if (refuse) return route.fulfill({ status: 400, json: { error: { code: 'remote_setup', message: 'A private HTTPS origin is required' } } });
    return route.fulfill({ json: { result: { connectionId: 'prepared-1', authorizationUrl: 'https://room.example.ts.net:43319/shared/authorize?request=fixture', storage: 'private files' } } });
  });
  await prepare.click();
  await expect(page.locator('.error-bar')).toContainText('A private HTTPS origin is required');
  await expect(origin).toHaveValue('https://room.example.ts.net:43319/shared');
  refuse = false;
  await origin.press('Enter');
  const approve = section.getByRole('link', { name: 'Approve room connection' });
  await expect(approve).toHaveAttribute('href', 'https://room.example.ts.net:43319/shared/authorize?request=fixture');
  await expect(approve).toHaveAttribute('target', '_blank');
  await expect(approve).toHaveAttribute('rel', 'noreferrer');
  await expect(form).toHaveCount(0);
  await expect(approve).toBeFocused();
  expect(sent.at(-1)).toEqual({ origin: 'https://room.example.ts.net:43319', remoteRoomId: 'room-of-someone-else', product: 'claude' });
  // The link stays while another page is open.
  const list = async () => { if (narrow(info)) await page.getByRole('button', { name: 'All rooms' }).click(); };
  await list();
  await page.getByRole('button', { name: 'New room' }).click();
  await expect(approve).toHaveCount(0);
  await list();
  await page.getByRole('complementary', { name: 'Rooms' }).getByRole('button', { name: /^Settings/ }).click();
  await expect(approve).toBeVisible();
  // It also stays when another connection is begun and dropped.
  await connect.click();
  await form.getByRole('button', { name: 'Cancel' }).click();
  await expect(approve).toBeVisible();
  // The pointer may already rest on the link, where the form's button was, so it leaves first and comes back.
  await page.mouse.move(1, 1);
  await approve.scrollIntoViewIfNeeded();
  await page.waitForTimeout(400);
  await approve.hover();
  await expect(openTips(page)).toHaveText('Opens the room owner\'s Converoom, where you allow this connection. Its credentials are kept in private files on this computer.', seen);
  await axe(page);
  await section.getByRole('button', { name: 'Hide' }).click();
  await expect(approve).toHaveCount(0);
  // The link takes the focus from the form it replaces, not from someone who went on to another setting.
  let answer = () => {};
  answered = new Promise<void>((resolve) => { answer = resolve; });
  await connect.click();
  // The form starts empty again after a connection was prepared.
  await expect(origin).toHaveValue('');
  await expect(prepare).toBeDisabled();
  await origin.fill('https://room.example.ts.net:43319');
  await form.getByRole('textbox', { name: 'Room ID' }).fill('another-room');
  await prepare.click();
  // The form stays with what was entered while its command runs, also after a visit elsewhere.
  await openNewRoom(page, info);
  await openSettings(page, info);
  await expect(origin).toHaveValue('https://room.example.ts.net:43319');
  await expect(prepare).toHaveAttribute('aria-busy', 'true');
  const dark = page.getByRole('group', { name: 'Theme' }).getByRole('button', { name: 'Dark' });
  await dark.focus();
  answer();
  await expect(approve).toHaveCount(1);
  await expect(dark).toBeFocused();
  await page.unroute('**/api/commands');
  await section.getByRole('button', { name: 'Hide' }).click();
  await connect.click();
  await form.getByRole('button', { name: 'Cancel' }).click();
  await expect(form).toHaveCount(0);
  await expect(connect).toBeFocused();
  // Beside the link stands which connection it is for, as in that connection's row, and it leaves once the connection is approved.
  let status = 'authorizing';
  await page.route('**/api/state*', async (route) => {
    const response = await route.fetch(), body = await response.json() as { remoteConnections: Array<Record<string, unknown>> };
    body.remoteConnections.push({ id: 'prepared-1', origin: 'https://room.example.ts.net:43319', remoteRoomId: 'room-of-someone-else', generation: 0, status, product: 'claude', mode: 'polling', cursor: 0, updatedAt: 1 });
    await route.fulfill({ response, json: body });
  });
  await page.route('**/api/commands', (route) => (route.request().postDataJSON()?.name === 'remote_connection_prepare'
    ? route.fulfill({ json: { result: { connectionId: 'prepared-1', authorizationUrl: 'https://room.example.ts.net:43319/shared/authorize?request=fixture', storage: 'private files' } } }) : route.fallback()));
  await connect.click();
  // The form starts empty again, with the first agent.
  await expect(form.getByRole('combobox', { name: 'Agent' })).toHaveValue('codex');
  await origin.fill('https://room.example.ts.net:43319');
  await form.getByRole('textbox', { name: 'Room ID' }).fill('room-of-someone-else');
  await prepare.click();
  const code = section.locator('.conn .person-head code').first();
  await expect(section.locator('.record').filter({ has: page.getByRole('link', { name: 'Approve room connection' }) })).toContainText('For Claude Code ' + (await code.textContent()));
  expect(await fits(page)).toBe(true);
  await axe(page);
  await whole(page, 'connect-approve');
  status = 'connected';
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(approve).toHaveCount(0);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  expect(errors).toEqual([]);
});

flow('shows a paused room\'s plan with its timer standing still and takes decisions again once resumed, at desktop and mobile', async ({ page, request }, info) => {
  const errors = watch(page), goal = 'Paused plan ' + info.project.name;
  const { roomId } = await seed(request, { stage: 'plan', goal, timerMs: 900000, paused: true });
  await openRoom(page, roomId, goal);
  await expect(chips(page)).toHaveText(['Paused']);
  expect((await records(page, roomId)).plans[0]).toMatchObject({ heldByPause: true });
  // The pause holds the timer. It is not the owner's hold, so no comment box opens, and no decision is offered until Resume.
  const card = page.getByRole('region', { name: 'Plan waiting for you' });
  await expect(card.locator('.card-head .status')).toHaveCount(0);
  await expect(card.locator('.clock').first()).toHaveText('Timer paused');
  await expect(card.getByRole('textbox', { name: 'What should change' })).toHaveCount(0);
  for (const name of ['Approve plan', 'Send back', 'Wait for me']) await expect(card.getByRole('button', { name })).toHaveCount(0);
  await expect(card.locator('.rows > li')).toHaveCount(2);
  if (!narrow(info)) await expect(page.getByRole('complementary', { name: 'Rooms' }).locator('.rail-row .state')).toHaveText(['Paused']);
  expect(await fits(page)).toBe(true);
  await axe(page);
  await shot(page, info, 'plan-paused');
  await page.getByRole('button', { name: 'Resume' }).click();
  await expect(chips(page)).toHaveText(['Needs you']);
  await expect(card.getByRole('button', { name: /^Approves itself in 1[34]:\d\d$/ })).toBeVisible();
  await expect(card.getByRole('textbox', { name: 'What should change' })).toHaveCount(0);
  const plan = (await records(page, roomId)).plans[0]!;
  expect([plan.heldAt, plan.heldByPause]).toEqual([undefined, undefined]);
  await card.getByRole('button', { name: 'Approve plan' }).click();
  await expect(chips(page)).toHaveText(['Building']);
  expect(errors).toEqual([]);
});

flow('shows a room an agent opened from its chat, keeps the chat out of the team and answers its request to be woken, at desktop and mobile', async ({ page, request }, info) => {
  const errors = watch(page), goal = 'Chat room ' + info.project.name;
  const { roomId } = await seed(request, { stage: 'discuss', goal, chat: true, wake: true });
  await openRoom(page, roomId, goal);
  await expect(page.locator('.rp-head')).toContainText('Opened from Claude Code chat');
  // The chat sits in the room as an observer, so the team is the three agents that Converoom starts.
  await expect(page.locator('.team').getByRole('button')).toHaveText([/^Claude Code/, /^Codex/, /^OpenCode/]);
  await expect(page.locator('.team')).not.toContainText('chat');
  await expect(chips(page)).toHaveText(['Discussing', '1 request']);
  const card = page.getByRole('region', { name: 'Request waiting for you' });
  await expect(card.getByRole('heading', { name: 'Claude Code chat asks to be woken' })).toBeVisible();
  await expect(card.locator('.ask-scope')).toHaveText('Claude Code session fixture-session');
  await expect(card.locator('.ask-why')).toHaveText('Let Converoom wake the Claude Code session in seat Claude Code chat when its inbox has something new');
  await expect(card.locator('.card-actions p')).toHaveText(/^If you do not answer in 5\d:\d\d, the request ends\.$/);
  // What the runtime tells the chat is not part of the discussion.
  const talk = page.getByRole('region', { name: 'Discussion' });
  await expect(talk.locator('.entry')).toHaveCount(4);
  await expect(talk).not.toContainText('A notice for the chat');
  expect((await records(page, roomId)).events.some((e) => e.type === 'room.notice')).toBe(true);
  expect(await fits(page)).toBe(true);
  await axe(page);
  await shot(page, info, 'chat-room');
  // One width allows the request and the other denies it: both are the grant and the denial the old Approvals view sent.
  await card.getByRole('button', { name: narrow(info) ? 'Deny' : 'Allow once' }).click();
  await expect(card).toHaveCount(0);
  await expect(chips(page)).toHaveText(['Discussing']);
  const state = await records(page, roomId);
  expect(state.permissions.find((p) => p.action === 'seat_attach')).toMatchObject({ status: narrow(info) ? 'denied' : 'granted' });
  expect(state.seats.filter((s) => s.roomId === roomId && s.role === 'observer')).toMatchObject([{ name: 'Claude Code chat', mode: 'polling' }]);
  // The next room starts from this room's team, without the chat.
  if (narrow(info)) await page.getByRole('button', { name: /^All rooms/ }).click();
  await page.getByRole('button', { name: 'New room' }).click();
  await expect(page.getByRole('combobox', { name: 'Saved teams' })).toHaveValue('last');
  const agents = page.locator('.team-row select.agent');
  await expect(agents).toHaveCount(3);
  for (const [i, product] of ['claude', 'codex', 'opencode'].entries()) await expect(agents.nth(i)).toHaveValue(product);
  expect(errors).toEqual([]);
});

flow('decides an agent\'s context import on its room\'s page, where it counts as a request, at desktop and mobile', async ({ page, request }, info) => {
  const errors = watch(page), quiet = 'Quiet room ' + info.project.name, goal = 'Context ' + info.project.name;
  const other = await seed(request, { stage: 'discuss', goal: quiet });
  const { roomId } = await seed(request, { stage: 'build', goal, context: true });
  // From another room, the rooms list and the back arrow say that this room waits.
  await openRoom(page, other.roomId, quiet);
  if (narrow(info)) await expect(page.getByRole('button', { name: 'All rooms. 1 other room needs you' })).toBeVisible();
  else await expect(page.getByRole('complementary', { name: 'Rooms' }).locator('.rail-row').filter({ hasText: goal }).locator('.state')).toHaveText('Building · 1 request');
  await expect(page).toHaveTitle('(1) ' + quiet + ' · Converoom');
  await openRoom(page, roomId, goal);
  await expect(chips(page)).toHaveText(['Building', '1 request']);
  const card = page.getByRole('region', { name: 'Context import waiting for you' });
  await expect(card.getByRole('heading', { name: 'Codex asks to share an earlier conversation' })).toBeVisible();
  await expect(card.locator('.ask-what')).toHaveText(/^Agent notesCache decisions from my chatFrom Codex · \d+ bytes$/);
  await expect(card.locator('.card-end')).toHaveText(/^Expires in 5\d:\d\d$/);
  await expect(card.locator('.card-actions p')).toHaveText('Once approved, agents in this room can read the excerpt and attach it with @.');
  await expect(page.locator('.team').getByRole('button', { name: /Codex/ })).toContainText('waits for you');
  // The excerpt is read on request, already redacted. One that did not load says why and loads at the next try.
  let away = true;
  await page.route('**/api/commands', (route) => (away && (route.request().postDataJSON() as { name: string }).name === 'session_context_request_get' ? route.abort() : route.fallback()));
  await card.locator('summary').click();
  await expect(card.getByRole('alert')).toHaveText('The excerpt did not load. Converoom does not answer. Check that it is running.Try again');
  // Once the bar says why, the card does not, also after Converoom answers again.
  await page.route('**/api/state*', (route) => route.abort());
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.locator('.page > .error-bar')).toHaveText(AWAY);
  await expect(card.getByRole('alert')).toHaveText('The excerpt did not load.Try again');
  await page.unroute('**/api/state*');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.locator('.page > .error-bar')).toHaveCount(0);
  await expect(card.getByRole('alert')).toHaveText('The excerpt did not load.Try again');
  away = false;
  await card.getByRole('button', { name: 'Try again' }).click();
  await expect(card.getByRole('alert')).toHaveCount(0);
  const excerpt = card.getByLabel('Excerpt of Agent notes');
  await expect(excerpt).toContainText('use write-through');
  await expect(excerpt).not.toContainText('sk-fixture-secret-12345');
  await card.getByRole('button', { name: 'Decline' }).hover();
  await expect(openTips(page)).toHaveText('Nothing from this request reaches the room, and its excerpt is deleted from this computer.', seen);
  expect(await fits(page)).toBe(true);
  await axe(page);
  await shot(page, info, 'context-request');
  // One width approves and the other declines, with the command and arguments the old Approvals view sent.
  const approve = !narrow(info), sent: unknown[] = [];
  page.on('request', (r) => { if (new URL(r.url()).pathname === '/api/commands' && r.postDataJSON()?.name === 'session_context_decide') sent.push({ ...r.postDataJSON().args, clientKey: undefined }); });
  const requestId = String((await records(page, roomId)).contextRequests[0]!.id);
  await card.getByRole('button', { name: approve ? 'Approve' : 'Decline' }).click();
  await expect(card).toHaveCount(0);
  await expect(chips(page)).toHaveText(['Building']);
  expect(sent).toEqual([{ requestId, approve }]);
  const state = await records(page, roomId);
  expect(state.contextRequests).toMatchObject([{ id: requestId, status: approve ? 'approved' : 'declined' }]);
  expect(state.contexts.map((c) => c.title)).toEqual(approve ? ['Agent notes'] : []);
  expect(errors).toEqual([]);
});

// Commands of one name that the page sends, without the key each write carries.
flow('allows a connected tool for the rest of the room and forgets it under Allowed tools, at desktop and mobile', async ({ page, request }, info) => {
  const errors = watch(page), goal = 'Tool ' + info.project.name;
  const { roomId, turnId } = await seed(request, { stage: 'build', goal, ask: true, tool: true });
  const again = async () => ((await (await request.post(CONTROL + '/tool-ask', { data: { roomId, turnId } })).json()) as { status: string }).status;
  await openRoom(page, roomId, goal);
  await expect(chips(page)).toHaveText(['Building', '1 request']);
  const card = page.getByRole('region', { name: 'Request waiting for you' });
  await expect(card.getByRole('heading', { name: 'Codex asks to use docs: search' })).toBeVisible();
  await expect(card.locator('.ask-scope')).toHaveText('mcp__docs__search');
  await expect(card.locator('.ask-why')).toContainText('Search the design docs');
  // A connected tool has a third answer, and Allow once stays the one red action.
  await expect(card.locator('.card-actions button')).toHaveText(['Always allow in this room', 'Deny', 'Allow once']);
  await expect(card.locator('.card-actions .primary')).toHaveText(['Allow once']);
  const allowed = page.locator('.fold').filter({ hasText: 'Allowed tools' });
  await expect(allowed).toHaveCount(0);
  const remember = card.getByRole('button', { name: 'Always allow in this room' });
  await remember.hover();
  await expect(openTips(page)).toHaveText('Later requests from this agent for mcp__docs__search run without asking in this room. You can take this back under Allowed tools.', seen);
  expect(await fits(page)).toBe(true);
  await axe(page);
  await shot(page, info, 'tool-request');
  // The grant is the one the old dialog sent with its checkbox ticked.
  const grants = sentOf(page, 'permission_grant'), asked = (await records(page, roomId)).permissions[0]!;
  await remember.click();
  await expect(card).toHaveCount(0);
  await expect(chips(page)).toHaveText(['Building']);
  expect(grants).toEqual([{ requestId: asked.id, scopeDigest: asked.scopeDigest, remember: true }]);
  let state = await records(page, roomId);
  expect(state.permissions.find((q) => q.id === asked.id)).toMatchObject({ status: 'granted' });
  expect(state.toolRules).toMatchObject([{ roomId, product: 'codex', tool: 'mcp__docs__search', requestId: asked.id }]);
  // The engine now grants the agent's next request for that tool itself, so no card comes.
  expect(await again()).toBe('granted');
  await page.reload();
  await expect(chips(page)).toHaveText(['Building']);
  await expect(card).toHaveCount(0);

  // What is allowed shows in its own fold, and Forget takes it back.
  await expect(allowed.locator('.fold-meta')).toHaveText('1 tool');
  await allowed.locator('summary').click();
  await expect(allowed.locator('.tool-row code')).toHaveText(['mcp__docs__search']);
  await expect(allowed.locator('.tool-row .muted')).toHaveText(['Codex']);
  const forget = allowed.getByRole('button', { name: 'Forget' });
  await forget.hover();
  await expect(openTips(page)).toHaveText('The next request for this tool waits for you again.', seen);
  expect(await fits(page)).toBe(true);
  await axe(page);
  await shot(page, info, 'allowed-tools');
  const forgotten = sentOf(page, 'tool_forget');
  await forget.click();
  await expect(page.locator('.rp-actions [role=status]')).toHaveText('mcp__docs__search is no longer allowed');
  await expect(allowed).toHaveCount(0);
  expect(forgotten).toEqual([{ roomId, product: 'codex', tool: 'mcp__docs__search' }]);
  state = await records(page, roomId);
  expect(state.toolRules).toEqual([]);
  // The next request for it waits for the owner again.
  expect(await again()).toBe('pending');
  await page.reload();
  await expect(chips(page)).toHaveText(['Building', '1 request']);
  await expect(card.locator('.ask-why')).toContainText('Search the design docs again');

  // A request for a file is asked each time: it has no third answer.
  const file = await seed(request, { stage: 'build', goal: goal + ' file', ask: true });
  await openRoom(page, file.roomId, goal + ' file');
  await expect(card.locator('.card-actions button')).toHaveText(['Deny', 'Allow once']);
  expect(errors).toEqual([]);
});

flow('stops an agent that has not confirmed its stop, confirms a stop Converoom cannot prove and releases a copy that stayed reserved, at desktop and mobile', async ({ page, request }, info) => {
  const errors = watch(page), goal = 'Stuck ' + info.project.name;
  const parts = page.getByRole('region', { name: 'Parts' }), part = parts.locator('.rows > li').first(), label = part.locator('summary .state');
  const stop = part.getByRole('button', { name: 'Stop agent' }), leave = part.getByRole('button', { name: 'Leave out' }), release = part.getByRole('button', { name: 'Release copy' });
  const dialog = page.getByRole('alertdialog');
  const held = 'Its files stay locked until then.';

  // Asked to stop ten seconds ago and no answer: the part says so and offers to end the agent's process.
  const stopping = await seed(request, { stage: 'build', goal, stuck: 'stopping' });
  await openRoom(page, stopping.roomId, goal);
  await expect(label).toHaveText('Stop not confirmed');
  await expect(part.locator('details')).toHaveAttribute('open', '');
  await expect(part.locator('.row-actions button')).toHaveText(['Stop agent']);
  await expect(part.locator('.row-body')).not.toContainText(held);
  await stop.hover();
  await expect(openTips(page)).toHaveText('Ends this agent\'s process on this computer. The work it has done stays in its copy of the project.', seen);
  expect(await fits(page)).toBe(true);
  await axe(page);
  await shot(page, info, 'stop-agent');
  // This fixture runs no agents, so the engine's answer is stood in for here. What is checked is the command and what it names.
  const stops: unknown[] = [];
  await page.route('**/api/commands', (route) => {
    const { name, args } = route.request().postDataJSON() as { name: string; args: Record<string, unknown> };
    if (name !== 'managed_stop') return route.fallback();
    stops.push({ ...args, clientKey: undefined });
    return route.fulfill({ json: { result: { confirmed: true, status: 'cancelled' } } });
  });
  await stop.click();
  await expect.poll(() => stops).toEqual([{ roomId: stopping.roomId, turnId: stopping.turnId }]);
  await expect(stop).toBeEnabled();
  await page.unroute('**/api/commands');
  // A closed room still asks for it: the parts are folded away by then, so their fold says that something waits, and so does the list.
  await page.getByRole('button', { name: 'Room actions' }).click();
  await page.getByRole('menuitem', { name: 'Stop and close' }).click();
  await dialog.getByRole('button', { name: 'Stop and close' }).click();
  const folded = page.locator('.fold').filter({ has: page.locator('summary .section-label', { hasText: 'Parts' }) });
  await expect(folded.locator('summary').first()).toContainText('1 request');
  await folded.locator('summary').first().click();
  await expect(folded.getByRole('button', { name: 'Stop agent' })).toBeVisible();
  expect(await fits(page)).toBe(true);
  await axe(page);
  await shot(page, info, 'closed-stop');

  // The turn ended and its stop was confirmed, but the copy stayed locked: it can be released, with the real command.
  const stopped = await seed(request, { stage: 'build', goal: goal + ' stopped', stuck: 'stopped' });
  await openRoom(page, stopped.roomId, goal + ' stopped');
  await expect(label).toHaveText('Needs you');
  await expect(part.locator('.row-body')).toContainText('The agent stopped answering.');
  await expect(part.locator('.row-body')).not.toContainText(held);
  await expect(part.locator('.row-actions button')).toHaveText(['Release copy', 'Leave out', 'Carry on']);
  await release.hover();
  await expect(openTips(page)).toHaveText('Frees this part\'s files for other work. The copy itself stays on this computer.', seen);
  expect(await fits(page)).toBe(true);
  await axe(page);
  await shot(page, info, 'release-copy');
  const releases = sentOf(page, 'attempt_release');
  await release.click();
  await expect(release).toHaveCount(0);
  // The row stays and reads its new state, so the focus goes to it, and what was done is said.
  await expect(part.locator('summary')).toBeFocused();
  await expect(told(page)).toHaveText('Copy released');
  expect(releases).toEqual([{ roomId: stopped.roomId, attemptId: stopped.attemptId, confirm: true, reason: 'Released by the owner from the room page' }]);
  expect((await records(page, stopped.roomId)).attempts.find((a) => a.id === stopped.attemptId)).toMatchObject({ status: 'released' });
  // Leaving the part out cannot be taken back, so it asks first, in the modal dialog.
  const retries = sentOf(page, 'conductor_retry');
  await leave.click();
  await expect(dialog).toHaveText(/^Leave part 1 out of the result\?\s*The files in its copy stay on this computer\. A part that comes after it is left out too\./);
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
  expect(await fits(page)).toBe(true);
  await axe(page);
  await shot(page, info, 'leave-out');
  await page.keyboard.press('Escape');
  await expect(leave).toBeFocused();
  expect(retries).toEqual([]);
  await leave.click();
  await dialog.getByRole('button', { name: 'Leave out' }).click();
  await expect(label).toHaveText('Left out');
  expect(retries).toEqual([{ roomId: stopped.roomId, partId: 'p1', leaveOut: true }]);
  await expect(part.locator('.row-actions')).toHaveCount(0);

  // The turn ended, its stop was never confirmed and Converoom holds no process of it. The engine's own words say why the part
  // waits, the page says the copy stays reserved, and Stop agent cannot help: only the owner's own statement ends this.
  const lost = await seed(request, { stage: 'build', goal: goal + ' lost', stuck: 'unconfirmed' });
  await openRoom(page, lost.roomId, goal + ' lost');
  await expect(label).toHaveText('Needs you');
  await expect(part.locator('.row-body')).toContainText('Converoom could not confirm that its agent has stopped');
  await expect(part.locator('.row-body')).toContainText(held);
  // Its agent may still write to the copy, so the part cannot be carried on yet. It can be left out.
  await expect(part.locator('.row-actions button')).toHaveText(['Leave out', 'Confirm stopped']);
  expect(await fits(page)).toBe(true);
  await axe(page);
  await shot(page, info, 'stop-unconfirmed');
  // It is recorded as his statement, so it asks first, in the modal dialog.
  const confirm = part.getByRole('button', { name: 'Confirm stopped' }), confirms = sentOf(page, 'stop_confirm');
  await confirm.click();
  await expect(dialog).toHaveText(/^Confirm that Codex has stopped\?\s*Check first that nothing of its turn still runs on this computer\. Converoom records it as your statement\./);
  expect(await dialog.evaluate((d) => d.matches(':modal'))).toBe(true);
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await axe(page);
  await shot(page, info, 'stop-confirm');
  await page.keyboard.press('Escape');
  await expect(confirm).toBeFocused();
  expect(confirms).toEqual([]);
  await confirm.click();
  await dialog.getByRole('button', { name: 'Confirm stopped' }).click();
  // The real command: the turn carries his statement, the copy's stop is on record, and the copy can be released.
  await expect(confirm).toHaveCount(0);
  await expect(told(page)).toHaveText('Stop confirmed');
  expect(confirms).toEqual([{ roomId: lost.roomId, turnId: lost.turnId, confirm: true }]);
  const after = await records(page, lost.roomId), ended = after.turns.find((t) => t.id === lost.turnId)!;
  expect(ended).toMatchObject({ status: 'uncertain', stopConfirmed: { how: 'owner' } });
  expect(ended).not.toHaveProperty('stopState');
  expect(typeof after.attempts.find((a) => a.id === lost.attemptId)!.processStoppedAt).toBe('number');
  await expect(part.locator('.row-body')).not.toContainText(held);
  await expect(part.locator('.row-actions button')).toHaveText(['Release copy', 'Leave out', 'Carry on']);
  // No conductor runs in this fixture to open the copy again, so it is still locked when the part is left out. Its row closes, as
  // nothing waits for the owner there, and still holds the control that releases the copy.
  await leave.click();
  await dialog.getByRole('button', { name: 'Leave out' }).click();
  await expect(label).toHaveText('Left out');
  await expect(part.locator('details')).not.toHaveAttribute('open', '');
  await part.locator('summary').click();
  await expect(part.locator('.row-body')).toContainText('Converoom could not confirm that its agent has stopped. The owner left it out of the result.');
  await expect(part.locator('.row-actions button')).toHaveText(['Release copy']);
  await release.click();
  await expect(part.locator('.row-actions')).toHaveCount(0);
  expect((await records(page, lost.roomId)).attempts.find((a) => a.id === lost.attemptId)).toMatchObject({ status: 'released' });
  expect(errors).toEqual([]);
});

flow('confirms the stop of a discussion turn that Converoom cannot prove, and offers only what the turn\'s state allows, at desktop and mobile', async ({ page, request }, info) => {
  const errors = watch(page), goal = 'Lost turn ' + info.project.name;
  const { roomId, turnId } = await seed(request, { stage: 'discuss', goal, lost: true });
  await openRoom(page, roomId, goal);
  const stops = page.getByRole('region', { name: 'Agents that have not confirmed a stop' }), line = stops.getByRole('group', { name: /^Codex/ });
  await expect(line.locator('.state')).toHaveText(['Converoom cannot tell whether Codex has stopped']);
  // Converoom holds no process of that turn, so it has nothing to stop: only the owner's statement is offered.
  await expect(line.getByRole('button')).toHaveText(['Confirm stopped']);
  // The other agent's turn goes on meanwhile.
  await expect(page.getByRole('region', { name: 'Discussion' }).locator('.round .state')).toHaveText([/^OpenCode is writing0\d:\d\d$/]);
  expect(await fits(page)).toBe(true);
  await axe(page);
  await shot(page, info, 'stop-line');
  // What the turn says of its stop decides what is offered. While Converoom still holds a process it can end it, and while it
  // is finding out nothing is asked. The fixture runs no agents, so these two states are stood in for.
  let stopState = 'alive';
  const standIn = async (route: Route) => {
    const response = await route.fetch(), body = await response.json() as { turns: Array<Record<string, unknown>> };
    for (const t of body.turns) if (t.id === turnId) t.stopState = stopState;
    await route.fulfill({ response, json: body });
  };
  await page.route('**/api/state*', standIn);
  await page.reload();
  await expect(line.getByRole('button')).toHaveText(['Stop agent']);
  await line.getByRole('button', { name: 'Stop agent' }).hover();
  await expect(openTips(page)).toHaveText('Ends this agent\'s process on this computer.', seen);
  stopState = 'checking';
  await page.reload();
  await expect(line.locator('.state')).toHaveText(['Converoom is checking whether Codex has stopped']);
  await expect(line.getByRole('button')).toHaveCount(0);
  await axe(page);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  await page.reload();
  const confirm = line.getByRole('button', { name: 'Confirm stopped' }), dialog = page.getByRole('alertdialog'), confirms = sentOf(page, 'stop_confirm');
  await confirm.click();
  await expect(dialog).toHaveText(/^Confirm that Codex has stopped\?\s*Check first that nothing of its turn still runs on this computer\. Converoom records it as your statement\./);
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(confirm).toBeFocused();
  await confirm.click();
  await dialog.getByRole('button', { name: 'Confirm stopped' }).click();
  await expect(stops).toHaveCount(0);
  expect(confirms).toEqual([{ roomId, turnId, confirm: true }]);
  const ended = (await records(page, roomId)).turns.find((t) => t.id === turnId)!;
  expect(ended).toMatchObject({ status: 'uncertain', stopConfirmed: { how: 'owner' } });
  expect(ended).not.toHaveProperty('stopState');
  // A statement that comes when nothing waits for one is refused in the engine's own words. A page that still shows the line is
  // stood in for.
  stopState = 'unknown';
  await page.route('**/api/state*', standIn);
  await page.reload();
  await confirm.click();
  await dialog.getByRole('button', { name: 'Confirm stopped' }).click();
  await expect(page.getByRole('alert')).toContainText('Nothing of this turn waits for a confirmation');
  await page.unroute('**/api/state*');
  expect(errors).toEqual([]);
});

flow('stops waking the chat that opened a room from Room actions, at desktop and mobile', async ({ page, request }, info) => {
  const errors = watch(page), goal = 'Woken chat ' + info.project.name;
  const { roomId } = await seed(request, { stage: 'discuss', goal, chat: true, wake: true, woken: true });
  await openRoom(page, roomId, goal);
  await expect(page.locator('.rp-head')).toContainText('Opened from Claude Code chat');
  await expect(chips(page)).toHaveText(['Discussing']);
  const before = await records(page, roomId), chat = before.seats.find((seat) => seat.role === 'observer')!;
  expect(before.attachments).toMatchObject([{ roomId, seatId: chat.id, bridge: 'claude', status: 'attached' }]);
  const button = page.getByRole('button', { name: 'Room actions' }), menu = page.getByRole('menu', { name: 'Room actions' });
  await button.click();
  await expect(menu.getByRole('menuitem')).toHaveText(['Open folder', 'Copy room link', 'Share room', 'Limits', 'Stop waking Claude Code chat', 'Stop and close']);
  expect(await fits(page)).toBe(true);
  await axe(page);
  await shot(page, info, 'stop-waking');
  const detached = sentOf(page, 'seat_detach');
  await menu.getByRole('menuitem', { name: 'Stop waking Claude Code chat' }).click();
  await expect(page.locator('.rp-actions [role=status]')).toHaveText('Claude Code chat is no longer woken');
  await expect(button).toBeFocused();
  expect(detached).toEqual([{ roomId, seatId: chat.id }]);
  const after = await records(page, roomId);
  expect(after.attachments).toEqual([]);
  // The chat stays in the room, and the item is gone with the attachment.
  expect(after.seats.find((seat) => seat.id === chat.id)).toMatchObject({ role: 'observer', status: expect.not.stringMatching('left') });
  await button.click();
  await expect(menu.getByRole('menuitem')).toHaveText(['Open folder', 'Copy room link', 'Share room', 'Limits', 'Stop and close']);
  await page.keyboard.press('Escape');

  // A chat whose request was not answered is not woken, so there is nothing to stop.
  const asking = await seed(request, { stage: 'discuss', goal: goal + ' asking', chat: true, wake: true });
  await openRoom(page, asking.roomId, goal + ' asking');
  await button.click();
  await expect(menu.getByRole('menuitem', { name: /^Stop waking/ })).toHaveCount(0);
  expect(errors).toEqual([]);
});

flow('changes a running room\'s limits in a modal dialog from Room actions, at desktop and mobile', async ({ page, request }, info) => {
  const errors = watch(page), goal = 'Limits ' + info.project.name;
  const { roomId, turnId } = await seed(request, { stage: 'build', goal, ask: true });
  await openRoom(page, roomId, goal);
  const button = page.getByRole('button', { name: 'Room actions' }), menu = page.getByRole('menu', { name: 'Room actions' });
  const dialog = page.getByRole('dialog', { name: 'Limits' }), save = dialog.getByRole('button', { name: 'Save' });
  const turn = dialog.getByRole('spinbutton', { name: 'Turn limit minutes' }), time = dialog.getByRole('combobox', { name: 'Room time limit' });
  const wait = dialog.getByRole('spinbutton', { name: 'Request limit minutes' }), left = page.getByRole('region', { name: 'Request waiting for you' }).locator('.countdown');
  const open = async () => {
    await button.click();
    await menu.getByRole('menuitem', { name: 'Limits' }).click();
    await expect(dialog).toBeVisible();
  };
  const policy = async () => (await records(page)).rooms.find((r) => r.id === roomId)!.policy as Record<string, unknown>;
  const started = await policy();
  await open();
  expect(await dialog.evaluate((d) => d.matches(':modal'))).toBe(true);
  await expect(turn).toBeFocused();
  await expect(turn).toHaveValue('60');
  await expect(wait).toHaveValue('2');
  await expect(left).toHaveText(/^01:/);
  await expect(time).toHaveValue('0');
  await expect(time.locator('option')).toHaveText(['Off', '1 hour', '2 hours', '4 hours']);
  // Nothing has changed yet, so there is nothing to save. The same number written another way is no change.
  await expect(save).toBeDisabled();
  await turn.fill('060');
  await expect(save).toBeDisabled();
  // The explanations are in tips, as in Settings. A tip opens over the dialog, and Escape closes the tip first.
  await dialog.getByRole('button', { name: 'Turn limit' }).click();
  await expect(openTips(page)).toHaveText('The longest one agent may work without stopping. A turn that reaches it keeps its work and is continued once. ' +
    'Raising it also gives a turn that is running now more time.', seen);
  const tip = (await openTips(page).boundingBox())!, view = page.viewportSize()!;
  expect(tip.x >= 0 && tip.y >= 0 && tip.x + tip.width <= view.width && tip.y + tip.height <= view.height).toBe(true);
  expect(await openTips(page).evaluate((box) => { const r = box.getBoundingClientRect(); return box.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)); })).toBe(true);
  await page.keyboard.press('Escape');
  await expect(openTips(page)).toHaveCount(0);
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Request limit' }).click();
  await expect(openTips(page)).toHaveText('How long an agent waits for your answer when it asks to use a tool. After that it goes on without the tool. ' +
    'The wait counts towards the turn limit. Raising it also gives a request that waits now more time.', seen);
  await page.keyboard.press('Escape');
  await dialog.getByRole('button', { name: 'Room time limit' }).click();
  await expect(openTips(page)).toHaveText('A room that runs this long stops and waits for you. The time counts from when the room started.', seen);
  await page.keyboard.press('Escape');
  expect(await fits(page)).toBe(true);
  await axe(page);
  await shot(page, info, 'limits');

  // A limit outside its range is not sent, and the focus goes to the first field that has to change.
  const sent = sentOf(page, 'policy_update');
  await turn.fill('0');
  await wait.fill('61');
  await save.click();
  await expect(dialog.getByRole('alert')).toHaveText(['Enter 1 to 1440 minutes', 'Enter 1 to 60 minutes']);
  await expect(turn).toBeFocused();
  await expect(turn).toHaveAttribute('aria-invalid', 'true');
  await expect(wait).toHaveAccessibleDescription('Enter 1 to 60 minutes');
  await axe(page);
  await turn.fill('90');
  await expect(dialog.getByRole('alert')).toHaveText('Enter 1 to 60 minutes');
  await save.click();
  await expect(wait).toBeFocused();
  await wait.fill('10');
  await expect(dialog.getByRole('alert')).toHaveCount(0);
  await time.selectOption({ label: '2 hours' });
  await save.click();
  await expect(dialog).toHaveCount(0);
  await expect(button).toBeFocused();
  expect(sent).toEqual([{ roomId, policy: { maxTurnMs: 5400000, maxRequestMs: 600000, maxDurationMs: 7200000 } }]);
  // Only these limits changed: the rest of the room's policy is as it was.
  expect(await policy()).toEqual({ ...started, maxTurnMs: 5400000, maxRequestMs: 600000, maxDurationMs: 7200000 });
  // The request that waits has the longer time at once.
  await expect(left).toHaveText(/^0[89]:/);

  // The dialog opens on what was saved. Off removes the room time limit, and Enter in the field saves.
  await open();
  await expect(turn).toHaveValue('90');
  await expect(time).toHaveValue('7200000');
  await time.selectOption({ label: 'Off' });
  await turn.fill('45');
  // While they are saved, Escape closes nothing, however often it is pressed.
  const keeping = await hold(page, 'policy_update');
  await turn.press('Enter');
  await expect(save).toHaveAttribute('aria-busy', 'true');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await expect(dialog).toBeVisible();
  keeping();
  await expect(dialog).toHaveCount(0);
  const { maxDurationMs: _off, ...rest } = started;
  expect(await policy()).toEqual({ ...rest, maxTurnMs: 2700000, maxRequestMs: 600000 });

  // Cancel and Escape change nothing and return to the button.
  await open();
  await turn.fill('5');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(button).toBeFocused();
  await open();
  await turn.fill('7');
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(button).toBeFocused();
  expect((await policy()).maxTurnMs).toBe(2700000);
  expect(sent).toHaveLength(2);

  // A limit that is changed in another window meanwhile shows here, and is not set back by what is saved here.
  const other = await page.context().newPage();
  await openRoom(other, roomId, goal);
  await open();
  await turn.fill('30');
  await other.getByRole('button', { name: 'Room actions' }).click();
  await other.getByRole('menuitem', { name: 'Limits' }).click();
  await other.getByRole('spinbutton', { name: 'Request limit minutes' }).fill('20');
  await other.getByRole('spinbutton', { name: 'Request limit minutes' }).press('Enter');
  await expect(other.getByRole('dialog')).toHaveCount(0);
  await other.close();
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(wait).toHaveValue('20');
  await expect(turn).toHaveValue('30');
  await save.click();
  await expect(dialog).toHaveCount(0);
  expect(sent.slice(2)).toEqual([{ roomId, policy: { maxTurnMs: 1800000 } }]);
  expect(await policy()).toMatchObject({ maxTurnMs: 1800000, maxRequestMs: 1200000 });

  // The dialog silences the page behind it, so what the room comes to wait for meanwhile is said once it closes.
  await expect(told(page)).toHaveText('');
  await open();
  expect((await request.post(CONTROL + '/tool-ask', { data: { roomId, turnId } })).ok()).toBe(true);
  await expect(page.getByRole('region', { name: 'Request waiting for you' })).toHaveCount(2);
  await expect(told(page)).toHaveText('');
  await page.keyboard.press('Escape');
  await expect(told(page)).toHaveText('Building, 2 requests. Codex asks to use docs: search');
  expect(errors).toEqual([]);
});

// P5: guests in the owner's room, the rooms other people shared with him, and the browser participant at /shared.
const ADDRESS = 'https://room.example.ts.net:43319';
flow('shares a room that has a project folder and says when sharing is off, at desktop and mobile', async ({ page, request }, info) => {
  const errors = watch(page), goal = 'Share folder ' + info.project.name;
  const { roomId, folder } = await seed(request, { stage: 'build', goal });
  expect(folder).toBeTruthy();
  await openRoom(page, roomId, goal);
  const fold = peopleFold(page), button = page.getByRole('button', { name: 'Room actions' }), share = page.getByRole('menuitem', { name: 'Share room' });
  await button.click();
  await share.click();
  const name = fold.getByRole('textbox', { name: 'Name' });
  await expect(name).toBeFocused();
  await expect(fold.locator('.people-top code')).toHaveText([ADDRESS + '/shared', roomId]);
  await name.fill('Lena Fischer');
  await fold.getByRole('button', { name: 'Create invitation' }).click();
  // The real invitation, for a room with a project folder.
  await expect(fold.getByTestId('invitation-code')).toHaveText(/^[\w-]{40,}$/);
  expect((await records(page, roomId)).invitations).toMatchObject([{ displayName: 'Lena Fischer', status: 'available' }]);
  const invite = fold.getByRole('button', { name: 'Invite someone' });
  await invite.hover();
  await expect(openTips(page)).toHaveText('Give the person the address, this room ID and the one-use code. Check who they are before you confirm them.', seen);
  expect(await fits(page)).toBe(true);
  await axe(page);
  await whole(page, 'share-address');

  // With the shared listener off there is nowhere to send a person, so no invitation is offered. The state says so here.
  await page.route('**/api/state*', async (route) => {
    const response = await route.fetch(), state = await response.json() as { about: { shared: unknown } };
    state.about.shared = null;
    await route.fulfill({ response, json: state });
  });
  await page.reload();
  await expect(page.getByRole('heading', { level: 1, name: goal })).toBeVisible();
  await fold.locator('summary').click();
  const off = fold.getByRole('button', { name: 'Sharing is off' });
  await expect(off).toBeVisible();
  await expect(invite).toHaveCount(0);
  await expect(fold.locator('.people-top code')).toHaveText([roomId]);
  await off.click();
  await expect(openTips(page)).toHaveText('Shared access is off by default and needs a private HTTPS address of its own. The Windows pilot guide, linked in Converoom\'s README, says how to set it up.', seen);
  await page.keyboard.press('Escape');
  // Share room still opens the fold, and the focus goes to the words that say sharing is off.
  await page.locator('.rp-title').click();
  await button.click();
  await share.click();
  await expect(name).toHaveCount(0);
  await expect(off).toBeFocused();
  expect(await fits(page)).toBe(true);
  await axe(page);
  // Nothing is open there, so the fold is closed when the room is opened again.
  await openSettings(page, info);
  await openRoomFromList(page, info, goal);
  await expect(fold).toHaveCount(1);
  await expect(off).toBeHidden();
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  expect(errors).toEqual([]);
});

flow('marks a guest in the team and the plan, says once when it is left out and shows who reviewed in its place, at desktop and mobile', async ({ page, request }, info) => {
  const errors = watch(page), goal = 'Guest ' + info.project.name;
  const planned = await seed(request, { stage: 'plan', goal, guest: true });
  await openRoom(page, planned.roomId, goal);
  // Another owner's agent is in the team, marked as a guest, and its tip says whose it is.
  const team = page.locator('.team').getByRole('button'), guest = team.filter({ hasText: 'Mira\'s Codex' });
  await expect(team).toHaveText([/^Claude Code\s*Lead/, /^Codex/, /^OpenCode/, /^Mira's Codex\s*Guest/]);
  await guest.click();
  await expect(openTips(page)).toHaveText('Mira Okafor\'s agent, a guest in this room. It takes part in the discussion and may review a part. It never builds.', seen);
  await page.keyboard.press('Escape');
  // The plan names it as a reviewer, with the same mark.
  const plan = page.getByRole('region', { name: 'Plan waiting for you' }), reviews = plan.locator('.rows > li').nth(1).locator('summary .row-cell').nth(1);
  await expect(reviews).toContainText('Mira\'s Codex');
  await expect(reviews.locator('.tag')).toHaveText('Guest');
  await expect(plan.locator('.rows > li').first().locator('summary .tag')).toHaveCount(0);
  // It was left out of round two. The room says so once, in the engine's sentence, with the discussion. Nothing waits for the owner over it:
  // the request beside the plan is the person who waits to be let in.
  const sentence = 'Mira\'s Codex is left out of round two of the discussion: its owner has not given standing consent for turns the room owner asks.';
  const talk = page.locator('.fold').filter({ has: page.locator('summary .section-label', { hasText: 'Discussion' }) });
  await talk.locator('summary').click();
  await expect(talk.locator('.skips .quiet-line')).toHaveText([sentence]);
  await expect(page.locator('.card.needs')).toHaveCount(1);
  await expect(chips(page)).toHaveText(['Needs you', '1 request']);
  expect((await records(page, planned.roomId)).seatSkips).toMatchObject([{ reason: 'no_consent', text: sentence }]);
  expect(await fits(page)).toBe(true);
  await axe(page);
  await whole(page, 'guest-plan');

  // During the build the guest was left out of its review: the part says so, and who reviews in its place. A part that was
  // accepted with no verdict says "Not reviewed".
  const built = await seed(request, { stage: 'build', goal: goal + ' build', guest: true });
  await openRoom(page, built.roomId, goal + ' build');
  await expect(chips(page)).toHaveText(['Checking', '1 request']);
  await expect(page.locator('.card.needs')).toHaveCount(0);
  const rows = page.getByRole('region', { name: 'Parts' }).locator('.rows > li');
  await expect(rows.first().locator('summary .row-cell > .state')).toHaveText('AcceptedNot reviewed');
  await expect(rows.nth(1).locator('summary .state')).toContainText('In review');
  await rows.nth(1).locator('summary').click();
  await expect(rows.nth(1).locator('.quiet-line')).toHaveText(['Mira\'s Codex is left out of the review of part "Toggle on the settings page": its owner\'s Converoom is not connected to this room.']);
  await expect(rows.nth(1).locator('.review-line')).toHaveText('Claude CodeReviews in place of Mira\'s Codex');
  await expect(page.locator('.skips')).toHaveCount(0);
  expect(await fits(page)).toBe(true);
  await axe(page);
  await whole(page, 'guest-parts');
  expect(errors).toEqual([]);
});

flow('lists the rooms shared with this owner and shows each read only, with his standing consent, at desktop and mobile', async ({ page, request }, info) => {
  const errors = watch(page);
  const ids = await (await request.post(CONTROL + '/shared-rooms')).json() as { waiting: string; building: string; ready: string; paused: string; copyId: string };
  await page.goto('/');
  // He has started no room himself, so a wide window shows the form beside the list and a narrow one shows the list.
  const rail = page.getByRole('complementary', { name: 'Rooms' }), rows = rail.locator('.rail-row');
  await expect(rail.locator('.rail-label')).toHaveText('Shared with you');
  await expect(rows.locator('.rail-title')).toHaveText(['Which cache for the gallery', 'Thumbnail pipeline', 'Search index', 'Colour tokens', 'Upload limits']);
  // The same words as his own rooms, except that nothing there waits for him: what waits, waits for its owner, in the quiet colour.
  // A room whose connection has dropped reads in the connection's own word: what it last looked like may no longer be true.
  await expect(rows.locator('.state')).toHaveText(['Waiting for its owner', 'Building', 'Result ready', 'Paused', 'Disconnected']);
  await expect(rows.last().locator('.state')).toHaveClass(/state-warn/);
  await expect(rail.locator('.state-needs')).toHaveCount(0);
  await expect(rows.first().locator('.state')).toHaveClass(/state-idle/);
  await expect(page).not.toHaveTitle(/^\(/);
  if (!narrow(info)) {
    await expect(page.getByRole('heading', { level: 1, name: 'New room' })).toBeVisible();
    // This form was not opened from anywhere, so it has nothing to cancel.
    await expect(page.locator('.form-actions').getByRole('button')).toHaveText(['Start room']);
    // The list comes to the room that is open, however far down it is.
    const size = page.viewportSize()!;
    await page.setViewportSize({ width: size.width, height: 320 });
    await expect(rows.last()).not.toBeInViewport();
    await page.goto('/?room=' + ids.paused);
    await expect(rows.nth(3)).toHaveAttribute('aria-current', 'page');
    await expect(rows.nth(3)).toBeInViewport({ ratio: 0.95 });
    await page.setViewportSize(size);
    await page.goto('/?view=new');
  }
  expect(await fits(page)).toBe(true);
  await axe(page);
  await whole(page, 'participant-list');

  // The room whose plan waits: the plan without any decision, and no message box, Pause or room actions.
  await rows.filter({ hasText: 'Which cache for the gallery' }).click();
  const title = page.getByRole('heading', { level: 1, name: 'Which cache for the gallery' });
  await expect(title).toBeFocused();
  expect(new URL(page.url()).searchParams.get('room')).toBe(ids.waiting);
  await expect(page).toHaveTitle('Which cache for the gallery · Converoom');
  await expect(chips(page)).toHaveText(['Waiting for its owner']);
  await expect(page.locator('.rp-goal')).toHaveText('Decide which cache the gallery uses');
  await expect(page.locator('.rp-folder')).toHaveText('Shared with you from ' + ADDRESS, seen);
  await page.locator('.rp-folder').getByRole('button').click();
  await expect(openTips(page)).toHaveText('The ID of the room\'s owner is their-owner.', seen);
  await page.keyboard.press('Escape');
  for (const name of ['Pause', 'Resume', 'Room actions', 'Approve plan', 'Send back', 'Wait for me']) await expect(page.getByRole('button', { name, exact: true })).toHaveCount(0);
  await expect(page.locator('.say')).toHaveCount(0);
  await expect(page.locator('.team').getByRole('button')).toHaveText([/^Codex\s*Lead/, /^Cursor/, /^My Claude Code\s*Yours/]);
  await page.locator('.team').getByRole('button', { name: /My Claude Code/ }).click();
  await expect(openTips(page)).toHaveText('Your agent. It takes part in the discussion and may review a part. It never builds.', seen);
  await page.keyboard.press('Escape');
  // The third stage is the owner's to give.
  if (narrow(info)) await expect(page.locator('.step-list > summary')).toHaveText(/^Owner's OK\s*Stage 3 of 6/);
  else {
    await expect(page.getByRole('group', { name: 'Stage 3 of 6: Owner\'s OK' })).toBeVisible();
    await page.locator('.steps').getByRole('button', { name: /^Owner's OK/ }).click();
    await expect(openTips(page)).toHaveText('Building starts when the room\'s owner approves the plan, or when its auto-approval timer runs out.', seen);
    await page.keyboard.press('Escape');
  }
  const plan = page.getByRole('region', { name: 'Plan' });
  await expect(plan.getByRole('heading', { name: 'Plan from Codex' })).toBeVisible();
  await expect(plan.locator('.card-head .status')).toHaveCount(0);
  await expect(plan.locator('.clock')).toHaveText(/^Approves itself in 0\d:\d\d$/);
  await expect(plan.locator('.card-body > .md, .md').first()).toHaveText('Measure both caches, then recommend one.');
  const parts = plan.locator('.rows > li');
  await expect(parts.locator('.row-title')).toHaveText(['Measure both caches', 'Recommend one']);
  await expect(parts.first().locator('summary .row-cell').nth(1)).toHaveText(/My Claude Code$/);
  await expect(plan.locator('.checks code')).toHaveText(['npm test']);
  await expect(plan.getByRole('button', { name: /Approve|Send back|Wait/ })).toHaveCount(0);
  // A timer that stands still says so instead of counting on: while its owner writes a comment, and while the room is paused.
  let lifecycle = 'active', heldAt: number | undefined = Date.now(), bare = false;
  const wake = () => page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.route('**/api/state*', async (route) => {
    const response = await route.fetch(), body = await response.json() as { remoteConnections: Array<{ id: string; room?: { lifecycle: string; conducted?: { plan?: Record<string, unknown> } } }> };
    const seenRoom = body.remoteConnections.find((c) => c.id === ids.waiting)!.room!, built = body.remoteConnections.find((c) => c.id === ids.ready)!.room!;
    seenRoom.lifecycle = lifecycle;
    if (heldAt) seenRoom.conducted!.plan!.heldAt = heldAt;
    if (bare) (built.conducted!.plan!.parts as Array<Record<string, unknown>>)[0]!.unreviewed = true;
    await route.fulfill({ response, json: body });
  });
  await wake();
  await expect(plan.locator('.clock')).toHaveText('Timer held');
  lifecycle = 'paused';
  heldAt = undefined;
  await wake();
  await expect(plan.locator('.clock')).toHaveText('Timer paused');
  await axe(page);
  lifecycle = 'active';
  await wake();
  await expect(plan.locator('.clock')).toHaveText(/^Approves itself in 0\d:\d\d$/);
  // A part that no agent reviewed is told with the result.
  bare = true;
  await wake();
  await openRoomFromList(page, info, 'Search index');
  await expect(page.getByRole('region', { name: 'Result' }).locator('.facts')).toContainText('1 not reviewed');
  await openRoomFromList(page, info, 'Which cache for the gallery');
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  // A tip opens for the focus of a keyboard, and the pointer still rests where it opened the room.
  await page.keyboard.press('Escape');

  // His own standing consent for this room, and what the room's owner holds for his agent, read only.
  const consent = page.getByRole('group', { name: 'Standing consent' }), standing = consent.getByRole('checkbox', { name: 'My agent takes its turns without asking' });
  const turns = consent.getByRole('spinbutton', { name: 'Turns' }), each = consent.getByRole('spinbutton', { name: 'Seconds a turn' }), save = consent.getByRole('button', { name: 'Save' });
  await expect(standing).not.toBeChecked();
  await expect(turns).toHaveValue('5');
  await expect(each).toHaveValue('120');
  await expect(consent.locator('.records dt')).toHaveText(['On this computer', 'In the room'], { ...seen, ignoreCase: true });
  await expect(consent.locator('.records dd')).toHaveText(['1 of 5 turns used', '1 of 3 turns used · 60 s each'], seen);
  await expect(save).toBeDisabled();
  await standing.focus();
  await expect(openTips(page)).toHaveText('With this on, the turns the room\'s owner asks of your agent start by themselves on this computer, inside the turns and the time set here. ' +
    'With it off, each turn waits for you to accept it and allow it to run.', seen);
  await page.keyboard.press('Escape');
  await consent.getByRole('button', { name: 'In the room' }).click();
  await expect(openTips(page)).toHaveText('What you allowed your agent in that room, in your browser. The room asks it for turns only within that.', seen);
  await page.keyboard.press('Escape');
  expect(await fits(page)).toBe(true);
  await axe(page);
  await whole(page, 'participant-room');
  const sent = sentOf(page, 'remote_consent_update');
  // A number out of its range says what the field takes.
  await standing.check();
  await turns.fill('61');
  await expect(consent.getByRole('alert')).toHaveText('Enter 1 to 60');
  await expect(turns).toHaveAttribute('aria-invalid', 'true');
  await expect(save).toBeDisabled();
  await each.fill('601');
  await expect(consent.getByRole('alert')).toHaveText(['Enter 1 to 60', 'Enter 1 to 600']);
  expect(await fits(page)).toBe(true);
  await axe(page);
  await whole(page, 'participant-room-range');
  // An emptied one says it once it is left, and not while a new number is typed.
  await turns.fill('');
  await expect(consent.getByRole('alert')).toHaveText(['Enter 1 to 600']);
  await turns.press('Tab');
  await expect(consent.getByRole('alert')).toHaveText(['Enter 1 to 60', 'Enter 1 to 600']);
  await openSettings(page, info);
  await openRoomFromList(page, info, 'Which cache for the gallery');
  await expect(turns).toHaveValue('');
  await expect(consent.getByRole('alert')).toHaveText(['Enter 1 to 60', 'Enter 1 to 600']);
  await standing.uncheck();
  await expect(consent.getByRole('alert')).toHaveCount(0);
  // Switched off again, the fields show what is saved, so an empty one does not hold Save.
  await standing.check();
  await turns.fill('');
  await standing.uncheck();
  await expect(turns).toHaveValue('5');
  await standing.check();
  await turns.fill('99');
  await expect(save).toBeDisabled();
  await turns.fill('6');
  await openSettings(page, info);
  await openRoomFromList(page, info, 'Which cache for the gallery');
  await expect(standing).toBeChecked();
  await expect(turns).toHaveValue('6');
  // Enter saves it, and the focus stays in the field.
  const saving = await hold(page, 'remote_consent_update');
  await turns.press('Enter');
  await expect(save).toHaveAttribute('aria-busy', 'true');
  await expect(turns).toHaveAttribute('readonly', '');
  await page.keyboard.press('Enter');
  saving();
  await expect(consent.getByRole('status')).toHaveText('Saved');
  await expect(turns).toBeFocused();
  expect(sent).toEqual([{ connectionId: ids.waiting, standing: true, maxTurns: 6, maxTurnMs: 120000 }]);
  let state = await records(page);
  expect(state.remoteConnections.find((c) => c.id === ids.waiting)).toMatchObject({ standing: true, maxTurns: 6, maxTurnMs: 120000 });
  await expect(consent.locator('.records dd').first()).toHaveText('1 of 6 turns used');
  await expect(standing).toBeChecked();
  // What changes there is said, as in a room of his own. The page asks again when its window comes to the front.
  await expect(told(page)).toHaveText('');
  expect((await request.post(CONTROL + '/shared-approved', { data: { id: ids.waiting } })).ok()).toBe(true);
  await page.evaluate(() => { window.dispatchEvent(new Event('focus')); });
  await expect(told(page)).toHaveText('Building. 0 of 2 accepted');
  await expect(chips(page)).toHaveText(['Building']);

  // A room that is building: where each part stands, who reviewed in his agent's place, and the sentences about his agent being left out.
  const open = async (name: string) => {
    if (narrow(info)) await page.getByRole('button', { name: /^All rooms/ }).click();
    await rows.filter({ hasText: name }).click();
    await expect(page.getByRole('heading', { level: 1, name })).toBeVisible();
  };
  await open('Thumbnail pipeline');
  await expect(chips(page)).toHaveText(['Building']);
  await expect(page.locator('.skips .quiet-line')).toHaveText(['My Claude Code is left out of round two of the discussion: its turn did not finish.']);
  const work = page.getByRole('region', { name: 'Parts' }).locator('.rows > li');
  await expect(work.locator('summary .row-cell > .state')).toHaveText(['AcceptedNot reviewed', 'Reworking']);
  await work.first().locator('summary').click();
  await expect(work.first().locator('.quiet-line')).toHaveText(['My Claude Code is left out of the review of part "Measure both caches": its owner\'s Converoom is not connected to this room.',
    'No agent reviewed this part. It was accepted on its checks alone.']);
  await expect(work.first().locator('.review-line')).toHaveText('CodexReviews in place of My Claude Code');
  await expect(work.getByRole('button')).toHaveCount(0);
  // His agent joins that room from its own chat, so there is no standing consent to give for it.
  await expect(consent).toHaveCount(0);
  expect(await fits(page)).toBe(true);
  await axe(page);
  await whole(page, 'participant-parts');

  // A room with its result: the lead's text, the branch name and the checks, and nothing to decide.
  await open('Search index');
  await expect(chips(page)).toHaveText(['Result ready']);
  const result = page.getByRole('region', { name: 'Result' });
  await expect(result.locator('.facts code')).toHaveText('converoom/9c1e-search-index');
  await expect(result.locator('.facts')).toContainText('1 accepted');
  await expect(result.locator('.facts')).toContainText('1 left out');
  await expect(result.locator('.check-list li')).toHaveText([/^npm test\s*Passed\s*24 s$/]);
  await expect(result.locator('.summary p')).toHaveText(['The index is built from the album table.', 'Left out: the recommendation.']);
  await expect(result.locator('.summary .entry-author')).toHaveText('Codex');
  await expect(page.getByRole('button', { name: /Request changes|View changes|Close room/ })).toHaveCount(0);
  await result.getByRole('button', { name: 'Branch' }).click();
  await expect(openTips(page)).toHaveText('A new local branch in the room owner\'s project. The project itself is not sent to you.', seen);
  await page.keyboard.press('Escape');
  expect(await fits(page)).toBe(true);
  await axe(page);
  await whole(page, 'participant-result');
  await open('Colour tokens');
  await expect(chips(page)).toHaveText(['Paused']);
  await expect(page.getByRole('button', { name: 'Resume', exact: true })).toHaveCount(0);
  // The room of the dropped connection: its page says Disconnected, and shows the room as it was last read, with no stage under way.
  await open('Upload limits');
  await expect(chips(page)).toHaveText(['Disconnected']);
  await expect(chips(page)).toHaveClass(/status-warn/);
  await expect(page.locator('.step-list')).toHaveClass(/\bidle\b/);
  if (!narrow(info)) await expect(page.locator('.steps .step.now')).toHaveClass(/\bidle\b/);
  await expect(page.getByRole('region', { name: 'Parts' }).locator('.rows > li summary .state')).toHaveText(['Building', 'Waiting its turn']);
  expect(await fits(page)).toBe(true);
  await axe(page);
  await whole(page, 'participant-away');

  // The same control sits under the connection in Settings, with the room's title. Turning it off is the same command.
  if (narrow(info)) await page.getByRole('button', { name: /^All rooms/ }).click();
  await page.getByRole('button', { name: /^Settings/ }).click();
  const connection = page.getByRole('region', { name: 'Connections' }).locator('.conn').filter({ hasText: 'Which cache for the gallery' });
  const there = connection.getByRole('group', { name: 'Standing consent' });
  await expect(there.getByRole('checkbox', { name: 'My agent takes its turns without asking' })).toBeChecked();
  await expect(there.getByRole('spinbutton', { name: 'Turns' })).toHaveValue('6');
  await expect(page.getByRole('region', { name: 'Connections' }).getByRole('group', { name: 'Standing consent' })).toHaveCount(1);
  await there.getByRole('checkbox', { name: 'My agent takes its turns without asking' }).uncheck();
  await there.getByRole('button', { name: 'Save' }).click();
  await expect(there.getByRole('status')).toHaveText('Saved');
  expect(sent[1]).toEqual({ connectionId: ids.waiting, standing: false, maxTurns: 6, maxTurnMs: 120000 });
  state = await records(page);
  expect(state.remoteConnections.find((c) => c.id === ids.waiting)).not.toHaveProperty('standing');
  expect(await fits(page)).toBe(true);
  await axe(page);
  expect(errors).toEqual([]);
});

flow('lets a browser participant read a conducted room at /shared, give consent for their agent, share a file and return with a recovery code, at desktop and mobile', async ({ page, request, browser }, info) => {
  const errors = watch(page), goal = 'Shared page ' + info.project.name, name = 'Guest ' + info.project.name;
  const { roomId } = await seed(request, { stage: 'plan', goal, written: true });
  const member = async (action: string) => (await (await request.post(CONTROL + '/member', { data: { roomId, action, name } })).json()) as { code?: string; seatId?: string; ownerId?: string };
  const { code } = await member('invite');
  await openRoom(page, roomId, goal);
  // Another person, in a browser of their own: no session of the owner's goes with them.
  const context = await browser.newContext({ viewport: page.viewportSize()!, storageState: UNPAIRED });
  const shared = await context.newPage();
  shared.on('pageerror', (e) => errors.push(e.message));
  shared.on('console', (m) => { if (m.type() === 'error' && m.text().includes('Content Security Policy')) errors.push(m.text()); });
  const full = async (label: string) => {
    const size = shared.viewportSize()!;
    await shared.setViewportSize({ width: size.width, height: 2000 });
    await shared.screenshot({ path: `.artifacts/screenshots/p5-participant-shared-${label}-${size.width}.png` });
    await shared.setViewportSize(size);
  };
  const tips = shared.locator('.tip-box:not([hidden])'), state = shared.locator('.rp-actions .status');
  const wide = () => fits(shared);
  const said = 'One setting with three values: System, Light and Dark.';
  try {
    await shared.goto(ADDRESS + '/shared');
    await expect(shared.getByRole('heading', { name: 'Join a room' })).toBeVisible();
    await axe(shared);
    await shared.getByLabel('Room ID').fill(roomId);
    await shared.getByLabel('One-use code').fill(code!);
    // The join uses the code up, so a check that fails right after it is offered again, and the form is not.
    await shared.route('**/shared/v1/session', (route) => route.fulfill({ status: 503, json: { error: { code: 'fixture', message: 'The server failed' } } }), { times: 1 });
    await shared.getByRole('button', { name: 'Join room' }).click();
    await expect(shared.getByRole('alert')).toHaveText('The server failed.');
    await expect(shared.getByLabel('One-use code')).toHaveCount(0);
    await expect(shared.getByRole('button', { name: 'Try again' })).toBeFocused();
    await shared.keyboard.press('Enter');
    await expect(shared.getByRole('heading', { name: 'Waiting to be let in' })).toBeVisible();
    await expect(shared.getByRole('navigation', { name: 'Shared room' })).toHaveCount(0);
    await member('confirm');
    await expect(shared.getByRole('heading', { level: 1, name: goal })).toBeVisible({ timeout: 15000 });

    // The conducted room, read only: its stage, its plan without a decision, and the discussion its events carry.
    const nav = shared.getByRole('navigation', { name: 'Shared room' });
    await expect(nav.getByRole('button')).toHaveText(['Room', 'People', 'Files']);
    await expect(nav.getByRole('button', { name: 'Room', exact: true })).toHaveAttribute('aria-current', 'page');
    await expect(state).toHaveText(['Waiting for its owner']);
    await expect(shared.locator('.connection-text')).toHaveText('Connected');
    await expect(shared.locator('.team').getByRole('button')).toHaveText([/^Claude Code\s*Lead/, /^Codex/, /^OpenCode/]);
    const plan = shared.getByRole('region', { name: 'Plan' });
    await expect(plan.getByRole('heading', { name: 'Plan from Claude Code' })).toBeVisible();
    await expect(plan.locator('.rows .row-title')).toHaveText(['Theme store and early script', 'Toggle on the settings page']);
    for (const label of ['Approve plan', 'Send back', 'Pause', 'Room actions']) await expect(shared.getByRole('button', { name: label, exact: true })).toHaveCount(0);
    // A written answer has five stages.
    if (narrow(info)) await expect(shared.locator('.step-list > summary')).toHaveText(/^Owner's OK\s*Stage 3 of 5/);
    else await expect(shared.getByRole('group', { name: 'Stage 3 of 5: Owner\'s OK' })).toBeVisible();
    const talk = shared.getByRole('region', { name: 'Discussion' });
    await expect(talk.locator('.entry')).toHaveCount(4);
    await expect(talk.locator('.entry').first()).toContainText('Claude Code');
    await expect(talk.locator('.entry').first()).toContainText(said);
    // A turn's round and what it used are the room owner's to see, not a participant's.
    await expect(talk.locator('.entry-meta')).toHaveCount(0);
    // In a conducted room a participant person is a reader: there is no message box, and no turn to ask for or to cancel.
    await expect(shared.getByRole('textbox')).toHaveCount(0);
    for (const label of ['Post message', 'Request turn', 'Cancel turn']) await expect(shared.getByRole('button', { name: label })).toHaveCount(0);
    expect(await wide()).toBe(true);
    await axe(shared);
    await full('room');
    // What the owner decides reaches the page by itself. The plan is a written answer, so its parts are written, not built.
    await member('approve');
    await expect(state).toHaveText(['Writing'], { timeout: 15000 });
    await expect(told(shared)).toHaveText('Writing. 0 of 2 written');
    await expect(shared.getByRole('region', { name: 'Parts' }).locator('.rows .state')).toHaveText(['Waiting its turn', 'Waiting its turn']);
    await expect(plan).toHaveCount(0);

    // People: who is in the room, and whether the room may ask the participant's own agent for turns.
    await nav.getByRole('button', { name: 'People', exact: true }).click();
    await expect(shared.getByRole('heading', { level: 1, name: 'People' })).toBeVisible();
    await expect(shared).toHaveTitle('People · ' + goal + ' · Converoom');
    const people = shared.getByRole('region', { name: 'People' }).getByRole('listitem');
    await expect(people.locator('.row-title')).toHaveText(['Room owner', name]);
    await expect(people.first().locator('.tag')).toHaveCount(0);
    await expect(people.last().locator('.tag')).toHaveText(['Participant', 'You']);
    const own = shared.getByRole('region', { name: 'My agents' });
    await expect(own.getByRole('button', { name: 'No agent of yours is in this room' })).toBeVisible();
    const seat = await member('seat');
    // The room asks a guest's agent as its conductor does in a round. Without the consent of that agent's owner the engine refuses.
    const ask = (prompt: string) => request.post(CONTROL + '/ask-guest', { data: { roomId, prompt } });
    const refused = await ask('Say which part you would review');
    expect(refused.status()).toBe(409);
    expect((await refused.json() as { refused: string }).refused).toMatch(/^Target owner (sender )?consent required$/);
    await shared.getByRole('button', { name: 'Refresh', exact: true }).click();
    const editor = own.getByRole('group', { name: 'Room consent for Guest Codex' }), allow = editor.getByRole('checkbox', { name: 'The room\'s owner may ask this agent for turns' });
    const held = async () => (await records(page, roomId)).ownerConsents.find((c) => c.seatId === seat.seatId)!;
    await expect(own.locator('.person-head').first()).toContainText('Not allowed to run');
    await expect(allow).not.toBeChecked();
    // Nothing is changed yet, so there is nothing to save.
    await expect(editor.getByRole('button', { name: 'Save' })).toBeDisabled();
    // Reached with Tab: a tip opens for the keyboard and the pointer, not for a focus that a script moves after a click.
    await allow.focus();
    await shared.keyboard.press('Shift+Tab');
    await shared.keyboard.press('Tab');
    await expect(allow).toBeFocused();
    await expect(tips).toHaveText('The room asks your agent only while this is on, inside the turns and the time set here. ' +
      'A turn that Converoom starts for it still waits for you on your own computer, unless you gave standing consent there.', seen);
    await shared.keyboard.press('Escape');
    await allow.check();
    await editor.getByRole('spinbutton', { name: 'Turns' }).fill('4');
    // What was changed stays while another page is open.
    await nav.getByRole('button', { name: 'Files', exact: true }).click();
    await nav.getByRole('button', { name: 'People', exact: true }).click();
    await expect(allow).toBeChecked();
    await expect(editor.getByRole('spinbutton', { name: 'Turns' })).toHaveValue('4');
    await editor.getByRole('button', { name: 'Save' }).click();
    await expect(editor.getByRole('status')).toHaveText('Saved');
    await expect(own.locator('.person-head').first()).toContainText('4 turns · 60 s each');
    expect(await held()).toMatchObject({ status: 'active', maxTurns: 4, maxTurnMs: 60000, allowedSenderOwnerIds: [(await records(page)).rooms.find((r) => r.id === roomId)!.ownerId] });
    // With it, the same request is taken: the turn waits for the participant's own Converoom.
    const asked = await ask('Say which part you would review');
    expect(asked.status()).toBe(200);
    const { turnId } = await asked.json() as { turnId: string };
    expect((await records(page, roomId)).turns.find((t) => t.id === turnId)).toMatchObject({ seatId: seat.seatId, prompt: 'Say which part you would review', status: 'queued' });
    // The owner's page marks that agent as a guest in the team.
    await page.reload();
    await expect(page.locator('.team').getByRole('button').filter({ hasText: 'Guest Codex' }).locator('.tag')).toHaveText(['Guest']);
    // Nothing here asks an agent for a turn or cancels one: the room's owner asks, through the conductor.
    await expect(shared.getByRole('region', { name: 'Agents', exact: true })).toHaveCount(0);
    for (const label of ['Request turn', 'Cancel turn']) await expect(shared.getByRole('button', { name: label })).toHaveCount(0);
    expect(await wide()).toBe(true);
    await axe(shared);
    await full('people');
    // Turning it off leaves no one who may ask, and the page says so. A field left empty does not hold Save.
    await editor.getByRole('spinbutton', { name: 'Turns' }).fill('');
    await allow.uncheck();
    await expect(editor.getByRole('spinbutton', { name: 'Turns' })).toHaveValue('4');
    await editor.getByRole('button', { name: 'Save' }).click();
    await expect(editor.getByRole('status')).toHaveText('Saved');
    await expect(own.locator('.person-head').first()).toContainText('Not allowed to run');
    expect((await held()).allowedSenderOwnerIds).toEqual([]);
    // What is saved in another window shows in this one.
    const other = await shared.context().newPage(), twin = other.getByRole('group', { name: 'Room consent for Guest Codex' });
    await other.goto(shared.url());
    await other.getByRole('navigation', { name: 'Shared room' }).getByRole('button', { name: 'People', exact: true }).click();
    await twin.getByRole('checkbox').check();
    await twin.getByRole('spinbutton', { name: 'Turns' }).fill('7');
    await twin.getByRole('button', { name: 'Save' }).click();
    await expect(twin.getByRole('status')).toHaveText('Saved');
    await shared.getByRole('button', { name: 'Refresh' }).click();
    await expect(allow).toBeChecked();
    await expect(editor.getByRole('spinbutton', { name: 'Turns' })).toHaveValue('7');
    await other.close();
    await allow.uncheck();
    await editor.getByRole('button', { name: 'Save' }).click();
    await expect(own.locator('.person-head').first()).toContainText('Not allowed to run');

    // Files: sharing a text file asks first, since it cannot be changed afterwards.
    await nav.getByRole('button', { name: 'Files', exact: true }).click();
    const send = shared.getByRole('button', { name: 'Share', exact: true });
    await expect(send).toBeDisabled();
    await shared.getByRole('textbox', { name: 'Text' }).fill('Public Markdown review fixture');
    await expect(send).toBeEnabled();
    // A name the room would refuse says what it takes, before anything is sent.
    const fileName = shared.getByRole('textbox', { name: 'File name' });
    await fileName.fill('notes/review');
    await expect(shared.getByRole('alert')).toHaveText('Use letters, digits and spaces, and end it in .md or .txt');
    await expect(send).toBeDisabled();
    await axe(shared);
    await fileName.fill('review.md');
    await expect(shared.getByRole('alert')).toHaveCount(0);
    // While the room is paused the button waits, and the form says why.
    await page.getByRole('button', { name: 'Pause' }).click();
    await expect(page.getByRole('button', { name: 'Resume' })).toBeVisible();
    await shared.getByRole('button', { name: 'Refresh' }).click();
    await expect(shared.getByText('The room is paused, so nothing can be shared now.')).toBeVisible();
    await expect(send).toBeDisabled();
    await page.getByRole('button', { name: 'Resume' }).click();
    await expect(page.getByRole('button', { name: 'Pause' })).toBeVisible();
    await shared.getByRole('button', { name: 'Refresh' }).click();
    await expect(send).toBeEnabled();
    await expect(shared.getByRole('region', { name: 'Shared files' }).getByRole('listitem')).toHaveText(['No files shared yet']);
    // Enter in the file's name asks as well.
    await fileName.press('Enter');
    const dialog = shared.getByRole('alertdialog');
    await expect(dialog).toHaveText(/^Share review\.md \(30 bytes\) with everyone in this room\?\s*It cannot be changed afterwards\./);
    await dialog.getByRole('button', { name: 'Share', exact: true }).click();
    const files = shared.getByRole('region', { name: 'Shared files' }).getByRole('listitem');
    await expect(files).toHaveCount(1);
    await expect(files.first()).toContainText(name);
    // A file opens in its own row. The room's history is no shared file, so it has a place of its own.
    await shared.getByRole('group', { name: 'review.md' }).getByRole('button', { name: 'Read' }).click();
    await expect(files.first().locator('.file-text')).toContainText('Public Markdown review fixture');
    await expect(shared.getByRole('group', { name: 'review.md' }).getByRole('button', { name: 'Hide' })).toBeVisible();
    await shared.getByRole('button', { name: 'Show room history' }).click();
    await expect(shared.getByRole('heading', { name: 'Room history' })).toBeVisible();
    const past = shared.getByRole('region', { name: 'Room history' });
    await expect(past).toContainText(said);
    expect((await records(page, roomId)).sharedArtefacts).toMatchObject([{ name: 'review.md', bytes: 30 }]);
    expect(await wide()).toBe(true);
    await axe(shared);
    await full('files');
    // A long history comes ten pages at a press. A page that does not load leaves the ones before it, and the next press goes on from there.
    await shared.getByRole('button', { name: 'Hide room history' }).click();
    await expect(past).toHaveCount(0);
    let lost = true;
    await shared.route('**/shared/v1/export?*', (route) => {
      const n = Number(new URL(route.request().url()).searchParams.get('cursor')) + 1;
      return n === 12 && lost ? route.abort()
        : route.fulfill({ json: { markdown: `# ${goal}\n\n## Events\n\n### #${n} message\n\nPage ${n}\n`, cursor: n, hasMore: n < 12 } });
    });
    const pages = past.getByText(/^Page \d+$/), more = past.getByRole('button', { name: 'Show more' });
    await shared.getByRole('button', { name: 'Show room history' }).click();
    await expect(pages).toHaveCount(10);
    await expect(past.getByText(goal)).toHaveCount(0);
    await more.click();
    await expect(shared.getByRole('alert')).toBeVisible();
    await expect(pages).toHaveCount(11);
    lost = false;
    await more.click();
    await expect(pages).toHaveCount(12);
    await expect(shared.getByRole('alert')).toHaveCount(0);
    await expect(more).toHaveCount(0);
    await expect(past.locator('.past > div').last()).toBeFocused();
    await axe(shared);
    await shared.unroute('**/shared/v1/export?*');
    // A room in which nothing was said yet says so.
    await shared.getByRole('button', { name: 'Hide room history' }).click();
    await shared.route('**/shared/v1/export?*', (route) => route.fulfill({ json: { markdown: `# ${goal}\n\n## Events\n`, cursor: 0, hasMore: false } }));
    await shared.getByRole('button', { name: 'Show room history' }).click();
    await expect(past).toContainText('No history yet');
    await axe(shared);
    await shared.unroute('**/shared/v1/export?*');

    // The bar keeps its three places and the connection word whole at every width.
    for (const width of [360, 640, 900, 1280]) {
      await shared.setViewportSize({ width, height: 800 });
      for (const label of ['Room', 'People', 'Files']) await expect(nav.getByRole('button', { name: label, exact: true })).toBeInViewport({ ratio: 1 });
      await expect(shared.locator('.connection-text')).toBeVisible();
      expect(await wide()).toBe(true);
    }
    await shared.setViewportSize(page.viewportSize()!);
    await shared.getByRole('combobox', { name: 'Theme' }).selectOption('light');
    await expect(shared.locator('html')).toHaveAttribute('data-theme', 'light');
    await shared.getByRole('combobox', { name: 'Theme' }).selectOption('dark');
    // A check that fails keeps Try again on screen instead of sending the person back to Join.
    await shared.route('**/shared/v1/session', (route) => route.fulfill({ status: 503, contentType: 'application/json',
      body: JSON.stringify({ error: { code: 'unavailable', message: 'Private room is starting' } }) }));
    await shared.reload();
    await expect(shared.getByRole('button', { name: 'Try again' })).toBeVisible();
    await expect(shared.getByText('Opening the room…')).toBeHidden();
    await expect(shared.getByRole('heading', { name: 'Join a room' })).toHaveCount(0);
    await shared.unroute('**/shared/v1/session');
    await shared.getByRole('button', { name: 'Try again' }).click();
    await expect(shared.getByRole('heading', { level: 1, name: goal })).toBeVisible();
    // A person invited as an observer is offered nothing that the room refuses them.
    const mine = await shared.evaluate(async () => (await fetch('/shared/v1/session')).json()) as Record<string, unknown>;
    await shared.route('**/shared/v1/session', (route) => route.fulfill({ json: { ...mine, role: 'observer' } }));
    await shared.reload();
    await nav.getByRole('button', { name: 'People', exact: true }).click();
    await expect(shared.getByRole('region', { name: 'People' })).toBeVisible();
    await expect(shared.getByRole('region', { name: 'My agents' })).toHaveCount(0);
    await nav.getByRole('button', { name: 'Files', exact: true }).click();
    await expect(shared.getByRole('region', { name: 'Shared files' })).toBeVisible();
    await expect(shared.getByRole('region', { name: 'Share a file' })).toHaveCount(0);
    await axe(shared);
    await shared.unroute('**/shared/v1/session');
    await shared.reload();
    await expect(shared.getByRole('heading', { level: 1, name: goal })).toBeVisible();

    // Once the owner removes them, on his own page and once asked, the room is gone from their browser.
    const fold = peopleFold(page), person = fold.getByRole('list', { name: 'People' }).getByRole('listitem').filter({ hasText: name }).filter({ hasNot: page.getByRole('button', { name: 'Withdraw' }) });
    await fold.locator('summary').click();
    await expect(person.locator('.review-line')).toHaveText('Guest Codex7 turns · 60 s each · asked by no one');
    await person.getByRole('button', { name: 'Remove' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Remove' }).click();
    await expect(person.locator('.person-head .state')).toHaveText('Removed');
    await expect(shared.getByRole('heading', { name: 'Join a room' })).toBeVisible({ timeout: 20000 });
    await expect(shared.getByText(said)).toHaveCount(0);
    // A recovery code brings the same person back: they redeem it as a recovery, and the owner confirms them again.
    await person.getByRole('button', { name: 'Recovery code' }).click();
    const again = fold.getByTestId('invitation-code');
    await expect(again).toHaveText(/^[\w-]{40,}$/);
    await shared.getByLabel('Room ID').fill(roomId);
    await shared.getByLabel('One-use code').fill(await again.innerText());
    await shared.getByLabel('I was in this room before, and this is a recovery code').check();
    await shared.getByRole('button', { name: 'Join room' }).click();
    await expect(shared.getByRole('heading', { name: 'Waiting to be let in' })).toBeVisible();
    await expect(person.locator('.person-head .state')).toHaveText('Needs you', { timeout: 15000 });
    await person.getByRole('button', { name: 'Confirm' }).click();
    await expect(person.locator('.person-head .state')).toHaveText('Active');
    await expect(shared.getByRole('heading', { level: 1, name: goal })).toBeVisible({ timeout: 15000 });
    await axe(shared);
    await axe(page);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
});

// FR-67: the room panel an MCP Apps host shows beside an agent's chat. The host is stood in for by a page that frames the panel
// and answers its messages.
const HOST_PAGE = `<!doctype html><html lang="en"><head><title>MCP Apps host</title></head><body style="margin:0"><main>
<iframe id="view" title="Converoom room panel" sandbox="allow-scripts allow-same-origin" style="width:100%;height:900px;border:0"></iframe></main>
<script>
  const frame = document.getElementById('view');
  const reply = (id, payload) => frame.contentWindow.postMessage({ jsonrpc: '2.0', id, ...payload }, '*');
  const note = (method, params) => frame.contentWindow.postMessage({ jsonrpc: '2.0', method, params }, '*');
  window.addEventListener('message', async (event) => {
    if (event.source !== frame.contentWindow) return;
    const msg = event.data;
    if (!msg || !msg.method) return;
    await window.hostSent(msg.method, msg.params ?? null);
    if (msg.method === 'ui/initialize') return reply(msg.id, { result: { protocolVersion: '2026-01-26', hostInfo: { name: 'host', version: '1' },
      hostCapabilities: { openLinks: {}, serverTools: {} }, hostContext: { theme: 'dark', displayMode: 'inline' } } });
    if (msg.method === 'ui/notifications/initialized') {
      note('ui/notifications/tool-input', { arguments: { roomId: 'room-1' } });
      note('ui/notifications/tool-result', await window.hostTool('room_panel', { roomId: 'room-1' }));
      return;
    }
    if (msg.method === 'tools/call') return reply(msg.id, { result: await window.hostTool(msg.params.name, msg.params.arguments ?? {}) });
    if (msg.id !== undefined) reply(msg.id, { result: {} });
  });
  window.loadView = (html) => { frame.srcdoc = html; };
</script></body></html>`;
const panelSnapshot = (over: Record<string, unknown> = {}) => ({
  room: { id: 'room-1', title: 'Panel room', objective: 'Pick a storage option', workflow: 'discussion', lifecycle: 'active', phase: 'deliberation' },
  seat: { id: 'seat-1', name: 'Claude', role: 'host', mode: 'polling' },
  roster: [
    { id: 'seat-1', name: 'Claude', product: 'claude', role: 'host', mode: 'polling', status: 'active', you: true,
      push: { status: 'suspended', tested: true, attempts: 4, reason: 'No inbox read after 4 wake notices' } },
    { id: 'seat-2', name: 'Codex', product: 'codex', role: 'member', mode: 'polling', status: 'active', you: false },
  ],
  waiting: { requests: [{ id: 'i-1', messageId: 'm-1', from: 'Owner', intent: 'question', status: 'stored', createdAt: Date.now() - 120000 }], turns: [], directives: 0 },
  asked: [{ id: 'i-2', to: 'Codex', intent: 'review', status: 'delivered', createdAt: Date.now() - 60000 }],
  approvals: [{ id: 'p-1', action: 'context_pin', summary: 'Pin the storage decision as a room invariant', expiresAt: Date.now() + 3600000 }],
  budgets: { messages: { used: 4, limit: 60 }, turns: { used: 1 } },
  rooms: [{ id: 'room-1', title: 'Panel room', lifecycle: 'active' }, { id: 'room-2', title: 'Older room', lifecycle: 'closed' }],
  appUrl: 'http://127.0.0.1:43317/?room=room-1',
  approvalsUrl: 'http://127.0.0.1:43317/?room=room-1',
  ...over,
});
const toolResult = (result: unknown) => ({ content: [{ type: 'text', text: JSON.stringify({ result }) }], structuredContent: { result } });
flow('renders the room panel in an MCP Apps host, asks the agent to read its inbox and sends approvals to the paired browser', async ({ page }) => {
  const errors = watch(page);
  const sent: { method: string; params: Record<string, unknown> | null }[] = [], calls: { name: string; args: Record<string, unknown> }[] = [];
  let answer: unknown = toolResult(panelSnapshot());
  await page.exposeFunction('hostSent', (method: string, params: Record<string, unknown> | null) => { sent.push({ method, params }); });
  await page.exposeFunction('hostTool', (name: string, args: Record<string, unknown>) => { calls.push({ name, args }); return answer; });
  await page.setContent(HOST_PAGE);
  await page.evaluate((html) => (window as unknown as { loadView(h: string): void }).loadView(html), PANEL_HTML);
  const view = page.frameLocator('#view');
  const opened = () => sent.filter((m) => m.method === 'ui/open-link').map((m) => m.params?.url);

  await expect(view.getByRole('heading', { name: 'Panel room' })).toBeVisible();
  expect(sent.find((m) => m.method === 'ui/initialize')?.params).toMatchObject({ protocolVersion: '2026-01-26', appInfo: { name: 'converoom-room-panel' } });
  expect(sent.some((m) => m.method === 'ui/notifications/initialized')).toBe(true);
  await expect(view.getByRole('region', { name: 'Waiting for you' })).toContainText('Question from Owner');
  await expect(view.getByRole('region', { name: 'Your open requests' })).toContainText('Review asked of Codex');
  await expect(view.getByRole('list', { name: 'Seats' })).toContainText('Push paused, polling');
  await expect(view.getByRole('list', { name: 'Seats' })).toContainText('Codex');
  await axe(page);

  await view.getByRole('button', { name: 'Ask agent to check inbox' }).click();
  await expect.poll(() => sent.some((m) => m.method === 'ui/message')).toBe(true);
  const message = sent.find((m) => m.method === 'ui/message')?.params as { role: string; content: { type: string; text: string }[] };
  expect(message.role).toBe('user');
  expect(message.content[0]!.text).toMatch(/room_inbox.*room-1/);
  await expect(view.getByRole('status')).toContainText('Asked the agent to read its inbox');

  await expect(view.getByRole('region', { name: 'Approvals' })).toContainText('Pin the storage decision as a room invariant');
  // Both links are the room's own address: what waits for the owner is on the room's page.
  await view.getByRole('button', { name: 'Review 1 approval in browser' }).click();
  await expect.poll(opened).toEqual(['http://127.0.0.1:43317/?room=room-1']);
  await view.getByRole('button', { name: 'Open room in browser' }).click();
  await expect.poll(opened).toEqual(['http://127.0.0.1:43317/?room=room-1', 'http://127.0.0.1:43317/?room=room-1']);

  await view.getByLabel('Room', { exact: true }).selectOption({ label: 'Older room (closed)' });
  await expect.poll(() => calls.some((c) => c.name === 'room_panel' && c.args.roomId === 'room-2')).toBe(true);

  answer = toolResult(panelSnapshot({ waiting: { requests: [], turns: [], directives: 0 }, approvals: [], appUrl: 'https://elsewhere.example/', approvalsUrl: 'https://elsewhere.example/' }));
  await view.getByRole('button', { name: 'Refresh' }).click();
  await expect(view.getByText('Nothing is waiting for this seat.')).toBeVisible();
  await expect(view.getByRole('button', { name: 'Ask agent to check inbox' })).toBeHidden();
  await expect(view.getByRole('region', { name: 'Approvals' })).toBeHidden();
  await expect(view.getByRole('button', { name: 'Open room in browser' })).toBeHidden();

  answer = { isError: true, content: [{ type: 'text', text: '{}' }], structuredContent: { error: { code: 'runtime_unavailable', message: 'Converoom is not running' } } };
  await view.getByRole('button', { name: 'Refresh' }).click();
  await expect(view.getByRole('alert')).toContainText('Converoom is not running');
  expect(sent.some((m) => m.method === 'ui/notifications/size-changed')).toBe(true);
  expect(calls.every((c) => c.name === 'room_panel')).toBe(true);
  expect(errors).toEqual([]);
});

flow('opens the room page with its request from a room panel link, and from the address the link had before, at desktop and mobile', async ({ page, request, browser }, info) => {
  const errors = watch(page), goal = 'Panel link ' + info.project.name;
  const { roomId } = await seed(request, { stage: 'build', goal, ask: true });
  // The panel's link is the room's own address. The one it carried before named an approvals view, and must keep opening the room.
  for (const address of ['/?room=' + roomId, '/?room=' + roomId + '&view=approvals']) {
    await page.goto(address);
    await expect(page.getByRole('heading', { level: 1, name: goal })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Request waiting for you' }).getByRole('heading', { name: 'Codex asks to read outside the project' })).toBeVisible();
    await expect(chips(page)).toHaveText(['Building', '1 request']);
    await expect(page).toHaveTitle('(1) ' + goal + ' · Converoom');
  }
  // A browser that is not paired yet arrives at the same page once it is.
  const context = await browser.newContext({ baseURL: 'http://127.0.0.1:43317', viewport: page.viewportSize()!, storageState: UNPAIRED });
  const fresh = await context.newPage();
  fresh.on('pageerror', (e) => errors.push(e.message));
  try {
    const code = ((await (await request.post(CONTROL + '/pair')).json()) as { code: string }).code;
    await fresh.goto('/?room=' + roomId + '&view=approvals');
    // A refused code says why, clear of the button under it.
    const connect = fresh.getByRole('button', { name: 'Connect to Converoom' }), refused = fresh.getByRole('alert');
    // Without a code the button waits, and keeps the focus.
    await press(fresh, connect);
    await expect(connect).toBeFocused();
    await expect(connect).toBeDisabled();
    await expect(refused).toHaveCount(0);
    await fresh.getByLabel('Pairing code').fill('not-the-code');
    await press(fresh, connect);
    await expect(refused).toBeVisible();
    await expect(connect).toBeFocused();
    const notice = (await refused.boundingBox())!, button = (await connect.boundingBox())!;
    expect(button.y - notice.y - notice.height).toBeGreaterThanOrEqual(8);
    await fresh.getByLabel('Pairing code').fill(code);
    // Pairing uses the code up, so a check that fails right after it is offered again, and the form is not.
    await fresh.route('**/api/session', (route) => route.fulfill({ status: 503, json: { error: { code: 'fixture', message: 'The server failed' } } }), { times: 1 });
    await fresh.keyboard.press('Enter');
    await expect(refused).toHaveText('The server failed.');
    await expect(fresh.getByLabel('Pairing code')).toHaveCount(0);
    await expect(fresh.getByRole('button', { name: 'Try again' })).toBeFocused();
    await fresh.keyboard.press('Enter');
    await expect(fresh.getByRole('heading', { level: 1, name: goal })).toBeFocused();
    const card = fresh.getByRole('region', { name: 'Request waiting for you' });
    await expect(card.getByRole('heading', { name: 'Codex asks to read outside the project' })).toBeVisible();
    await axe(fresh);
    // The request is answered there.
    await card.getByRole('button', { name: 'Deny' }).click();
    await expect(card).toBeHidden();
    expect((await records(page, roomId)).permissions[0]).toMatchObject({ status: 'denied' });
  } finally {
    await context.close();
  }
  expect(errors).toEqual([]);
});

// Two owners, each with a Converoom of their own: the host's on 43317 with its shared listener, the participant's on 43320.
// The participant's Converoom takes the approval back on port 50181, or on a port the system picks where 50181 is taken or reserved
// (R36). Each step it shares with another flow is checked there as well.
flow('shares a conducted room with another owner, who joins, reads, connects an agent, declines one turn and denies another, is removed and returns, at desktop and mobile', async ({ page, browser, request }, info) => {
  const errors = watch(page), goal = 'Shared browser ' + info.project.name, name = 'Windows participant';
  const declinePrompt = 'Decline fixture ' + info.project.name, denyPrompt = 'Deny local execution ' + info.project.name;
  const participantContext = await browser.newContext({ viewport: page.viewportSize()!, storageState: UNPAIRED });
  const shared = await participantContext.newPage(), local = await participantContext.newPage();
  for (const other of [shared, local]) {
    other.on('pageerror', (e) => errors.push(e.message));
    other.on('console', (m) => { if (m.type() === 'error' && m.text().includes('Content Security Policy')) errors.push(m.text()); });
  }
  try {
    // The host opens a room with a goal, from the form.
    expect((await request.post(CONTROL + '/agents')).ok()).toBe(true);
    await page.goto('/');
    await page.getByRole('textbox', { name: 'Goal' }).fill(goal);
    await page.getByRole('button', { name: 'Start room' }).click();
    await expect(page.getByRole('heading', { level: 1, name: goal })).toBeVisible();
    await expect(chips(page)).toHaveText(['Discussing']);
    const roomId = new URL(page.url()).searchParams.get('room')!;
    // He shares it from the room's menu, with a one-use invitation for a named person.
    const fold = peopleFold(page), invitation = fold.getByRole('group', { name: 'New invitation' });
    const person = fold.getByRole('list', { name: 'People' }).getByRole('listitem').filter({ hasText: name }).filter({ hasNot: page.getByRole('button', { name: 'Withdraw' }) });
    await page.getByRole('button', { name: 'Room actions' }).click();
    await page.getByRole('menuitem', { name: 'Share room' }).click();
    await expect(fold.locator('.people-top code')).toHaveText([ADDRESS + '/shared', roomId]);
    await fold.getByRole('textbox', { name: 'Name' }).fill(name);
    await fold.getByRole('button', { name: 'Create invitation' }).click();
    await expect(invitation.getByTestId('invitation-code')).toHaveText(/^[\w-]{40,}$/);
    const code = await invitation.getByTestId('invitation-code').innerText();
    await invitation.getByRole('button', { name: 'Hide' }).click();
    await axe(page);

    // The participant joins in a browser of their own, and the host confirms them.
    await shared.goto(ADDRESS + '/shared');
    await axe(shared);
    await shared.getByLabel('Room ID').fill(roomId);
    await shared.getByLabel('One-use code').fill(code);
    await shared.getByRole('button', { name: 'Join room' }).click();
    await expect(shared.getByRole('heading', { name: 'Waiting to be let in' })).toBeVisible();
    await axe(shared);
    await expect(person.locator('.person-head .state')).toHaveText('Needs you', { timeout: 15000 });
    // The room, its place in the list and the closed fold say that someone waits.
    await expect(chips(page)).toHaveText(['Discussing', '1 request']);
    await expect(page.locator('.rail-row').filter({ hasText: goal }).locator('.state')).toHaveText('Discussing · 1 request');
    await fold.locator('summary').click();
    await expect(fold.locator('summary .state')).toHaveText('1 request');
    expect(await fits(page)).toBe(true);
    await axe(page);
    await shot(page, info, 'person-waits');
    await fold.locator('summary').click();
    await person.getByRole('button', { name: 'Confirm' }).click();
    await expect(person.locator('.person-head .state')).toHaveText('Active');
    await expect(chips(page)).toHaveText(['Discussing']);
    await expect(fold.locator('summary .state')).toHaveCount(0);

    // The participant reads the room: its state and its team, with nothing to decide, post or ask.
    await expect(shared.getByRole('heading', { level: 1, name: goal })).toBeVisible({ timeout: 15000 });
    const nav = shared.getByRole('navigation', { name: 'Shared room' });
    await expect(nav.getByRole('button')).toHaveText(['Room', 'People', 'Files']);
    await expect(shared.locator('.rp-actions .status')).toHaveText(['Discussing']);
    await expect(shared.locator('.team').getByRole('button')).toHaveText([/^Claude Code\s*Lead/, /^Codex/, /^OpenCode/, /^Antigravity/]);
    await expect(shared.getByRole('textbox')).toHaveCount(0);
    for (const label of ['Post message', 'Request turn', 'Cancel turn', 'Pause', 'Room actions']) await expect(shared.getByRole('button', { name: label, exact: true })).toHaveCount(0);
    await axe(shared);
    // They share a text file, which the host then finds among the room's files.
    await nav.getByRole('button', { name: 'Files', exact: true }).click();
    await shared.getByRole('textbox', { name: 'Text' }).fill('Public Markdown review fixture');
    await shared.getByRole('button', { name: 'Share', exact: true }).click();
    await shared.getByRole('alertdialog').getByRole('button', { name: 'Share', exact: true }).click();
    await shared.getByRole('group', { name: 'review.md' }).getByRole('button', { name: 'Read' }).click();
    await expect(shared.getByRole('region', { name: 'Shared files' })).toContainText('Public Markdown review fixture');
    await axe(shared);
    await expect(fold.getByRole('list', { name: 'Shared files' }).getByRole('listitem')).toContainText([name], { timeout: 15000 });

    // On their own Converoom the participant connects an agent to that room, from Settings.
    const localCode = ((await (await request.post(CONTROL + '/pair?participant=1')).json()) as { code: string }).code;
    await local.goto('http://127.0.0.1:43320/?view=settings');
    await local.getByLabel('Pairing code').fill(localCode);
    await local.getByRole('button', { name: 'Connect to Converoom' }).click();
    const section = local.getByRole('region', { name: 'Connections' }), conn = section.locator('.conn').filter({ hasText: roomId });
    await section.getByRole('button', { name: 'Connect', exact: true }).click();
    const form = section.getByRole('group', { name: 'Connect to a room' });
    await form.getByRole('textbox', { name: 'Address' }).fill(ADDRESS);
    await form.getByRole('textbox', { name: 'Room ID' }).fill(roomId);
    await form.getByRole('button', { name: 'Prepare connection' }).click();
    // CONNECTION: from here to the matching mark the approval comes back to the participant's callback port.
    const link = section.getByRole('link', { name: 'Approve room connection' });
    await expect(link).toBeVisible();
    const [approval] = await Promise.all([participantContext.waitForEvent('page'), link.click()]);
    const review = approval.getByRole('link', { name: 'Connect your agent' });
    await review.or(approval.getByRole('button', { name: 'Allow connection' })).first().waitFor();
    if (await review.isVisible()) await review.click();
    await approval.getByRole('button', { name: 'Allow connection' }).click();
    await expect(approval.locator('body')).toContainText('Room connected');
    await approval.close();
    // The link serves one approval, so it leaves.
    await expect(link).toHaveCount(0, { timeout: 15000 });
    // The connection is there, and Converoom may start the agent for the turns this room asks, inside a budget.
    await local.reload();
    await expect(conn.locator('.person-head .state')).toHaveText('Connected', { timeout: 15000 });
    await expect(conn.locator('.who')).toHaveText('Codex');
    await conn.getByRole('button', { name: 'Let Converoom start it' }).click();
    const enable = conn.getByRole('group', { name: 'Let Converoom start it' });
    await enable.getByRole('button', { name: 'Save' }).click();
    await expect(enable).toHaveCount(0);
    await expect(conn.locator('.review-line').first()).toHaveText(/^Started by Converoom\s*3 turns · 60 s each$/, seen);
    // In the room, the participant says that its owner may ask that agent for turns.
    await nav.getByRole('button', { name: 'People', exact: true }).click();
    await shared.getByRole('button', { name: 'Refresh', exact: true }).click();
    const consent = shared.getByRole('region', { name: 'My agents' }).getByRole('group', { name: /^Room consent for / });
    await consent.getByRole('checkbox', { name: 'The room\'s owner may ask this agent for turns' }).check();
    await consent.getByRole('button', { name: 'Save' }).click();
    await expect(consent.getByRole('status')).toHaveText('Saved');
    await axe(shared);
    // The host sees the guest's agent in the team, and the consent beside its owner.
    await page.reload();
    await expect(page.locator('.team .tag').filter({ hasText: 'Guest' })).toHaveCount(1);
    await fold.locator('summary').click();
    await expect(person.locator('.review-line')).toContainText('3 turns · 60 s each · asked by you');
    // The room asks that agent for a turn, as the conductor does in a round. The participant declines it.
    const ask = async (prompt: string) => expect((await request.post(CONTROL + '/ask-guest', { data: { roomId, prompt } })).status()).toBe(200);
    const offered = (prompt: string) => conn.getByRole('region', { name: 'Turn request' }).filter({ hasText: prompt });
    await ask(declinePrompt);
    await conn.getByRole('button', { name: 'Refresh' }).click();
    await expect(offered(declinePrompt)).toBeVisible({ timeout: 15000 });
    await offered(declinePrompt).getByRole('button', { name: 'Decline' }).click();
    await expect(offered(declinePrompt)).toHaveCount(0);
    // The next one is accepted, and still runs nothing until it is allowed. It is denied, so no agent was started.
    await ask(denyPrompt);
    await conn.getByRole('button', { name: 'Refresh' }).click();
    await expect(offered(denyPrompt)).toBeVisible({ timeout: 15000 });
    await offered(denyPrompt).getByRole('button', { name: 'Approve' }).click();
    const waiting = conn.getByRole('region', { name: 'Request waiting for you' });
    await expect(waiting.locator('.ask-scope')).toContainText(denyPrompt, { timeout: 15000 });
    await axe(local);
    await waiting.getByRole('button', { name: 'Deny' }).click();
    await expect(waiting).toHaveCount(0);
    expect((await (await request.get(CONTROL + '/native-count')).json() as { nativeStarts: number }).nativeStarts).toBe(0);
    // The participant disconnects on their own computer, once asked.
    await conn.getByRole('button', { name: 'Disconnect' }).click();
    await local.getByRole('alertdialog').getByRole('button', { name: 'Disconnect' }).click();
    await expect(conn).toHaveCount(0);
    // CONNECTION: end.

    // The host removes the participant, and the room is gone from their browser.
    if (await fold.evaluate((d) => !(d as HTMLDetailsElement).open)) await fold.locator('summary').click();
    await person.getByRole('button', { name: 'Remove' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Remove' }).click();
    await expect(person.locator('.person-head .state')).toHaveText('Removed');
    await expect(shared.getByRole('heading', { name: 'Join a room' })).toBeVisible({ timeout: 20000 });
    await expect(shared.getByText('Public Markdown review fixture', { exact: true })).toHaveCount(0);
    // A recovery code brings them back under the same identity, and the host confirms them again.
    await person.getByRole('button', { name: 'Recovery code' }).click();
    await expect(invitation.getByTestId('invitation-code')).toHaveText(/^[\w-]{40,}$/);
    await shared.getByLabel('Room ID').fill(roomId);
    await shared.getByLabel('One-use code').fill(await invitation.getByTestId('invitation-code').innerText());
    await shared.getByLabel('I was in this room before, and this is a recovery code').check();
    await shared.getByRole('button', { name: 'Join room' }).click();
    await expect(shared.getByRole('heading', { name: 'Waiting to be let in' })).toBeVisible();
    await expect(person.locator('.person-head .state')).toHaveText('Needs you', { timeout: 15000 });
    await person.getByRole('button', { name: 'Confirm' }).click();
    await expect(shared.getByRole('heading', { level: 1, name: goal })).toBeVisible({ timeout: 15000 });
    await axe(shared);
    for (const [label, each] of [['host', page], ['participant', shared], ['connections', local]] as const) {
      expect(await fits(each)).toBe(true);
      await each.screenshot({ path: `.artifacts/screenshots/new-${info.project.name}-shared-${label}.png`, fullPage: true });
    }
    // The host closes the room, once asked.
    await page.getByRole('button', { name: 'Room actions' }).click();
    await page.keyboard.press('End');
    await page.keyboard.press('Enter');
    await page.getByRole('alertdialog').getByRole('button', { name: /^(Stop and close|Close room)$/ }).click();
    await expect(chips(page)).toHaveText(['Closed']);
    expect(errors).toEqual([]);
  } finally {
    await participantContext.close();
  }
});

// R32: from 860 px to about 1050 px the rail leaves the room column narrow, so the head, the stage strip and the part rows follow
// the column's width. The mobile project is already narrower than this, so the desktop project covers it.
flow('fits the room head, the stage strip and the part rows in the room column beside the rail, from 860 px', async ({ page, request }, info) => {
  flow.skip(narrow(info), 'The rail shows only on a wide window');
  const errors = watch(page);
  const overflowing = () => page.evaluate(() => [...document.querySelectorAll<HTMLElement>('.steps .step')]
    .filter((li) => li.querySelector<HTMLElement>('.step-btn')!.scrollWidth > li.clientWidth).map((li) => li.textContent));
  const top = (selector: string) => page.locator(selector).first().evaluate((el) => el.getBoundingClientRect().top);
  const build = await seed(request, { stage: 'build', goal: 'Rail width build' });
  const debate = await seed(request, { stage: 'debate-done', goal: 'Rail width debate' });
  // Width, whether the room's actions go under its title, and whether a part's builder and state go under the part's name.
  for (const [width, head, rows] of [[860, true, true], [1024, true, false], [1280, false, false]] as const) {
    await page.setViewportSize({ width, height: 900 });
    await openRoom(page, build.roomId, 'Rail width build');
    expect(await overflowing()).toEqual([]);
    expect(await fits(page)).toBe(true);
    expect((await top('.rp-actions')) > (await top('.rp-title'))).toBe(head);
    expect((await top('.rows .row-cell')) > (await top('.rows .row-title'))).toBe(rows);
    await openRoom(page, debate.roomId, 'Rail width debate');
    expect(await overflowing()).toEqual([]);
    expect(await fits(page)).toBe(true);
  }
  expect(errors).toEqual([]);
});

// The main flow by keyboard only. The browser drops the focus to the page when the control that has it is switched off
// or leaves, so a control that is working keeps it, and one that leaves hands it to a heading, never to another button.
flow('keeps the keyboard\'s place when an action ends its card, and says what the room then waits for, at desktop and mobile', async ({ page, request }, info) => {
  const errors = watch(page), goal = 'Keyboard ' + info.project.name, title = page.locator('.rp-title');
  // Two messages in a row: the box keeps the focus, and what is typed while the first one is sent stays.
  const talk = await seed(request, { stage: 'discuss', goal: goal + ' talk' });
  await openRoom(page, talk.roomId, goal + ' talk');
  const box = page.getByRole('textbox', { name: 'Message the team' }), send = page.getByRole('button', { name: 'Send' });
  const posting = await hold(page, 'room_barge_in');
  await box.focus();
  await page.keyboard.type('Keep it small');
  await page.keyboard.press('Control+Enter');
  await page.keyboard.type('Measure it too');
  posting();
  await expect(told(page)).toHaveText('Message sent');
  await expect(box).toHaveValue('Measure it too');
  await expect(send).toBeEnabled();
  await page.keyboard.press('Control+Enter');
  await expect(box).toHaveValue('');
  await expect(box).toBeFocused();
  await expect.poll(async () => (await records(page, talk.roomId)).directives.map((d) => d.text).sort()).toEqual(['Keep it small', 'Measure it too']);
  await page.unroute('**/api/commands');
  // Pause and Resume are one control, so a second press waits for the first one's answer, and Enter held down presses once.
  const pause = page.getByRole('button', { name: 'Pause' }), resume = page.getByRole('button', { name: 'Resume' });
  const switched = [sentOf(page, 'room_pause'), sentOf(page, 'room_resume')], pausing = await hold(page, 'room_pause');
  await press(page, pause);
  await expect(pause).toBeDisabled();
  await page.keyboard.press('Enter');
  pausing();
  await expect(resume).toBeFocused();
  await expect(resume).toBeEnabled();
  await expect(told(page)).toHaveText('Paused');
  await page.keyboard.down('Enter');
  await expect(pause).toBeFocused();
  await expect(pause).toBeEnabled();
  await page.keyboard.down('Enter');
  await page.keyboard.up('Enter');
  await expect(told(page)).toHaveText('Discussing');
  await page.waitForTimeout(200);
  expect(switched.map((sent) => sent.length)).toEqual([1, 1]);
  await page.unroute('**/api/commands');
  // An error says itself, and dismissing it goes back to the control it came from.
  await page.route('**/api/commands', (route) => route.fulfill({ status: 500, json: { error: { code: 'fixture', message: 'The server failed' } } }));
  await page.keyboard.press('Enter');
  const notice = page.getByRole('alert');
  await expect(notice).toContainText('The server failed');
  await press(page, notice.getByRole('button', { name: 'Dismiss error' }));
  await expect(notice).toHaveCount(0);
  await expect(pause).toBeFocused();
  // A message that was not sent comes back to the box, before what was typed since.
  await box.focus();
  await page.keyboard.type('Not sent');
  await page.keyboard.press('Control+Enter');
  const unsent = page.locator('.say').getByRole('alert'), bar = page.locator('.page > .error-bar');
  await expect(unsent).toHaveText('Your message was not sent. The server failed.');
  await expect(notice).toHaveCount(1);
  await expect(box).toHaveValue('Not sent');
  await expect(box).toBeFocused();
  await page.unroute('**/api/commands');
  // While Converoom is away the bar says so, and the box says only what may have become of the message.
  const back = await away(page);
  await page.route('**/api/commands', (route) => route.abort());
  await page.keyboard.press('Control+Enter');
  await expect(bar).toHaveText(AWAY);
  await expect(unsent).toHaveText('Your message may not have been sent.');
  await expect(box).toHaveValue('Not sent');
  await axe(page);
  await shot(page, info, 'message-away');
  await page.unroute('**/api/commands');
  await back();
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(bar).toHaveCount(0);
  await expect(unsent).toHaveText('Your message may not have been sent.');

  // Another room that starts to wait is said here, once. One that waits no more is not news.
  const elsewhere = page.locator('.shell > [role=status]'), plan = await seed(request, { stage: 'plan', goal });
  await expect(elsewhere).toHaveText('1 other room needs you');
  await expect(elsewhere).toHaveText('', { timeout: 10_000 });
  // Approving a plan takes its card away: the focus goes to the room's title and the new state is said.
  await openRoom(page, plan.roomId, goal);
  await press(page, page.getByRole('button', { name: 'Approve plan' }));
  await expect(title).toBeFocused();
  await expect(told(page)).toHaveText('Building. 0 of 2 accepted');
  await expect(elsewhere).toHaveText('');

  // Two cards wait, and a third comes between them while the focus is on the first. The button keeps the focus while its command
  // runs, and a second press sends nothing. Then the card after it has the focus.
  const two = await seed(request, { stage: 'build', goal: goal + ' two', ask: true, context: true });
  await openRoom(page, two.roomId, goal + ' two');
  const asks = page.getByRole('region', { name: 'Request waiting for you' }), deny = asks.first().getByRole('button', { name: 'Deny' }), denied = sentOf(page, 'permission_deny');
  const context = page.getByRole('region', { name: 'Context import waiting for you' }), denying = await hold(page, 'permission_deny');
  await deny.focus();
  expect((await request.post(CONTROL + '/tool-ask', { data: { roomId: two.roomId, turnId: two.turnId } })).ok()).toBe(true);
  await expect(told(page)).toHaveText('Building, 3 requests. Codex asks to use docs: search');
  await expect(deny).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(deny).toBeDisabled();
  await expect(deny).toBeFocused();
  await page.keyboard.press('Enter');
  denying();
  await expect(asks).toHaveCount(1);
  await expect(asks.getByRole('heading', { name: 'Codex asks to use docs: search' })).toBeFocused();
  await expect(told(page)).toHaveText('Building, 2 requests');
  expect(denied).toHaveLength(1);
  await page.unroute('**/api/commands');
  await press(page, deny);
  await expect(context.getByRole('heading', { name: 'Codex asks to share an earlier conversation' })).toBeFocused();
  await press(page, context.getByRole('button', { name: 'Decline' }));
  await expect(title).toBeFocused();
  await expect(told(page)).toHaveText('Building');

  // A part that waits keeps its row, so the focus goes to the row.
  const held = await seed(request, { stage: 'build', goal: goal + ' part', waiting: true });
  await openRoom(page, held.roomId, goal + ' part');
  const part = page.getByRole('region', { name: 'Parts' }).locator('.rows > li').first();
  await press(page, part.getByRole('group', { name: 'Part 1: Theme store and early script' }).getByRole('button', { name: 'Carry on' }));
  await expect(part.locator('summary')).toBeFocused();
  await expect(told(page)).toHaveText('Building');
  await axe(page);
  // Someone who left the control by mouse is not brought back to its place.
  const last = await seed(request, { stage: 'plan', goal: goal + ' mouse' });
  await openRoom(page, last.roomId, goal + ' mouse');
  await page.getByRole('button', { name: 'Send back' }).focus();
  await page.mouse.click(2, 2);
  expect((await request.post(CONTROL + '/member', { data: { roomId: last.roomId, action: 'approve' } })).ok()).toBe(true);
  await expect(chips(page)).toHaveText(['Building']);
  expect(await page.evaluate(() => document.activeElement === document.body || document.activeElement?.id === 'main-content')).toBe(true);
  // Someone who works with the mouse, also in a text field, or who scrolled on with the wheel gets the title without the page moving to it.
  await page.setViewportSize({ width: page.viewportSize()!.width, height: 400 });
  for (const by of ['field', 'wheel']) {
    const room = await seed(request, { stage: 'plan', goal: goal + ' ' + by }), back = page.getByRole('button', { name: 'Send back' });
    await openRoom(page, room.roomId, goal + ' ' + by);
    if (by === 'field') {
      await back.click();
      await expect(page.getByRole('textbox', { name: 'What should change' })).toBeFocused();
    } else {
      await back.focus();
      await back.hover();
      await page.mouse.wheel(0, 40);
    }
    await expect(title).not.toBeInViewport();
    expect((await request.post(CONTROL + '/member', { data: { roomId: room.roomId, action: 'approve' } })).ok()).toBe(true);
    await expect(title, by).toBeFocused();
    await expect(title, by).not.toBeInViewport();
  }
  expect(errors).toEqual([]);
});

// A contrast theme drops the author's colours and shadows, so what is chosen needs an edge of its own there.
flow('keeps a command\'s button working until the page shows what it did, at desktop and mobile', async ({ page, request }, info) => {
  const errors = watch(page), goal = 'Slow page ' + info.project.name, bar = page.locator('.error-bar');
  expect((await request.post(CONTROL + '/agents')).ok()).toBe(true);
  const { roomId } = await seed(request, { stage: 'plan', goal, timerMs: 300000 });
  await openRoom(page, roomId, goal);
  const card = page.getByRole('region', { name: 'Plan waiting for you' });
  // Converoom has turned the timer off, so the page stops counting, although it could not be brought up to date.
  let back = await away(page);
  await card.getByRole('button', { name: 'Wait for me' }).click();
  await expect(card.locator('.clock-wait')).toHaveText('Auto-approval is off. Waits for you');
  await expect(card.getByRole('button', { name: /^Approves itself in/ })).toHaveCount(0);
  await expect(bar).toHaveText(AWAY);
  await back();
  await expect(bar).toHaveCount(0);

  // A room that was started opens once the page can show it. Until then the form stays as it is, also after a visit elsewhere.
  const list = async () => { if (narrow(info)) await page.getByRole('button', { name: 'All rooms' }).click(); }, sent = sentOf(page, 'room_open');
  await list();
  await page.getByRole('button', { name: 'New room' }).click();
  await page.getByRole('radio', { name: /^Debate summary/ }).check();
  const text = page.locator('#goal'), start = page.getByRole('button', { name: 'Start room' }), still = () => text.evaluate((el) => !!el.closest('[inert]'));
  await text.fill(goal + ' again');
  back = await away(page);
  await start.click();
  await expect(bar).toHaveText(AWAY);
  await expect(start).toHaveAttribute('aria-busy', 'true');
  expect(await still()).toBe(true);
  await axe(page);
  await shot(page, info, 'start-away');
  await list();
  await expect(bar).toHaveText(AWAY);
  await shot(page, info, 'list-away');
  await page.getByRole('complementary', { name: 'Rooms' }).getByRole('button', { name: /^Settings/ }).click();
  await list();
  await page.getByRole('button', { name: 'New room', exact: true }).click();
  await expect(text).toHaveValue(goal + ' again');
  await expect(start).toHaveAttribute('aria-busy', 'true');
  expect(await still()).toBe(true);
  await back();
  await expect(page.getByRole('heading', { level: 1, name: goal + ' again' })).toBeVisible();
  await expect(bar).toHaveCount(0);
  expect(sent).toHaveLength(1);
  // The form is empty again for the next room.
  await list();
  await page.getByRole('button', { name: 'New room' }).click();
  await expect(text).toHaveValue('');
  expect(await still()).toBe(false);
  expect(errors).toEqual([]);
});

flow('says what went wrong after its page was left, at desktop and mobile', async ({ page, request }, info) => {
  const errors = watch(page), goal = 'Late answer ' + info.project.name, bar = page.locator('.error-bar'), said = 'Settings: Your change was not saved. The server failed.';
  await seed(request, { stage: 'discuss', goal });
  await page.goto('/?view=settings');
  const turn = page.getByRole('spinbutton', { name: 'Turn limit minutes' });
  await page.route('**/api/commands', (route) => (route.request().postDataJSON()?.name === 'preferences_set' ? route.fulfill({ status: 500, json: { error: { code: 'fixture', message: 'The server failed' } } }) : route.fallback()));
  const release = await hold(page, 'preferences_set');
  await turn.fill('45');
  // Leaving the field saves it, and here the page is left with it.
  if (narrow(info)) await page.getByRole('button', { name: 'All rooms' }).click();
  else await openRoomFromList(page, info, goal);
  await expect(bar).toHaveCount(0);
  release();
  await expect(bar).toHaveText(said);
  expect(await fits(page)).toBe(true);
  await axe(page);
  await shot(page, info, 'late-error');
  // It goes along to the next page, and leaves once the same thing is tried again.
  if (narrow(info)) await page.getByRole('complementary', { name: 'Rooms' }).getByRole('button', { name: new RegExp(goal) }).click();
  else await page.getByRole('button', { name: 'New room' }).click();
  await expect(bar).toHaveText(said);
  await openSettings(page, info);
  await expect(bar).toHaveText(said);
  await page.unroute('**/api/commands');
  await turn.fill('50');
  await turn.blur();
  await expect(bar).toHaveCount(0);
  await expect(turn).toHaveValue('50');
  await expect(page.getByRole('region', { name: 'Limits' }).getByText('Saved', { exact: true })).toBeVisible();
  // Once its session has ended the browser is asked to pair again, and why is said there. The page's own look at the state could
  // find that first, so it gets no answer.
  await page.route('**/api/state*', () => {});
  await page.context().clearCookies();
  await turn.fill('55');
  await turn.blur();
  await expect(page.getByLabel('Pairing code')).toBeVisible();
  await expect(page.getByRole('alert')).toHaveText('Your change was not saved. Your session has ended. Pair this browser again.');
  await axe(page);
  expect(errors).toEqual([]);
});

flow('shows what is chosen in a contrast theme, at desktop and mobile', async ({ page, request }, info) => {
  const errors = watch(page), goal = 'Contrast theme ' + info.project.name;
  const edge = (el: Locator, side: 'left' | 'bottom' | 'top') => el.evaluate((node, name) => {
    const style = getComputedStyle(node);
    return style.getPropertyValue(`border-${name}-style`) === 'none' ? 0 : parseFloat(style.getPropertyValue(`border-${name}-width`));
  }, side);
  await page.emulateMedia({ forcedColors: 'active' });
  const { roomId } = await seed(request, { stage: 'plan', goal });
  await seed(request, { stage: 'plan', goal: goal + ' other' });
  await openRoom(page, roomId, goal);
  await page.getByRole('button', { name: 'Room actions' }).click();
  expect(await edge(page.locator('.menu-rule'), 'top')).toBeGreaterThanOrEqual(1);
  await shot(page, info, 'contrast-theme-menu');
  await page.keyboard.press('Escape');
  if (!narrow(info)) {
    const rows = page.getByRole('complementary', { name: 'Rooms' }).locator('.rail-row');
    expect(await edge(rows.filter({ hasNotText: 'other' }), 'left')).toBeGreaterThanOrEqual(3);
    expect(await edge(rows.filter({ hasText: 'other' }), 'left')).toBe(0);
    expect(await page.locator('.rail-head .mark').evaluate((el) => getComputedStyle(el).outlineStyle)).toBe('solid');
    await page.getByRole('button', { name: /^Settings/ }).click();
    expect(await edge(page.locator('.rail-foot .button'), 'bottom')).toBeGreaterThanOrEqual(3);
  } else await page.goto('/?view=settings');
  const theme = page.getByRole('group', { name: 'Theme' });
  expect(await edge(theme.getByRole('button', { name: 'Dark' }), 'bottom')).toBeGreaterThanOrEqual(3);
  expect(await edge(theme.getByRole('button', { name: 'Light' }), 'bottom')).toBe(0);
  expect(await fits(page)).toBe(true);
  await shot(page, info, 'contrast-theme-settings');
  expect(errors).toEqual([]);
});

// WCAG 1.4.11: a person has to see where a field, a list or a button is.
flow('gives every field, list and outlined button an edge of 3:1 in both themes, at desktop and mobile', async ({ page, request }, info) => {
  const errors = watch(page), goal = 'Edges ' + info.project.name;
  expect((await request.post(CONTROL + '/agents')).ok()).toBe(true);
  const { roomId } = await seed(request, { stage: 'build', goal, ask: true, tool: true, people: true });
  const edges = () => page.evaluate(() => {
    const context = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!;
    const light = (colour: string) => {
      context.clearRect(0, 0, 1, 1);
      context.fillStyle = colour;
      context.fillRect(0, 0, 1, 1);
      const [r, g, b, a] = [...context.getImageData(0, 0, 1, 1).data].map((v) => v / 255) as [number, number, number, number];
      const linear = (v: number) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
      return a === 1 ? 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b) : undefined;
    };
    const ground = (el: Element | null): number => (el ? light(getComputedStyle(el).backgroundColor) ?? ground(el.parentElement) : 1);
    return [...document.querySelectorAll('input:not([type=radio], [type=checkbox]), textarea, select, .button:not(.ghost), .seg, .result-opt')]
      .filter((el) => el.checkVisibility() && !el.closest(':disabled, [aria-disabled=true]')).map((el) => {
        const style = getComputedStyle(el), filled = el.matches('.primary, .danger'), drawn = style.borderTopStyle !== 'none' && parseFloat(style.borderTopWidth) > 0;
        // A filled button is its own edge, so only what is around it counts.
        const line = (filled || !drawn ? undefined : light(style.borderTopColor)) ?? ground(el), beside = [ground(el.parentElement), ...(filled ? [] : [ground(el)])];
        return { what: el.tagName + ' ' + el.className, least: Math.min(...beside.map((other) => (Math.max(line, other) + 0.05) / (Math.min(line, other) + 0.05))) };
      });
  });
  for (const theme of ['dark', 'light'])
    for (const address of ['/?view=new', '/?view=settings', '/?room=' + roomId]) {
      await page.goto(address);
      await page.evaluate((name) => localStorage.setItem('converoom.theme', name), theme);
      await page.reload();
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await page.locator('.page-title, .rp-title').first().waitFor();
      const found = await edges();
      expect(found.length, address).toBeGreaterThan(3);
      expect(found.filter(({ least }) => least < 3), `${address} in ${theme}`).toEqual([]);
    }
  expect(errors).toEqual([]);
});

// 1280 by 1024 at 400% zoom is 320 by 256, and a window with a keyboard or a toolbar on it is lower still.
flow('keeps every tip of the longest pages inside a low window, at desktop', async ({ page, request }, info) => {
  flow.skip(narrow(info), 'The flow sets its own window sizes');
  const errors = watch(page);
  expect((await request.post(CONTROL + '/agents')).ok()).toBe(true);
  for (const [address, height] of [['/', 256], ['/?view=settings', 256], ['/?view=settings', 180]] as const) {
    await page.setViewportSize({ width: 320, height });
    await page.goto(address);
    const hints = page.locator('.tip.hint:visible');
    await hints.first().waitFor();
    for (let i = 0; i < await hints.count(); i++) {
      await hints.nth(i).focus();
      const box = (await openTips(page).boundingBox())!, what = `${address} at ${height}: ${await hints.nth(i).innerText()}`;
      expect(box.y, what).toBeGreaterThanOrEqual(0);
      expect(box.y + box.height, what).toBeLessThanOrEqual(height);
      expect(box.x + box.width, what).toBeLessThanOrEqual(320);
    }
  }
  expect(errors).toEqual([]);
});
