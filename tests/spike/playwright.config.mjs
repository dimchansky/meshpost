import { defineConfig } from '@playwright/test'
const port = process.env.MESHPOST_TEST_PORT ?? '4175'
export default defineConfig({
  testDir: '.',
  testMatch: /.*\.spike\.mjs$/,
  timeout: 180_000,
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    ...(process.env.MESHPOST_CHROME_CHANNEL
      ? { launchOptions: { channel: process.env.MESHPOST_CHROME_CHANNEL } }
      : {})
  },
  webServer: {
    command: 'node examples/serve.mjs',
    cwd: '../..',
    url: `http://127.0.0.1:${port}`,
    env: { PORT: port }
  }
})
