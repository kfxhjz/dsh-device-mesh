# DSH Device Mesh

[![CI](https://github.com/kfxhjz/dsh-device-mesh/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/kfxhjz/dsh-device-mesh/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/dsh-device-mesh)](https://www.npmjs.com/package/dsh-device-mesh)
[![Release](https://img.shields.io/github/v/release/kfxhjz/dsh-device-mesh)](https://github.com/kfxhjz/dsh-device-mesh/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](https://github.com/kfxhjz/dsh-device-mesh/blob/main/LICENSE)
[![DSH](https://img.shields.io/badge/DSH-0.3.0--rc.2-4D6BFE)](https://github.com/kfxhjz/dsh-device-mesh#requirements)

[简体中文](https://github.com/kfxhjz/dsh-device-mesh/blob/main/README.zh.md) | English

Pair multiple **DeepSeek Harness (DSH)** machines into one device mesh. After a
one-time pairing, any paired device can open another device's full DSH Web UI —
conversations, approvals, terminal, files and settings — as if you were sitting
in front of it.

> Status: developer preview (`v0.1.20`), targeting DSH `0.3.0-rc.2`.
> Design and security model: [docs/DESIGN.md](https://github.com/kfxhjz/dsh-device-mesh/blob/main/docs/DESIGN.md).
> Wire protocol: [docs/PROTOCOL.md](https://github.com/kfxhjz/dsh-device-mesh/blob/main/docs/PROTOCOL.md).

## What it is

DSH Device Mesh is a third-party DSH plugin (a host half plus a Web client half)
that connects separate DSH installations:

- The **daemon** is the device being controlled. It exposes a pairing ticket and
  accepts encrypted mesh sessions.
- The **controller** is the device you are sitting at. It pairs with a daemon,
  lists that device's workspaces, and opens its DSH Web UI through a local
  reverse proxy called a **portal**.

Roles are per connection, not per machine: every install ships both halves, so
each device can control others and be controlled. The protocol does not depend
on the operating system.

## Screenshots

The host selector sits directly above **New Session**. Selecting a paired remote
hands the whole DSH shell to that host through the loopback portal: its own
sidebar, workspaces, conversations, settings and plugins. Selecting **This
device** returns to the local shell with its state intact.

![Host selector above New Session and the remote host's shell](https://raw.githubusercontent.com/kfxhjz/dsh-device-mesh/main/docs/assets/host-context-remote.png)

![The paired device's DSH Web UI opened through the loopback portal](https://raw.githubusercontent.com/kfxhjz/dsh-device-mesh/main/docs/assets/remote-portal-ui.png)

Both screenshots come from the isolated two-instance E2E run, not from a real
device profile.

## Features

- **Symmetric by design** — one package, both roles. The same build runs on a
  Linux desktop, a Linux server and a macOS desktop.
- **Two transports, one session protocol** — direct WebSocket on the LAN or a
  Tailscale network, or a self-hosted [paseo-relay](https://github.com/kfxhjz/paseo-relay)
  over the public internet. The relay only forwards opaque ciphertext.
- **QR / link pairing** — the daemon shows a one-time QR code and a
  `dsh-mesh://pair?d=…` link. The controller scans it or pastes it.
- **Explicit local approval** — the daemon shows the controller's name, platform
  and a 6-digit SAS fingerprint (`123-456`) and waits for a human decision.
- **End-to-end encryption** — `Noise_NK_25519_ChaChaPoly_SHA256`, pinned device
  keys, one-time pairing tokens and per-device authorization.
- **Revocation and audit** — revoke any paired device at any time; pairing,
  connection, revocation and portal-open events are written to an audit log
  without message contents or secrets.
- **Local and remote are clearly separated** — a **host selector above New
  Session** shows the current host. Selecting a paired host takes over the
  whole DSH shell with that host's own native UI and configuration; selecting
  **This device** restores the local shell without unmounting it. The host
  selector stays above the remote sidebar, while the **Devices** panel remains
  the local management surface for pairing and devices.
- **Compressed remote history** — large `/api/remote.mux` WebSocket messages
  (session history snapshots, streamed output) are gzipped end to end across the
  Mesh when both ends support it, so opening a large Session is not limited by
  transferring multi-megabyte JSON verbatim.

## Platform matrix

| Device | Form factor | Role | Direct | Relay | Verification |
|---|---|---|---|---|---|
| **A** | Linux desktop DSH | daemon + controller | ✅ | ✅ | Host + controller flow verified via `dsh web`; desktop UI pending |
| **B** | Linux server, `dsh web --no-open` | daemon + controller | ✅ | ✅ | Verified end to end via `dsh web` |
| **C** | macOS desktop DSH | daemon + controller | ✅ | ✅ | Verified via `dsh web`; Electron window/right-sidebar UI pending |
| **W** | Windows desktop DSH | daemon + controller | Not E2E-tested | Not E2E-tested | `check-windows` CI passes build/typecheck/lint/unit/pack; browser E2E and manual UI matrix not run |
| **D** | Future official mobile DSH (Android / iOS / HarmonyOS) | controller (daemon later) | planned | planned | Not implemented |

Typical usage (a prime denotes a second device of the same class; any authorized
pairing works, including two devices of the same class):

- **A** controls **B** (Linux desktop ↔ Linux server).
- **B** controls **B′** (server ↔ second server).
- **C** controls **A**, **B** and **C′** (macOS desktop ↔ everything).
- A future **D** scans a pairing code and controls **A**, **B** and **C**.

The **D** row is intentionally conservative: the wire protocol and the client
half are platform-neutral, but no mobile build exists yet and camera /
background-lifecycle work has not been done. Android, iOS and HarmonyOS are
expected to load the same Web client half through the official DSH mobile shell
or a WebView host.

**Browser requirement for the controller:** the portal's cookie authentication
uses browser Fetch Metadata (`Sec-Fetch-Site`). Legacy WebKitGTK builds that omit
it are supported through a same-origin bootstrap and origin-only Referer proof.
See the [release matrix](RELEASE.md) for the tested desktop browsers.

## How it works

```text
Device A (daemon)                              Device B (controller)
┌─────────────────────────────────┐            ┌─────────────────────────────────┐
│ DSH host process                │            │ DSH host process                │
│                                 │            │                                 │
│  ┌───────────────────────────┐  │            │  ┌───────────────────────────┐  │
│  │ client plugin (Web UI)    │  │            │  │ browser: remote DSH UI    │  │
│  │  Devices / QR / workspaces│  │            │  │ (loopback portal URL)     │  │
│  └─────────────┬─────────────┘  │            │  └─────────────┬─────────────┘  │
│                │ same-origin    │            │                │ HTTP / WS      │
│  ┌─────────────▼─────────────┐  │            │  ┌─────────────▼─────────────┐  │
│  │ host plugin               │  │            │  │ host plugin               │  │
│  │  broker / direct / relay  │  │            │  │  controller / portal      │  │
│  └─────────────┬─────────────┘  │            │  └─────────────▲─────────────┘  │
└────────────────┼────────────────┘            └────────────────┼────────────────┘
                 │                                              │
                 └──────────── Noise NK (E2EE) ─────────────────┘
                        direct (LAN / Tailscale) or paseo-relay
```

1. **Identity.** On first start each device generates an Ed25519 signing key and
   an X25519 Diffie-Hellman key under `$DSH_HOME/device-mesh/identity.json`
   (mode `0600`). Public keys travel in pairing links; private keys never leave
   the device.
2. **Pairing.** The daemon creates a short-lived, signed ticket containing its
   public keys, reachable endpoints, a relay route only while this device serves
   relay, and a one-time token.
   The controller verifies the signature, pins the keys and connects. It proves
   possession of the token inside the encrypted channel; the daemon asks its
   local user, who compares the SAS with the controller.
3. **Transport.** Both sides then run the same Noise session over either a
   direct WebSocket (default port `45871`) or paseo-relay v2 (a control socket
   plus one data socket per controller). The relay cannot read or modify frames
   without detection.
4. **Remote control.** The controller starts a loopback portal. A browser tab
   loads the daemon's own DSH Web UI through the portal, and every HTTP request
   and WebSocket frame is proxied through the Noise session. The daemon's DSH
   browser cookie stays in the daemon's memory and never crosses the mesh.

## Requirements

- **DSH** `>=0.3.0-rc.2 <0.4.0` (declared in `package.json` → `engines.dsh`);
  CI and the release gate are pinned to `0.3.0-rc.2`. Incompatible DSH versions
  are rejected instead of silently degrading.
- **Node.js** `>=26.13.1` to build the plugin and to run server installs. Node.js 24
  is no longer supported. The desktop app ships its own runtime.
- **npm** (the build uses only the dependencies in `package.json`).
- **pnpm** for `dsh plugin add`/`remove`: the DSH CLI forwards those commands to
  pnpm, so the desktop app's bundled CLI still needs a working pnpm on `PATH`.
  CI installs pnpm 11 and the pnpm major should track the DSH baseline.
- **macOS or Linux** for the fully tested runtime matrix. Windows currently has
  CI coverage for build, typecheck, lint, unit tests and packing only; its
  browser E2E, direct/relay and manual UI matrix are not yet verified. See the
  [Windows smoke-test notes](https://github.com/kfxhjz/dsh-device-mesh/blob/main/docs/development.md#windows-smoke-test-notes).
- **Optional:** a publicly reachable [paseo-relay](https://github.com/kfxhjz/paseo-relay)
  `v0.1.2` instance for internet-wide pairing. LAN and Tailscale do not need it.

## Install

The plugin is a standard DSH third-party bundle: a host plugin plus a Web client
plugin. Install the prebuilt package from npm without building anything:

```sh
dsh plugin --profile <profile> add dsh-device-mesh
```

The same command also accepts the `.tgz` from the
[latest release](https://github.com/kfxhjz/dsh-device-mesh/releases/latest)
(`add ./dsh-device-mesh-<version>.tgz`), which is the fallback while a specific
version is not on npm. The steps below build from source for contributors.

### Which profile?

`--profile` is required: it selects which DSH runtime composition receives the
plugin. A profile is a named, ordered stack of plugin-bundle patch layers under
`$DSH_HOME/profiles/<name>/`, with its own `package.json` (bundle list and
dependencies) and `cordis.patch.yml`. A bundle installed into one profile is not
visible to another, so install into the profile you actually boot:

| You start | Install into |
|---|---|
| DSH Desktop | `desktop` |
| `dsh web` | `web` |
| `dsh headless` | `headless` |
| `dsh tui` | `tui` |
| `dsh --profile <name>` (custom) | `<name>` |

```sh
# Desktop app
dsh plugin --profile desktop add dsh-device-mesh

# Headless server running `dsh web`
dsh plugin --profile web add dsh-device-mesh

# A custom profile created from the shipped web template
dsh --from-default-profile web --profile edge --dump-config
dsh plugin --profile edge add dsh-device-mesh
```

Inspect a profile without booting it:

```sh
dsh plugin --profile desktop list --depth 0   # installed packages
dsh --profile desktop --dump-config           # composed patch layers
```

`$DSH_HOME` defaults to `~/.dsh`; profile directories live under
`$DSH_HOME/profiles/`. `dsh plugin` without `--profile` fails, so always name the
profile you boot. The desktop app uses `desktop`; the CLI `dsh web` uses `web`.

### 1. Build from source

```sh
git clone <repo-url> dsh-device-mesh
cd dsh-device-mesh
npm install
npm run build        # produces lib/host/index.js and client.js
npm test             # optional: unit and transport suites
```

`npm run build` must finish before installing: DSH loads `lib/host/index.js`
and serves `client.js` from the package root.

### 2. macOS desktop (device C)

Use the `dsh` CLI bundled with the desktop app and install the checkout into the
reserved `desktop` profile:

```sh
"/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" \
  plugin --profile desktop add "$PWD"
```

If your app is installed elsewhere, substitute the equivalent bundled CLI path.
Quit and reopen DSH Desktop. The sidebar should now show a **Devices** entry (with an online-device
count); a **host selector** sits directly above **New Session**, showing the current host name and, on click, paired remotes plus **Add host**. Selecting a connected remote host replaces the whole DSH shell with that host's UI; **This device** restores the local one. **Add host**
(direct connection, remote SSH marked as planned, or paste a pairing link);
you can also confirm the plugin under **Settings → Plugins**.

### 3. Linux desktop (device A)

Use the `dsh` CLI shipped with your desktop build (on `PATH`, or under the app's
resources directory):

```sh
dsh plugin --profile desktop add "$PWD"
```

Restart the desktop app after the command succeeds.

### 4. Linux server, `dsh web --no-open` (device B)

```sh
dsh plugin --profile web add "$PWD"
dsh web --no-open
```

`dsh web --no-open` prints a tokenized loopback URL (`http://127.0.0.1:<port>/?token=…`).
Open it from a browser on the same machine, or keep the server headless and use
another device as the controller.

For access from other browsers, follow the DSH public-deployment guide: `--host`
must be a **concrete local address** (DSH rejects wildcard binds), and a
browser-visible authority must be declared with `--trusted-host`. Terminate TLS
at DSH or at a reverse proxy. Do not expose a plain `http://` DSH Web port to an
untrusted network.

### 5. Install from a `.tgz`

If you prefer a single artifact, pack the built directory and install that:

```sh
npm pack
dsh plugin --profile desktop add ./dsh-device-mesh-<version>.tgz
```

The same `add` command accepts a local directory, a `.tgz`, an npm package name
or a `link:` spec. Relative paths are resolved from the directory where you run
the command.

### 6. Mobile (device D, future)

There is no mobile app yet. The controller half is a Web client bundle, so once
an official DSH mobile shell or WebView host exists on Android, iOS or HarmonyOS
it can load the same UI. The protocol is platform-neutral; camera permission, QR
scanning and background keep-alive must be adapted separately.

### Upgrading

Rebuild, reinstall into the same profile and restart DSH:

```sh
npm run build
dsh plugin --profile <profile> add "$PWD"
```

Device identity and pairings live in `$DSH_HOME/device-mesh/` and are preserved.
An incompatible protocol version is rejected and requires re-pairing.

## Pairing and usage

The UI labels below are the English defaults; the plugin ships English and
Chinese dictionaries and follows the DSH language setting.

### Pair a controller with a daemon

1. **On the daemon:** open **Devices → This device → Create pairing link**. The
   panel shows a QR code and a `dsh-mesh://pair?d=…` link. It is valid for 10
   minutes and is removed the first time a controller presents it (before
   approval). If the request is denied or the prompt is lost, create a new link.
2. **On the controller:** open **Devices → Add remote device**, then **Scan**
   (Chromium's `BarcodeDetector`) or **Paste manually**.
3. **On the daemon:** a **Pairing request** appears with the controller's name,
   platform and a 6-digit security code, for example `123-456`. Compare it with
   the controller and click **Allow**.
4. **On the controller:** the device moves to **Paired devices** and its status
   becomes **Online**.

The security code is derived from the Noise handshake hash and both public keys.
If the two screens show different codes, deny the request. The controller waits
up to 5.5 minutes for approval; if its session closes first, the daemon denies
the pending request automatically.

### Open the remote control

- **Select a host in the selector above New Session** to switch the whole DSH
  shell to that device. Its native sidebar, workspace header (search, view
  options, add workspace), sessions, settings and plugins replace the local
  ones. The portal iframe covers the window from `http://127.0.0.1:<random port>/`
  and no remote credential reaches the browser; the cookie is
  `SameSite=None; Secure` for the Desktop shell's `dsh-app:` iframe. **Devices →
  Paired devices → Open remote control** enters the same host context. The
  controller's host selector stays above the remote sidebar's New Session row,
  becomes a compact globe/status icon in the collapsed remote rail, and hides
  while a remote right-sidebar panel is full screen. **This device** returns to
  the local shell (still mounted, so drafts and state survive). **Add workspace** in the embedded shell uses DSH's in-app
  directory browser even when the daemon would otherwise choose a native OS
  chooser on its own display. Right-sidebar Browser tab and the system browser
  remain fallbacks; the local **Devices** panel is where pairing and device
  management live.
- GUI assets are content-addressed and cached under `$DSH_HOME/device-mesh/portal-cache`;
  reopening the same remote build skips the multi-megabyte plugin download.
- The remote pane keeps the two most-recently-used device pages alive in hidden
  iframes, so switching back reuses the loaded remote UI. Those hidden pages
  keep their portal WebSocket attached: their portal does not idle-close and
  latency-driven route switching for them remains deferred until they are
  evicted by a third host, released from the Devices panel, or the controller
  tab closes.
- The portal is owner-level control of the peer. Anyone who can reach that
  browser tab can operate the remote DSH. Close the tab when you are done; an
  idle portal closes after 30 minutes by default.

### Direct or relay

- The first connection tries routes in pairing-ticket order: **direct** (LAN or
  Tailscale) first, falling back to **relay** only when every direct address is
  unreachable. The plugin listener defaults to TCP `45871`; allow it through the
  host firewall when direct connections are wanted. The daemon connects to the
  relay outbound, so no inbound port is needed for relay.
- The pairing ticket records every available route. Once connected, the
  controller **periodically probes the RTT of each route** (every 30 seconds by
  default) over a short-lived authenticated session, using an application
  heartbeat so the sample covers the real data path rather than only the
  handshake. Samples are smoothed with an EWMA.
- Even when the daemon enables its direct listener **after pairing**, the
  controller asks it for currently advertised endpoints over the authenticated
  `routes.list` RPC before every probe round and updates its cache. Newly found
  direct/Tailscale addresses are re-probed quickly and can be selected without
  re-pairing. This discovery requires the new daemon plugin that implements
  `routes.list`; older daemons ignore it, so update the remote plugin or pair
  again with a fresh link while direct is enabled.
- When an alternative is at least **20% and 10 ms faster** than the active route
  for two consecutive probe rounds, the controller switches and closes the old
  session. After **two consecutive** failed probes of the active route it falls
  back to the best reachable alternative; a single timeout only triggers a
  quick retry instead of moving to a slower route. A failed candidate only backs
  off; it never tears down the live session.
- To avoid interrupting remote control, a latency-driven switch waits while
  the portal has active HTTP streams or WebSockets; once idle, the candidate
  must win two fresh rounds again. A forced failover after consecutive active
  route failures still prefers restoring connectivity and may interrupt an
  open portal stream (refresh or reopen remote control). Switching keeps the
  current remote-control URL. Relay v1 is never probed as an alternative
  because it cannot serve multiple clients.
- Each device card shows the **active link** (Direct / Relay) and its recent
  smoothed RTT. The sidebar **host switcher list** also shows a platform icon,
  local/remote latency, and the network type: `Local`, `Tailscale <address>`,
  `LAN <address>`, `Direct <address>`, or `Relay <relay host>`. A first RTT
  sample is taken shortly after connecting instead of waiting a full 30 s
  interval. You can still disable **Direct listener** under
  **Devices → This device** on a public host; to make a new pairing carry only
  the relay route, disable direct and pair again.

## Public relay setup

A relay is optional. It is the recommended path when devices are not on the same
LAN or Tailscale network and you do not want to expose inbound ports.

Run the published relay image:

```sh
docker run -d --name paseo-relay --restart unless-stopped --stop-timeout 30 \
  --read-only --cap-drop ALL --security-opt no-new-privileges \
  -p 127.0.0.1:4000:4000 \
  -e PASEO_RELAY_MAX_CONNECTIONS=4000 -e PASEO_RELAY_MAX_SESSIONS=4000 \
  ghcr.io/kfxhjz/paseo-relay:v0.1.2
```

Then put TLS in front of it (Caddy or Nginx) and expose a `wss://` endpoint such
as `wss://relay.example.com/ws`. Keep the relay itself bound to loopback on the
host. Do not run a public relay over plain `ws://`.

On each device:

1. Open **Devices → This device → Public relay**.
2. Enter the relay URL or a bare IP/domain (optionally with a port); the plugin
   normalizes it to `wss://<host>/ws` and accepts a pasted `http(s)://` or
   `ws(s)://` URL (an explicit `wss://`/`https://` turns the TLS switch on, an
   explicit `ws://`/`http://` turns it off). If you only **control** other devices, leave **Allow relay control of this device** off: the endpoint is still used for outbound sessions, but starting a
second relay server slot on the same public relay can make both sides reconnect
in a loop. Enable it only when another device must reach this machine.

If the relay itself serves plain `ws://`
   (for example a bare paseo-relay without a TLS proxy), turn **Use TLS (wss)**
   off. That opt-in is for trusted/testing networks only; a public relay must
   terminate TLS in front of it.
3. Click **Save and enable**; the panel shows **Connected** when the outbound
   relay socket is up.
4. On a public host, also disable **Direct listener** so the pairing ticket is
   relay-only.
5. If that ticket advertises a plaintext `ws://` relay on a non-loopback host,
   the controller shows a second confirmation listing the affected relay URLs
   and only dials after you accept. Prefer `wss://` anywhere beyond a trusted
   test network.

Operational notes:

- The relay routes by a random `serverId` that is part of the pairing ticket.
  Treat it as a secret and rotate it if a ticket leaks.
- Multi-node relays must hash consistently on the `serverId` query parameter,
  otherwise the two ends of a session land on different nodes.
- Expose `/health` and `/ready` for probes, not `/metrics`.
- Keep access logs free of query strings (`serverId`) and payloads.
- See the [paseo-relay documentation](https://github.com/kfxhjz/paseo-relay) for
  Compose/Caddy examples, drain behavior and capacity planning.

## Security summary

- **End-to-end encryption.** Every transport runs
  `Noise_NK_25519_ChaChaPoly_SHA256` with prologue `dsh-mesh/1`. The relay sees
  routing metadata (`serverId`, connection ids), frame sizes and timing, but not
  plaintext.
- **Pinned identities.** The daemon's Ed25519/X25519 public keys are distributed
  out of band in the pairing link and pinned by the controller. A changed key
  means a changed device: re-pair and verify the warning.
- **Portal isolation.** The portal binds loopback, requires the exact `Host`,
  checks same-origin browser requests (cookie-authenticated requests must carry
  `Sec-Fetch-Site`: `same-origin` or `none`, or for legacy WebKitGTK without it
  an exact same-origin `Origin` or origin-only `Referer`) and the portal
  `Origin` on WebSocket upgrades, and strips the one-time capability token from
  forwarded requests.
- **Least privilege and revocation.** `view` grants are reserved and rejected by
  the current release; portal access requires an unrestricted `control` grant;
  revocation/expiry closes live sessions and portals (within the 30-second grant
  sweep).
- **The pairing code is control.** A pairing link is a one-time bearer credential
  valid for 10 minutes; its token is consumed on first presentation, before
  approval. Anyone who scans it can request control; the daemon still requires
  local approval and SAS comparison. Treat the QR code and link like a password,
  and never post a screenshot of them.
- **Loopback portal.** The controller-side portal binds to `127.0.0.1` on a
  random port and requires a 32-byte capability token exchanged for `HttpOnly`
  portal cookies: `SameSite=None; Secure` for the Desktop `dsh-app:` iframe and a
  `SameSite=Lax` loopback variant for WebKitGTK, which will not store a `Secure`
  cookie from plain HTTP `127.0.0.1`. Loopback cookies are host-scoped, not
  port-scoped: another local web server you visit can read the cookie server-side,
  so treat local processes as partially trusted and close unused portal tabs.
  Never port-forward or reverse-proxy the portal. Cookie-authenticated portal
  requests require browser Fetch Metadata (`Sec-Fetch-Site`); legacy WebKitGTK
  builds that omit it must prove a same-origin traversal with an exact
  same-origin `Origin` or origin-only `Referer`.
- **Revocation and audit.** Each paired device can be revoked from the Devices
  panel; revocation disconnects the session and blocks future handshakes. Pairing,
  connection, revocation and portal-open events are audited without message
  contents, tokens or cookies.
- **Trusted host code.** A DSH host plugin runs as trusted Node.js code inside
  the DSH process. Installing this plugin is equivalent to running its code; only
  install builds you trust.
- **Not independently audited.** No third-party security audit has been
  performed yet; the release reflects an internal review with regression tests on
  pairing, Noise, portal authentication and revocation. Deploy it on devices you
  control, follow the hardening checklist, and report suspected issues privately.

Read [SECURITY.md](https://github.com/kfxhjz/dsh-device-mesh/blob/main/SECURITY.md) for the threat model, key handling and the
deployment hardening checklist. The architecture rationale is in
[docs/DESIGN.md §5](https://github.com/kfxhjz/dsh-device-mesh/blob/main/docs/DESIGN.md).

## Development

```sh
npm install
npm run build          # host + client
npm run build:host     # host bundle only
npm run build:client   # client bundle only (UI work)
npm run watch          # rebuild on change
npm run typecheck      # tsc --noEmit
npm test               # core + transport + host + client suites
npm run test:coverage  # the same suites with source coverage thresholds
npm run test:e2e       # two real `dsh web` instances (see below)
```

End-to-end tests need a DSH CLI:

- Set `DSH_CLI` to the `dsh` executable. Without it the harness tries the
  macOS packaged CLI, then `dsh` on `PATH`.
- The relay E2E case needs a local paseo-relay binary. Set `PASEO_RELAY_BIN`, or
  build one into `.build/`; if the binary is missing the case is skipped. Build
  hint: run
  `CARGO_TARGET_DIR=<path-to-this-repo>/.build/paseo-relay-target cargo build --release`
  in a paseo-relay checkout.
- `DSH_MESH_FORCE_BUILD=1` forces a rebuild before the tests run.
- E2E uses isolated `DSH_HOME` directories under `.test/e2e/`; your real
  `$DSH_HOME` is never touched.

Directory layout:

```text
src/shared/   wire types, transport and session interfaces (no Node dependencies)
src/host/     host plugin: Noise/channel/session, transports, store, pairing,
              workspaces, portals, DSH wiring
src/client/   Web client plugin: host selector/context, Devices panel, pairing QR
scripts/      build and development scripts
docs/         design, protocol, development guide and ADRs
test/         unit, transport and end-to-end suites
```

When changing UI or packaging, follow the plugin bundle contract described in
[CONTRIBUTING.md](https://github.com/kfxhjz/dsh-device-mesh/blob/main/CONTRIBUTING.md) and [docs/development.md](https://github.com/kfxhjz/dsh-device-mesh/blob/main/docs/development.md):
the client bundle must be wrapped in
`window.__ModuleLoader__.load({ id, factory })`, and React and the other DSH
baseline modules must stay external.

## Known limitations and roadmap

- **The MVP remote control is a portal.** It reverse-proxies the peer's complete
  DSH Web UI over the mesh. Selecting a remote host gives the whole DSH shell to
  that host; the local **Devices** panel remains the controller's pairing and
  management surface. The older in-sidebar mirror is only a fallback when the
  portal iframe cannot be embedded (see [docs/DESIGN.md §8.3](https://github.com/kfxhjz/dsh-device-mesh/blob/main/docs/DESIGN.md#83-host-as-the-app-wide-context)).
  DSH core is not modified in this MVP.
- **Native RPC control is Phase 2.** Driving remote sessions directly from the
  local UI (list sessions, send prompts, answer approvals, attach a terminal)
  is designed but not implemented. See
  [docs/development.md](https://github.com/kfxhjz/dsh-device-mesh/blob/main/docs/development.md) and
  [ADR 0001](https://github.com/kfxhjz/dsh-device-mesh/blob/main/docs/adr/0001-remote-control-in-dsh.md).
- **Desktop manual check.** The center-column iframe path is covered by the
  browser E2E suite; a final visual pass in the packaged Electron window is
  still recommended after install. Real-phone camera scanning has not been
  tested; there is no mobile (Android / iOS / HarmonyOS) build yet.
- **No file, clipboard or screen streaming.** No multi-hop/cascading, and no
  native Paseo protocol interop — only paseo-relay's routing is reused.
- **Version coupling.** DSH slot and service contracts can change between
  versions. The plugin is tested against `0.3.0-rc.2` and fails closed on an
  incompatible protocol version.
- **Windows** has CI coverage for build, typecheck, lint, unit tests and
  packing, but browser E2E and the manual runtime matrix are not yet tested;
  see the [Windows smoke-test notes](https://github.com/kfxhjz/dsh-device-mesh/blob/main/docs/development.md#windows-smoke-test-notes).

## Docs

| Document | Contents |
|---|---|
| [README.zh.md](https://github.com/kfxhjz/dsh-device-mesh/blob/main/README.zh.md) | Chinese README (same structure as this file) |
| [docs/DESIGN.md](https://github.com/kfxhjz/dsh-device-mesh/blob/main/docs/DESIGN.md) · [中文](https://github.com/kfxhjz/dsh-device-mesh/blob/main/docs/zh/DESIGN.zh.md) | Architecture, security model, platform matrix, limitations |
| [docs/PROTOCOL.md](https://github.com/kfxhjz/dsh-device-mesh/blob/main/docs/PROTOCOL.md) · [中文](https://github.com/kfxhjz/dsh-device-mesh/blob/main/docs/zh/PROTOCOL.zh.md) | Wire protocol v1 |
| [docs/development.md](https://github.com/kfxhjz/dsh-device-mesh/blob/main/docs/development.md) · [中文](https://github.com/kfxhjz/dsh-device-mesh/blob/main/docs/zh/development.zh.md) | Maintainer guide: packaging, local loop, DSH integration, UI slots, testing, releases |
| [docs/adr/0001-remote-control-in-dsh.md](https://github.com/kfxhjz/dsh-device-mesh/blob/main/docs/adr/0001-remote-control-in-dsh.md) · [中文](https://github.com/kfxhjz/dsh-device-mesh/blob/main/docs/zh/adr/0001-remote-control-in-dsh.zh.md) | Architecture decision: host-side mesh plus loopback portal |
| [docs/README.md](https://github.com/kfxhjz/dsh-device-mesh/blob/main/docs/README.md) · [中文](https://github.com/kfxhjz/dsh-device-mesh/blob/main/docs/README.zh.md) | Documentation index |
| [CONTRIBUTING.md](https://github.com/kfxhjz/dsh-device-mesh/blob/main/CONTRIBUTING.md) · [中文](https://github.com/kfxhjz/dsh-device-mesh/blob/main/CONTRIBUTING.zh.md) | Development setup, packaging contract, PR rules |
| [SECURITY.md](https://github.com/kfxhjz/dsh-device-mesh/blob/main/SECURITY.md) · [中文](https://github.com/kfxhjz/dsh-device-mesh/blob/main/SECURITY.zh.md) | Vulnerability reporting and deployment hardening |
| [MAINTAINERS.md](https://github.com/kfxhjz/dsh-device-mesh/blob/main/MAINTAINERS.md) | Maintainers, review/release duties and the security triage route |
| [CODE_OF_CONDUCT.md](https://github.com/kfxhjz/dsh-device-mesh/blob/main/CODE_OF_CONDUCT.md) · [中文](https://github.com/kfxhjz/dsh-device-mesh/blob/main/CODE_OF_CONDUCT.zh.md) | Community behaviour expectations |
| [CHANGELOG.md](https://github.com/kfxhjz/dsh-device-mesh/blob/main/CHANGELOG.md) · [中文](https://github.com/kfxhjz/dsh-device-mesh/blob/main/CHANGELOG.zh.md) | Release history |
| [RELEASE.md](https://github.com/kfxhjz/dsh-device-mesh/blob/main/RELEASE.md) · [中文](https://github.com/kfxhjz/dsh-device-mesh/blob/main/RELEASE.zh.md) | Release gate: automated checks, manual matrix, known limitations |

## License

[MIT](https://github.com/kfxhjz/dsh-device-mesh/blob/main/LICENSE). [paseo-relay](https://github.com/kfxhjz/paseo-relay) is a
separate project and follows its own license.
