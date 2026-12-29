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
      await route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><head><link rel="icon" href="data:,"><style>.hidden{display:none}[aria-label="Recent history preview"]{height:150px;overflow-y:auto}</style></head><body><div id="root"></div><script src="/bundle.js"></script></body></html>' });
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
    test('sidebar cold selection keeps a passive answer while binding', async ({ page }) => {
      const unexpected = await openFixture(page, viewport);
      await stageOrigin(page);
      await page.evaluate(() => {
        let release;
        const promise = new Promise(resolve => { release = resolve; });
        window.fixture.control.lookup = { promise, release };
        window.fixture.control.mode = 'cold';
        window.fixture.protocol.length = 0;
        window.fixture.calls.length = 0;
        window.fixture.inspect = true;
      });
      if (name === 'short mobile') await page.getByRole('button', { name: 'Sessions', exact: true }).click();
      await page.getByRole('button', { name: /Session B/ }).click();
      const preview = page.getByLabel('Recent history preview');
      await expect(preview.locator('strong')).toHaveText('Saved answer');
      await page.evaluate(() => window.fixture.control.emitState('connecting'));
      await expect(preview.locator('strong')).toHaveText('Saved answer');
      await page.evaluate(() => window.fixture.control.emitState('open'));
      await expect(preview.locator('a, img, input, script')).toHaveCount(0);
      await expect(page.getByText('A-screenshot.png')).toHaveCount(0);
      await page.getByRole('button', { name: 'Keep reading' }).click();
      await preview.evaluate(element => {
        element.scrollTop = 120;
        const range = document.createRange();
        range.selectNodeContents(element.querySelector('strong'));
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        element.dataset.savedScroll = String(element.scrollTop);
      });
      expect(Number(await preview.getAttribute('data-saved-scroll'))).toBeGreaterThan(0);
      await page.evaluate(() => window.fixture.control.lookup.release(null));
      await expect.poll(() => page.evaluate(() => window.fixture.chat.state.storedSessionId)).toBe('B');
      await expect(page.getByRole('button', { name: 'Jump to live' })).toBeVisible();
      expect(await preview.evaluate(element => ({ selection: window.getSelection().toString(), scroll: String(element.scrollTop), saved: element.dataset.savedScroll }))).toEqual({ selection: 'Saved answer', scroll: await preview.getAttribute('data-saved-scroll'), saved: await preview.getAttribute('data-saved-scroll') });
      await expect(page.getByRole('textbox', { name: 'Message Hermes' })).toBeDisabled();
      await page.getByRole('button', { name: 'Jump to live' }).click();
      await expect(page.getByRole('textbox', { name: 'Message Hermes' })).toBeEnabled();
      await expect(page.getByText('Canonical answer')).toBeVisible();
      const result = await page.evaluate(() => ({ protocol: window.fixture.protocol, calls: window.fixture.calls, violations: window.fixture.violations }));
      expect(result.protocol.filter(call => call.method === 'resume')).toEqual([{ method: 'resume', id: 'B' }]);
      expect(result.protocol.filter(call => call.method === 'canonical')).toEqual([{ method: 'canonical', id: 'B' }]);
      expect(result.calls).toEqual([]);
      expect(result.violations).toEqual([]);
      expect(unexpected).toEqual([]);
    });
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

test('cached normalized preview remains visible while metadata delays readiness', async ({ page }) => {
  const unexpected = await openFixture(page, { width: 1280, height: 800 });
  await page.evaluate(() => {
    let release;
    const promise = new Promise(resolve => { release = resolve; });
    window.fixture.control.metadata = { promise, release };
    window.fixture.control.cache = { B: { messages: [
      { id: 1, role: 'user', content: 'cached question' },
      { id: 2, role: 'tool', tool_call_id: 'cached-tool', name: 'lookup', content: 'result' },
      { id: 3, role: 'assistant', content: '![external image](https://example.invalid/image.png) [external link](https://example.invalid/) <img src="https://example.invalid/html.png">' },
    ] } };
    window.fixture.chat.resumeSession('B');
  });
  await expect(page.getByText('Cached preview · checking history')).toBeVisible();
  await expect(page.getByText('cached question')).toBeVisible();
  const cached = page.getByLabel('Cached history preview');
  await expect(cached.getByText('external image')).toBeVisible();
  await expect(cached.getByText('external link')).toBeVisible();
  await expect(cached.locator('a, img, input, button, iframe, script')).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => {
    const preview = window.fixture.chat.transcriptPreview;
    return preview?.tools[0]?.tool_id === 'cached-tool' && preview.tools[0].turn_id === preview.messages[0].turn_id;
  })).toBe(true);
  await expect(page.locator('[aria-label="Message Hermes"]')).toBeDisabled();
  await expect(page.locator('button[aria-label="Send"]')).toBeDisabled();
  await page.evaluate(() => window.fixture.control.metadata.release({ message_count: 0 }));
  await expect(page.getByText('Cached preview · checking history')).toHaveCount(0);
  await expect(page.getByRole('textbox', { name: 'Message Hermes' })).toBeEnabled();
  expect(unexpected).toEqual([]);
});

