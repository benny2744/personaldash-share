import { expect, test } from '@playwright/test';
import { createFakeHermes } from '../lib/hermes/chat/fixtures/gateway.js';
import { createGateway } from './helpers/fakeGateway.js';

// The real chat page and socket client, against a synthetic Hermes that numbers,
// logs and saves its work.
const LAST = 'workdash.hermes.chat.last:';
const PIXEL = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aU8AAAAASUVORK5CYII=';

const history = (name, turns = 12) => Array.from({ length: turns * 2 }, (_, i) => ({ id: i + 1, role: i % 2 ? 'assistant' : 'user',
  content: i % 2 ? `${name} answer ${(i + 1) / 2}. ${'Some more words to fill the line. '.repeat(12)}` : `${name} question ${i / 2 + 1}` }));
const chat = (id, title, { profile, ...options } = {}) => Object.assign(createFakeHermes({ id, ...options }), { id, title, profile, live: `${id}-1` });
const gatewayWith = (alpha = {}) => createGateway({
  alpha: chat('alpha', 'Alpha chat', { rows: history('Alpha'), ...alpha }),
  beta: chat('beta', 'Beta chat', { rows: history('Beta') }),
  work: chat('work', 'Work chat', { rows: history('Work'), profile: 'work' }),
  'new-1': Object.assign(chat('new-1', 'Fresh chat'), { unborn: true }),
});

async function device({ context, baseURL }, gateway, last = 'alpha') {
  await gateway.attach(context, baseURL);
  await context.addInitScript(([key, id]) => { if (localStorage.getItem('seeded')) return; localStorage.setItem('seeded', '1'); if (id) localStorage.setItem(key, id); }, [LAST, last]);
  const page = await context.newPage();
  const errors = [];
  // Service workers are blocked here, which the PWA registration does not expect.
  page.on('pageerror', error => { if (!error.message.includes("reading 'waiting'")) errors.push(error.message); });
  await page.goto('/chat');
  const box = page.getByLabel('Message Hermes');
  const transcript = page.locator('[data-scroll-region="chat-transcript"]:visible').first();
  const send = page.locator('[data-layout="chat-composer"]').getByRole('button', { name: 'Send', exact: true });
  // Narrow screens keep the chat list in a drawer.
  const sessionRow = title => page.locator('section[aria-label] li button:visible').filter({ hasText: title }).first();
  if (last) await expect(transcript).toContainText(' answer 12.');
  return {
    page, box, transcript, errors, sendButton: send, sessionRow,
    row: text => page.locator('[data-transcript-row]').filter({ hasText: text }),
    async ready() { await expect(send).toBeVisible(); await expect(box).toBeEnabled(); },
    async send(text) { await box.fill(text); await send.click(); },
    async sessions() {
      const list = page.getByRole('button', { name: 'New chat', exact: true }).locator('visible=true').first();
      if (!await list.isVisible()) await page.getByRole('button', { name: 'Sessions', exact: true }).click();
    },
    async open(title) { await this.sessions(); await sessionRow(title).click(); },
  };
}

const distance = locator => locator.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop);
const atEnd = async locator => (await distance(locator)) < 24;
/** How often a phrase is on screen, whichever rows it is in. */
const times = (locator, phrase) => locator.evaluate((el, text) => el.innerText.split(text).length - 1, phrase);
const callsTo = (gateway, method) => gateway.calls.filter(call => call.method === method);

test('retired native chat redirects with query and standard chat still works', async ({ context, baseURL }) => {
  const gateway = gatewayWith();
  const view = await device({ context, baseURL }, gateway);
  const response = await view.page.goto('/chat-native?from=bookmark&value=hello%20world');
  const redirect = await response.request().redirectedFrom()?.response();
  expect(redirect?.status()).toBe(307);
  await expect(view.page).toHaveURL(/\/chat\?from=bookmark&value=hello(?:%20|\+)world$/);
  await expect(view.page.locator('a[href="/chat-native"]')).toHaveCount(0);
  await view.ready();
  await view.send('Standard chat after redirect');
  gateway.chats.alpha.write('Standard reply.');
  gateway.chats.alpha.finish();
  await expect(view.transcript).toContainText('Standard reply.');
  expect(callsTo(gateway, 'prompt.submit')).toHaveLength(1);
});

