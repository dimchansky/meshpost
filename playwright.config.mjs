import { defineConfig } from '@playwright/test'

const port = process.env.MESHPOST_TEST_PORT ?? '4174'

export default defineConfig({
  testDir: './tests',
  testMatch:
    process.env.MESHPOST_TURN_URL || process.env.MESHPOST_REQUIRE_TURN === '1'
      ? /turn-e2e\.mjs$/
      : /.*\.spec\.mjs$/,
  timeout: 60_000,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  use: {
    browserName: 'chromium',
    // A step that can never succeed fails fast and names itself, instead of hanging until the
    // test timeout with only a teardown error to show for it.
    actionTimeout: 15_000,
    navigationTimeout: 30_000,
    launchOptions: process.env.MESHPOST_CHROME_CHANNEL
      ? { channel: process.env.MESHPOST_CHROME_CHANNEL }
      : {}
  },
  webServer: {
    command: 'node examples/serve.mjs',
    url: `http://127.0.0.1:${port}`,
    reuseExistingServer: false,
    env: { PORT: port }
  }
})
