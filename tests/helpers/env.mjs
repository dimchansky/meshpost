// Shared e2e environment: the serve.mjs origin used by playwright.config.mjs and the blank
// same-origin harness page that library e2e tests use as their host document.
export const origin = `http://127.0.0.1:${process.env.MESHPOST_TEST_PORT ?? '4174'}`
export const harness = `${origin}/harness.html`