test('a connection lost mid-answer comes back with every word and child once', async ({ context, baseURL }) => {
  const gateway = gatewayWith();
  const { alpha } = gateway.chats;
  const phone = await device({ context, baseURL }, gateway);
  await phone.ready();
  await phone.send('Alpha follow-up');
  await expect(phone.row('Alpha follow-up')).toHaveCount(1);
  alpha.write('First words. ');
  await expect(phone.transcript).toContainText('First words.');
  await gateway.cut();
  alpha.write('Second words. ');
  // Hermes also lists the children that are still running.
  alpha.children = [{ subagent_id: 'child-1', goal: 'Check the child result', depth: 1, status: 'running' }];
  alpha.emit('subagent.start', { turn_id: alpha.turn.id, ...alpha.children[0] });
  alpha.tool('tool-1', 'found it');
  alpha.write('Third words. ');
  gateway.restore();
  await expect(phone.transcript).toContainText('Third words.', { timeout: 15_000 });
  alpha.write('Fourth words.');
  await expect(phone.transcript).toContainText('Fourth words.');
  alpha.emit('subagent.complete', { turn_id: alpha.turn.id, subagent_id: 'child-1', status: 'completed' });
  alpha.children = [];
  alpha.finish();
  await phone.ready();
  for (const phrase of ['Alpha follow-up', 'First words.', 'Second words.', 'Third words.', 'Fourth words.']) expect(await times(phone.transcript, phrase), phrase).toBe(1);
  await expect.poll(() => atEnd(phone.transcript)).toBe(true);
  for (const work of await phone.page.getByRole('button', { name: /^Work details:/ }).all()) {
    if (await work.getAttribute('aria-expanded') === 'false') await work.click();
  }
  await expect(phone.page.getByTitle('Check the child result')).toHaveCount(1);
  expect(callsTo(gateway, 'prompt.submit')).toHaveLength(1);
  expect(phone.errors).toEqual([]);
});

test('without numbered replay, a missed answer is read back from saved history', async ({ context, baseURL }) => {
  const gateway = gatewayWith({ log: false });
  const { alpha } = gateway.chats;
  const phone = await device({ context, baseURL }, gateway);
  await phone.ready();
  await phone.send('Alpha follow-up');
  alpha.write('First words. ');
  await expect(phone.transcript).toContainText('First words.');
  await gateway.cut();
  alpha.write('Last words.');
  alpha.finish();
  gateway.restore();
  await expect(phone.transcript).toContainText('Last words.', { timeout: 15_000 });
  await phone.ready();
  for (const phrase of ['Alpha follow-up', 'First words.', 'Last words.']) expect(await times(phone.transcript, phrase), phrase).toBe(1);
  expect(callsTo(gateway, 'prompt.submit')).toHaveLength(1);
});

test('a restarted gateway ends the answer and the chat can go on', async ({ context, baseURL }) => {
  const gateway = gatewayWith();
  const { alpha } = gateway.chats;
  const phone = await device({ context, baseURL }, gateway);
  await phone.ready();
  await phone.send('Asked before the restart');
  alpha.write('Half an answer');
  await expect(phone.transcript).toContainText('Half an answer');
  await gateway.cut();
  alpha.renew({ epoch: 'epoch-2' });
  gateway.restore();
  await expect(phone.sendButton).toBeVisible({ timeout: 15_000 });
  await phone.ready();
  expect(await times(phone.transcript, 'Asked before the restart')).toBe(1);
  expect(await times(phone.transcript, 'Half an answer')).toBe(1);
  await phone.send('Asked after the restart');
  alpha.write('A whole answer.');
  alpha.finish();
  await expect(phone.transcript).toContainText('A whole answer.');
  await phone.ready();
  expect(await times(phone.transcript, 'Asked after the restart')).toBe(1);
  expect(callsTo(gateway, 'prompt.submit')).toHaveLength(2);
});

