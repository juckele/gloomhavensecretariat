import { defineConfig } from '@playwright/test';

// Multi-user sync tests: several real clients against a real ghs-server.
// Run: GHS_SERVER_JAR=/path/to/ghs-server-*.jar npx playwright test -c e2e/multiuser
const serverPort = Number(process.env['GHS_SERVER_PORT'] || 8099);
const clientPort = Number(process.env['GHS_CLIENT_PORT'] || 4299);

export default defineConfig({
  testDir: '.',
  // the scenarios share one server, every test uses its own game code
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 60_000,
  expect: { timeout: 5_000 },
  reporter: [['list']],
  use: {
    baseURL: `http://localhost:${clientPort}`,
    channel: process.env['GHS_BROWSER_CHANNEL'] || undefined,
    headless: true,
    launchOptions: { args: ['--mute-audio'] }
  },
  webServer: [
    {
      command: 'bash e2e/multiuser/start-server.sh',
      cwd: '../..',
      url: `http://localhost:${serverPort}/game`,
      // GET /game without a code answers 4xx, that is enough to know the server is up
      ignoreHTTPSErrors: true,
      timeout: 120_000,
      reuseExistingServer: !process.env['CI'],
      stdout: 'ignore',
      stderr: 'pipe'
    },
    {
      command: `node ./scripts/build-data.js && npx ng serve --port ${clientPort}`,
      cwd: '../..',
      url: `http://localhost:${clientPort}`,
      timeout: 300_000,
      reuseExistingServer: !process.env['CI'],
      stdout: 'ignore',
      stderr: 'pipe'
    }
  ]
});
