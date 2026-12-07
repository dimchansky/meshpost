# Self-Hosted TURN on Keenetic Titan (Entware `coturn` + Cloudflare Worker)

This guide shows how to run a hardened **`coturn`** TURN relay directly on a **Keenetic Titan** router (official KeeneticOS 4.x firmware, with or without a USB drive) and issue short-lived **HMAC-SHA1** credentials through the Meshpost Cloudflare Worker (**Option C**).

---

## How it works

```mermaid
flowchart LR
  subgraph Client["User Browser (Meshpost Playground)"]
    App["Meshpost App"]
  end

  subgraph CF["Cloudflare Edge (Free Workers Plan)"]
    Worker["TURN Broker Worker<br/>Checks Origin + ACCESS_KEY<br/>Signs HMAC-SHA1 locally (&lt; 1 ms)<br/>0 calls to router"]
  end

  subgraph Home["Keenetic Titan (Official KeeneticOS 4.x)"]
    FW["WAN Firewall<br/>UDP/TCP 3478<br/>UDP 49152-49252"]
    Coturn["Entware coturn<br/>Verifies HMAC-SHA1 + TTL<br/>Blocks all LAN/private peer IPs"]
  end

  Peer["Remote Browser<br/>(Peer B)"]

  App -- "1. POST + Bearer ACCESS_KEY" --> Worker
  Worker -- "2. { iceServers } with temp HMAC creds" --> App
  App <-- "3a. Direct WebRTC P2P<br/>(preferred, 0 bytes via router)" --> Peer
  App <-- "3b. Fallback via TURN (DTLS encrypted)" --> FW
  FW <--> Coturn
  Coturn <-- "DTLS encrypted" --> Peer
```

**Why this pairing works so well:**

- **Zero coupling:** The Cloudflare Worker never connects to your router. Both sides share `COTURN_SECRET`, so the Worker signs time-limited credentials (`<expiry>:<random>`) locally using `HMAC-SHA1` (`draft-uberti-behave-turn-rest-00`).
- **$0/month, no card, no bandwidth caps:** Runs on Cloudflare Workers Free Plan + your own router.
- **Modest router load for typical rooms:** Direct P2P handles most links (`0` bytes via TURN); when TURN fallback is needed for chat, state, file transfers, or Opus voice calls, traffic stays modest for small groups — though high-bitrate video or large file transfers across many relayed peers can saturate a home uplink unless capped via `max-bps` and `bps-capacity`.

---

## Prerequisites

1. **Keenetic Titan** running official **KeeneticOS 3.7+ / 4.x**.
   - Check your exact model on **Status → System Dashboard**:
     - **KN-1811 / KN-1812** → CPU architecture **`aarch64`**
     - **KN-1810** → CPU architecture **`mipsel`**
2. **Public IPv4 address ("white IP")** from your ISP (not behind ISP CGNAT).
3. **Optional domain name:** You can use **KeenDNS** in **Direct access** mode (for example, `myhome.keenetic.link`) or your own DNS `A` record.
   > **Important:** KeenDNS **Cloud access** only proxies HTTP/HTTPS and **cannot** carry WebRTC TURN traffic. You must have a public IPv4 with **Direct access** mode.

---

## Storage choice: Internal storage vs. USB drive

| Option                        | Pros                                    | Cons & Safety Requirement                                                                          |
| ----------------------------- | --------------------------------------- | -------------------------------------------------------------------------------------------------- |
| **Internal storage (no USB)** | Clean setup, no USB stick required      | Limited NAND flash space; **must disable disk logging** (`log-file=/dev/null`) to avoid flash wear |
| **USB flash drive (`ext4`)**  | Protects internal NAND, plenty of space | Occupies one USB port                                                                              |

For `coturn` alone (~3 MB installed, zero runtime writes once file logging is disabled), **Internal storage** works cleanly on Keenetic Titan.

---

## Step 1: Enable OPKG and install Entware

