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
- **Minimal router load:** Meshpost sends small binary packets (<= 16 KiB, no video/audio), so CPU and bandwidth impact on a Keenetic Titan is negligible.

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
2. Install **Open Package support** (`OPKG`) — and **Ext2/Ext3/Ext4 file system support** if using a USB drive. Wait for the router to reboot.
3. Download the official Entware installer archive matching your Titan model:
   - **KN-1811 / KN-1812 (`aarch64`):** `aarch64-installer.tar.gz` from `https://bin.entware.net/aarch64-k3.10/installer/`
   - **KN-1810 (`mipsel`):** `mipsel-installer.tar.gz` from `https://bin.entware.net/mipselsf-k3.4/installer/`
4. Create a folder named `install` in the root of **Internal storage** (`storage`) — or your `ext4` USB drive — via SMB/file sharing, and copy the `.tar.gz` file into `install/`.
5. Go to **Applications → OPKG Package Manager**, enable it, and select **Internal storage** (or your USB drive) in **Drive** → **Save**.
   _(Alternatively, via Keenetic CLI: `opkg disk storage:/`)_
6. Check **Diagnostics → System Log** until you see `Entware installed!`.

---

## Step 2: Install and harden `coturn`

Connect to Entware over SSH (default port **`222`**, user **`root`**, router admin password):

```sh
ssh -p 222 root@192.168.1.1
opkg update
opkg install coturn
```

Generate a strong 32-byte shared secret (keep a copy for Step 5):

```sh
head -c 32 /dev/urandom | base64 | tr -d '=\n'
```

Create `/opt/etc/turnserver.conf` with strict security hardening:

```ini
# --- Network & Ports ---
listening-port=3478
min-port=49152
max-port=49252

# Disable TLS/DTLS until you configure cert= and pkey= below.
no-tls
no-dtls

# Set your public domain (KeenDNS Direct access or DNS A record).
realm=myhome.keenetic.link
server-name=myhome.keenetic.link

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
max-bps=500000

# --- Flash Wear Protection (essential on Internal storage) ---
no-stdout-log
log-file=/dev/null
```

Lock down file permissions so only `root` can read `static-auth-secret`:

```sh
chmod 600 /opt/etc/turnserver.conf
```

### Why each security setting matters

- **`denied-peer-ip=...` (hyphenated ranges):** Without this, any user with valid TURN credentials could relay packets to `192.168.1.1` (your router admin panel!) or other devices on your home LAN (CVE-2020-26262 / TURN SSRF). Blocking `::ffff:0.0.0.0-::ffff:255.255.255.255` closes IPv4-mapped IPv6 bypasses.
- **`no-tcp-relay`:** WebRTC DataChannel TURN relays only need UDP between the relay and the remote peer; disabling TCP relay prevents attackers from abusing your router as a generic TCP port scanner.
- **`no-loopback-peers` & `no-multicast-peers`:** Prevents relaying to localhost services or LAN multicast/mDNS.
- **`no-cli` & `no-software-attribute`:** Disables `coturn`'s local admin console and hides server version banners.
- **`total-quota=100`, `user-quota=12`, `max-bps=500000`:** Caps concurrent allocations and bandwidth (~500 KB/s per allocation) so relay traffic cannot saturate your home upload or router CPU.
- **`log-file=/dev/null`:** Prevents continuous writes to the router's internal NAND flash. (For temporary debugging, switch to `log-file=/tmp/turn.log` in RAM, then set back to `/dev/null`.)

### Optional: Enabling TLS (`turns:5349`)

If you want `turns:` over TLS (helpful on strict networks that inspect port `3478`), obtain a Let's Encrypt certificate (for example via `acme.sh`), remove `no-tls` / `no-dtls`, and add:

```ini
tls-listening-port=5349
no-tlsv1
no-tlsv1_1
cert=/opt/etc/coturn/fullchain.pem
pkey=/opt/etc/coturn/privkey.pem
```

---

## Step 3: Autostart script (and dynamic IP hook)