test('network recovery keeps the page, the draft and the reader’s place', async ({ context, baseURL }) => {
  const gateway = gatewayWith();
  const phone = await device({ context, baseURL }, gateway);
  await phone.ready();
  await expect.poll(() => atEnd(phone.transcript)).toBe(true);
  await phone.box.fill('Not sent');
  await phone.transcript.evaluate(async el => {
    for (let moved = 0; moved < 1200; moved += 200) {
      el.scrollTop -= 200;
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    }
  });
  await phone.page.waitForTimeout(300);
  const before = await distance(phone.transcript);
  expect(before).toBeGreaterThan(400);
  await phone.page.evaluate(() => { window.samePage = true; });
  await context.setOffline(true);
  await gateway.cut();
  gateway.restore();
  await context.setOffline(false);
  await phone.ready();
  await phone.page.waitForTimeout(1500);
  expect(await phone.page.evaluate(() => window.samePage)).toBe(true);
  await expect(phone.box).toHaveValue('Not sent');
  expect(Math.abs(await distance(phone.transcript) - before)).toBeLessThanOrEqual(8);
  expect(callsTo(gateway, 'prompt.submit')).toEqual([]);
});

test('coming back after a long absence shows what was added elsewhere', async ({ context, baseURL }) => {
  const gateway = gatewayWith();
  const { alpha } = gateway.chats;
  const phone = await device({ context, baseURL }, gateway);
  await phone.ready();
  await phone.box.fill('Not sent');
  await gateway.cut();
  await expect(phone.sendButton).toBeDisabled();
  await phone.box.pressSequentially(' yet');
  alpha.begin('Asked elsewhere');
  alpha.write('Answered elsewhere.');
  alpha.finish();
  alpha.renew();
  gateway.restore();
  await expect(phone.transcript).toContainText('Answered elsewhere.', { timeout: 15_000 });
  await phone.ready();
  await expect(phone.box).toHaveValue('Not sent yet');
  await expect.poll(() => atEnd(phone.transcript)).toBe(true);
  await phone.sendButton.click();
  await expect(phone.row('Not sent yet')).toHaveCount(1);
  expect(callsTo(gateway, 'prompt.submit').at(-1).params.session_id).toBe('alpha-2');
});

test('reloading and switching show the saved chat at its newest message before anything answers', async ({ context, baseURL }) => {
  const gateway = gatewayWith();
  const phone = await device({ context, baseURL }, gateway);
  await phone.ready();
  await phone.open('Beta chat');
  await expect(phone.transcript).toContainText('Beta answer 12.');
  await phone.ready();
  await phone.sessions();
  let release = gateway.hold();
  await phone.sessionRow('Alpha chat').click();
  await expect(phone.row('Alpha answer 12.')).toBeInViewport();
  expect(await atEnd(phone.transcript)).toBe(true);
  release();
  await phone.ready();
  await expect.poll(() => atEnd(phone.transcript)).toBe(true);
  release = gateway.hold();
  await phone.page.reload();
  await expect(phone.row('Alpha answer 12.')).toBeInViewport();
  expect(await atEnd(phone.transcript)).toBe(true);
  await expect(phone.box).toBeDisabled();
  release();
  await phone.ready();
  await expect.poll(() => atEnd(phone.transcript)).toBe(true);
});

test('switching profile shows and sends only that profile’s chat', async ({ context, baseURL }) => {
  const gateway = gatewayWith();
  const { work } = gateway.chats;
  const phone = await device({ context, baseURL }, gateway);
  await phone.ready();
  await phone.box.fill('Alpha draft');
  await phone.sessions();
  const workHeader = phone.page.locator('section[aria-label="Work"] button[title="Work"]:visible').first();
  if (await workHeader.getAttribute('aria-expanded') === 'false') await workHeader.click();
  await phone.sessionRow('Work chat').click();
  await expect(phone.transcript).toContainText('Work answer 12.');
  await expect(phone.transcript).not.toContainText('Alpha answer');
  await phone.ready();
  await expect(phone.box).toHaveValue('');
  await phone.send('Only for work');
  await expect(phone.row('Only for work')).toHaveCount(1);
  work.write('Work reply.');
  work.finish();
  await expect(phone.transcript).toContainText('Work reply.');
  expect(callsTo(gateway, 'prompt.submit').map(call => call.params.session_id)).toEqual(['work-1']);
  expect(phone.errors).toEqual([]);
});

