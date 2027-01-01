import { expect, test, type Page } from '@playwright/test';

/** Settings → Users: the groups for usage reports (#2249). */

type Group = { id: string; name: string };
type Options = { enabled?: boolean; names?: boolean; groups?: Group[]; loadFails?: boolean; assignFails?: string; importFails?: string; groupsWait?: Promise<void> };

const ADMIN = { id: 'u1', email: 'ada@example.com', name: 'Ada Example', role: 'ADMIN', organizationId: 'o1', emailVerified: true };
const member = (over: Record<string, unknown>) => ({
  organizationId: 'o1', mcpRoles: [], createdAt: '2026-10-01T08:00:00.000Z', joinedAt: '2026-10-01T08:00:00.000Z', deactivatedAt: null,
  active: true, learningMode: 'inherit', learningOptOut: false, memoryAccess: 'inherit', description: null, ...over,
});
const NORTH = { id: 'g1', name: 'North' };
const SOUTH = { id: 'g2', name: 'South' };

async function fakeSession(page: Page, opts: Options = {}) {
  let groups = opts.groups ?? [NORTH, SOUTH];
  let members = groups.length ? [{ userId: 'u2', groupId: groups[0].id }] : [];
  const sent: Array<{ call: string; body: any }> = [];
  await page.context().addCookies([{ name: 'amcp_token', value: 'test-token', url: 'http://localhost:3100' }]);
  await page.addInitScript((u) => {
    localStorage.setItem('amcp_token', 'test-token');
    localStorage.setItem('amcp_user', JSON.stringify(u));
    localStorage.setItem('amcp_card_trial_prompt:u1', 'shown');
  }, ADMIN);
  await page.route(/\/(api|health)\//, async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const method = request.method();
    const json = (body: unknown, status = 200) => route.fulfill({ status, json: body });
    if (path === '/api/usage-analytics/settings') return json({ enabled: opts.enabled ?? true, names: opts.names ?? false, split: 'role', splits: [] });
    if (path.startsWith('/api/usage-analytics/groups')) {
      const rest = path.slice('/api/usage-analytics/groups'.length);
      if (method === 'GET') {
        await opts.groupsWait;
        return opts.loadFails ? json({ message: 'no' }, 500) : json({ groups, members });
      }
      const body = method === 'DELETE' ? null : request.postDataJSON();
      sent.push({ call: `${method} ${rest}`.trim(), body });
      if (rest === '/import') {
        if (opts.importFails) return json({ message: opts.importFails }, 400);
        return json({
          applied: body.apply, header: body.csv.startsWith('email') ? 'email, group' : null, newGroups: ['West'], unchanged: 1,
          unknown: Array.from({ length: 11 }, (_, i) => `nobody${i + 1}@example.com`),
          changes: Array.from({ length: 12 }, (_, i) => ({ email: `m${i + 1}@example.com`, from: i ? null : 'North', to: 'West' })),
        });
      }
      if (rest === '/members') {
        if (opts.assignFails) return json({ message: opts.assignFails }, 409);
        members = body.groupId ? [{ userId: body.userIds[0], groupId: body.groupId }] : [];
        return json({ people: 1 });
      }
      if (method === 'POST') {
        if (groups.some((g) => g.name === body.name)) return json({ message: 'There is a group with this name already.' }, 409);
        groups = [...groups, { id: 'g9', name: body.name }];
        return json(groups[groups.length - 1], 201);
      }
      const id = rest.slice(1);
      if (method === 'PATCH') groups = groups.map((g) => (g.id === id ? { ...g, name: body.name } : g));
      else {
        groups = groups.filter((g) => g.id !== id);
        members = members.filter((m) => m.groupId !== id);
      }
      return json({ people: 1 });
    }
    if (path === '/health/server-info') return json({ deploymentMode: 'self-hosted', mcpAuthMode: 'oauth2', hasUsers: true, registrationEnabled: true, ssoProviders: [] });
    if (path === '/api/users/me/onboarding-state') return json({ onboardingCompletedAt: '2026-01-01T00:00:00Z' });
    if (path === '/api/users/me') return json(ADMIN);
    if (path === '/api/users/u2' && method === 'PATCH') return json({ id: 'u2', name: 'Ben Example', description: request.postDataJSON().description || null, changed: [] });
    if (path === '/api/users') return json([member(ADMIN), member({ id: 'u2', email: 'ben@example.com', name: 'Ben Example', role: 'VIEWER' })]);
    if (path === '/api/license/status') return json({ plan: null, status: 'none', features: {} });
    if (path.endsWith('/users/invitations') || path.endsWith('/roles')) return json([]);
    return json({});
  });
  return { sent };
}

const card = (page: Page) => page.getByRole('region', { name: 'Groups for usage reports' });
const editBen = (page: Page) => page.getByRole('button', { name: 'Edit name and description of ben@example.com' });
const csv = (text: string | Buffer) => ({ name: 'departments.csv', mimeType: 'text/csv', buffer: Buffer.from(text as string) });