for (const input of ['touch', 'keyboard', 'desktop']) {
  test(`cold selection accepts ${input} input without moving the session row`, async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, hasTouch: input === 'touch' });
    const page = await context.newPage();
    const unexpected = await openFixture(page, { width: 1280, height: 800 });
    await page.evaluate(() => {
      let release;
      const promise = new Promise(resolve => { release = resolve; });
      window.fixture.control.lookup = { promise, release };
      window.fixture.control.mode = 'cold';
    });
    const row = page.getByRole('button', { name: /Session B/ });
    const before = await row.boundingBox();
    if (input === 'touch') await row.tap();
    else if (input === 'keyboard') { await row.focus(); await page.keyboard.press('Enter'); }
    else {
      await page.mouse.move(before.x + before.width / 2, before.y + before.height / 2);
      await page.mouse.down();
      expect(await row.boundingBox()).toEqual(before);
      await page.mouse.up();
    }
    await expect(page.getByLabel('Recent history preview')).toBeVisible();
    expect(await row.boundingBox()).toEqual(before);
    await expect(page.getByRole('textbox', { name: 'Message Hermes' })).toBeDisabled();
    await page.evaluate(() => window.fixture.control.lookup.release(null));
    await expect(page.getByRole('textbox', { name: 'Message Hermes' })).toBeEnabled();
    expect(unexpected).toEqual([]);
    await context.close();
  });
}


test('profile headers keep independent controls and restore search focus', async ({ page }) => {
  const unexpected = await openFixture(page, { width: 1280, height: 800 });
  const defaultSection = page.getByRole('region', { name: 'Default', exact: true });
  const workSection = page.getByRole('region', { name: 'Work', exact: true });
  const defaultToggle = defaultSection.getByRole('button', { name: 'Default', exact: true });
  const workToggle = workSection.getByRole('button', { name: 'Work', exact: true });
  const search = workSection.getByRole('button', { name: 'Search sessions' });
  await search.click();
  const input = workSection.getByRole('textbox', { name: 'Search sessions' });
  await expect(input).toBeFocused();
  await input.fill('work query');
  await input.press('Escape');
  await expect(input).toHaveCount(0);
  await expect(search).toBeFocused();
  await search.click();
  await expect(input).toHaveValue('');
  await defaultToggle.click();
  await expect(defaultToggle).toHaveAttribute('aria-expanded', 'false');
  await expect(workToggle).toHaveAttribute('aria-expanded', 'true');
  await workToggle.click();
  await defaultToggle.click();
  await expect(defaultToggle).toHaveAttribute('aria-expanded', 'true');
  await expect(workToggle).toHaveAttribute('aria-expanded', 'false');
  await defaultSection.getByRole('button', { name: 'New chat' }).click();
  await expect.poll(() => page.evaluate(() => window.fixture.calls.some(call => call.method === 'create' && call.profile === ''))).toBe(true);
  await expect(page.getByLabel('Current profile')).toHaveText('Default');
  await workToggle.click();
  await workSection.getByRole('button', { name: 'New chat' }).click();
  await expect.poll(() => page.evaluate(() => window.fixture.calls.some(call => call.method === 'create' && call.profile === 'Work'))).toBe(true);
  await expect(page.getByLabel('Current profile')).toHaveText('Work');
  await expect(defaultToggle).toHaveAttribute('aria-expanded', 'true');
  expect(unexpected).toEqual([]);
});