test('attachments stay with the chat they were added to', async ({ context, baseURL }) => {
  const gateway = gatewayWith();
  const { alpha, beta } = gateway.chats;
  const phone = await device({ context, baseURL }, gateway);
  await phone.ready();
  const picker = phone.page.locator('input[type="file"]');
  const image = name => ({ name, mimeType: 'image/png', buffer: Buffer.from(PIXEL, 'base64') });
  await picker.setInputFiles(image('alpha-only.png'));
  await expect(phone.page.getByRole('button', { name: 'Remove alpha-only.png' })).toBeVisible();
  await phone.open('Beta chat');
  await expect(phone.transcript).toContainText('Beta answer 12.');
  await expect(phone.page.getByText(/Attachments from the previous chat were detached/)).toBeVisible();
  await phone.ready();
  await expect(phone.page.getByRole('button', { name: 'Remove alpha-only.png' })).toHaveCount(0);
  await phone.send('Beta without a file');
  await expect(phone.row('Beta without a file')).toHaveCount(1);
  expect(callsTo(gateway, 'image.attach_bytes')).toEqual([]);
  beta.write('Noted.');
  beta.finish();

  await phone.open('Alpha chat');
  await expect(phone.transcript).toContainText('Alpha answer 12.');
  await phone.ready();
  await picker.setInputFiles(image('picked.png'));
  await phone.send('With a picked image');
  await expect(phone.row('With a picked image')).toHaveCount(1);
  expect(callsTo(gateway, 'image.attach_bytes').map(call => call.params.session_id)).toEqual(['alpha-1']);
  expect(callsTo(gateway, 'prompt.submit_images')).toEqual([]);
  alpha.write('Seen.');
  alpha.finish();
  await phone.ready();

  await phone.box.evaluate((element, data) => {
    const bytes = Uint8Array.from(atob(data), char => char.charCodeAt(0));
    const clipboard = new DataTransfer();
    clipboard.items.add(new File([bytes], 'pasted.png', { type: 'image/png' }));
    element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: clipboard, bubbles: true, cancelable: true }));
  }, PIXEL);
  await phone.send('With a pasted screenshot');
  await expect.poll(() => callsTo(gateway, 'prompt.submit_images').map(call => call.params.session_id)).toEqual(['alpha-1']);
  expect(callsTo(gateway, 'image.attach_bytes')).toHaveLength(1);
});

test('two devices on one chat show the same conversation', async ({ browser, contextOptions, baseURL }) => {
  const gateway = gatewayWith();
  const { alpha } = gateway.chats;
  const options = { ...contextOptions, baseURL, serviceWorkers: 'block' };
  const contexts = [await browser.newContext(options), await browser.newContext(options)];
  const [phone, laptop] = [await device({ context: contexts[0], baseURL }, gateway), await device({ context: contexts[1], baseURL }, gateway)];
  await Promise.all([phone.ready(), laptop.ready()]);
  await phone.send('Asked on the phone');
  await expect(laptop.row('Asked on the phone')).toHaveCount(1);
  alpha.write('Answer to the phone.');
  await expect(laptop.transcript).toContainText('Answer to the phone.');
  alpha.finish();
  await laptop.ready();
  await laptop.send('Asked on the laptop');
  await expect(phone.row('Asked on the laptop')).toHaveCount(1);
  alpha.write('Answer to the laptop.');
  alpha.finish();
  for (const { transcript, ready } of [phone, laptop]) {
    await ready();
    for (const phrase of ['Asked on the phone', 'Answer to the phone.', 'Asked on the laptop', 'Answer to the laptop.']) await expect.poll(() => times(transcript, phrase), phrase).toBe(1);
  }
  await Promise.all(contexts.map(context => context.close()));
});

test('a new chat is created by its first message', async ({ context, baseURL }) => {
  const gateway = gatewayWith();
  const phone = await device({ context, baseURL }, gateway);
  await phone.ready();
  await phone.sessions();
  await phone.page.getByRole('button', { name: 'New chat', exact: true }).locator('visible=true').first().click();
  await expect(phone.transcript).not.toContainText('Alpha answer');
  await phone.ready();
  expect(gateway.created).toBe(0);
  await phone.send('Very first message');
  await expect(phone.row('Very first message')).toHaveCount(1);
  expect(gateway.created).toBe(1);
  const fresh = gateway.chats['new-1'];
  fresh.write('Very first answer.');
  fresh.finish();
  await expect(phone.transcript).toContainText('Very first answer.');
  await phone.ready();
  await phone.page.reload();
  await expect(phone.transcript).toContainText('Very first answer.');
  expect(await times(phone.transcript, 'Very first message')).toBe(1);
  expect(gateway.created).toBe(1);
});

