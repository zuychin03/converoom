import { test, expect, type APIRequestContext, type BrowserContext, type Page } from '@playwright/test';
import { AxeBuilder } from '@axe-core/playwright';
import { PANEL_HTML } from '../packages/mcp/src/panel.js';
const axe = async (page: Page) =>
  expect(
    (await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze()).violations,
  ).toEqual([]);
test.beforeEach(async ({ request }) => {
  expect((await request.post('http://127.0.0.1:43318/reset')).ok()).toBe(true);
});
const watch = (page: Page, errors: string[]) => {
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error' && m.text().includes('Content Security Policy')) errors.push(m.text()); });
};
test('independent owners complete shared consent, review, denial, revocation and reconnect', async ({ page, browser, request }, info) => {
  const participantContext = await browser.newContext({ viewport: page.viewportSize()! });
  const shared = await participantContext.newPage(), local = await participantContext.newPage();
  const errors: string[] = []; for (const p of [page, shared, local]) watch(p, errors);
  const title = 'Shared browser ' + info.project.name;
  const declinePrompt = 'Decline fixture ' + info.project.name, denyPrompt = 'Deny local execution ' + info.project.name;
  try {
    const pairCode = (await (await request.post('http://127.0.0.1:43318/pair')).json()).code;
    await page.goto('/'); await page.getByLabel('Pairing code').fill(pairCode); await page.getByRole('button', { name: 'Connect to Converoom' }).click();
    await page.getByRole('button', { name: 'Create room', exact: true }).first().click(); await page.getByLabel('Room name').fill(title);
    await page.getByLabel('Objective').fill('Independent public review'); await page.getByRole('button', { name: 'Create room', exact: true }).last().click();
    await expect(page.getByRole('heading', { name: title })).toBeVisible();
    await page.getByRole('button', { name: 'Members', exact: true }).click();
    const roomId = await page.locator('.record-id code').innerText();
    async function invite() {
      await page.getByRole('button', { name: 'Invite participant', exact: true }).click(); await page.getByLabel('Participant name').fill('Windows participant');
      await page.getByRole('button', { name: 'Create invitation' }).click(); return page.getByTestId('invitation-code').innerText();
    }
    const code = await invite(); await axe(page);
    await shared.goto('https://room.example.ts.net:43319/shared'); await axe(shared);
    await shared.getByLabel('Shared room ID').fill(roomId); await shared.getByLabel('Invitation code').fill(code);
    await shared.getByRole('button', { name: 'Redeem invitation' }).click(); await expect(shared.getByRole('heading', { name: 'Confirmation pending' })).toBeVisible();
    await expect(shared.getByLabel('Public message')).toBeHidden(); await axe(shared);
    await page.getByRole('button', { name: 'Refresh state' }).click(); await page.getByRole('button', { name: 'Confirm participant', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Confirm participant' }); await expect(dialog).toBeVisible();
    await page.keyboard.press('Escape'); await expect(dialog).toBeHidden(); await expect(page.getByRole('button', { name: 'Confirm participant' })).toBeFocused();
    await page.getByRole('button', { name: 'Confirm participant', exact: true }).click(); await dialog.getByRole('button', { name: 'Confirm participant' }).click(); await expect(dialog).toBeHidden();
    await expect(shared.getByRole('heading', { name: title })).toBeVisible({ timeout: 15000 });
    await shared.getByLabel('Public message').fill('Participant public position'); await shared.getByRole('button', { name: 'Post message' }).click();
    await shared.getByRole('button', { name: 'Artefacts', exact: true }).click(); await shared.getByLabel('Reviewed public content').fill('Public Markdown review fixture');
    await shared.getByRole('button', { name: 'Review publication' }).click(); await shared.getByRole('button', { name: 'Publish to room' }).click();
    await shared.getByRole('button', { name: 'Read review.md' }).click(); await expect(shared.getByRole('region', { name: 'Artefact content' })).toContainText('Public Markdown review fixture');
    await shared.getByRole('button', { name: 'Review Markdown history page' }).click(); await expect(shared.getByRole('heading', { name: 'Bounded Markdown history page' })).toBeVisible(); await axe(shared);
    // The shared bar keeps its tabs and connection word whole at every width, and a failed check keeps Retry instead of Join.
    const sharedNav = shared.getByRole('navigation', { name: 'Shared room' });
    for (const width of [360, 640, 900, 1280]) {
      await shared.setViewportSize({ width, height: 800 });
      for (const name of ['Room', 'Members', 'Artefacts']) await expect(sharedNav.getByRole('button', { name, exact: true })).toBeInViewport({ ratio: 1 });
      await expect(shared.locator('.connection-text')).toBeVisible();
      expect(await shared.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    }
    await shared.setViewportSize(page.viewportSize()!);
    await shared.route('**/shared/v1/session', (route) => route.fulfill({ status: 503, contentType: 'application/json',
      body: JSON.stringify({ error: { code: 'unavailable', message: 'Private room is starting' } }) }));
    await shared.reload(); await expect(shared.getByRole('button', { name: 'Retry' })).toBeVisible();
    await expect(shared.getByRole('heading', { name: 'Join your private room' })).toHaveCount(0);
    await shared.unroute('**/shared/v1/session'); await shared.getByRole('button', { name: 'Retry' }).click();
    await expect(shared.getByRole('heading', { name: title })).toBeVisible();
    const localCode = (await (await request.post('http://127.0.0.1:43318/pair?participant=1')).json()).code;
    await local.goto('http://127.0.0.1:43320'); await local.getByLabel('Pairing code').fill(localCode); await local.getByRole('button', { name: 'Connect to Converoom' }).click();
    await local.getByRole('button', { name: 'Connections', exact: true }).click(); await local.getByRole('button', { name: 'Connect private room', exact: true }).click();
    await local.getByLabel('Private HTTPS origin').fill('https://room.example.ts.net:43319'); await local.getByLabel('Shared room ID').fill(roomId);
    await local.getByRole('button', { name: 'Prepare connection' }).click();
    const link = local.getByRole('link', { name: 'Approve room connection' }); await expect(link).toBeVisible();
    const [approval] = await Promise.all([participantContext.waitForEvent('page'), link.click()]);
    const review = approval.getByRole('link', { name: 'Review bridge access' });
    await review.or(approval.getByRole('button', { name: 'Allow room connection' })).first().waitFor();
    if (await review.isVisible()) await review.click();
    await approval.getByRole('button', { name: 'Allow room connection' }).click(); await expect(approval.locator('body')).toContainText('Room connected'); await approval.close();
    await local.getByRole('button', { name: 'Refresh state' }).click(); await expect(local.getByRole('button', { name: 'Enable managed discussion' })).toBeVisible();
    await local.getByRole('button', { name: 'Enable managed discussion' }).click(); await local.getByRole('button', { name: 'Enable managed discussion' }).last().click();
    await shared.getByRole('button', { name: 'Members', exact: true }).click(); await shared.getByRole('button', { name: 'Refresh', exact: true }).click();
    await shared.getByRole('checkbox', { name: 'Room owner', exact: true }).check(); await shared.getByRole('button', { name: 'Save room consent' }).click(); await axe(shared);
    await page.getByRole('button', { name: 'Room', exact: true }).click(); await page.getByRole('button', { name: 'Refresh state' }).click();
    await page.getByRole('button', { name: 'Request turn', exact: true }).click(); await page.getByLabel('Assigned prompt').fill(declinePrompt);
    await page.getByRole('button', { name: 'Request participant turn', exact: true }).click();
    await local.getByRole('button', { name: 'Refresh state' }).click(); await expect(local.getByRole('heading', { name: declinePrompt })).toBeVisible({ timeout: 15000 });
    await local.getByRole('button', { name: 'Decline proposal', exact: true }).click(); await local.getByRole('dialog').getByRole('button', { name: 'Decline proposal' }).click();
    await page.getByRole('button', { name: 'Request turn', exact: true }).click(); await page.getByLabel('Assigned prompt').fill(denyPrompt);
    await page.getByRole('button', { name: 'Request participant turn', exact: true }).click(); await local.getByRole('button', { name: 'Refresh state' }).click();
    const proposal = local.getByRole('region', { name: 'Incoming proposal' }).filter({ hasText: denyPrompt }); await expect(proposal).toBeVisible({ timeout: 15000 });
    await proposal.getByRole('button', { name: 'Accept proposal' }).click(); await local.getByRole('dialog').getByRole('button', { name: 'Accept proposal' }).click();
    await local.getByRole('button', { name: /Approvals/ }).click(); await axe(local); await local.getByRole('button', { name: 'Deny', exact: true }).click(); await local.getByRole('button', { name: 'Deny request', exact: true }).click();
    expect((await (await request.get('http://127.0.0.1:43318/native-count')).json()).nativeStarts).toBe(0);
    await local.getByRole('button', { name: 'Connections', exact: true }).click(); await local.getByRole('button', { name: 'Disconnect locally' }).click(); await local.getByRole('dialog').getByRole('button', { name: 'Disconnect locally' }).click();
    await page.getByRole('button', { name: 'Members', exact: true }).click(); await page.getByRole('button', { name: 'Remove participant', exact: true }).click(); await page.getByRole('dialog').getByRole('button', { name: 'Remove participant' }).click();
    await expect(shared.getByRole('heading', { name: 'Join your private room' })).toBeVisible(); await expect(shared.getByText('Public Markdown review fixture', { exact: true })).toBeHidden();
    await page.getByRole('button', { name: 'Recover identity', exact: true }).click(); await page.getByRole('dialog').getByRole('button', { name: 'Create recovery code' }).click();
    const nextCode = (await page.getByTestId('invitation-code').textContent())!.trim();
    await shared.getByLabel('Invitation code').fill(nextCode); await shared.getByLabel('Recover my existing identity').check(); await shared.getByRole('button', { name: 'Redeem invitation' }).click();
    await expect(shared.getByRole('heading', { name: 'Confirmation pending' })).toBeVisible();
    await page.getByRole('button', { name: 'Refresh state' }).click(); await page.getByRole('button', { name: 'Confirm participant', exact: true }).click(); await page.getByRole('dialog').getByRole('button', { name: 'Confirm participant' }).click();
    await expect(page.getByRole('dialog')).toBeHidden(); await expect(shared.getByRole('heading', { name: title })).toBeVisible({ timeout: 15000 }); await axe(shared);
    await expect(shared.getByRole('button', { name: 'Cancel turn' })).toHaveCount(0);
    for (const [label, p] of [['members', page], ['participant', shared], ['connections', local]] as const) {
      expect(await p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      await p.screenshot({ path: '.artifacts/screenshots/' + info.project.name + '-shared-' + label + '.png', fullPage: true });
    }
    await page.getByRole('button', { name: 'Room', exact: true }).click(); await page.getByRole('button', { name: 'Close', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Close room', exact: true }).click();
    expect(errors).toEqual([]);
  } finally { await participantContext.close(); }
});
test('complete human room lifecycle at desktop and mobile', async ({ page, request }, info) => {
  const errors: string[] = [];
  watch(page, errors);
  const pair = await request.post('http://127.0.0.1:43318/pair');
  const code = (await pair.json()).code;
  await page.goto('/');
  await axe(page);
  await page.getByLabel('Pairing code').fill(code);
  await page.getByRole('button', { name: 'Connect to Converoom' }).click();
  await page.getByRole('button', { name: 'Create room', exact: true }).first().click();
  await page.getByLabel('Room name').fill('Acceptance room');
  await page.getByLabel('Objective').fill('Review the coding design');
  await page.getByRole('button', { name: 'Create room', exact: true }).last().click();
  await expect(page.getByRole('heading', { name: 'Acceptance room' })).toBeVisible();
  await axe(page);
  await page.getByLabel('Public message').fill('Public opening position');
  await page.getByRole('button', { name: 'Post message' }).click();
  await expect(page.getByRole('list', { name: 'Room catalogue' }).getByText('Public opening position', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Add agent', exact: true }).click();
  for (const label of ['Codex', 'Cursor', 'Claude Code', 'OpenCode', 'Antigravity', 'Kiro', 'Qoder', 'Grok Build'])
    await expect(page.getByLabel('Product').getByRole('option', { name: label, exact: true })).toHaveCount(1);
  await page.getByLabel('Product').selectOption(info.project.name === 'mobile' ? 'grok' : 'kiro');
  await page.getByLabel('Agent name').fill('Codex reviewer');
  await page.getByRole('button', { name: 'Add agent', exact: true }).last().click();
  const agents = page.getByRole('complementary', { name: 'Agents and turns' });
  await expect(agents.getByText('Codex reviewer', { exact: true }).first()).toBeVisible();
  const consent = agents.getByRole('switch', { name: 'Allow turn requests' });
  await consent.click();
  await expect(consent).toHaveAttribute('aria-checked', 'true');
  await page.getByRole('button', { name: 'Request turn', exact: true }).click();
  await page.getByLabel('Assigned prompt').fill('Review the opening position');
  await page.getByRole('button', { name: 'Request managed turn', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Needs you' })).toBeVisible();
  const composer = await page.getByLabel('Public message').boundingBox();
  expect((composer?.y ?? Infinity) + (composer?.height ?? 0)).toBeLessThanOrEqual(page.viewportSize()!.height);
  await axe(page);
  await page.getByRole('button', { name: /Approvals/ }).click();
  await expect(page.getByText('turn execute', { exact: true })).toBeVisible();
  await axe(page);
  await page.getByRole('button', { name: 'Review and grant' }).click();
  await page.getByRole('button', { name: 'Grant permission' }).click();
  await expect(page.getByText('No approvals waiting')).toBeVisible();
  const roomId = await page.evaluate(async () => {
    const state = await (await fetch('/api/state')).json();
    return state.rooms.find((room: { title: string; lifecycle: string }) => room.title === 'Acceptance room' && room.lifecycle === 'active').id as string;
  });
  expect((await request.post('http://127.0.0.1:43318/workspace?roomId=' + encodeURIComponent(roomId))).ok()).toBe(true);
  expect((await request.post('http://127.0.0.1:43318/uncertain?roomId=' + encodeURIComponent(roomId))).ok()).toBe(true);
  await page.getByRole('button', { name: 'Work', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Work', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Inspect reservation' }).click();
  await expect(page.getByRole('dialog', { name: 'Inspect and release reservation' })).toBeVisible();
  expect(await page.getByRole('dialog', { name: 'Inspect and release reservation' }).evaluate((dialog) => dialog.scrollWidth <= dialog.clientWidth)).toBe(true);
  await axe(page);
  await page.getByLabel('Inspection and retained-work handoff').fill('Inspected retained work; no worker was dispatched');
  await page.screenshot({ path: '.artifacts/screenshots/' + info.project.name + '-reservation.png', fullPage: true });
  await page.getByRole('button', { name: 'Release reservation', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Inspect reservation' })).toBeHidden();
  await expect(page.getByText('Rework requested', { exact: true })).toBeVisible();
  await axe(page);
  const interrupted = page.getByRole('region', { name: 'Interrupted commands' });
  await expect(interrupted.getByText('Submit work', { exact: true })).toBeVisible();
  await interrupted.screenshot({ path: '.artifacts/screenshots/' + info.project.name + '-interrupted-section.png' });
  await interrupted.getByRole('button', { name: 'Inspect and clear' }).click();
  const clearing = page.getByRole('dialog', { name: 'Clear interrupted command' });
  await expect(clearing).toBeVisible();
  expect(await clearing.evaluate((dialog) => dialog.scrollWidth <= dialog.clientWidth)).toBe(true);
  await axe(page);
  await page.screenshot({ path: '.artifacts/screenshots/' + info.project.name + '-interrupted.png', fullPage: true });
  await clearing.getByRole('button', { name: 'Clear', exact: true }).click();
  await expect(interrupted).toBeHidden();
  expect((await request.post('http://127.0.0.1:43318/discovery')).ok()).toBe(true);
  await page.getByRole('button', { name: 'Refresh state' }).click();
  const discovered = page.getByRole('region', { name: 'Agents on this computer' });
  for (const status of ['Ready, managed', 'Sign-in needed', 'Not connected', 'Not installed'])
    await expect(discovered.getByText(status, { exact: true })).toBeVisible();
  await expect(discovered.getByRole('button', { name: 'Connect 2 agents' })).toBeVisible();
  expect(await discovered.evaluate((section) => section.scrollWidth <= section.clientWidth)).toBe(true);
  await axe(page);
  await discovered.screenshot({ path: '.artifacts/screenshots/' + info.project.name + '-agents.png' });
  await page.getByRole('button', { name: 'Open index' }).click();
  await page.getByRole('combobox', { name: 'Search rooms, entry numbers and actions' }).fill('Create room');
  await page.getByRole('dialog', { name: 'Index' }).getByRole('option', { name: /Create room/ }).first().click();
  const creating = page.getByRole('dialog', { name: 'Create room' });
  await expect(creating.getByRole('checkbox', { name: 'Codex · new managed session' })).toBeChecked();
  await axe(page);
  await creating.screenshot({ path: '.artifacts/screenshots/' + info.project.name + '-roster.png' });
  await page.keyboard.press('Escape');
  await expect(creating).toBeHidden();
  await page.getByRole('button', { name: 'Room', exact: true }).click();
  await expect(page.getByText('Uncertain · timed out', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Record inspection' }).click();
  const inspection = page.getByRole('dialog', { name: 'Record inspection' });
  await inspection.getByLabel('Finding').selectOption('not_acted');
  await inspection.getByLabel('Note for the record').fill('Checked the workspace; nothing changed');
  await axe(page);
  await inspection.getByRole('button', { name: 'Record inspection' }).click();
  await expect(inspection).toBeHidden();
  await expect(page.getByText('Uncertain · inspected, agent did not act', { exact: true })).toBeVisible();
  await page.getByText('Room controls', { exact: true }).click();
  await expect(page.getByRole('button', { name: 'Set agenda' })).toBeVisible();
  await axe(page);
  await page.getByRole('button', { name: 'Round robin', exact: true }).click();
  const plan = page.getByRole('dialog', { name: 'Start round robin' });
  await plan.getByRole('checkbox', { name: 'Codex reviewer' }).check();
  await expect(plan.getByText('position 1')).toBeAttached();
  await plan.getByLabel('Prompt for every turn').fill('Argue for and against the opening position');
  await axe(page);
  await plan.getByRole('button', { name: 'Approve and start', exact: true }).click();
  const rotation = page.getByRole('region', { name: 'Round robin' });
  await expect(rotation.getByText('Turn 1 of 1', { exact: true })).toBeVisible();
  await axe(page);
  await rotation.getByRole('button', { name: 'Stop round robin' }).click();
  await page.getByRole('dialog', { name: 'Stop round robin' }).getByRole('button', { name: 'Stop plan', exact: true }).click();
  await expect(rotation).toBeHidden();
  await expect(page.getByRole('list', { name: 'Room catalogue' }).getByText(/Round robin stopped after 1 turn/)).toBeAttached();
  await page.getByRole('button', { name: 'Open index' }).click();
  const index = page.getByRole('dialog', { name: 'Index' });
  await expect(index).toBeVisible();
  await page.getByRole('combobox', { name: 'Search rooms, entry numbers and actions' }).fill('opening');
  await expect(index.getByRole('option').first()).toContainText('Public opening position');
  await page.keyboard.press('Escape');
  await expect(index).toBeHidden();
  await page.route('**/api/commands', (route) => route.request().postDataJSON()?.name === 'room_pause'
    ? route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: { code: 'inactive', message: 'Room refused the pause' } }) })
    : route.fallback());
  await page.getByRole('button', { name: 'Open index' }).click();
  await page.getByRole('combobox', { name: 'Search rooms, entry numbers and actions' }).fill('Pause room');
  await page.keyboard.press('Enter');
  const refused = page.getByRole('alert').filter({ hasText: 'Room refused the pause' });
  await expect(refused).toBeVisible();
  await page.unroute('**/api/commands');
  await refused.getByRole('button', { name: 'Dismiss error' }).click();
  await expect(refused).toBeHidden();
  await page.getByRole('button', { name: 'Pause', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Resume', exact: true })).toBeVisible();
  await page.getByRole('radio', { name: 'Light theme' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await axe(page);
  await page.screenshot({
    path: '.artifacts/screenshots/' + info.project.name + '-room.png',
    fullPage: true,
  });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  await page.getByRole('radio', { name: 'Dark theme' }).click();
  await page.getByRole('button', { name: 'Resume', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Pause', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await page.getByRole('button', { name: 'Close room', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Post message' })).toBeDisabled();
  await page.getByRole('button', { name: 'Archive', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Archive room', exact: true }).click();
  await expect(page.locator('.room-title-row').getByText('Archived', { exact: true })).toBeVisible();
  const busy = await request.post('http://127.0.0.1:43318/busy');
  expect(busy.ok()).toBe(true);
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Acceptance room' })).toBeVisible();
  await expect(page.getByText('Public opening position', { exact: true })).toBeVisible();
  await page.goto('/?room=' + encodeURIComponent((await busy.json()).roomId));
  await expect(page.getByRole('heading', { name: 'Busy fixture room' })).toBeVisible();
  const earlier = page.getByRole('button', { name: 'Load earlier events' });
  const history = page.locator('ol.catalogue > li.entry-group .entry-text').first();
  await expect(earlier).toBeVisible();
  await expect(history).toHaveText(/^(?!001–)\d+–/);
  await earlier.click();
  await expect(history).toHaveText(/^001–/);
  await expect(earlier).toBeHidden();
  await axe(page);
  expect(errors).toEqual([]);
});

test('inspects coding checkpoints and rolls an attempt back at desktop and mobile', async ({ page, request }, info) => {
  const errors: string[] = [];
  watch(page, errors);
  const code = (await (await request.post('http://127.0.0.1:43318/pair')).json()).code;
  const title = 'Checkpoint room ' + info.project.name;
  expect((await request.post('http://127.0.0.1:43318/checkpoints?title=' + encodeURIComponent(title))).ok()).toBe(true);
  await page.goto('/');
  await page.getByLabel('Pairing code').fill(code);
  await page.getByRole('button', { name: 'Connect to Converoom' }).click();
  await expect(page.getByRole('heading', { name: title })).toBeVisible();
  await expect(page.getByRole('list', { name: 'Room catalogue' }).getByText(/claim · checkpoint ×2/)).toBeVisible();
  await page.getByRole('button', { name: 'Work', exact: true }).click();
  const task = page.getByRole('listitem').filter({ hasText: 'Iterate on the readme' });
  await task.getByText('Checkpoints · 2 kept · at checkpoint 2').click();
  const rows = task.getByRole('list', { name: 'Checkpoints' }).getByRole('listitem');
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(2).getByText('Current', { exact: true })).toBeVisible();
  // Rapid clicks show the last one chosen, even when the first answer arrives after it.
  await page.route('**/api/commands', async (route) => {
    const body = route.request().postDataJSON() as { name?: string; args?: { checkpoint?: number } } | null;
    if (body?.name === 'checkpoint_diff' && body.args?.checkpoint === 1) await new Promise((resolve) => setTimeout(resolve, 1500));
    await route.fallback();
  });
  await rows.nth(1).getByRole('button', { name: 'View changes' }).click();
  await rows.nth(2).getByRole('button', { name: 'View changes' }).click();
  const file = task.getByRole('region', { name: 'notes.txt' });
  await expect(file.getByRole('cell', { name: 'Added: Second turn' })).toBeVisible();
  await page.waitForTimeout(2000);
  await expect(task.getByText(/^Checkpoint 2 against/)).toBeVisible();
  await expect(rows.nth(2).getByRole('button', { name: 'View changes' })).toHaveAttribute('aria-pressed', 'true');
  await page.unroute('**/api/commands');
  await expect(file.getByText('Added', { exact: true })).toBeVisible();
  expect(await task.evaluate((row) => row.scrollWidth <= row.clientWidth)).toBe(true);
  await axe(page);
  await task.screenshot({ path: '.artifacts/screenshots/' + info.project.name + '-checkpoints.png' });
  await rows.nth(1).getByRole('button', { name: 'Roll back here' }).click();
  const dialog = page.getByRole('dialog', { name: 'Roll back to checkpoint 1' });
  await dialog.getByLabel('Why roll back').fill('The second turn added the wrong file');
  await axe(page);
  await dialog.getByRole('button', { name: 'Roll back', exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(task.getByText('Checkpoints · 2 kept · at checkpoint 1')).toBeVisible();
  await expect(rows.nth(1).getByText('Current', { exact: true })).toBeVisible();
  await expect(rows.nth(2).getByText('Superseded', { exact: true })).toBeVisible();
  expect(errors).toEqual([]);
});

test('comments on submitted and removed lines and sends them with a rework review at desktop and mobile', async ({ page, request }, info) => {
  const errors: string[] = [];
  watch(page, errors);
  const code = (await (await request.post('http://127.0.0.1:43318/pair')).json()).code;
  const title = 'Review room ' + info.project.name;
  expect((await request.post('http://127.0.0.1:43318/review?title=' + encodeURIComponent(title))).ok()).toBe(true);
  await page.goto('/');
  await page.getByLabel('Pairing code').fill(code);
  await page.getByRole('button', { name: 'Connect to Converoom' }).click();
  await expect(page.getByRole('heading', { name: title })).toBeVisible();
  await page.getByRole('button', { name: 'Work', exact: true }).click();
  const task = page.getByRole('listitem').filter({ hasText: 'Iterate on the readme' });
  await expect(task.getByText('Checks passed', { exact: true })).toBeVisible();
  await task.getByText(/^Changes · result/).click();
  const readme = task.getByRole('region', { name: 'README.md' });
  await readme.getByRole('button', { name: 'Comment on submitted line 2' }).click();
  await readme.getByRole('button', { name: 'Comment on submitted line 3' }).click({ modifiers: ['Shift'] });
  await readme.getByLabel('Your comment on submitted lines 2 to 3').fill('Keep the original casing');
  await readme.getByRole('button', { name: 'Add comment' }).click();
  await expect(readme.getByText('Draft comment · submitted lines 2 to 3')).toBeVisible();
  const old = task.getByRole('region', { name: 'old.txt' });
  await old.getByRole('button', { name: 'Comment on previous line 1' }).click();
  await old.getByLabel('Your comment on previous line 1').fill('Why was this removed?');
  await old.getByRole('button', { name: 'Add comment' }).click();
  await expect(task.getByText(/Changes · result .* · 2 draft comments/)).toBeVisible();
  expect(await task.evaluate((row) => row.scrollWidth <= row.clientWidth)).toBe(true);
  await axe(page);
  await task.screenshot({ path: '.artifacts/screenshots/' + info.project.name + '-review-comments.png' });
  await task.getByRole('button', { name: 'Review', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Review submission' });
  await expect(dialog.getByText(/Includes your 2 line comments from Changes/)).toBeVisible();
  await dialog.getByLabel(/^Verdict/).selectOption('reject');
  await dialog.getByLabel(/^Review evidence/).fill('Two lines need another look');
  await axe(page);
  await dialog.getByRole('button', { name: 'Review submission', exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(task.getByText('Rework requested', { exact: true })).toBeVisible();
  await expect(task.getByText(/Changes · result .* · 2 review comments/)).toBeVisible();
  await expect(readme.getByText('Review comment · submitted lines 2 to 3')).toBeVisible();
  await expect(old.getByText('Why was this removed?')).toBeVisible();
  expect(errors).toEqual([]);
});

test('sets the export author and exports a reviewed candidate to a new branch with its PR brief at desktop and mobile', async ({ page, request }, info) => {
  const errors: string[] = [];
  watch(page, errors);
  const code = (await (await request.post('http://127.0.0.1:43318/pair')).json()).code;
  const title = 'Export room ' + info.project.name, branch = 'converoom/export-room-' + info.project.name;
  expect((await request.post('http://127.0.0.1:43318/export?title=' + encodeURIComponent(title))).ok()).toBe(true);
  await page.goto('/');
  await page.getByLabel('Pairing code').fill(code);
  await page.getByRole('button', { name: 'Connect to Converoom' }).click();
  await expect(page.getByRole('heading', { name: title })).toBeVisible();
  await page.getByRole('button', { name: 'Work', exact: true }).click();
  const section = page.getByRole('region', { name: 'Combined candidates' });
  await expect(section.getByText('Converoom <converoom@localhost>', { exact: true })).toBeVisible();
  await section.getByRole('button', { name: 'Commit author' }).click();
  const author = page.getByRole('dialog', { name: 'Commit author for exported branches' });
  await author.getByLabel(/^Name/).fill('Duy Fixture');
  await author.getByLabel(/^Email/).fill('duy@example.invalid');
  await axe(page);
  await author.getByRole('button', { name: 'Save author', exact: true }).click();
  await expect(author).toBeHidden();
  await expect(section.getByText('Duy Fixture <duy@example.invalid>', { exact: true })).toBeVisible();
  await section.getByRole('button', { name: 'Export branch', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Export to a new branch' });
  await expect(dialog.getByLabel(/^New branch name/)).toHaveValue(branch);
  await expect(dialog.getByText(/authored as Duy Fixture <duy@example.invalid>/)).toBeVisible();
  await dialog.getByLabel(/^Commit message/).fill('Change the readme');
  expect(await dialog.evaluate((d) => d.scrollWidth <= d.clientWidth)).toBe(true);
  await axe(page);
  await dialog.getByRole('button', { name: 'Export branch', exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(section.getByText('PR brief for ' + branch, { exact: true })).toBeVisible();
  await expect(section.locator('.candidate-brief pre')).toContainText('## Verification');
  // Without clipboard access, Copy brief selects the brief for Ctrl+C.
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true,
    value: { writeText: () => Promise.reject(new Error('Clipboard denied')) } }));
  await section.getByRole('button', { name: 'Copy brief' }).click();
  await expect(section.locator('.candidate-brief pre')).toBeFocused();
  expect(await page.evaluate(() => window.getSelection()?.toString() ?? '')).toContain('## Verification');
  await expect(section.getByRole('listitem').filter({ hasText: 'commit' }).getByText(branch, { exact: true })).toBeVisible();
  expect(await section.evaluate((s) => s.scrollWidth <= s.clientWidth)).toBe(true);
  await axe(page);
  await section.screenshot({ path: '.artifacts/screenshots/' + info.project.name + '-export.png' });
  await section.getByRole('button', { name: 'Commit author' }).click();
  await author.getByLabel(/^Name/).fill('');
  await author.getByLabel(/^Email/).fill('');
  await author.getByRole('button', { name: 'Save author', exact: true }).click();
  await expect(section.getByText('Converoom <converoom@localhost>', { exact: true })).toBeVisible();
  expect(errors).toEqual([]);
});

test('approves an agent context import, attaches it to a message and imports a pasted excerpt at desktop and mobile', async ({ page, request }, info) => {
  const errors: string[] = [];
  watch(page, errors);
  const code = (await (await request.post('http://127.0.0.1:43318/pair')).json()).code;
  const title = 'Context room ' + info.project.name;
  expect((await request.post('http://127.0.0.1:43318/context-request?title=' + encodeURIComponent(title))).ok()).toBe(true);
  await page.goto('/');
  await page.getByLabel('Pairing code').fill(code);
  await page.getByRole('button', { name: 'Connect to Converoom' }).click();
  await expect(page.getByRole('heading', { name: title })).toBeVisible();
  await page.getByRole('button', { name: /Approvals/ }).click();
  const slip = page.getByRole('article', { name: 'Context import request: Agent notes' });
  await expect(slip.getByText('Planner asks to import “Agent notes” from codex.')).toBeVisible();
  await slip.getByText('Redacted excerpt').click();
  await expect(slip.getByLabel('Excerpt of Agent notes')).toContainText('api_key=[REDACTED]');
  expect(await slip.evaluate((s) => s.scrollWidth <= s.clientWidth)).toBe(true);
  await axe(page);
  await slip.screenshot({ path: '.artifacts/screenshots/' + info.project.name + '-context-request.png' });
  await slip.getByRole('button', { name: 'Review and approve' }).click();
  const approve = page.getByRole('dialog', { name: 'Approve context import' });
  await approve.getByRole('button', { name: 'Approve import', exact: true }).click();
  await expect(approve).toBeHidden();
  await expect(slip).toBeHidden();
  await page.getByRole('button', { name: 'Room', exact: true }).click();
  const panel = page.getByRole('region', { name: 'Context', exact: true });
  await expect(panel.getByText('@context:agent-notes', { exact: true })).toBeVisible();
  await panel.getByRole('button', { name: 'View' }).click();
  await expect(panel.getByLabel('Excerpt of @context:agent-notes')).toContainText('use write-through');
  await panel.getByRole('button', { name: 'Import', exact: true }).click();
  const imported = page.getByRole('dialog', { name: 'Import context' });
  await imported.getByLabel(/^Title/).fill('Design notes');
  await imported.getByLabel(/^Summary for agents/).fill('The agreed module boundaries');
  await imported.getByLabel(/^Excerpt/).fill('Owner: keep the store behind one interface');
  await axe(page);
  await imported.getByRole('button', { name: 'Import context', exact: true }).click();
  await expect(imported).toBeHidden();
  await expect(panel.getByText('@context:design-notes', { exact: true })).toBeVisible();
  const box = page.getByLabel('Public message');
  await box.fill('See the attached notes @agent');
  await page.getByRole('option', { name: /@context:agent-notes/ }).click();
  await expect(page.getByRole('list', { name: 'Attached context' }).getByText('@context:agent-notes')).toBeVisible();
  await page.getByRole('button', { name: 'Post message' }).click();
  const catalogue = page.getByRole('list', { name: 'Room catalogue' });
  await expect(catalogue.getByText('See the attached notes', { exact: true })).toBeVisible();
  await expect(catalogue.locator('.entry-refs').getByText('@context:agent-notes')).toBeVisible();
  expect(await panel.evaluate((s) => s.scrollWidth <= s.clientWidth)).toBe(true);
  await axe(page);
  await panel.screenshot({ path: '.artifacts/screenshots/' + info.project.name + '-context-panel.png' });
  expect(errors).toEqual([]);
});

test('approves a host pin, runs a thread, pins a message and archives the thread with a summary at desktop and mobile', async ({ page, request }, info) => {
  const errors: string[] = [];
  watch(page, errors);
  const code = (await (await request.post('http://127.0.0.1:43318/pair')).json()).code;
  const title = 'Thread room ' + info.project.name;
  expect((await request.post('http://127.0.0.1:43318/pin-proposal?title=' + encodeURIComponent(title))).ok()).toBe(true);
  await page.goto('/');
  await page.getByLabel('Pairing code').fill(code);
  await page.getByRole('button', { name: 'Connect to Converoom' }).click();
  await expect(page.getByRole('heading', { name: title })).toBeVisible();
  await page.getByRole('button', { name: /Approvals/ }).click();
  const slip = page.getByRole('article', { name: 'Approval request: context pin' });
  await expect(slip.getByText('Pin as a room invariant: Keep migrations reversible')).toBeVisible();
  await slip.getByRole('button', { name: 'Review and grant' }).click();
  const approve = page.getByRole('dialog', { name: 'Approve pin' });
  await approve.getByRole('button', { name: 'Approve pin', exact: true }).click();
  await expect(approve).toBeHidden();
  await page.getByRole('button', { name: 'Room', exact: true }).click();
  const pins = page.getByRole('region', { name: 'Pins', exact: true });
  await expect(pins.getByText('Keep migrations reversible', { exact: true })).toBeVisible();
  await expect(pins.getByText(/approved host proposal/)).toBeVisible();
  const threads = page.getByRole('region', { name: 'Threads', exact: true });
  await threads.getByRole('button', { name: 'New', exact: true }).click();
  const create = page.getByRole('dialog', { name: 'New thread' });
  await create.getByLabel(/^Title/).fill('Schema');
  await create.getByLabel(/^Topic/).fill('Table layout');
  await axe(page);
  await create.getByRole('button', { name: 'Open thread', exact: true }).click();
  await expect(create).toBeHidden();
  await threads.getByRole('button', { name: 'Show', exact: true }).click();
  await expect(page.getByText('Showing thread')).toBeVisible();
  await page.getByLabel('Message in thread Schema').fill('One table per room');
  await page.getByRole('button', { name: 'Post message' }).click();
  const catalogue = page.getByRole('list', { name: 'Room catalogue' });
  await expect(catalogue.getByText('One table per room', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Show the whole room' }).click();
  const entry = catalogue.getByRole('listitem').filter({ hasText: 'One table per room' });
  await expect(entry.getByText('In thread Schema')).toBeVisible();
  await entry.getByRole('button', { name: /open the full record/ }).click();
  await entry.getByRole('button', { name: 'Pin', exact: true }).click();
  const pin = page.getByRole('dialog', { name: 'Pin as a room invariant' });
  await expect(pin.getByLabel(/^Pinned text/)).toHaveValue('One table per room');
  await pin.getByRole('button', { name: 'Pin', exact: true }).click();
  await expect(pin).toBeHidden();
  await expect(pins.getByText('One table per room', { exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await threads.getByRole('button', { name: 'Archive', exact: true }).click();
  const archive = page.getByRole('dialog', { name: 'Archive thread' });
  await archive.getByLabel(/^Summary/).fill('One table per room, agreed');
  await archive.getByRole('button', { name: 'Archive thread', exact: true }).click();
  await expect(archive).toBeHidden();
  await expect(threads.getByText('One table per room, agreed')).toBeVisible();
  await expect(threads.getByText(/^Archived/)).toBeVisible();
  expect(await threads.evaluate((s) => s.scrollWidth <= s.clientWidth)).toBe(true);
  await axe(page);
  await threads.screenshot({ path: '.artifacts/screenshots/' + info.project.name + '-threads.png' });
  await pins.screenshot({ path: '.artifacts/screenshots/' + info.project.name + '-pins.png' });
  expect(errors).toEqual([]);
});

test('barges in with a directive, sees it delivered per seat and interrupts a running turn with an amendment at desktop and mobile', async ({ page, request }, info) => {
  const errors: string[] = [];
  watch(page, errors);
  const code = (await (await request.post('http://127.0.0.1:43318/pair')).json()).code;
  const title = 'Barge room ' + info.project.name;
  const fixture = await (await request.post('http://127.0.0.1:43318/barge?title=' + encodeURIComponent(title))).json();
  await page.goto('/');
  await page.getByLabel('Pairing code').fill(code);
  await page.getByRole('button', { name: 'Connect to Converoom' }).click();
  await expect(page.getByRole('heading', { name: title })).toBeVisible();
  const panel = page.getByRole('region', { name: 'Directives', exact: true });
  await panel.getByRole('button', { name: 'Barge in' }).click();
  const barge = page.getByRole('dialog', { name: 'Barge in' });
  await barge.getByLabel(/^Directive/).fill('Use Postgres, not SQLite');
  await axe(page);
  await barge.getByRole('button', { name: 'Send directive', exact: true }).click();
  await expect(barge).toBeHidden();
  await expect(panel.getByText('Use Postgres, not SQLite')).toBeVisible();
  await expect(panel.getByText('Host · Waiting')).toBeVisible();
  await expect(panel.getByText('Worker · Waiting')).toBeVisible();
  const inbox = await (await request.post(`http://127.0.0.1:43318/inbox?roomId=${fixture.roomId}&principal=${fixture.hostPrincipal}`)).json();
  expect(inbox.ownerDirectives).toMatchObject([{ text: 'Use Postgres, not SQLite', from: 'room owner' }]);
  await expect(panel.getByText('Host · Delivered on a read')).toBeVisible();
  const entry = page.getByRole('list', { name: 'Room catalogue' }).getByRole('listitem').filter({ hasText: 'Build the store' });
  await entry.getByRole('button', { name: 'Interrupt and amend' }).click();
  const amend = page.getByRole('dialog', { name: 'Interrupt and amend' });
  await amend.getByLabel(/^Instruction/).fill('Write the tests first');
  await axe(page);
  await amend.getByRole('button', { name: 'Interrupt and amend', exact: true }).click();
  await expect(amend).toBeHidden();
  await expect(panel.getByText('Write the tests first')).toBeVisible();
  await expect(panel.getByText(/interrupt and amend · active/)).toBeVisible();
  expect(await panel.evaluate((s) => s.scrollWidth <= s.clientWidth)).toBe(true);
  await axe(page);
  await panel.screenshot({ path: '.artifacts/screenshots/' + info.project.name + '-directives.png' });
  expect(errors).toEqual([]);
});

test('reassigns an unanswered request and hands a stalled attempt to another seat from a checkpoint at desktop and mobile', async ({ page, request }, info) => {
  const errors: string[] = [];
  watch(page, errors);
  const code = (await (await request.post('http://127.0.0.1:43318/pair')).json()).code;
  const title = 'Handover room ' + info.project.name;
  expect((await request.post('http://127.0.0.1:43318/handover?title=' + encodeURIComponent(title))).ok()).toBe(true);
  await page.goto('/');
  await page.getByLabel('Pairing code').fill(code);
  await page.getByRole('button', { name: 'Connect to Converoom' }).click();
  await expect(page.getByRole('heading', { name: title })).toBeVisible();
  const entry = page.getByRole('list', { name: 'Room catalogue' }).getByRole('listitem').filter({ hasText: 'Which index should we add?' });
  await entry.getByRole('button', { name: 'Reassign' }).click();
  const reassign = page.getByRole('dialog', { name: 'Reassign request' });
  await reassign.getByLabel(/^To seat/).selectOption({ label: 'Replacement' });
  await reassign.getByLabel(/^Reason/).fill('Worker ran out of quota');
  await axe(page);
  await reassign.getByRole('button', { name: 'Reassign', exact: true }).click();
  await expect(reassign).toBeHidden();
  await expect(entry.getByText('Reassigned', { exact: true })).toBeVisible();
  await expect(entry.getByText('→ Replacement')).toBeVisible();
  await page.getByRole('button', { name: 'Work', exact: true }).click();
  const task = page.getByRole('listitem').filter({ hasText: 'Iterate on the readme' });
  // A locked attempt is reopened from what its clone holds, and can still be handed over straight away.
  await expect(task.getByText('Quarantined · inspect the clone', { exact: true })).toBeVisible();
  await task.getByRole('button', { name: 'Keep work' }).click();
  const keep = page.getByRole('dialog', { name: 'Keep work and reopen' });
  await keep.getByLabel(/^Reason/).fill('The clone was inspected');
  await axe(page);
  await keep.getByRole('button', { name: 'Keep work', exact: true }).click();
  await expect(keep).toBeHidden();
  await expect(task.getByText('Stopped early · work kept', { exact: true })).toBeVisible();
  await expect(task.getByRole('button', { name: 'Continue coding' })).toBeEnabled();
  await expect(task.getByRole('button', { name: 'Keep work' })).toHaveCount(0);
  await task.getByRole('button', { name: 'Hand over' }).click();
  const handover = page.getByRole('dialog', { name: 'Hand over to another seat' });
  await handover.getByLabel(/^To seat/).selectOption({ label: 'Replacement' });
  await handover.getByLabel(/^Start from/).selectOption({ label: 'Checkpoint 1' });
  await handover.getByLabel(/^Reason/).fill('Worker ran out of quota');
  expect(await handover.evaluate((d) => d.scrollWidth <= d.clientWidth)).toBe(true);
  await axe(page);
  await handover.getByRole('button', { name: 'Hand over', exact: true }).click();
  await expect(handover).toBeHidden();
  await expect(task.getByText('Clone ready', { exact: true })).toBeVisible();
  await expect(task.locator('.task-meta')).toContainText('Replacement');
  expect(await task.evaluate((row) => row.scrollWidth <= row.clientWidth)).toBe(true);
  await axe(page);
  await task.screenshot({ path: '.artifacts/screenshots/' + info.project.name + '-handover.png' });
  expect(errors).toEqual([]);
});

test('creates rooms from templates and sets seat models and efforts at desktop and mobile', async ({ page, request }, info) => {
  const errors: string[] = [];
  watch(page, errors);
  const code = (await (await request.post('http://127.0.0.1:43318/pair')).json()).code;
  expect((await request.post('http://127.0.0.1:43318/discovery')).ok()).toBe(true);
  await page.goto('/');
  await page.getByLabel('Pairing code').fill(code);
  await page.getByRole('button', { name: 'Connect to Converoom' }).click();
  await page.getByRole('button', { name: 'Work', exact: true }).click();
  const templates = page.getByRole('region', { name: 'Room templates' });
  await expect(templates.getByText('Second opinion', { exact: true })).toBeVisible();
  expect(await templates.evaluate((section) => section.scrollWidth <= section.clientWidth)).toBe(true);
  await axe(page);
  await templates.screenshot({ path: '.artifacts/screenshots/' + info.project.name + '-templates.png' });
  await templates.getByRole('listitem').filter({ hasText: 'Second opinion' }).getByRole('button', { name: 'Use' }).click();
  const creating = page.getByRole('dialog', { name: 'Create room from Second opinion' });
  await expect(creating.getByLabel('First opinion · member')).toHaveValue('codex:managed');
  await creating.getByLabel('Second opinion · member').selectOption('');
  const title = 'Template room ' + info.project.name;
  await creating.getByLabel('Room name').fill(title);
  await creating.getByLabel('Objective').fill('Ask for a second opinion');
  expect(await creating.evaluate((dialog) => dialog.scrollWidth <= dialog.clientWidth)).toBe(true);
  await axe(page);
  await creating.screenshot({ path: '.artifacts/screenshots/' + info.project.name + '-template-room.png' });
  await creating.getByRole('button', { name: 'Create room', exact: true }).click();
  await expect(page.getByRole('heading', { name: title })).toBeVisible();
  await expect(page.getByRole('list', { name: 'Room catalogue' }).getByText(/State the question and what a good answer needs/)).toBeVisible();
  const agents = page.getByRole('complementary', { name: 'Agents and turns' });
  await expect(agents.getByText('First opinion', { exact: true }).first()).toBeVisible();
  await expect(agents.getByText('Model and effort · agent defaults')).toBeVisible();
  await agents.getByRole('button', { name: 'Model and effort' }).click();
  const profile = page.getByRole('dialog', { name: 'Model and effort' });
  await profile.getByLabel(/^Model/).selectOption('gpt-fixture');
  await profile.getByLabel(/^Effort/).selectOption('max');
  expect(await profile.evaluate((dialog) => dialog.scrollWidth <= dialog.clientWidth)).toBe(true);
  await axe(page);
  await profile.screenshot({ path: '.artifacts/screenshots/' + info.project.name + '-seat-profile.png' });
  await profile.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(profile).toBeHidden();
  await expect(agents.getByText('Model and effort · gpt-fixture · max effort')).toBeVisible();
  await page.getByText('Room controls', { exact: true }).click();
  await page.getByRole('button', { name: 'Save as template' }).click();
  const saving = page.getByRole('dialog', { name: 'Save as template' });
  await saving.getByLabel('Template name').fill('Saved ' + info.project.name);
  await axe(page);
  await saving.getByRole('button', { name: 'Save template', exact: true }).click();
  await expect(saving).toBeHidden();
  await page.getByRole('button', { name: 'Work', exact: true }).click();
  const row = templates.getByRole('listitem').filter({ hasText: 'Saved ' + info.project.name });
  await expect(row.getByText('Saved', { exact: true })).toBeVisible();
  await expect(row).toContainText('Roles: First opinion');
  await row.getByRole('button', { name: 'Delete' }).click();
  await page.getByRole('dialog', { name: 'Delete template' }).getByRole('button', { name: 'Delete template', exact: true }).click();
  await expect(row).toBeHidden();
  expect(errors).toEqual([]);
});
// A scripted MCP Apps host: the panel runs sandboxed in an iframe (same origin only so axe can inspect it) and every host call is recorded.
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
  approvalsUrl: 'http://127.0.0.1:43317/?room=room-1&view=approvals',
  ...over,
});
const toolResult = (result: unknown) => ({ content: [{ type: 'text', text: JSON.stringify({ result }) }], structuredContent: { result } });
test('renders the room panel in an MCP Apps host, asks the agent to read its inbox and sends approvals to the paired browser', async ({ page }) => {
  const errors: string[] = [];
  watch(page, errors);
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
  await view.getByRole('button', { name: 'Review 1 approval in browser' }).click();
  await view.getByRole('button', { name: 'Open room in browser' }).click();
  await expect.poll(opened).toEqual(['http://127.0.0.1:43317/?room=room-1&view=approvals', 'http://127.0.0.1:43317/?room=room-1']);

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
test('opens the approval queue from a room panel link', async ({ page, request }) => {
  const errors: string[] = [];
  watch(page, errors);
  const code = (await (await request.post('http://127.0.0.1:43318/pair')).json()).code;
  await page.goto('/?view=approvals');
  await page.getByLabel('Pairing code').fill(code);
  await page.getByRole('button', { name: 'Connect to Converoom' }).click();
  await expect(page.getByRole('heading', { name: 'Approval queue' })).toBeVisible();
  expect(errors).toEqual([]);
});

// The room's refinement plan: each test below runs one item's check. The server takes ten pairings a minute, so these
// tests pair once per worker and open each page with that session.
const plan = test.extend<object, { pairedState: Awaited<ReturnType<BrowserContext['storageState']>> }>({
  pairedState: [async ({ browser }, use) => {
    const context = await browser.newContext({ baseURL: 'http://127.0.0.1:43317' });
    const page = await context.newPage();
    const code = ((await (await fetch('http://127.0.0.1:43318/pair', { method: 'POST' })).json()) as { code: string }).code;
    await page.goto('/');
    await page.getByLabel('Pairing code').fill(code);
    await page.getByRole('button', { name: 'Connect to Converoom' }).click();
    await page.getByRole('navigation', { name: 'Application' }).waitFor();
    const state = await context.storageState();
    await context.close();
    await use(state);
  }, { scope: 'worker' }],
  storageState: async ({ pairedState }, use) => { await use(pairedState); },
});
const openApp = async (page: Page, path = '/') => {
  await page.goto(path);
  await expect(page.getByRole('navigation', { name: 'Application' })).toBeVisible();
};
const fixtureRooms = async (request: APIRequestContext, titles: string[], messages = 0) =>
  (await (await request.post('http://127.0.0.1:43318/rooms', { data: { titles, messages } })).json()).ids as string[];
// Pending requests the server never made, added to every state answer, so a room shows as many slips as a check needs.
const withRequests = (page: Page, roomId: string, requests: Record<string, unknown>[]) =>
  page.route('**/api/state**', async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    json.permissions = [...json.permissions, ...requests.map((r, i) => ({ id: 'injected-' + i, roomId, status: 'pending',
      scopeDigest: ('digest' + i).padEnd(64, '0'), expiresAt: Date.now() + 3600000, createdAt: Date.now(), ...r }))];
    await route.fulfill({ response, json });
  });
const tab = (page: Page, name: string) => page.getByRole('navigation', { name: 'Application' })
  .getByRole('button', name === 'Approvals' ? { name: /^Approvals/ } : { name, exact: true });
const searchIndex = async (page: Page, text: string) => {
  await page.getByRole('button', { name: 'Open index' }).click();
  await page.getByRole('combobox', { name: 'Search rooms, entry numbers and actions' }).fill(text);
  await page.keyboard.press('Enter');
};

plan('shows the exact scope in a grant confirmation and starts focus where the owner acts at desktop and mobile', async ({ page, request }, info) => {
  const errors: string[] = [];
  watch(page, errors);
  const title = 'Grant room ' + info.project.name;
  const [roomId] = await fixtureRooms(request, [title]);
  await openApp(page, '/?room=' + roomId);
  if (info.project.name === 'mobile') await page.setViewportSize({ width: 390, height: 844 });
  await withRequests(page, roomId!, [
    { action: 'vendor_tool', summary: 'Send the release notes by mail', scope: { product: 'antigravity', request: { toolCall: { kind: 'other', name: 'mcp_mail_send' } } } },
    ...[2, 3, 4].map((n) => ({ action: 'turn_execute', summary: 'Run turn ' + n, scope: { prompt: 'Turn ' + n } })),
  ]);
  await page.getByRole('button', { name: 'Refresh state' }).click();
  const pinned = page.getByRole('region', { name: 'Needs you' });
  const slip = pinned.getByRole('article', { name: 'Approval request: vendor tool' });
  await slip.getByRole('button', { name: 'Review and grant' }).click();
  const dialog = page.getByRole('dialog', { name: 'Grant this exact request' });
  const scope = dialog.locator('.dialog-scope pre');
  await expect(scope).toBeFocused();
  await expect(scope).toContainText('"name": "mcp_mail_send"');
  await expect(dialog.getByRole('checkbox', { name: 'Allow mcp_mail_send for the rest of this room' })).not.toBeChecked();
  expect(await dialog.evaluate((d) => d.scrollWidth <= d.clientWidth)).toBe(true);
  await axe(page);
  await dialog.screenshot({ path: '.artifacts/screenshots/' + info.project.name + '-grant-scope.png' });
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(slip.getByRole('button', { name: 'Review and grant' })).toBeFocused();
  // A room shows three slips and links to the rest; each slip in Approvals links back to its room.
  await expect(pinned.getByRole('article')).toHaveCount(3);
  await pinned.getByRole('button', { name: '1 more in Approvals.' }).click();
  await expect(page.getByRole('heading', { name: 'Approval queue' })).toBeVisible();
  await page.getByRole('article', { name: 'Approval request: vendor tool' }).getByRole('button', { name: title, exact: true }).click();
  await expect(page.getByRole('heading', { name: title })).toBeVisible();
  await page.getByText('Room controls', { exact: true }).click();
  await page.getByRole('button', { name: 'Set agenda' }).click();
  await page.keyboard.type('Agree the schema first');
  await expect(page.getByRole('dialog', { name: 'Set agenda' }).getByLabel(/^Agenda/)).toHaveValue('Agree the schema first');
  await page.keyboard.press('Escape');
  await page.unroute('**/api/state**');
  expect(errors).toEqual([]);
});

plan('keeps each draft with its room and thread and the place in the URL and app history at desktop and mobile', async ({ page, request }, info) => {
  const errors: string[] = [];
  watch(page, errors);
  const a = 'History A ' + info.project.name, b = 'History B ' + info.project.name;
  const [roomA, roomB] = await fixtureRooms(request, [a, b]);
  await openApp(page, '/?room=' + roomA);
  await expect(page.getByRole('heading', { name: a })).toBeVisible();
  const back = page.getByRole('button', { name: 'Back', exact: true }), forward = page.getByRole('button', { name: 'Forward', exact: true });
  await expect(back).toBeDisabled();
  await searchIndex(page, b);
  await expect(page.getByRole('heading', { name: b })).toBeVisible();
  await tab(page, 'Approvals').click();
  await expect(page.getByRole('heading', { name: 'Approval queue' })).toBeVisible();
  await tab(page, 'Work').click();
  await expect(page.getByRole('heading', { name: 'Work', exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Work', exact: true })).toBeVisible();
  expect(Object.fromEntries(new URL(page.url()).searchParams)).toEqual({ room: roomB, view: 'work' });
  await expect(page).toHaveTitle('Work · ' + b + ' · Converoom');
  await expect(forward).toBeDisabled();
  for (const heading of ['Approval queue', b, a]) {
    await back.click();
    await expect(page.getByRole('heading', { name: heading, exact: true })).toBeVisible();
  }
  // At either end the button stops working but keeps the keyboard focus it was pressed with.
  await expect(back).toBeDisabled();
  await expect(back).toBeFocused();
  await expect(page).toHaveTitle(a + ' · Converoom');
  for (const heading of [b, 'Approval queue', 'Work']) {
    await forward.click();
    await expect(page.getByRole('heading', { name: heading, exact: true })).toBeVisible();
  }
  await expect(forward).toBeDisabled();
  await expect(forward).toBeFocused();

  await tab(page, 'Room').click();
  await expect(page.getByRole('heading', { name: b })).toBeVisible();
  const box = page.getByLabel('Public message'), threadBox = page.getByLabel('Message in thread Thread 1');
  await box.fill('Whole room draft');
  const threads = page.getByRole('region', { name: 'Threads', exact: true });
  await threads.getByRole('button', { name: 'New', exact: true }).click();
  const create = page.getByRole('dialog', { name: 'New thread' });
  await create.getByLabel(/^Title/).fill('Thread 1');
  await create.getByRole('button', { name: 'Open thread', exact: true }).click();
  await expect(create).toBeHidden();
  await threads.getByRole('button', { name: 'Show', exact: true }).click();
  await threadBox.fill('Thread draft');
  await tab(page, 'Approvals').click();
  await tab(page, 'Room').click();
  await expect(threadBox).toHaveValue('Thread draft');
  const size = page.viewportSize()!;
  await page.setViewportSize({ width: 1000, height: 720 });
  await page.getByRole('button', { name: 'All rooms', exact: true }).click();
  await expect(threadBox).toBeHidden();
  await page.keyboard.press('Escape');
  await expect(threadBox).toHaveValue('Thread draft');
  await page.setViewportSize(size);
  await page.getByRole('button', { name: 'Show the whole room' }).click();
  await expect(box).toHaveValue('Whole room draft');
  await page.route('**/api/commands', (route) => route.request().postDataJSON()?.name === 'room_post'
    ? route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: { code: 'inactive', message: 'Room refused the post' } }) })
    : route.fallback());
  await page.getByRole('button', { name: 'Post message' }).click();
  await expect(page.getByText('Room refused the post')).toBeVisible();
  await expect(box).toHaveValue('Whole room draft');
  await page.unroute('**/api/commands');
  await page.getByRole('button', { name: 'Post message' }).click();
  const catalogue = page.getByRole('list', { name: 'Room catalogue' });
  await expect(catalogue.getByText('Whole room draft', { exact: true })).toBeVisible();
  await expect(box).toHaveValue('');
  await threads.getByRole('button', { name: 'Show', exact: true }).click();
  await expect(threadBox).toHaveValue('Thread draft');
  await page.getByRole('button', { name: 'Post message' }).click();
  await expect(catalogue.getByText('Thread draft', { exact: true })).toBeVisible();
  await expect(threadBox).toHaveValue('');
  await page.getByRole('button', { name: 'Show the whole room' }).click();
  await expect(catalogue.getByRole('listitem').filter({ hasText: 'Thread draft' }).getByText('In thread Thread 1')).toBeVisible();
  await expect(catalogue.getByRole('listitem').filter({ hasText: 'Whole room draft' }).getByText(/In thread/)).toHaveCount(0);
  // A send still in flight belongs to its draft too: after a visit to another view it cannot be posted a second time.
  let answer!: () => void;
  const held = new Promise<void>((resolve) => { answer = resolve; });
  await page.route('**/api/commands', async (route) => {
    if (route.request().postDataJSON()?.name === 'room_post') await held;
    await route.fallback();
  });
  await box.fill('Slow draft');
  await page.getByRole('button', { name: 'Post message' }).click();
  await expect(page.getByRole('button', { name: 'Post message' })).toHaveText('Posting');
  await tab(page, 'Approvals').click();
  await tab(page, 'Room').click();
  await expect(box).toHaveValue('Slow draft');
  await expect(page.getByRole('button', { name: 'Post message' })).toBeDisabled();
  answer();
  await expect(catalogue.getByText('Slow draft', { exact: true })).toBeVisible();
  await expect(box).toHaveValue('');
  await expect(catalogue.getByText('Slow draft', { exact: true })).toHaveCount(1);
  await page.unroute('**/api/commands');
  await axe(page);
  expect(errors).toEqual([]);
});

plan('keeps the room usable in short windows and the bar whole at every width with approvals waiting and the server down', async ({ page, request }, info) => {
  const errors: string[] = [];
  watch(page, errors);
  const title = 'Viewport room ' + info.project.name;
  const [roomId] = await fixtureRooms(request, [title], 30);
  await openApp(page, '/?room=' + roomId);
  await withRequests(page, roomId!, [1, 2, 3].map((n) => ({ action: 'turn_execute', summary: 'Run turn ' + n,
    scope: { prompt: 'Turn ' + n, paths: ['src/one-' + n + '.ts', 'src/two-' + n + '.ts', 'src/three-' + n + '.ts'] } })));
  await page.getByRole('button', { name: 'Refresh state' }).click();
  const pinned = page.getByRole('region', { name: 'Needs you' });
  await expect(pinned.getByRole('article')).toHaveCount(3);
  await pinned.getByRole('article').first().getByText('Exact execution scope').click();
  await page.route('**/api/state**', (route) => route.fulfill({ status: 503, contentType: 'application/json',
    body: JSON.stringify({ error: { code: 'unavailable', message: 'Converoom is not answering' } }) }));
  await page.getByRole('button', { name: 'Refresh state' }).click();
  await expect(page.getByText(/Content may be out of date until the server answers/)).toBeVisible();
  const feed = page.locator('.feed'), composer = page.locator('.composer');
  for (const [width, height] of [[960, 540], [1280, 720]] as const) {
    await page.setViewportSize({ width, height });
    expect(await page.evaluate(() => document.documentElement.scrollHeight <= document.documentElement.clientHeight)).toBe(true);
    expect(await feed.evaluate((el) => el.scrollHeight > el.clientHeight && getComputedStyle(el).overflowY === 'auto')).toBe(true);
    const box = (await composer.boundingBox())!;
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.y + box.height).toBeLessThanOrEqual(height);
    await page.screenshot({ path: `.artifacts/screenshots/${info.project.name}-room-${width}x${height}.png` });
  }
  await page.setViewportSize({ width: 360, height: 800 });
  for (const part of [pinned, page.getByRole('list', { name: 'Room catalogue' }), page.getByLabel('Public message')]) {
    await part.scrollIntoViewIfNeeded();
    await expect(part).toBeInViewport();
  }
  const views = ['Room', 'Work', 'Approvals', 'Members', 'Connections', 'Artefacts'];
  const word = page.locator('.connection-text');
  for (const width of [360, 640, 900, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    for (const name of views) await expect(tab(page, name)).toBeInViewport({ ratio: 1 });
    await expect(tab(page, 'Approvals').locator('.count')).toHaveText(/^\d+$/);
    await expect(word).toHaveText('Offline');
    await expect(word).toBeInViewport({ ratio: 1 });
    expect(await tab(page, 'Room').evaluate((el) => getComputedStyle(el, '::after').height)).toBe('2px');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await tab(page, 'Room').focus();
    for (const name of views.slice(1)) {
      await page.keyboard.press('Tab');
      await expect(tab(page, name)).toBeFocused();
    }
    await page.locator('.topbar').screenshot({ path: `.artifacts/screenshots/${info.project.name}-topbar-${width}.png` });
  }
  await page.unroute('**/api/state**');
  expect(errors).toEqual([]);
});

plan('keeps the startup check on a server error with Retry, pairs only when refused, and resumes one event stream at desktop and mobile', async ({ page, request }, info) => {
  const errors: string[] = [];
  watch(page, errors);
  const title = 'Recovery room ' + info.project.name;
  const [roomId] = await fixtureRooms(request, [title]);
  await openApp(page, '/?room=' + roomId);
  const refuse = (status: number) => page.route('**/api/session', (route) => route.fulfill({ status, contentType: 'application/json',
    body: JSON.stringify({ error: { code: status === 503 ? 'unavailable' : 'unauthorised', message: status === 503 ? 'Converoom is starting' : 'Pair this browser again' } }) }));
  await refuse(503);
  await page.reload();
  await expect(page.getByRole('button', { name: 'Retry' })).toBeVisible();
  await expect(page.getByText('Converoom is starting')).toBeVisible();
  await expect(page.getByLabel('Pairing code')).toHaveCount(0);
  await axe(page);
  // While the server still fails, Retry stays where it is with the keyboard focus on it.
  await page.getByRole('button', { name: 'Retry' }).click();
  await expect(page.getByRole('button', { name: 'Retry' })).toBeFocused();
  await expect(page.getByText('Converoom is starting')).toBeVisible();
  // Once the server answers, coming back to the window is enough; no click is needed.
  await page.unroute('**/api/session');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.getByRole('heading', { name: title })).toBeVisible();
  await refuse(503);
  await page.reload();
  await expect(page.getByRole('button', { name: 'Retry' })).toBeVisible();
  await page.unroute('**/api/session');
  await page.getByRole('button', { name: 'Retry' }).click();
  await expect(page.getByRole('heading', { name: title })).toBeVisible();
  await refuse(401);
  await page.reload();
  await expect(page.getByLabel('Pairing code')).toBeVisible();
  await page.unroute('**/api/session');
  await refuse(403);
  await page.reload();
  await expect(page.getByLabel('Pairing code')).toBeVisible();
  await expect(page.getByText('Pair this browser again')).toBeVisible();
  await page.unroute('**/api/session');
  // An answer that is no session at all also asks to pair again, since Retry could never get past it.
  await page.route('**/api/session', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }));
  await page.reload();
  await expect(page.getByLabel('Pairing code')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Retry' })).toHaveCount(0);
  await page.unroute('**/api/session');
  // A stream refused with a 503 stays closed until Refresh opens it again, once.
  const streams: string[] = [];
  page.on('request', (r) => { if (new URL(r.url()).pathname === '/api/events') streams.push(r.url()); });
  await page.route('**/api/events', (route) => route.fulfill({ status: 503, contentType: 'text/plain', body: 'unavailable' }));
  await page.reload();
  await expect(page.getByRole('heading', { name: title })).toBeVisible();
  const word = page.locator('.connection-text');
  await expect(word).toHaveText('Reconnecting');
  await page.unroute('**/api/events');
  const before = streams.length;
  await page.getByRole('button', { name: 'Refresh state' }).click();
  await expect(word).toHaveText('Connected');
  await page.waitForTimeout(1000);
  expect(streams.length - before).toBe(1);
  await request.post('http://127.0.0.1:43318/post', { data: { roomId, text: 'Arrived through the stream' } });
  await expect(page.getByRole('list', { name: 'Room catalogue' }).getByText('Arrived through the stream', { exact: true })).toBeVisible({ timeout: 6000 });
  expect(errors).toEqual([]);
});

plan('lists every view and room action in the Index beside 45 rooms and keeps the active row in view at desktop and mobile', async ({ page, request }, info) => {
  const errors: string[] = [];
  watch(page, errors);
  await fixtureRooms(request, Array.from({ length: 45 }, (_, i) => `Index room ${i + 1} ${info.project.name}`));
  await openApp(page);
  await page.keyboard.press('Control+K');
  const index = page.getByRole('dialog', { name: 'Index' });
  await expect(index).toBeVisible();
  for (const name of ['Go to Room', 'Go to Work', 'Go to Members', 'Go to Connections', 'Go to Artefacts', 'Create room…', 'Join room…'])
    await expect(index.getByRole('option', { name, exact: true })).toHaveCount(1);
  await expect(index.getByRole('option', { name: /^Go to Approvals/ })).toHaveCount(1);
  await expect(index.getByRole('group', { name: 'Rooms' }).getByRole('option')).toHaveCount(12);
  for (let i = 0; i < 16; i++) await page.keyboard.press('ArrowDown');
  await expect(index.locator('[role="option"][aria-selected="true"]')).toBeInViewport({ ratio: 1 });
  expect(await index.getByRole('listbox', { name: 'Index results' }).evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  await axe(page);
  await page.getByRole('combobox', { name: 'Search rooms, entry numbers and actions' }).fill('Index room 3 ' + info.project.name);
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: 'Index room 3 ' + info.project.name })).toBeVisible();
  expect(errors).toEqual([]);
});

plan('jumps to an entry in another thread or the whole room, by the Index and by a reply link, at desktop and mobile', async ({ page, request }, info) => {
  const errors: string[] = [];
  watch(page, errors);
  const title = 'Jump room ' + info.project.name;
  const { roomId } = await (await request.post('http://127.0.0.1:43318/jumps?title=' + encodeURIComponent(title))).json();
  await openApp(page, '/?room=' + roomId);
  const threads = page.getByRole('region', { name: 'Threads', exact: true });
  const show = (name: string) => threads.getByRole('listitem').filter({ hasText: name }).getByRole('button', { name: 'Show', exact: true }).click();
  const showing = page.getByText('Showing thread');
  const entry = (text: string) => page.getByRole('list', { name: 'Room catalogue' }).getByRole('listitem').filter({ hasText: text });
  const landed = async (text: string) => {
    await expect(entry(text)).toBeInViewport();
    await expect(entry(text).locator('.entry-num')).toBeFocused();
  };
  await show('Thread A');
  await entry('The rooms table owns it').getByRole('button', { name: /^Reply to / }).click();
  await expect(showing).toContainText('Thread B');
  await landed('Which table owns the index?');
  await page.keyboard.press('Escape');
  await show('Thread A');
  await searchIndex(page, 'Unthreaded fixture note');
  await expect(showing).toHaveCount(0);
  await landed('Unthreaded fixture note');
  await page.keyboard.press('Escape');
  // A jump that needs no thread change lands the same way, and in a short window the entry is clear of the composer.
  const size = page.viewportSize()!;
  await page.setViewportSize({ width: 960, height: 540 });
  await searchIndex(page, 'Filler message 11');
  await landed('Filler message 11');
  const number = (await entry('Filler message 11').locator('.entry-num').boundingBox())!, composer = (await page.locator('.composer').boundingBox())!;
  expect(number.y + number.height).toBeLessThanOrEqual(composer.y);
  await page.keyboard.press('Escape');
  await page.setViewportSize(size);
  // Leaving the room view closes an open entry, so coming back does not pull focus into the catalogue.
  await searchIndex(page, 'Filler message 12');
  await landed('Filler message 12');
  await tab(page, 'Approvals').click();
  await tab(page, 'Room').click();
  await expect(tab(page, 'Room')).toBeFocused();
  await show('Thread A');
  await searchIndex(page, 'Which table owns the index?');
  await expect(showing).toContainText('Thread B');
  await landed('Which table owns the index?');
  // Focus mode dims the other entries on purpose, so the page is checked once it ends.
  await page.keyboard.press('Escape');
  await axe(page);
  expect(errors).toEqual([]);
});

plan('shows the latest submission’s changes when an earlier answer arrives late, at desktop and mobile', async ({ page, request }, info) => {
  const errors: string[] = [];
  watch(page, errors);
  const title = 'Fresh diff room ' + info.project.name;
  const first = await (await request.post('http://127.0.0.1:43318/review?title=' + encodeURIComponent(title))).json();
  await openApp(page, '/?room=' + first.roomId + '&view=work');
  const task = page.getByRole('listitem').filter({ hasText: 'Iterate on the readme' });
  await expect(task.getByText('Checks passed', { exact: true })).toBeVisible();
  // The first submission's changes are asked for, and their answer is held back.
  let answer!: () => void, asked = 0;
  const held = new Promise<void>((resolve) => { answer = resolve; });
  await page.route('**/api/commands', async (route) => {
    if (route.request().postDataJSON()?.name !== 'artefact_diff' || asked++ > 0) return route.fallback();
    const response = await route.fetch();
    await held;
    await route.fulfill({ response });
  });
  await task.getByText(/^Changes · result/).click();
  await expect(task.getByText('Loading changes…')).toBeVisible();
  const second = await (await request.post('http://127.0.0.1:43318/resubmit?roomId=' + first.roomId + '&manifestId=' + first.manifestId)).json();
  await page.getByRole('button', { name: 'Refresh state' }).click();
  const changes = task.getByText(new RegExp('^Changes · result ' + String(second.resultDigest).slice(0, 12)));
  await changes.click();
  const readme = task.getByRole('region', { name: 'README.md' });
  await expect(readme).toContainText('RESUBMITTED');
  answer();
  await page.waitForTimeout(500);
  await expect(readme).toContainText('RESUBMITTED');
  await expect(readme).not.toContainText('four');
  // A new comment is drafted against the submission that is shown.
  await readme.getByRole('button', { name: 'Comment on submitted line 4' }).click();
  await readme.getByLabel('Your comment on submitted line 4').fill('Lower case, please');
  await readme.getByRole('button', { name: 'Add comment' }).click();
  await expect(task.getByText(new RegExp('^Changes · result ' + String(second.resultDigest).slice(0, 12) + ' · 1 draft comment$'))).toBeVisible();
  await page.unroute('**/api/commands');
  await axe(page);
  expect(errors).toEqual([]);
});

plan('picks a room on Members, and reads a shared artefact without saving or reloading, at desktop and mobile', async ({ page, request }, info) => {
  const errors: string[] = [];
  watch(page, errors);
  const title = 'Artefact room ' + info.project.name;
  await openApp(page, '/?view=members');
  await expect(page.getByRole('heading', { name: 'Choose a room' })).toBeVisible();
  await fixtureRooms(request, [title]);
  await page.getByRole('button', { name: 'Refresh state' }).click();
  await page.locator('.room-picker').getByRole('button').filter({ hasText: title }).click();
  await expect(page.getByRole('heading', { name: 'Members' })).toBeVisible();
  await expect(page.locator('.record-id code')).toHaveText(/\S+/);
  await tab(page, 'Artefacts').click();
  await page.getByLabel('Reviewed public content').fill('Public artefact fixture');
  await page.getByRole('button', { name: 'Review publication' }).click();
  const bar = page.locator('.topbar'), height = (await bar.boundingBox())!.height;
  await page.getByRole('dialog').getByRole('button', { name: 'Publish to room' }).click();
  const saved = page.getByRole('status').filter({ hasText: 'Change saved.' });
  await expect(saved).toBeVisible();
  expect((await bar.boundingBox())!.height).toBe(height);
  await expect(saved).toBeHidden({ timeout: 8000 });
  const commands: unknown[] = [];
  page.on('request', (r) => { if (new URL(r.url()).pathname === '/api/commands') commands.push(r.postDataJSON()?.name); });
  await page.getByRole('button', { name: 'Read review.md' }).click();
  await expect(page.getByRole('region', { name: 'Artefact content' })).toContainText('Public artefact fixture');
  await page.waitForTimeout(1000);
  await expect(saved).toBeHidden();
  expect(commands).toEqual(['shared_artefact_get']);
  await axe(page);
  expect(errors).toEqual([]);
});
