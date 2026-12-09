// Playground-next (Vite + Preact) shell: served at /next until it replaces the old app.
import { expect, test } from '@playwright/test'
import { origin } from '../helpers/env.mjs'

const next = `${origin}/next`

async function join(page, { name, room, password }) {
  await page.goto(next)
  await page.getByTestId('join-name').fill(name)
  await page.getByTestId('join-room').fill(room)
  await page.getByTestId('join-password').fill(password)
  await page.getByTestId('join-submit').click()
  await expect(page.getByTestId('room')).toBeVisible()
}

test('next shell: two tabs join an encrypted room over WS and tabs signaling', async ({
  browser
}) => {
  const ctx = await browser.newContext()
  const errors = []
  ctx.on('weberror', (e) => errors.push(String(e.error())))
  const a = await ctx.newPage()
  const b = await ctx.newPage()
  const room = 'next-shell-' + Date.now().toString(36)
  try {
    await join(a, { name: 'Alice', room, password: 'shell-pass' })
    await join(b, { name: 'Bob', room, password: 'shell-pass' })
    for (const page of [a, b]) {
      await expect(page.getByTestId('room-name')).toHaveText(room)
      await expect(page.getByTestId('room-lock')).toHaveText('E2E · Private')
      await expect(page.getByTestId('room-transport')).toHaveText('WS · Tabs', { timeout: 15_000 })
      await expect(page.getByTestId('room-status')).toHaveText('Connected peers: 1', {
        timeout: 30_000
      })
    }
    // With a peer present Leave asks once more (phone-style); Escape cancels the first press.
    await a.getByTestId('leave').click()
    await expect(a.getByTestId('leave-label')).toHaveText('Tap to leave')
    await a.keyboard.press('Escape')
    await expect(a.getByTestId('leave-label')).toHaveText('Leave')
    await a.getByTestId('leave').click()
    await a.getByTestId('leave').click()
    await expect(a.getByTestId('join-form')).toBeVisible()
    await expect(a.getByTestId('join-submit')).toBeFocused()
    await expect(b.getByTestId('room-status')).toHaveText('Waiting for others to join', {
      timeout: 15_000
    })
    expect(errors).toEqual([])
  } finally {
    await ctx.close()
  }
})

test('next shell: rejects invalid room names without joining', async ({ page }) => {
  await page.goto(next)
  await page.getByTestId('join-room').fill('bad room!')
  await page.getByTestId('join-form').evaluate((f) => f.setAttribute('novalidate', ''))
  await page.getByTestId('join-submit').click()
  await expect(page.getByTestId('join-error')).toBeVisible()
  await expect(page.getByTestId('room')).toHaveCount(0)
})

test('next is served from a single self-contained HTML file', async ({ request }) => {
  const res = await request.get(next)
  expect(res.status()).toBe(200)
  expect(res.headers()['cache-control']).toBe('no-store')
  const html = await res.text()
  expect(html).toContain('<script type="module"')
  expect(html).not.toMatch(/<script[^>]+src=/)
  expect(html).not.toMatch(/<link[^>]+href="(?!data:)/)
})