test('history cannot be rewritten on a gateway that has not been verified', async ({ context, baseURL }) => {
  const gateway = gatewayWith();
  const phone = await device({ context, baseURL }, gateway);
  await phone.ready();
  await expect(phone.row('Alpha question 12')).toHaveCount(1);
  await expect(phone.page.getByRole('button', { name: 'Edit message' })).toHaveCount(0);
  await expect(phone.page.getByRole('button', { name: 'Regenerate answer' })).toHaveCount(0);
});

test('on a verified gateway, an edit replaces history and an unseen turn blocks it', async ({ context, baseURL }) => {
  const gateway = gatewayWith();
  gateway.historyRewrite = true;
  const { alpha } = gateway.chats;
  const phone = await device({ context, baseURL }, gateway);
  await phone.ready();
  const edit = async (question, text) => {
    await phone.row(question).getByRole('button', { name: 'Edit message' }).click();
    const editor = phone.page.getByRole('textbox', { name: 'Edit message' });
    await editor.fill(text);
    await editor.press('Control+Enter');
  };

  // Another device adds a turn that this screen is never told about.
  await expect(phone.row('Alpha question 12').getByRole('button', { name: 'Edit message' })).toBeVisible();
  alpha.rows.push({ id: 900, role: 'user', content: 'Unseen elsewhere' });
  await edit('Alpha question 12', 'Must not apply');
  await expect(phone.transcript).toContainText('Unseen elsewhere');
  await expect(phone.page.getByText(/out of date, so nothing was replaced/)).toBeVisible();
  expect(callsTo(gateway, 'prompt.submit')).toEqual([]);

  await phone.ready();
  await expect(phone.row('Unseen elsewhere')).toHaveCount(1);
  await edit('Unseen elsewhere', 'Replaced question');
  await expect(phone.row('Replaced question')).toHaveCount(1);
  await expect.poll(() => callsTo(gateway, 'prompt.submit').length).toBe(1);
  await expect(phone.transcript).not.toContainText('Unseen elsewhere');
  const [submit] = callsTo(gateway, 'prompt.submit');
  expect(submit.params).toMatchObject({ truncate_before_row_id: 900, confirm_truncate: true });
  expect(alpha.rows.map(row => row.content)).not.toContain('Unseen elsewhere');
  alpha.write('Replacement answer.');
  alpha.finish();
  await expect(phone.transcript).toContainText('Replacement answer.');
});

test('phone toolbar follows transcript and remains keyboard accessible across resize', async ({ context, baseURL }, testInfo) => {
  test.skip(testInfo.project.name !== 'phone');
  const view = await device({ context, baseURL }, gatewayWith());
  await view.ready();
  const toolbar = view.page.getByRole('banner', { name: 'Chat controls' });
  const composer = view.page.locator('[data-layout="chat-composer"]');
  const positions = async () => ({ toolbar: await toolbar.boundingBox(), transcript: await view.transcript.boundingBox(), composer: await composer.boundingBox() });
  let boxes = await positions();
  expect(boxes.toolbar.y).toBeGreaterThanOrEqual(boxes.transcript.y + boxes.transcript.height);
  expect(boxes.toolbar.y + boxes.toolbar.height).toBeLessThanOrEqual(boxes.composer.y + 1);
  const sessions = view.page.getByRole('button', { name: 'Sessions', exact: true });
  await sessions.focus();
  await view.page.keyboard.press('Tab');
  await expect(view.page.getByRole('button', { name: 'Workspace', exact: true })).toBeFocused();
  await view.page.keyboard.press('Shift+Tab');
  await expect(sessions).toBeFocused();
  await view.page.setViewportSize({ width: 390, height: 450 });
  await view.box.focus();
  await expect(view.page.locator('[data-compact-profile]')).toBeVisible();
  await view.page.setViewportSize({ width: 1000, height: 800 });
  boxes = await positions();
  expect(boxes.toolbar.y).toBeLessThan(boxes.transcript.y);
  expect(view.errors).toEqual([]);
});
