import { defineConfig, devices } from '@playwright/test'

export default defineConfig({
  testDir: '.\\tests',
  timeout: 30000,
  fullyParallel: false,
  use: { baseURL: `http://127.0.0.1:${process.env.PLAYWRIGHT_PORT ?? 5173}`, trace: 'retain-on-failure' },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
})