test('an administrator adds, renames and deletes groups', async ({ page }, testInfo) => {
  const { sent } = await fakeSession(page);
  await page.goto('/settings/users');
  await expect(card(page).getByRole('listitem')).toHaveCount(2);
  await expect(card(page).getByRole('listitem').first()).toContainText('North 1 person');
  await expect(page.getByRole('cell', { name: /Ben Example/ })).toContainText('North');

  await card(page).getByRole('textbox', { name: 'New group' }).fill('West');
  await card(page).getByRole('button', { name: 'Add group' }).click();
  await expect(card(page).getByRole('listitem')).toHaveCount(3);
  await expect(card(page).getByRole('textbox', { name: 'New group' })).toHaveValue('');
  await card(page).screenshot({ path: testInfo.outputPath('groups.png') });

  await card(page).getByRole('button', { name: 'Rename North' }).click();
  await card(page).getByRole('textbox', { name: 'Rename North' }).fill('North team');
  await card(page).getByRole('button', { name: 'Save' }).click();
  await expect(page.getByRole('cell', { name: /Ben Example/ })).toContainText('North team');

  page.once('dialog', (d) => { expect(d.message()).toContain('Reports on earlier months still show it.'); void d.accept(); });
  await card(page).getByRole('button', { name: 'Delete North team' }).click();
  await expect(card(page).getByRole('listitem')).toHaveCount(2);
  expect(sent).toEqual([
    { call: 'POST', body: { name: 'West' } },
    { call: 'PATCH /g1', body: { name: 'North team' } },
    { call: 'DELETE /g1', body: null },
  ]);
});

test('says why a group could not be added, and keeps what was typed', async ({ page }) => {
  await fakeSession(page);
  await page.goto('/settings/users');
  await card(page).getByRole('textbox', { name: 'New group' }).fill('North');
  await card(page).getByRole('button', { name: 'Add group' }).click();
  await expect(card(page).getByRole('alert')).toHaveText('There is a group with this name already.');
  await expect(card(page).getByRole('textbox', { name: 'New group' })).toHaveValue('North');
});

test('a file is imported only after its preview', async ({ page }, testInfo) => {
  const { sent } = await fakeSession(page);
  await page.goto('/settings/users');
  const text = 'email,group\r\nzoë@example.com,West\r\n';
  await card(page).getByLabel('Choose a CSV file').first().setInputFiles(csv(text));
  const preview = page.getByTestId('usage-groups-preview');
  await expect(preview).toContainText('What departments.csv would change');
  await expect(preview).toContainText('New groups: West');
  await expect(preview).toContainText('m1@example.com: North → West');
  await expect(preview).toContainText('m2@example.com: no group → West');
  await expect(preview).toContainText('it is skipped as the column names: email, group');
  await expect(preview).not.toContainText('m11@example.com');
  await preview.getByRole('button', { name: 'Show all 12' }).click();
  await expect(preview).toContainText('m12@example.com: no group → West');
  await expect(preview).not.toContainText('nobody11@example.com');
  await preview.getByRole('button', { name: 'Show all 11' }).click();
  await expect(preview).toContainText('nobody11@example.com');
  await expect(preview.getByRole('button', { name: /Show all/ })).toHaveCount(0);
  await expect(card(page).getByRole('checkbox')).toHaveCount(0);
  await card(page).screenshot({ path: testInfo.outputPath('groups-import.png') });
  expect(sent).toEqual([{ call: 'POST /import', body: { csv: text, apply: false, earlierMonths: false } }]);
  await preview.getByRole('button', { name: 'Import', exact: true }).click();
  await expect(card(page).getByRole('status')).toHaveText('Imported. 12 people changed group.');
  await expect(preview).toHaveCount(0);
  expect(sent[1].body).toEqual({ csv: text, apply: true, earlierMonths: false });
});

test('earlier months: only with user names on, and with a new preview', async ({ page }) => {
  const { sent } = await fakeSession(page, { names: true });
  await page.goto('/settings/users');
  await card(page).getByLabel('Choose a CSV file').first().setInputFiles(csv('ben@example.com,West'));
  await expect(page.getByTestId('usage-groups-preview')).toBeVisible();
  await expect(page.getByTestId('usage-groups-preview')).not.toContainText('column names');
  await card(page).getByRole('checkbox', { name: 'Also for all earlier months' }).check();
  await expect.poll(() => sent.length).toBe(2);
  expect(sent[1].body).toMatchObject({ apply: false, earlierMonths: true });
  await page.getByTestId('usage-groups-preview').getByRole('button', { name: 'Import', exact: true }).click();
  await expect.poll(() => sent[2]?.body).toMatchObject({ apply: true, earlierMonths: true });
});

test('a file that is not UTF-8 is refused before it is sent', async ({ page }) => {
  const { sent } = await fakeSession(page);
  await page.goto('/settings/users');
  await card(page).getByLabel('Choose a CSV file').first().setInputFiles(csv(Buffer.from('ben@example.com,M\xfcnchen', 'latin1')));
  await expect(card(page).getByRole('alert')).toContainText('not saved as UTF-8');
  expect(sent).toHaveLength(0);
});