Check if Entware installed an init script in `/opt/etc/init.d/`. If not, create `/opt/etc/init.d/S99coturn`:

```sh
cat <<'EOF' > /opt/etc/init.d/S99coturn
#!/bin/sh

ENABLED=yes
PROCS=turnserver
ARGS="-c /opt/etc/turnserver.conf -o"
PREARGS=""
DESC=$PROCS
PATH=/opt/sbin:/opt/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

. /opt/etc/init.d/rc.func
EOF
chmod +x /opt/etc/init.d/S99coturn
/opt/etc/init.d/S99coturn start
```

Verify it is running:

```sh
ps | grep turnserver
```

_(Note: If your ISP changes your white IP dynamically on PPPoE/DHCP reconnects, you can restart `coturn` automatically on WAN IP changes by adding a small hook script in `/opt/etc/ndm/ifipchanged.d/01-coturn.sh` that calls `/opt/etc/init.d/S99coturn restart`.)_

---

## Step 4: Keenetic Firewall rules

Because `coturn` runs **directly on the router** (not on a LAN computer), use **Network Rules → Firewall** (not _Port Forwarding_):

1. Open **Network Rules → Firewall** → select your WAN interface (for example, **Ethernet Cable** / **ISP**).
2. Add **Permit** rules for incoming traffic to the router:
   - **UDP** destination port **`3478`**
   - **TCP** destination port **`3478`**
   - **UDP** destination port range **`49152–49252`**
   - _(Optional, only if TLS is enabled)_ **TCP** destination port **`5349`**
3. _(Optional, for `Home` ↔ `Guest` Wi-Fi rooms behind the same router):_ Add matching **Permit** rules on the **Guest** interface for destination ports `3478` (UDP/TCP) and `49152–49252` (UDP) to the router — without opening access to your `Home` LAN.

---

## Step 5: Connect to Cloudflare Worker (Option C)

From `examples/turn-worker/`, set the Option C secrets (remember: if Cloudflare or Metered secrets are also set, remove them with `wrangler secret delete` or Option C won't be selected):

```sh
cd examples/turn-worker
npx wrangler secret put ACCESS_KEY
npx wrangler secret put COTURN_URLS
# Example value (comma-separated, turn:/turns: only — Meshpost already includes default STUN):
# turn:myhome.keenetic.link:3478?transport=udp,turn:myhome.keenetic.link:3478?transport=tcp
npx wrangler secret put COTURN_SECRET
# Paste the exact static-auth-secret from /opt/etc/turnserver.conf
npx wrangler deploy
```

---

## Verification checklist

1. **Test the Worker + Playground:**
   - Open `https://dimchansky.github.io/meshpost/`, expand **Advanced (TURN relay)**, enter your Worker URL and `ACCESS_KEY`, and click **Join room**.
   - Confirm the **`TURN`** badge appears next to the room title.
2. **Test relay connectivity:**
   - Join the same room from a second device on a different network (e.g., phone on cellular 4G/5G) using the `#c=` invite link.
   - Tap the remote peer's pill in **In this room:** — it will show **`Direct P2P`** when direct NAT traversal succeeds, or **`Relayed (TURN)`** when relayed through your Keenetic Titan.
3. **Verify SSRF protection:**
   - Confirm `/opt/etc/turnserver.conf` has `chmod 600` and all `denied-peer-ip` lines use hyphenated ranges (`start-end`).

---

## Honest trade-offs & maintenance

- **Home IP visibility:** Anyone who receives your invite link can see your KeenDNS hostname / home IP in the `turn:` URL. Share links only with people you trust.
- **Secret rotation:** Rotate `ACCESS_KEY` (`wrangler secret put ACCESS_KEY`) to revoke old `#c=` invite links. Rotate `COTURN_SECRET` in both `/opt/etc/turnserver.conf` and `wrangler secret put COTURN_SECRET` if you suspect exposure.
- **Updates:** Periodically run `opkg update && opkg upgrade` over SSH to keep `coturn` patched.