1. In the Keenetic Web UI, go to **Management → System Settings → Component options**.
2. Install **Open Package support** (`OPKG`) — and **Ext2/Ext3/Ext4 file system support** only if using an external USB drive. Wait for the router to reboot.
3. Open the Keenetic Web CLI in your browser at `http://192.168.1.1/a` (use your router's LAN IP) and run these 3 commands to install Entware directly onto **Internal storage** (no USB drive or SMB needed):
   - **For KN-1810 (`mipsel`):**

     ```text
     opkg disk storage: https://bin.entware.net/mipselsf-k3.4/installer/mipsel-installer.tar.gz
     opkg initrc /opt/etc/init.d/rc.unslung
     system configuration save
     ```

   - **For KN-1811 / KN-1812 (`aarch64`):**

     ```text
     opkg disk storage: https://bin.entware.net/aarch64-k3.10/installer/aarch64-installer.tar.gz
     opkg initrc /opt/etc/init.d/rc.unslung
     system configuration save
     ```

   _(Note: Do **not** unmount or detach `storage:` after installation — Entware, Dropbear SSH, and `coturn` live there, and the installer automatically deletes the `.tar.gz` archive after unpacking.)_

4. Open **Management → Diagnostics → System Log** (click **Show log**) and wait ~30–60 seconds until you see `[5/5]` (`Entware installed!`).

---

## Step 2: Install and harden `coturn`

Connect to Entware's Dropbear SSH server on port **`222`** (this is separate from the Keenetic Web UI `admin` account; the initial login is **`root`** with default password **`keenetic`**):

```sh
ssh -p 222 root@192.168.1.1
```

**Immediately change the default `root` password:**

```sh
passwd
```

Install `coturn`:

```sh
opkg update && opkg install coturn
```

Generate a strong 32-byte shared secret (keep a copy for Step 5):

```sh
head -c 32 /dev/urandom | base64 | tr -d '=\n'; echo
```

Write the hardened config to **`/opt/etc/turnserver/turnserver.conf`** (Entware's `S90turnserver` init script reads from the `turnserver/` subdirectory).

> **Before running the command below:** replace **`REPLACE_WITH_YOUR_RANDOM_SECRET`** with the secret you generated above, and replace **`myhome.keenetic.pro`** (in both `realm` and `server-name`) with your own KeenDNS domain or DNS hostname.

```sh
cat <<'EOF' > /opt/etc/turnserver/turnserver.conf
# --- Network & Ports ---
listening-ip=0.0.0.0
listening-port=3478
min-port=49152
max-port=49252

# Disable TLS/DTLS until you configure cert= and pkey= below.
no-tls
no-dtls

# Set your public domain (KeenDNS Direct access or DNS A record).
realm=myhome.keenetic.pro
server-name=myhome.keenetic.pro

# If your ISP gives a static white IP, you can optionally pin it:
# external-ip=203.0.113.10

# --- Time-Limited HMAC-SHA1 Authentication ---
lt-cred-mech
use-auth-secret
static-auth-secret=REPLACE_WITH_YOUR_RANDOM_SECRET
stale-nonce=600

# --- Protocol Hardening ---
fingerprint
no-tcp-relay
no-loopback-peers
no-multicast-peers
no-software-attribute
no-cli

# --- SSRF / CVE-2020-26262 Mitigation (CRITICAL ON A HOME ROUTER!) ---
# coturn requires hyphenated start-end ranges (NOT CIDR /8 or /16!).
# Never add "::0" (it acts as a wildcard and blocks all traffic).
denied-peer-ip=0.0.0.0-0.255.255.255
denied-peer-ip=10.0.0.0-10.255.255.255
denied-peer-ip=100.64.0.0-100.127.255.255
denied-peer-ip=127.0.0.0-127.255.255.255
denied-peer-ip=169.254.0.0-169.254.255.255
denied-peer-ip=172.16.0.0-172.31.255.255
denied-peer-ip=192.168.0.0-192.168.255.255
denied-peer-ip=::1
denied-peer-ip=fc00::-fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff
denied-peer-ip=fe80::-febf:ffff:ffff:ffff:ffff:ffff:ffff:ffff
denied-peer-ip=::ffff:0.0.0.0-::ffff:255.255.255.255

# --- Router Resource Limits ---
total-quota=100
user-quota=12
# max-bps caps a single allocation (~500 KB/s); bps-capacity caps aggregate relay throughput across all allocations (~2 MB/s)
max-bps=500000
bps-capacity=2000000

# --- Flash Wear Protection (essential on Internal storage) ---
no-stdout-log
log-file=/dev/null
EOF
chmod 600 /opt/etc/turnserver/turnserver.conf
```

### Why each security setting matters

- **`denied-peer-ip=...` (hyphenated ranges):** Reduces SSRF risk so a client with TURN credentials cannot relay directly to `192.168.1.1` (your router admin panel) or other devices on your home LAN (CVE-2020-26262 / TURN SSRF). Blocking `::ffff:0.0.0.0-::ffff:255.255.255.255` closes IPv4-mapped IPv6 bypasses. **Important:** do **not** treat `denied-peer-ip` as an absolute guarantee for your home network — pair it with router firewall isolation, network segmentation, and an actively maintained, non-vulnerable `coturn` build.
- **`no-tcp-relay`:** WebRTC DataChannel TURN relays only need UDP between the relay and the remote peer; disabling TCP relay prevents attackers from abusing your router as a generic TCP port scanner.
- **`no-loopback-peers` & `no-multicast-peers`:** Prevents relaying to localhost services or LAN multicast/mDNS.
- **`no-cli` & `no-software-attribute`:** Disables `coturn`'s local admin console and hides server version banners.
- **`total-quota=100`, `user-quota=12`, `max-bps=500000`, `bps-capacity=2000000`:** `max-bps` limits a **single** allocation (~500 KB/s), while `bps-capacity` caps **aggregate** throughput across all active allocations (~2 MB/s total; tune both to your ISP upload speed and expected voice/file/video concurrency). Note that `total-quota=100` multiplied by `max-bps=500000` without `bps-capacity` would allow up to 50 MB/s aggregate if abused. **Important about `user-quota`:** because the Cloudflare TURN Worker mints a fresh random TURN `username` (`<expiry>:<random>`) on every credential request, `user-quota=12` does **not** enforce a reliable per-person or per-`ACCESS_KEY` limit — rely on `total-quota` and `bps-capacity` (plus rotating `ACCESS_KEY` if abused) as your effective aggregate bounds.
- **`log-file=/dev/null`:** Prevents continuous writes to the router's internal NAND flash. (For temporary debugging, switch to `log-file=/tmp/turn.log` in RAM, then set back to `/dev/null`.)

### Optional: Enabling TLS (`turns:5349`)

If you want `turns:` over TLS (helpful on strict networks that inspect port `3478`), obtain a Let's Encrypt certificate (for example via `acme.sh`), remove `no-tls` / `no-dtls`, and add:

```ini
tls-listening-port=5349
no-tlsv1
no-tlsv1_1
cert=/opt/etc/turnserver/fullchain.pem
pkey=/opt/etc/turnserver/privkey.pem
```

---

## Step 3: Start `coturn` (autostart is built in)

Entware's `coturn` package ships with `/opt/etc/init.d/S90turnserver` (already pointing to `/opt/etc/turnserver/turnserver.conf` with `ENABLED=yes`). Restart it and verify it binds to `0.0.0.0:3478` (both TCP and UDP):

```sh
/opt/etc/init.d/S90turnserver restart
netstat -tulnp 2>/dev/null | grep 3478
```

Expected output:

```text
tcp        0      0 0.0.0.0:3478            0.0.0.0:*               LISTEN      .../turnserver
udp        0      0 0.0.0.0:3478            0.0.0.0:*                           .../turnserver
```

_(Note: If your ISP changes your white IP dynamically on PPPoE/DHCP reconnects, you can restart `coturn` automatically on WAN IP changes by adding a small hook script in `/opt/etc/ndm/ifipchanged.d/01-coturn.sh` that calls `/opt/etc/init.d/S90turnserver restart`.)_

---

## Step 4: Keenetic Firewall rules

Because `coturn` runs **directly on the router** (not on a LAN computer), use **Network Rules → Firewall** (not _Port Forwarding_):

1. Open **Network Rules → Firewall** → **IPv4** → click **+ Add rule**.
2. Create **3 rules** on your WAN interface (for example, **Ethernet ISP**), making sure **Enable rule** is checked on each:

   | Name             | Interface    | Action | Source / Dest IP | Protocol | Destination port number       |
   | ---------------- | ------------ | ------ | ---------------- | -------- | ----------------------------- |
   | `TURN UDP 3478`  | Ethernet ISP | Permit | Any / Any        | UDP      | **Equals** → `3478`           |
   | `TURN TCP 3478`  | Ethernet ISP | Permit | Any / Any        | TCP      | **Equals** → `3478`           |
   | `TURN Relay UDP` | Ethernet ISP | Permit | Any / Any        | UDP      | **Range** → `49152` – `49252` |

3. From an **external** network (not your home LAN or router VPN), verify port `3478` is reachable:

   ```sh
   nc -vz -w 4 myhome.keenetic.pro 3478
   ```

4. _(Optional, for `Home` ↔ `Guest` Wi-Fi rooms behind the same router):_ Add matching **Permit** rules on the **Guests** interface for ports `3478` (UDP/TCP) and `49152–49252` (UDP) — without opening access to your `Home` LAN.

---

## Step 5: Connect to Cloudflare Worker (Option C)

From `examples/turn-worker/`, deploy the Worker first (Wrangler requires the Worker to exist before setting secrets), then upload the 3 secrets:

```sh
cd examples/turn-worker
npx wrangler login
npx wrangler deploy
npx wrangler secret put ACCESS_KEY
npx wrangler secret put COTURN_URLS
# Example value (comma-separated, turn:/turns: only — Meshpost already includes default STUN):
# turn:myhome.keenetic.pro:3478?transport=udp,turn:myhome.keenetic.pro:3478?transport=tcp
npx wrangler secret put COTURN_SECRET
# Paste the exact static-auth-secret from /opt/etc/turnserver/turnserver.conf
```

_(Generate a strong URL-safe `ACCESS_KEY` on macOS/Linux with `openssl rand -base64 24 | tr '+/' '-_' | tr -d '='`. If Cloudflare or Metered secrets were previously set, remove them with `npx wrangler secret delete` so Option C is selected.)\_

---

## Verification checklist

1. **Test the Worker + Playground:**
   - Open `https://dimchansky.github.io/meshpost/`, expand **Advanced (TURN relay)**, enter your Worker URL and `ACCESS_KEY`, and click **Join room**.
   - Confirm the **`TURN`** badge appears next to the room title.
2. **Test relay connectivity:**
   - Join the same room from a second device on a different network (e.g., phone on cellular 4G/5G) using the `#c=` invite link.
   - Tap the remote peer's pill in **In this room:** — it will show **`Direct P2P`** when direct NAT traversal succeeds, or **`Relayed (TURN)`** when relayed through your Keenetic Titan.
3. **Verify SSRF protection:**
   - Confirm `/opt/etc/turnserver/turnserver.conf` has `chmod 600` and all `denied-peer-ip` lines use hyphenated ranges (`start-end`).

---

## Honest trade-offs & maintenance

- **Home IP visibility:** Anyone who receives your invite link can see your KeenDNS hostname / home IP in the `turn:` URL. Share links only with people you trust.
- **Secret rotation & `#c=` link lifetime:** Sharing `ACCESS_KEY` in a `#c=` invite link lets recipients request fresh TURN credentials even after the call ends until you rotate `ACCESS_KEY` (`wrangler secret put ACCESS_KEY`). Rotate `COTURN_SECRET` in both `/opt/etc/turnserver/turnserver.conf` and `wrangler secret put COTURN_SECRET` if you suspect exposure. Never reuse your room `password` as `ACCESS_KEY` or `COTURN_SECRET`.
- **Updates, advisories & router isolation:** Before exposing `coturn` on WAN, inspect the actually installed version (`turnserver --version` and `opkg info coturn`), check current upstream `coturn` security advisories, and verify whether Entware ships the required security fixes or backports (`opkg update && opkg upgrade` only updates to whatever version Entware currently packages — it will not protect you if Entware lags behind upstream). **Do not expose a known-vulnerable `coturn` version to WAN.** Treat router firewall rules and LAN/management isolation (Web UI and Dropbear SSH strictly bound to LAN, never WAN; ideally isolate TURN from sensitive internal networks) as independent defense layers rather than relying solely on `denied-peer-ip`.
