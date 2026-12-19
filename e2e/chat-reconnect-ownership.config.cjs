const { defineConfig } = require('@playwright/test');

module.exports = defineConfig({
  testDir: __dirname,
  testMatch: 'chat-reconnect-ownership.spec.js',
  outputDir: '/tmp/workdash-chat-reconnect-playwright',
  workers: 1,
  reporter: 'line',
  use: { browserName: 'chromium', launchOptions: { chromiumSandbox: true }, serviceWorkers: 'block' },
});