test('shows the line the server could not read', async ({ page }) => {
  await fakeSession(page, { importFails: 'Line 3: this is no e-mail address.' });
  await page.goto('/settings/users');
  await card(page).getByLabel('Choose a CSV file').first().setInputFiles(csv('x'));
  await expect(card(page).getByRole('alert')).toHaveText('Line 3: this is no e-mail address.');
  await expect(page.getByTestId('usage-groups-preview')).toHaveCount(0);
});

test('the group of a member is chosen in their dialog', async ({ page }, testInfo) => {
  const { sent } = await fakeSession(page, { names: true });
  await page.goto('/settings/users');
  await editBen(page).click();
  const dialog = page.getByRole('dialog');
  const field = dialog.getByRole('combobox', { name: 'Group for usage reports' });
  await expect(field).toHaveText('North');
  await page.screenshot({ path: testInfo.outputPath('member-group.png') });
  await field.click();
  await page.getByRole('option', { name: 'South' }).click();
  await dialog.getByRole('checkbox', { name: 'Also for all earlier months' }).check();
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole('cell', { name: /Ben Example/ })).toContainText('South');
  expect(sent).toEqual([{ call: 'PUT /members', body: { userIds: ['u2'], groupId: 'g2', earlierMonths: true } }]);

  await editBen(page).click();
  await field.click();
  await page.getByRole('option', { name: 'No group' }).click();
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog).toBeHidden();
  expect(sent[1].body).toEqual({ userIds: ['u2'], groupId: null, earlierMonths: false });
});

test('a dialog opened before the groups are there does not take anybody out of their group', async ({ page }) => {
  let arrive = () => {};
  const groupsWait = new Promise<void>((resolve) => { arrive = resolve; });
  const { sent } = await fakeSession(page, { groupsWait });
  await page.goto('/settings/users');
  await editBen(page).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('combobox', { name: 'Group for usage reports' })).toHaveCount(0);
  arrive();
  await expect(dialog.getByRole('combobox', { name: 'Group for usage reports' })).toHaveText('North');
  await dialog.getByLabel('Description').fill('Works with client A');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog).toBeHidden();
  expect(sent).toHaveLength(0);
});

test('a group that could not be saved keeps the dialog open and says why', async ({ page }) => {
  await fakeSession(page, { assignFails: 'This group does not exist.' });
  await page.goto('/settings/users');
  await editBen(page).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('combobox', { name: 'Group for usage reports' }).click();
  await page.getByRole('option', { name: 'South' }).click();
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog).toContainText('This group does not exist.');
});

test('reports off and no groups: nothing about groups on the page', async ({ page }) => {
  await fakeSession(page, { enabled: false, groups: [] });
  await page.goto('/settings/users');
  await expect(editBen(page)).toBeVisible();
  await expect(card(page)).toHaveCount(0);
  await editBen(page).click();
  await expect(page.getByRole('dialog').getByRole('combobox', { name: 'Group for usage reports' })).toHaveCount(0);
});

test('reports off with groups left: they can be corrected and removed, not added', async ({ page }, testInfo) => {
  const { sent } = await fakeSession(page, { enabled: false });
  await page.goto('/settings/users');
  await expect(card(page)).toContainText('Usage reports are off. You can rename and delete groups');
  await card(page).screenshot({ path: testInfo.outputPath('groups-off.png') });
  await expect(card(page).getByRole('button', { name: 'Rename North' })).toBeEnabled();
  await expect(card(page).getByRole('button', { name: 'Delete North' })).toBeEnabled();
  await expect(card(page).getByRole('textbox', { name: 'New group' })).toHaveCount(0);
  await expect(card(page).getByRole('button', { name: 'Choose a CSV file' })).toHaveCount(0);

  const field = page.getByRole('dialog').getByRole('combobox', { name: 'Group for usage reports' });
  await editBen(page).click();
  await field.click();
  await page.getByRole('option', { name: 'No group' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Save' }).click();
  await expect(page.getByRole('dialog')).toBeHidden();
  expect(sent).toEqual([{ call: 'PUT /members', body: { userIds: ['u2'], groupId: null, earlierMonths: false } }]);
  // In no group now: nothing to correct.
  await editBen(page).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await expect(field).toHaveCount(0);
});

test('groups that could not be loaded leave the list of members usable', async ({ page }) => {
  await fakeSession(page, { loadFails: true });
  await page.goto('/settings/users');
  await expect(page.getByText('Could not load the groups.')).toBeVisible();
  await expect(editBen(page)).toBeVisible();
});

test('fits a phone', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await fakeSession(page);
  await page.goto('/settings/users');
  await expect(card(page)).toBeVisible();
  const box = await card(page).boundingBox();
  expect(box!.x + box!.width).toBeLessThanOrEqual(375);
});
