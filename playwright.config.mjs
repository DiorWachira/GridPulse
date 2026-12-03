import { defineConfig, devices } from '@playwright/test';

const chrome = { ...devices['Desktop Chrome'], viewport: { width: 1440, height: 900 }, launchOptions: { args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] } };

export default defineConfig({
  testDir: './tests/e2e',
  timeout: 150_000,
  expect: { timeout: 10_000 },
  workers: process.env.CI ? 1 : 2,
  reporter: [['list']],
  use: { baseURL: 'http://localhost:4181', viewport: { width: 1440, height: 900 }, trace: 'retain-on-failure' },
  // The WebGL map test runs last and alone: parallel software-WebGL browsers can starve it of a context.
  projects: [
    { name: 'app', grepInvert: /map libraries/, use: chrome },
    { name: 'map', grep: /map libraries/, dependencies: ['app'], use: chrome },
  ],
  webServer: { command: 'node scripts/serve.mjs 4181', url: 'http://localhost:4181', reuseExistingServer: !process.env.CI, timeout: 20_000 },
});
