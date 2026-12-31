const { defineConfig } = require('@playwright/test');

module.exports = defineConfig({
  testDir: __dirname,
  testMatch: 'chat-reconnect-ownership.spec.js',
  outputDir: '/tmp/workdash-chat-reconnect-playwright',
  workers: 1,
  reporter: 'line',
  use: { browserName: 'chromium', launchOptions: { chromiumSandbox: !process.env.E2E_NO_SANDBOX }, serviceWorkers: 'block' },
});
