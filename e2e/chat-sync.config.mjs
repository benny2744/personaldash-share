import { defineConfig } from '@playwright/test';

// The built app with a synthetic gateway. Run `pnpm build` first, with the same
// environment as this command. The server still needs a disposable database and
// vault to boot; the browser never reaches Hermes. Set E2E_NO_SANDBOX=1 only
// where the OS cannot sandbox Chromium.
const baseURL = 'http://127.0.0.1:3107';

export default defineConfig({
  testDir: '.',
  testMatch: 'chat-sync.spec.js',
  outputDir: '/tmp/workdash-chat-sync-playwright',
  workers: 1,
  reporter: 'list',
  webServer: { command: 'pnpm exec next start -H 127.0.0.1 -p 3107', url: `${baseURL}/chat`, reuseExistingServer: false, cwd: '..' },
  use: { baseURL, browserName: 'chromium', launchOptions: { chromiumSandbox: !process.env.E2E_NO_SANDBOX }, serviceWorkers: 'block' },
  projects: [
    { name: 'desktop', use: { viewport: { width: 1280, height: 800 } } },
    { name: 'phone', use: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } },
  ],
});
