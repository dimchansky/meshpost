# Meshpost TURN Credential Broker (Cloudflare Worker)

This zero-dependency Cloudflare Worker issues short-lived WebRTC TURN credentials to authorized Meshpost clients.

It enforces two layers of access control:

1. **Origin allowlist (`ALLOWED_ORIGINS`)** — only allowed browser origins receive CORS access.
2. **Shared secret (`ACCESS_KEY`)** — clients send `POST` with `Authorization: Bearer <ACCESS_KEY>` (never in the URL query string), verified in constant time using `SHA-256` and `crypto.subtle.timingSafeEqual`.

It supports two TURN providers out of the box (selected automatically by configured secrets):

- **Metered Open Relay** — 20 GB/month free, no credit card required, supports TCP/TLS on port 443.
- **Cloudflare Realtime TURN** — 1 TB/month free (card required to activate), global Anycast.

## Deploy in 3 minutes

1. Install Wrangler (or use `npx wrangler`) and sign in to Cloudflare:

   ```sh
   cd examples/turn-worker
   npx wrangler login
   ```

2. Edit `ALLOWED_ORIGINS` in [wrangler.jsonc](./wrangler.jsonc) if you host the playground on a different domain (comma-separated, no trailing slashes).

3. Set your shared access key (never commit secrets into `wrangler.jsonc`):

   ```sh
   npx wrangler secret put ACCESS_KEY
   ```

4. Configure **one** TURN provider using `wrangler secret put`:
   - **Option A — Metered (no credit card, port 443):**

     ```sh
     npx wrangler secret put METERED_APP      # subdomain only, e.g. my-app (from my-app.metered.live)
     npx wrangler secret put METERED_API_KEY
     ```

   - **Option B — Cloudflare Realtime TURN (1 TB/month free):**

     ```sh
     npx wrangler secret put CF_TURN_KEY_ID
     npx wrangler secret put CF_TURN_API_TOKEN
     ```

5. Deploy:

   ```sh
   npx wrangler deploy
   ```

6. Open the Meshpost playground, expand **Advanced (TURN relay)**, enter your Worker URL (`https://meshpost-turn-broker.<account>.workers.dev`) and your `ACCESS_KEY`, and optionally check **Remember on this device**.

## Security notes

- Always set `ACCESS_KEY`, `CF_TURN_API_TOKEN`, and `METERED_API_KEY` via `wrangler secret put` — never hardcode them in `wrangler.jsonc`.
- Rotating `ACCESS_KEY` (`npx wrangler secret put ACCESS_KEY`) immediately revokes all previously shared `#c=` invite links that carried the old key.
- Pages opened via `file://` send `Origin: null` and cannot call a CORS-protected TURN worker; host the playground over `https://` (such as GitHub Pages) or `http://localhost`.
