import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: './tests',
  timeout: 60_000,
  use: {
    browserName: 'chromium',
    launchOptions: process.env.MESHPOST_CHROME_CHANNEL
      ? { channel: process.env.MESHPOST_CHROME_CHANNEL }
      : {}
  },
  webServer: {
    command: 'node examples/serve.mjs',
    url: 'http://127.0.0.1:4173',
    reuseExistingServer: false,
    env: { PORT: '4173' }
  }
})
