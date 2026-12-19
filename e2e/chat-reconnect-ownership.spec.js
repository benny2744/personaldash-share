const { test, expect } = require('@playwright/test');
const { bundle } = require('./chat-reconnect-fixture/bundle.cjs');

let script;
test.beforeAll(async () => { script = await bundle(); });

async function openFixture(page, viewport) {
  await page.setViewportSize(viewport);
  const unexpected = [];
  await page.addInitScript(() => {
    window.WebSocket = class { constructor() { throw new Error('WebSocket prohibited in isolated fixture'); } };
    window.EventSource = class { constructor() { throw new Error('EventSource prohibited in isolated fixture'); } };
  });
  await page.route('**/*', async route => {
    const url = route.request().url();
    if (url === 'https://fixture.invalid/') {
      await route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><head><link rel="icon" href="data:,"><style>.hidden{display:none}</style></head><body><div id="root"></div><script src="/bundle.js"></script></body></html>' });
    } else if (url === 'https://fixture.invalid/bundle.js') {
      await route.fulfill({ contentType: 'text/javascript', body: script });
    } else {
      unexpected.push(url);
      await route.abort();
    }
  });
  await page.goto('https://fixture.invalid/');
  await expect.poll(() => page.evaluate(() => Boolean(window.fixture?.chat))).toBe(true);
  await page.evaluate(async () => { await window.fixture.chat.resumeSession('A'); });
  await expect(page.getByRole('textbox', { name: 'Message Hermes' })).toBeEnabled();
  return unexpected;
}

async function stageOrigin(page) {
  await page.locator('input[type=file]').setInputFiles({
    name: 'A-screenshot.png', mimeType: 'image/png',
    buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aU8AAAAASUVORK5CYII=', 'base64'),
  });
  await page.getByRole('textbox', { name: 'Message Hermes' }).fill('A caption');
  await expect(page.getByText('A-screenshot.png')).toBeVisible();
}

async function transition(page, mode) {
  await page.evaluate(async mode => {
    window.fixture.control.mode = mode;
    window.fixture.inspect = true;
    await window.fixture.chat.resumeSession(mode === 'manual' ? 'B' : 'A', { reconnect: mode !== 'manual' });
  }, mode);
}

for (const [name, viewport] of [['desktop', { width: 1280, height: 800 }], ['short mobile', { width: 390, height: 568 }]]) {
  test.describe(name, () => {
    for (const mode of ['manual', 'changed', 'tip']) {
      test(`${mode}: destination never renders origin and sends only B`, async ({ page }) => {
        const unexpected = await openFixture(page, viewport);
        await stageOrigin(page);
        await transition(page, mode);
        const input = page.getByRole('textbox', { name: 'Message Hermes' });
        await expect(input).toHaveValue('');
        await expect(page.getByText('A-screenshot.png')).toHaveCount(0);
        await expect.poll(() => page.evaluate(() => window.fixture.chat.state.storedSessionId)).toBe('B');
        await input.fill('B only sentinel');
        await page.getByRole('button', { name: 'Send', exact: true }).click();
        await expect.poll(() => page.evaluate(() => window.fixture.calls.length)).toBe(1);
        const result = await page.evaluate(() => ({ calls: window.fixture.calls, violations: window.fixture.violations }));
        expect(result.violations).toEqual([]);
        expect(result.calls).toEqual([{ method: 'submit', args: [mode === 'changed' ? 'B-live' : 'B', 'B only sentinel'] }]);
        expect(JSON.stringify(result.calls)).not.toMatch(/A caption|A-screenshot|iVBOR/);
        expect(unexpected).toEqual([]);
      });
    }

    test('same stored owner keeps one staged file across live rotation', async ({ page }) => {
      const unexpected = await openFixture(page, viewport);
      await stageOrigin(page);
      await transition(page, 'rotation');
      await expect(page.getByRole('textbox', { name: 'Message Hermes' })).toHaveValue('A caption');
      await expect(page.getByText('A-screenshot.png')).toHaveCount(1);
      await expect.poll(() => page.evaluate(() => window.fixture.chat.state.liveSessionId)).toBe('A-live-2');
      expect(unexpected).toEqual([]);
    });

    test('missing stored owner fails closed', async ({ page }) => {
      const unexpected = await openFixture(page, viewport);
      await stageOrigin(page);
      await transition(page, 'missing');
      await expect.poll(() => page.evaluate(() => window.fixture.chat.unverifiedOwner)).toBe(true);
      await expect(page.getByRole('textbox', { name: 'Message Hermes' })).toBeDisabled();
      await expect(page.getByText('A-screenshot.png')).toHaveCount(0);
      expect(await page.evaluate(() => ({ violations: window.fixture.violations, calls: window.fixture.calls }))).toEqual({ violations: [], calls: [] });
      expect(unexpected).toEqual([]);
    });
  });
}

test('render observer catches and clears a synthetic destination leak (red then green control)', async ({ page }) => {
  await openFixture(page, { width: 1280, height: 800 });
  await stageOrigin(page);
  await transition(page, 'manual');
  await expect.poll(() => page.evaluate(() => window.fixture.chat.state.storedSessionId)).toBe('B');
  const result = await page.evaluate(() => {
    const leak = document.createElement('span');
    leak.textContent = 'A-screenshot.png';
    document.body.appendChild(leak);
    window.fixture.observe();
    const red = window.fixture.violations.length;
    leak.remove();
    window.fixture.violations.length = 0;
    window.fixture.observe();
    return { red, green: window.fixture.violations.length };
  });
  expect(result.red).toBeGreaterThan(0);
  expect(result.green).toBe(0);
});

test('picker image attaches to the verified live owner before submission', async ({ page }) => {
  const unexpected = await openFixture(page, { width: 1280, height: 800 });
  await stageOrigin(page);
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect.poll(() => page.evaluate(() => window.fixture.calls.length)).toBe(2);
  const calls = await page.evaluate(() => window.fixture.calls);
  expect(calls[0].method).toBe('attachImage');
  expect(calls[0].args[0]).toBe('A');
  expect(calls[0].args[1].filename).toBe('A-screenshot.png');
  expect(calls[1]).toEqual({ method: 'submit', args: ['A', 'A caption'] });
  expect(unexpected).toEqual([]);
});
