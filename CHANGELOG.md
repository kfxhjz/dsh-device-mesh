# Changelog

[简体中文](CHANGELOG.zh.md) | English

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog 1.1.0](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## Unreleased

## 0.1.20 - 2026-12-24

### Performance

- Remote-host switching now keeps the two most-recently-used remote DSH pages
  alive in hidden iframes. A↔B switching reuses each loaded page instead of
  restarting it; adding a third host evicts the least-recently-used page, and
  a changed portal capability token still forces a reload. Hidden pages cannot
  overwrite the visible page's session or sidebar-layout state; each page's
  own layout is restored when switching back, and cached session navigation is
  retried until the remote shell reports readiness.
- Cold remote-host loads now start an 8-way prefetch of manifest assets as soon
  as the portal opens, coalesce browser requests onto in-flight prefetches,
  reuse the manifest HTML for the first portal document request, and run the
  daemon cookie warm-up in parallel with the manifest fetch. Prefetch is
  bounded by candidate count and the portal stream limit, counts against
  `activeStreams`, and is aborted on portal close or per-asset timeout. Local
  cold load fell by about a third (661 ms → 455 ms) and is now close to the
  406 ms warm-cache load.

### Fixed

- Retry transient Windows `EPERM`/`EACCES` errors while acquiring or breaking
  the state lock, preventing concurrent store openers from failing with
  `operation not permitted`. Persistent permission errors now fail within the
  lock timeout with the original error instead of hot-looping.

### Documentation

- GitHub release notes are now bilingual, mirroring DeepSeek Harness: jump
  links and matching `cn-v...` / `en-v...` anchors, install instructions,
  tested-platform matrix, changelog and known limitations in both Chinese and
  English, generated from both changelogs and both release checklists.
- Backfilled all older releases from v0.1.0 through v0.1.18 using each tag's
  own changelog, release checklist, platform status and original tarball
  checksum; tags and release assets were not modified.
- Release-note jump links target GitHub's rendered `user-content-…` anchors,
  and release-note generation validates its arguments, requires a checksum,
  and fails tag checks early when either known-limitations section is missing.

## 0.1.19 - 2026-12-24

### Security

- WebKitGTK browsers can now open the paired portal. They reject a `Secure`
  cookie set from plain HTTP `127.0.0.1`, which caused the post-token document
  request to return HTTP 403. The token exchange now also issues a
  `SameSite=Lax` `HttpOnly` loopback cookie. Browsers that omit
  `Sec-Fetch-Site` use a same-origin scripted bootstrap and are accepted only
  with an exact same-origin `Origin` or an origin-only `/` `Referer`; explicit
  `same-site`/`cross-site` metadata or a missing proof is rejected.
- Tightened endpoint limits so pairing tickets and `routes.list` answers accept
  at most 32 endpoints, and the legacy browser bootstrap is selected by an HTML
  navigation `Accept` header rather than a user-agent heuristic.

### Tests

- Verify the paired portal in Chrome, Firefox and WebKit, including a received
  remote text frame and a device-state read. CI and the release workflow run
  all three engines.
- Made the RTT hysteresis test deterministic with an injectable monotonic
  clock, eliminating a Windows CI timing flake.

### Dependencies

- Bumped the npm minor/patch group: `@noble/ciphers` 2.5.0, `ws` 8.23.4,
  `playwright-core` 1.66.1, `typescript` 7.1.2, `oxlint` 1.98.0,
  `oxlint-tsgolint` 7.1.2000, `tsx` 4.23.16 and `@types/node` 26.6.12.

### Fixed

- A failing active route that has no usable candidate now keeps a bounded
  exponential retry schedule (up to 60 s) instead of silently waiting for the
  regular probe tick.
- Relay route identity now includes the relay `serverId` and protocol version,
  so a rotated relay secret is not shadowed by a stale same-URL cache entry.
- Client local latency no longer includes non-JSON 404 retry waits, negative RTT
  values are rejected, host rows expose a readable `aria-label`, and stale DSH
  shadow tokens are replaced with the actual `--dsw-shadow-lv*` tokens.
- Release notes now embed the known-limitations list from `RELEASE.md` instead
  of only linking to it.

### Documentation

- Documented Windows smoke-test steps, known differences and untested runtime
  areas in the development guide, and updated the README/RELEASE/DESIGN
  platform matrix to distinguish Windows CI build/unit coverage from the fully
  tested runtime matrix (#9, #15).
- Updated the browser matrix to the Playwright 1.66.1 / Firefox 162.0.1 /
  WebKit 27.2 / Chrome 159.0.8154.58 builds exercised by CI, corrected stale
  DESIGN §8.3 links, and synchronized version references for 0.1.19.

## 0.1.18 - 2026-12-24

### Added

- The controller now periodically probes the application-level RTT of every
  cached route (including single-route hosts), smooths it with an EWMA, and
  automatically switches between direct and relay when an alternative is at
  least 20% and 10 ms faster for two consecutive rounds. A single active-route
  timeout triggers a quick retry; two consecutive failures force failover to
  the best reachable alternative, while failed candidates only back off.
  Latency-driven switching is deferred while portal HTTP streams or WebSockets
  are active; forced failover still favours restoring connectivity and may
  interrupt them. Relay v1 is never probed as an alternative, and probe
  sessions suppress daemon session audit/last-seen churn; a winning probe
  session is closed and replaced by a normal audited session. Device cards show
  the active link and smoothed RTT, diagnostics expose per-route RTT and
  failure counters, and public route URLs omit query tokens.
- Added a daemon `routes.list` RPC. Before each probe round the controller asks
  the daemon for its currently advertised direct/relay endpoints and refreshes
  its cache, so a direct/Tailscale listener enabled **after pairing** is
  discovered and selected within roughly 1–2 s without re-pairing. Older
  daemons do not implement it and keep using cached ticket endpoints; update
  the remote plugin or pair again to pick up new direct addresses.
- The sidebar host switcher now shows a platform device icon, local/remote
  latency, and a second line with the network type and address (Local,
  Tailscale, LAN, Direct, or Relay). The controller takes an initial RTT sample
  about 0.5 s after connecting while keeping the 30 s periodic probe and
  automatic route selection.

### Fixed

- The device-mesh Host plugin no longer fails to activate after a quick DSH
  restart, which left the panel on “Host API returned a non-JSON response
  (404)” and made Retry ineffective. A killed DSH process could leave
  `.state.lock` with a dead PID; the old lock code only inspected the owner
  after `staleLockMs` (15 s), while plugin activation times out after 5 s. The
  lock is now safely broken immediately when its PID is no longer a live local
  process, after re-checking inode and mtime. A short-lived breaker mutex
  serializes concurrent stale-lock cleanup, and release only removes the path
  while it still names the inode that process created.
- Fixed intermittent “Host API returned a non-JSON response (404)” banners
  while the Host plugin was still mounting or being reloaded by HMR. The client
  now retries a transient non-JSON 404 with bounded backoff; live JSON error
  envelopes are never retried.
- Fixed hosts with a single cached route (for example relay-only) never showing
  latency: the active route is now probed too, so an RTT appears about 0.5 s
  after connecting.
- Fixed the host-switcher popup's left edge so it aligns with the host row's
  icon/name instead of the toggle button's transparent padding.
- Fixed missing hover/selected feedback on host rows and other sidebar items:
  the old rules referenced `--dsw-alias-bg-l3`, which is not a token in the
  current DSH theme, so backgrounds resolved to transparent. Hover now uses
  `--dsw-alias-bg-layer-1`, active/current rows use
  `--dsw-alias-bg-layer-2`, and keyboard focus gets a visible outline.

## 0.1.17 - 2026-12-21

### Fixed

- Remote hosts no longer stay stuck on “Connecting” after a laptop wakes from
  sleep. An attached remote UI WebSocket now keeps its portal alive through
  idle checks, so a quiet page is not torn down underneath the user; if the
  Host nevertheless loses the portal (for example after an idle close or Host
  restart), the controller automatically opens a fresh portal for the visible
  remote pane and reloads it instead of leaving the iframe retrying a dead
  loopback URL. A failed reopen is retried with backoff, and a new capability
  token reloads the iframe even when the OS reuses the same portal port.

## 0.1.16 - 2026-12-17

### Fixed

- The host selector now follows DSH's sidebar and right-sidebar layout. In the
  collapsed remote rail it stays reachable as a compact globe icon with the
  host's status dot, opening the same host menu instead of leaving the reserved
  76px gap blank; the same globe is shown in the expanded selector before the
  status dot and host name. A full-screen remote right-sidebar panel (for
  example the bash terminal) hides the selector until full screen is left, and
  the local sidebar rail hides the bar with an explicit `display: none` rule.
- Returning to the same remote host after visiting **This device** keeps the
  reused iframe's collapsed/expanded layout state. Hidden right-sidebar panels
  retained for background sessions no longer count as fullscreen, and layout
  messages are accepted only from the embedded remote document.

## 0.1.15 - 2026-12-17

### Fixed

- **Add workspace** in the embedded remote host now uses DSH's in-app directory
  browser instead of opening a native OS chooser on the daemon's display, where
  the controller could never see or operate it. The embedded page advertises the
  browse flow, and the daemon host plugin answers its directory-listing and
  create-directory RPCs from the filesystem when DSH selected the native picker
  at boot. Local pages keep their original native picker behavior.

## 0.1.14 - 2026-12-17

### Changed

- The host selector now uses an app-wide context switch. It sits directly above
  **New Session**; selecting an online remote host makes the whole DSH shell use
  that host's native UI (sidebar, workspace header actions, settings, sessions
  and plugins) in a full-window portal iframe, while the local shell is hidden
  and inert but still mounted. **This device** restores it. The normal path no
  longer uses the controller-side workspace mirror or the add-workspace /
  remote-settings message bridge; the mirror remains only as a fallback when the
  portal iframe cannot be embedded.

## 0.1.13 - 2026-12-17

### Fixed

- The remote workspace list is back in the controller's left sidebar. The
  embedded remote shell's native left sidebar is hidden again, so only the
  controller mirror lists workspaces. The left host bar now offers **Add
  workspace** and **Remote settings** actions that run the remote shell's own
  controls through the pane message bridge, keeping those actions reachable
  without showing a second sidebar.

## 0.1.12 - 2026-12-17

### Fixed

- Opening the remote control pane for the selected host no longer shows a second
  workspace list. The controller's remote workspace mirror and its view-options
  button yield to the pane's native sidebar while the pane is visible, and the
  mirror returns when the pane closes. Version 0.1.11 had left both sidebars on
  screen.

## 0.1.11 - 2026-12-16

### Fixed

- The embedded remote control view no longer hides the remote DSH shell's native
  left sidebar. Its workspace browser and settings entry remain reachable, so a
  remote host can add a workspace and open settings from the controller pane
  directly. Only this plugin's duplicate host switcher and workspace mirror are
  hidden inside the portal.

### Changed

- Support DSH `0.3.0-rc.2`. The bundle now requires DSH
  `>=0.3.0-rc.2 <0.4.0` and Node.js `>=26.13.1`, and CI/release pin DSH
  `0.3.0-rc.2`.
- Require Node.js `>=26.13.1` and drop Node.js 24 support. The host bundle now
  targets `node26`, CI runs Node 26 only, and the coverage gate always uses the
  full `--test-coverage-include-all` thresholds instead of a Node 24
  loaded-file fallback.
- Run the macOS CI check on `macos-26-intel`. GitHub's arm64 macOS runners were
  capacity constrained and the macOS jobs were not acquired before the job
  timeout.
- Cold Session titles and recency now come from
  `ctx.sessionProjections.getProjectionsFromCache(header, keys, options)`, with
  the lower-format `title` fallback, replacing the projection-cache read facades
  removed in DSH 0.3.

## 0.1.10 - 2026-12-15

### Fixed

- An occasional remote-control drop no longer needs a DSH restart to recover.
  The controller now closes a session that misses three consecutive application
  heartbeats (a wedged multiplexer never emits a transport close), a
  supervision sweep on every heartbeat tick reconnects a paired device that ends
  up with no session, no attempt and no retry timer, and a session that dies
  within seconds no longer resets the reconnect backoff, so a flapping relay
  does not turn into a one-second reconnect storm. `session.closed` audit
  entries now carry the carrier close code that ended the session, and the
  relay daemon re-registers a control socket the relay never syncs or whose
  data routes repeatedly fail to attach.
- Follow-ups to that recovery: relay close reasons are redacted before they
  reach a log (the relay knows the bearer `serverId`), and a relay that keeps
  advertising an unattachable data route escalates the control reconnect delay
  instead of re-registering at the floor forever. A denied or timed-out
  re-pairing of an already-paired device restores the previous record but
  leaves it offline until the user connects explicitly or pairs again (a DSH
  restart also auto-connects paired devices), instead of the supervision sweep
  retrying it. A heartbeat-forced close is finalized through the normal session
  close path before the sweep runs, so it is audited (`heartbeat-timeout`) and a
  pending first contact still rolls back; a single missed heartbeat stays
  advisory. The terminal-cleanup guard expires after 30 s so a stuck cleanup
  cannot disable recovery, a watchdog close drops the stale carrier close code,
  and diagnostics timestamp the last real carrier close.
- The portal no longer drops the first frame the local DSH sends right after a
  WebSocket handshake. The daemon side attached its `message` listener several
  microtasks after `open`; when the first frame arrived in the same read as the
  101 response, `ws` emitted it before the listener existed. The socket is now
  paused on `open` and resumed once the listeners are in place.

## 0.1.9 - 2026-11-25

### Fixed

- A remote portal logs in to its local DSH Web server again on every Host in the
  supported range. DSH 0.2.2-rc.2 moved the browser launch token out of
  `connection.authenticatedUrl` into the token-authentication plugin, so
  `portal.prepare` failed with "DSH connection.authenticatedUrl is unavailable".
  The daemon now collects DSH's synchronous `webserver/entry-url` advertisement
  with the WebServer as `this`, keeps the entry whose origin, mount and single
  `token` parameter match the local origin, and falls back to the legacy service
  method only on Hosts that still provide it. When neither answers, the error
  names the collection instead of a removed method.

- Inbound connections that never complete the Noise handshake now reserve their
  session slot before authentication, the direct listener caps raw pre-upgrade
  sockets and the relay tracks at most 64 data sockets, so a burst cannot
  exhaust file descriptors or CPU. Handshake key material and transport ciphers
  are cleared on every failure path, and frames that arrive while app-auth is
  still running are queued and delivered once the session is live.

- Portal proxy requests with malformed targets, protocol-relative paths,
  invalid header names or values, or mismatched stream ids are rejected (400 or
  fail closed) instead of being forwarded or turned into open redirects; cached
  asset headers are validated before use. Streamed responses and WebSocket
  dials now follow request aborts end to end, HEAD responses are no longer
  gzipped, and a portal that closes mid-upgrade answers 503 instead of leaving
  the request hanging.

- A first-contact pairing that fails on every endpoint now rolls its pinned peer
  record back instead of leaving a phantom "connecting" device, and a late
  rollback can no longer resurrect a peer that was revoked or forgotten. Pairing
  calls, portal opens, revoke/forget and direct/relay reconfiguration are
  serialized; revoking or forgetting closes the affected sessions and portal;
  heartbeat `lastSeenAt` writes are batched to once every five minutes, and
  relay connectivity reflects the live control socket.

- Two hosts starting against the same empty state directory can no longer
  generate competing identities: startup loads state while holding the
  cross-process lock, stale locks are broken only after the owner PID is
  confirmed dead, and non-ENOENT read errors fail closed instead of wiping
  peers. Identity private-key DER is zeroized and control characters are
  rejected in device names.

- `info` reports the real plugin version (previously 0.0.1), now taken from
  `package.json` at build time.

- The remote pane and deep-link helpers release their DOM listeners, observers
  and timers when the plugin is disposed, validate `postMessage` origins, and
  strip embed-only parameters from external opens. The Devices panel coalesces
  post-mutation polls, reflects portal open/close immediately, tracks concurrent
  actions per device, reuses unexpired pairing tickets, and uses an accessible
  confirmation dialog; a rolled-back first contact now surfaces as a pairing
  failure instead of a silent wait.

### Changed

- The client bundle is typechecked separately against the DOM library, and the
  shared base64 helpers no longer require Node's `Buffer` type.

## 0.1.8 - 2026-11-23

### Fixed

- A remote DSH response that the daemon's local DSH cut off mid-body no longer
  looks complete to the controller's browser. The daemon re-streamed text
  assets through `Readable.from(...).pipe(createGzip())`, whose gzip side ends
  gracefully after a source failure, so a truncated plugin bundle or JSON answer
  reached the remote page as a normally ended body (white remote SPA, a
  truncated answer reported as success). The body is now gzipped chunk by chunk
  with the source error propagated, which aborts the Mesh stream instead.
- A replayable portal request (page/asset GET, and the remote page's WebSocket
  upgrade) now waits for a reconnect that a dropped relay link started: 2 s
  before the first attempt and 8 s per retry, and only a lost session is
  retried. When the reconnect does not land in time, the portal answers
  `503` with `retry-after: 1` for a not-yet-started response instead of `502`,
  so the browser retries the same request instead of rendering a dead page.
- A streamed portal response whose Mesh session dies mid-body now destroys the
  browser socket instead of ending the response cleanly, so a half-delivered
  asset fails visibly rather than being accepted as complete.

## 0.1.7 - 2026-11-18

### Fixed

- The remote pane no longer swallows the sidebar opener. On the macOS desktop
  the collapsed sidebar is hidden completely and DSH moves its "Open sidebar"
  control into the frame's window-chrome seat over the centre column; the pane
  painted above that seat, so collapsing the sidebar left no visible way back.
  The pane now sits below the frame's chrome seats, and its title bar keeps
  clear of the controls.

## 0.1.6 - 2026-11-15

### Changed

- A pairing ticket that advertises a plaintext `ws://` relay on a non-loopback
  host no longer fails with "pairing ticket relay endpoint must use wss:// for
  non-loopback hosts". The controller preflights the link through the new
  `pair.inspect` endpoint and shows a second, explicit confirmation listing the
  affected relay URLs; only then does `pair.complete` send
  `confirmInsecure: true`. Loopback `ws://` and `wss://` tickets pair exactly as
  before, and a programmatic caller still fails closed with
  `mesh/insecure-transport` until it confirms.

### Fixed

- A device paired only as a controller of this machine no longer appears in the
  sidebar host switcher. Selecting it used to request `workspaces.refresh`,
  which the Host rejects because no daemon record exists ("device is not paired
  as a controllable daemon"), so the mirror showed "Could not load remote
  workspaces". Every device view now carries explicit `controllable` and
  `controlsMe` capabilities (both set for a mutually paired device), the
  switcher lists only controllable, non-revoked hosts, and the Devices panel
  labels a controller as "Controls this device", hides the remote-control
  actions for it, and confirms a revoke with copy that matches the actual loss.
- The embedded remote DSH UI no longer renders a dead sidebar button. The embed
  stylesheet used to force a one-column grid and hide the right sidebar column
  together with the left one, so the visible "Open right sidebar" control did
  nothing. The left sidebar is still hidden and replaced by the controller's own
  host mirror, but the center column now spans its grid track and the remote
  right sidebar (file previews, panels) opens normally.

## 0.1.5 - 2026-11-13

### Fixed

- A cancelled transport dial can no longer take the whole DSH host down.
  Aborting a WebSocket while its handshake was still pending made `ws` emit an
  asynchronous `error` ("WebSocket was closed before the connection was
  established") after the connector had already removed its listener, so Node
  raised it as an uncaught exception. Every socket now keeps an error sink until
  it is gone: a dial cancelled by a pairing/connect timeout, a heartbeat-driven
  reconnect or shutdown simply rejects that attempt. The contract lives in
  `terminateQuietly()`, and both the direct and relay carriers use it on every
  abandon path.

## 0.1.4 - 2026-11-13

### Added

- Remote workspace rows now offer **New session** (`+`). The controller asks the
  embedded remote shell to open that workspace's native blank Session through
  the portal and then selects it; a per-request id makes the URL and
  postMessage/retry delivery paths idempotent.

## 0.1.3 - 2026-11-13

### Added

- The remote workspace mirror now has a **View options** menu: group by
  workspace or one flat list, order by recent activity or title, and hide, show
  or isolate archived sessions. Preferences are stored per remote device.
- Remote session rows offer **Archive** / **Unarchive**. Archiving a session
  with running work asks for confirmation first. Archived rows are dimmed and
  cannot be opened until they are restored. The action uses the daemon's own
  registry, so the change is immediately visible to that device's local user.

### Fixed

- Remote archive/unarchive actions now take effect: the controller-side
  workspace sanitizer preserves the `archived` flag, so an archived row
  disappears from the default view, filters work, and the row can be restored.
- Loading a large remote Session's history no longer sends the whole
  `/api/remote.mux` WebSocket payload uncompressed across the Mesh. Portal
  WebSocket messages above 1 KiB are now gzipped end to end (negotiated per
  exchange), which typically shrinks a multi-megabyte JSON history snapshot
  several-fold over LAN/relay. Older peers keep the previous raw envelope.

## 0.1.2 - 2026-11-12

### Fixed

- The sidebar remote mirror now re-requests the selected device's workspace
  listing every 5 seconds while that host stays selected, so running, awaiting
  and unread session state tracks the daemon instead of staying frozen at the
  first listing.
- Running remote sessions render the native-style spinning status indicator
  (with a `Running` tooltip and accessible label) in both the cloned native rows
  and the fallback rows; previously a running session showed no live indicator.

## 0.1.1 - 2026-11-12

### Added

- Direct unit tests for the client half: API normalizers, the host-selection
  store, both locale dictionaries, QR encoding, deep-link handling and a
  happy-dom test for the sidebar host bar/switcher. Measured with
  `--test-coverage-include-all`, overall source line coverage rises from roughly
  69% to roughly 84%, and the client half is no longer covered only by bundle
  static assertions.
- `npm run test:coverage` enforces source line/branch/function thresholds
  (80/72/77) and is part of `npm run release:check`. Node 26 uses
  `--test-coverage-include-all`; Node 24 falls back to loaded-file thresholds
  (89/72/77), and CI runs both modes. The measured set is `src/**/*.ts`; the
  `src/client/index.tsx` bundle entry is deliberately out of scope because it
  wires the client plugin and its contract is covered by the bundle test.
- Deterministic protocol fuzz tests for Noise handshake parsing, channel/session
  frame parsing and WebSocket-message envelopes, plus a short soak suite gated by
  `DSH_MESH_SOAK=1` (skipped in normal runs).

### Changed

- Upgraded the toolchain and dependencies to their latest releases: TypeScript 7
  (native compiler), `@types/node` 26, Oxlint 1.93 with `oxlint-tsgolint`
  7.0.2006, tsx 4.23, `ws` 8.22 and `@types/ws` 8.18. CI and release workflows
  now use `actions/checkout@v7`, `actions/setup-node@v7`,
  `pnpm/action-setup@v6`, `actions/upload-artifact@v7`,
  `github/codeql-action@v4` and `softprops/action-gh-release@v3`.
- Added an npm `overrides` entry pinning `minimatch` to the patched 11.x line, so
  the development-only ESLint chain loaded by the Oxlint `@stylistic` plugin no
  longer reports the globbing denial-of-service advisory.
- CI now runs Ubuntu/macOS on Node.js 24 and 26 and Windows on Node 24 in a
  separate job, so a Windows-only failure no longer gates the E2E jobs. Coverage
  runs on Ubuntu for both Node versions (full include-all gate on 26, loaded-file
  fallback on 24); both E2E jobs and the release gate run on Node 26. Added a
  dedicated real paseo-relay E2E job that builds the pinned `v0.1.2` binary and a
  nightly scheduled run that also executes the soak suite. Scheduled runs use
  their own concurrency group so they cannot cancel push/PR runs.
- Repository hygiene: `.gitattributes` (LF line endings) and `.nvmrc` (Node 26)
  added; the changelog now links each release section.

### Fixed

- The relay E2E job keys its cargo cache by the recorded Rust version and uses
  `actions/cache@v6`, so a toolchain upgrade cannot reuse stale build artifacts.
- `npm run check:scripts` runs `node --check` over the build/release scripts and
  is part of CI and `npm run release:check`; Oxlint ignores `.mjs`, so this
  catches a script syntax error before a workflow reaches it.
- The release workflow verifies the `CHANGELOG.md` version section during the
  early tag check, so a missing or unrenamed section fails before the build
  instead of after packing.
- The sidebar host DOM test tears down its mount in a `finally` block, so a
  failing assertion cannot leave the polling interval and store subscription
  alive.
- Corrected the CI/Node and `.nvmrc` wording in the development guide and
  changelog (Windows runs Node 24 only; coverage runs on Node 24 and 26; both
  E2E jobs and the release gate run on Node 26).

## 0.1.0 - 2026-11-12

### Added

- Added a Paseo-style host switcher directly above the sidebar's **Workspaces**
  section: it displays the current host name and lists this host plus paired
  remotes with live status. Selecting a remote host switches the workspace
  region to a **read-only remote mirror** (loading/empty/offline/connecting
  states, refresh/manage/open-control actions, sessions open the remote portal);
  selecting this host restores the native list. "Add host" offers direct
  pairing, paste-link pairing and remote SSH (marked planned). The bar and the
  mirror are DOM-inserted above ui-workspace's section header (with the shipped
  `sectionHeader` class fallback) because the sidebar exposes no slot there.
- Fixed the sidebar remote mirror disappearing about one second after a host
  switch: the rail check measured the hidden native header (0px) and hid the
  mirror; it now measures the native root. Selecting an offline host also
  auto-reconnects it before loading its workspaces.
- Host switching now moves the main column to the Devices context: a selected-host
  card shows status, reconnect, refresh and open-control actions, and indicates
  when a remote-control portal is live. The remote mirror gained a local filter,
  external-link affordances and an explicit "opens remote control" hint. The
  redundant footer entry was removed and Add host is one scan/paste dialog.
- The relay field accepts a bare IP or domain (optional port) and normalizes it
  to `wss://<host>/ws`; no scheme is required. An explicit **Use TLS** switch
  lets a bare plaintext paseo-relay (`ws://host:port`) connect for trusted
  testing; the UI warns and the Host records the choice.
- The Devices panel is management-only: the duplicate workspace section was
  removed because the sidebar host switcher already renders the selected host's
  workspaces.
- A direct `window.open(portalUrl, '_blank', 'noopener,noreferrer')` is the final
  fallback: DSH Desktop's main window routes `http:`/`https:` to
  `shell.openExternal`, while a blank target followed by `location=` was denied.
- Desktop portal opening now falls back to the system browser via the OS opener
  (`open`/`xdg-open`/`start`) when the DSH shell has no right-sidebar surface and
  `window.open` is denied; the portal URL must exactly match a live portal.
- The portal buffers text/JS/CSS/JSON assets before sending headers, so a Mesh
  reconnect during the first asset burst replays the request instead of
  truncating a plugin bundle (the cause of "Failed to load plugins").
- Relay configuration is split: the endpoint is used for outbound controller
  sessions even when **Allow relay control of this device** is off. Previously
  saving a relay always started the local relay daemon; on a shared paseo-relay
  that could displace the peer daemon and produce reconnect loops.
- Portal proxy requests now wait for a reconnect to adopt a fresh session and
  retry once for idempotent GET/HEAD/OPTIONS (and WebSocket upgrades). The first
  SPA asset burst no longer fails with `session closed` while the controller is
  reconnecting.
- The controller now calls `portal.prepare` before returning the portal URL, so
  the daemon's DSH cookie is warm when the browser starts its parallel asset
  burst. This removes the first-load "plugin load failed" state that a refresh
  used to fix; the E2E cold-load case asserts no 4xx/5xx.
- Fixed the portal cookie error inside the center-column iframe: the embed
  surface is Web-only (a `dsh-app:` parent cannot carry the loopback cookie), so
  Desktop opens the system browser, and an iframe auth failure posts
  `auth-failed` to the parent for a top-level fallback.
- Text assets are gzip-compressed by the daemon before crossing the Mesh/relay,
  cutting the plugin bundle from ~7 MB to roughly 1.8–2 MB on the wire; the portal
  caches the compressed bytes and forwards `Content-Encoding: gzip`.
- Immutable GUI assets (hashed `/assets`, `/locales`, `/fonts`, and `/plugins/`
  bundles with `rev=`) are cached under `$DSH_HOME/device-mesh/portal-cache`.
  On open the portal fetches the remote HTML resource list and hashes it into a
  build manifest; cache entries are keyed by that digest plus the asset URL, so
  a remote version update invalidates the old set and never mixes builds.
- The application heartbeat is now advisory: a missed RPC ping no longer tears
  down a healthy relay tunnel. Transport close remains the authoritative signal.
  The previous 10s/30s ping-close loops were truncating portal assets and
  leaving the remote SPA white. The first-load overlay explains a slow load
  instead of spinning forever.
- Entering a remote host now clears any local workspace search before rendering
  the remote inventory; a leftover filter could hide remote workspaces whose
  titles did not match.
- Entering a remote host now bypasses the 60s inventory cache and refreshes its
  workspace/session list, so sessions created while another host was selected
  are not missing on return.
- The remote tree height is now computed from its actual top edge to the shell
  footer instead of a container-query guess; the last rows can no longer render
  below the viewport where scrolling cannot reveal them.
- The remote tree now lives in a height-constrained scroller with native wheel
  handling, so a long remote workspace list is fully reachable instead of being
  clipped after the visible rows.
- Switching hosts no longer forces the Devices panel: each host restores its last
  remote Session (remembered per device), and a workspace's external arrow opens
  its newest Session instead of the remote home. First iframe load replays the
  pending Session with retried postMessages, so the first click lands on the
  target Session even when the remote shell strips the URL query.
- The remote-host sidebar now persists workspace expansion per device, highlights
  the Session currently shown by the embedded remote shell (synced through a
  postMessage), maps awaiting/running/unread states to the leading dot, and hides
  local-only Add workspace / view-options actions while a remote registry is shown.
- The remote-host sidebar now keeps the native Workspaces section header and search
  and renders workspaces/sessions with the shell's own row classes, folder and
  chevron icons, and row actions. Switching hosts looks the same as the local
  browser; only the external ↗ action is remote-specific. Sessions expand and
  collapse under their workspace.
- Reopening a remote workspace/session reuses the live portal and iframe; a
  second click only switches the remote Session via postMessage, so it is not a
  new window and does not reload the 7 MB remote SPA. A loading overlay covers
  the first cold load. Remote workspace rows now use the same folder icon as
  local rows.
- Remote control now embeds the remote DSH shell in the local center column in
  both Web and Desktop. The portal cookie is SameSite=None/Secure, the remote
  sidebars are collapsed by an injected embed stylesheet, and `?dm-session=`
  selects the clicked remote Session (deep link handled by the remote plugin).
- Desktop remote control now mounts a local Session surface and opens the same
  portal in DSH's right-sidebar Browser tab; the system browser remains the
  fallback when no local Session/sidebar is available.
- Remote control now opens the peer GUI as an **iframe over the center column**
  (`dsh-remote-workspace` federation pattern), with the local sidebar still
  usable. Right-sidebar, OS-browser and popup paths remain fallbacks.
- Fixed opening remote control from a workspace/session row: the window is now
  pre-opened inside the click gesture, and a cross-site popup receives a
  same-origin bootstrap page instead of a 303 whose SameSite=Strict cookie the
  browser drops. Clicking a remote row now opens the remote DSH UI.
- Open portals survive a transient mesh reconnect: the broker hands the new
  session to the existing portal so the same remote-control tab recovers.
- Remote control reuses the shell's right-sidebar tab when available and a
  single reusable browser window otherwise; portal WebSockets now carry
  server-side keepalive pings so idle remote-control tabs stay connected.
- Remote workspaces are easier to find from the sidebar: the Devices panel now
  puts the remote-workspaces section at the top and shows a total count; the
  panel icon and footer entry show the number of online remote devices.
- Full bilingual documentation: every document now ships with a Simplified
  Chinese version and a language switcher, and Chinese documents link to the
  Chinese versions of other documents.
- Public documentation set: an English user README, a Chinese README with the
  same structure, a documentation index, contribution guidelines, a security
  policy and this changelog.
- Maintainer documentation: an English development guide
  ([`docs/development.md`](docs/development.md)) covering packaging, the local
  loop, DSH integration and releases, plus
  [ADR 0001](docs/adr/0001-remote-control-in-dsh.md) on the remote-control
  architecture. These replace the development-time research notes.

### Security

- Pairing tickets now validate every endpoint URL before the controller dials it:
  only `ws://`/`wss://`, no embedded credentials, bounded length, and a
  non-loopback relay must use `wss://`. A malicious pairing link can no longer
  point the controller at an arbitrary local or plaintext endpoint.
- The loopback portal bounds concurrent connections and slow client/header
  timeouts, and the direct listener's per-address rate-limit table is capped so
  IPv6 address rotation cannot grow it without bound.
- Documented the threat model, key and pairing-code handling, vulnerability
  reporting process and a deployment hardening checklist.
- Least-privilege enforcement: `view` grants are read-only, workspace allowlists
  filter `workspaces.list`, and portal access requires an unrestricted `control`
  grant. Restricted scopes are rejected at approval instead of being silently
  widened.
- Revocation, forget and grant expiry now close established inbound sessions and
  their portal WebSockets (within the 30 s grant sweep); a rejected or timed-out
  first pairing removes its pinned peer and does not auto-reconnect.
- Portal hardening: exact `Host` authority, same-origin/same-origin-navigation
  checks, portal `Origin` required for WebSocket upgrades, and the capability
  token stripped from every forwarded path. This prevents another loopback port
  from borrowing an open portal's cookie.
- WebSocket-over-portal preserves text/binary opcodes, so DSH's text-only Remote
  stream works; oversized control results now fail with `mesh/busy` instead of
  timing out; WebSocket fragment assembly is bounded (8 MiB).
- Public relays must use `wss://`; inbound sessions are capped at 64 (8 per
  controller); pairing races (approve/deny, concurrent connects, in-flight
  connects during forget/revoke) have deterministic terminal states.
- Pairing token storage is now read-modify-write under the cross-process lock:
  two DSH processes sharing one `$DSH_HOME` can no longer resurrect a consumed
  token or drop each other's tickets.
- A silent peer is closed after 10 s (first Noise frame) instead of holding a
  pre-authentication slot for the full 60 s authentication window.
- Hardened the direct listener and audit trail: per-IP upgrade attempts are
  capped at 60/minute (429), and failed inbound authentication writes a
  reason-code-only `auth.failed` audit entry. The remote sidebar mirror keeps
  its scroll position across the 2.5 s state poll and hides itself in the
  collapsed rail.
- Pairing dials each endpoint with an 8 s budget before falling back to the next
  one, so one unreachable LAN/hotspot address cannot consume the whole approval
  window; Linux hotspot/AP interfaces (`ap0`) and other virtual adapters are
  filtered out of pairing tickets.

### Tests

- Added Oxlint (matching DSH upstream's linter family) with a project config;
  `npm run lint` is part of the CI and release gate. It also enforces the DSH
  `@stylistic` formatting rules (2-space indent, no semicolons, single quotes,
  multiline trailing commas, 140-column limit) and fixes them via
  `npm run lint:fix`. Import hygiene is enforced too: top-level `import type`
  specifiers and no duplicate module imports (declaration sorting is not part of
  the DSH lint contract).

- Added a real-browser UI E2E: headless Chrome opens the portal and boots the
  daemon's actual DSH Web UI, including its text-frame Remote-stream WebSocket
  (`npm run test:ui`; skipped when Chrome is absent).
- Added `RELEASE.md` / `RELEASE.zh.md` and `npm run release:check` as the
  pre-release gate: automated checks plus the manual verification matrix.

### Fixed

- Third-review polish: documented the Fetch Metadata browser support matrix
  (Chromium 88+/Firefox 90+/Safari 16.4+), widened the per-endpoint pairing
  connect budget to cover the 60 s auth window, normalized the relay TLS switch
  from a stored endpoint, and documented the soft cache budget and best-effort
  embed injection.
- Low-severity polish: the Devices panel reports a truncated remote workspace
  listing, identity regeneration is audited as `identity.regenerated`, an
  explicit relay scheme now aligns the TLS switch, the asset-manifest cancel
  wait is bounded, and pairing connect/approval windows have separate constants.
- Portal cookie-authenticated HTTP requests now require `Sec-Fetch-Site`
  (`same-origin` or `none`); a missing header is rejected, closing the gap for
  browsers without Fetch Metadata. Portal cache eviction scans are batched
  instead of running per asset write, and the remote-initiated WebSocket close
  path has a regression test.
- Portal WebSocket streams are now released on a graceful close (both sides), so
  opening/closing remote-control tabs no longer leaks a stream per close or hits
  the 32-stream `mesh/busy` cap (H1).
- Workspace listings are bounded to 100 workspaces / 200 sessions / 60 KiB and
  carry `truncated`, so large profiles no longer fail the RPC with
  `RPC result too large` (H2).
- A pairing ticket advertises relay only while this device serves relay, and a
  peer with no cached endpoint must be re-paired instead of dialing this device's
  own relay `serverId` (H3).
- A pending first-contact request is denied when its controller session closes;
  the controller's approval window now outlives the daemon's request TTL (S4).
- Hardened the portal: `?dm-session=` is HTML/script escaped, the asset-manifest
  read is capped (4 MiB / 5 s), every proxied response carries `nosniff`, and the
  daemon strips the whole DSH-owned `x-dsh-*` header namespace. Paired auth now
  rejects a `pair-token` client message, and relay connect errors redact the
  `serverId`.
- Correctness/hygiene: the store reuses `crypto.ts` and validates identity key
  pairs; the client normalizes `sas`; the sidebar mirror signature tracks session
  state; the relay field no longer mangles `https://` input; duplicate
  `portal.closed` audit rows are gone; the portal asset cache has a disk budget;
  dead code/unused fields were removed.
- Documentation now matches the implementation: `SameSite=None; Secure` portal
  cookie, advisory application heartbeat, implemented best-effort deep links,
  management-only Devices panel, reserved `view` scope, relay ticket rules,
  workspace caps and pairing windows (English and Chinese).

## 0.0.1 - 2026-11-09

First MVP release, verified against DSH `0.2.2-rc.1`.

### Added

- Symmetric DSH device mesh plugin: every install ships a host plugin and a Web
  client plugin, and every device can act as a daemon or a controller.
- Devices panel with a local/remote split, pairing QR code and
  `dsh-mesh://pair?d=…` links, controller-side add/scan/paste flow, pending
  pairing approvals with a 6-digit SAS, paired-device status, remote workspace
  grouping with a **Remote** badge, and portal open/close actions.
- Direct transport over WebSocket on LAN and Tailscale networks, with the
  plugin's own listener (default TCP `45871`) and reachable endpoints embedded
  in the pairing ticket.
- Public transport through paseo-relay v2 (control socket plus one data socket
  per controller), with v1 fallback for older relays.
- `Noise_NK_25519_ChaChaPoly_SHA256` end-to-end encrypted mesh sessions
  (prologue `dsh-mesh/1`), with pinned device keys and application-layer
  authentication.
- One-time pairing tickets with a 10-minute TTL, signed with the daemon identity
  key. The token is reserved and removed from disk at first presentation, before
  local approval; a denied request or a lost prompt needs a fresh link.
- Per-device authorization and revocation, plus an audit log for pairing,
  connection, revocation and portal events.
- Controller-side loopback portal that reverse-proxies the daemon's full DSH Web
  UI over the encrypted mesh, and a daemon-side proxy that keeps the DSH browser
  cookie in memory.
- Local `POST /api/device-mesh` route on the DSH Connection service.
- English and Chinese client dictionaries.

### Security

- End-to-end encryption on both direct and relay transports; the relay only
  forwards opaque frames.
- Pairing requires a one-time token, explicit local approval and a matching SAS;
  silent pairing is off by default.
- Device identity keys are stored in `$DSH_HOME/device-mesh/identity.json` with
  mode `0600`; private keys, tokens and session hashes are never logged.
- The portal binds `127.0.0.1` on an OS-assigned port and requires a 32-byte
  capability token exchanged for an `HttpOnly; SameSite=None; Secure` cookie.
- Revocation disconnects the active session and rejects future handshakes.

### Tests

- Core suite covering Noise NK/NKpsk0 official test vectors, handshake and
  authentication failure paths, RPC/stream multiplexing, store corruption
  recovery, pairing signature/expiry/replay rules, and portal authentication
  and forwarding.
- Transport suite covering direct round trips, limits and Origin checks, plus
  paseo-relay v1/v2 behavior against a real relay binary and mock relay tests.
- End-to-end suite with real `dsh web` instances: plugin load and client bundle
  in the boot graph, two-device direct pairing through SAS approval and portal,
  and a relay-only pairing/portal run with direct listeners disabled.

[Unreleased]: https://github.com/kfxhjz/dsh-device-mesh/compare/v0.1.4...HEAD
[0.1.4]: https://github.com/kfxhjz/dsh-device-mesh/releases/tag/v0.1.4
[0.1.3]: https://github.com/kfxhjz/dsh-device-mesh/releases/tag/v0.1.3
[0.1.2]: https://github.com/kfxhjz/dsh-device-mesh/releases/tag/v0.1.2
[0.1.1]: https://github.com/kfxhjz/dsh-device-mesh/releases/tag/v0.1.1
[0.1.0]: https://github.com/kfxhjz/dsh-device-mesh/releases/tag/v0.1.0
