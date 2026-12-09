// Helpers for tests that drive the playground app (dist/playground.html).
export { origin } from './env.mjs'

const playgroundFile = new URL('../../dist/playground.html', import.meta.url)
export const file = playgroundFile.href

export async function leavePlayground(page) {
  const btn = page.locator('#leave')
  await btn.click()
  if (await btn.isVisible()) {
    if ((await btn.textContent())?.trim() === 'Confirm leave?') {
      await btn.click()
    }
  }
}
