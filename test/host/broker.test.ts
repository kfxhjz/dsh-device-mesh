import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import type {
  DeviceDescriptor,
  PairingScope,
  WorkspacesResult,
} from '../../src/shared/protocol.ts'
import type { MeshSession, MeshSessionPairing } from '../../src/shared/mesh-session.ts'
import type { DirectListener, MeshTransport, RelayDaemon } from '../../src/shared/transport.ts'
import { DeviceMeshBroker } from '../../src/host/broker.ts'
import type {
  BrokerTransportFactories,
  ControllerConnectOptions,
  ControllerSessionConnector,
  DirectStartOptions,
  PortalOpener,
} from '../../src/host/broker.ts'
import { MAX_INBOUND_SESSIONS, MAX_INBOUND_SESSIONS_PER_CONTROLLER } from '../../src/host/config.ts'
import { generateDeviceIdentity } from '../../src/host/crypto.ts'
import { PairingError, PairingService, createPairingTicket } from '../../src/host/pairing.ts'
import { PortalDaemon } from '../../src/host/portal-daemon.ts'
import { MeshStore } from '../../src/host/store.ts'
import { WorkspaceProvider } from '../../src/host/workspaces.ts'
import type { PortalController } from '../../src/host/portal-controller.ts'
import { FakeMeshSession, FakeTransport, flush, makeTempDir, streamOf } from './helpers.ts'

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for a condition')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

/** Poll an async predicate (audit/state writes are asynchronous). */
async function waitForAsync(predicate: () => Promise<boolean>, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!await predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for an async condition')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

/** A promise plus its resolvers, used to hold a fake handshake open. */
function deferred<T = void>(): {
  readonly promise: Promise<T>
  resolve: (value: T) => void
  reject: (error: unknown) => void
} {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((settle, fail) => {
    resolve = settle
    reject = fail
  })
  return { promise, resolve, reject }
}

/** Create a pairing ticket + pending first-contact request for one controller. */
async function beginPendingRequest(
  fixture: BrokerFixture,
  controller: DeviceDescriptor = generateDeviceIdentity({ name: 'Phone' }),
): Promise<{ readonly controller: DeviceDescriptor; readonly requestId: string; readonly decide: Promise<{ approved: boolean }> }> {
  const created = await fixture.broker.createPairingTicket()
  const outcome = await fixture.broker.beginPairToken(
    controller,
    created.ticket.tok,
    new Uint8Array(32).fill(7),
    '123-456',
  )
  assert.equal(outcome.kind, 'pair-approval-required')
  if (outcome.kind !== 'pair-approval-required') throw new Error('unreachable')
  return { controller, requestId: outcome.requestId, decide: outcome.decide }
}

const WORKSPACES: WorkspacesResult = {
  updatedAt: '2026-01-01T00:00:00.000Z',
  workspaces: [{
    id: 'ws',
    title: 'Remote',
    path: '/remote',
    sessions: [{
      id: 'session-x',
      title: 'Archived session',
      updatedAt: '2026-01-01T00:00:00.000Z',
      running: false,
      awaitingUser: false,
      unread: false,
      archived: true,
    }],
  }],
}

interface FakeReply {
  readonly url: string
  readonly open: boolean
  readonly closed: Promise<void>
  readonly status: () => Record<string, unknown>
  close(): Promise<void>
}

function fakePortalController(
  deviceId: string,
  activity?: () => { readonly activeStreams: number; readonly websockets: number },
): FakeReply & PortalController {
  let open = true
  let resolveClosed!: () => void
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve
  })
  const controller = {
    get url() {
      return `http://127.0.0.1:44444/?token=${deviceId}`
    },
    get origin() {
      return 'http://127.0.0.1:44444'
    },
    get port() {
      return 44444
    },
    get open() {
      return open
    },
    get lastError() {
      return undefined
    },
    adoptSession: () => undefined,
    get closedPromise() {
      return closed
    },
    status: () => {
      const current = activity?.() ?? { activeStreams: 0, websockets: 0 }
      return {
        deviceId,
        port: 44444,
        activeStreams: current.activeStreams,
        websockets: current.websockets,
        idleMs: 0,
        lastError: null,
      }
    },
    async close() {
      open = false
      resolveClosed()
    },
  }
  return controller as unknown as FakeReply & PortalController
}

interface BrokerFixture {
  readonly broker: DeviceMeshBroker
  readonly store: MeshStore
  readonly pairing: PairingService
  readonly connected: FakeMeshSession[]
  readonly cleanup: () => Promise<void>
}

async function makeBroker(options: {
  readonly port?: number
  readonly twoEndpoints?: boolean
  readonly relay?: boolean
  readonly workspaceIds?: readonly string[]
  readonly sessionSas?: string
  readonly sessionPairing?: MeshSessionPairing
  /** Gate the fake connector to simulate a slow/delayed handshake. */
  readonly connectDelay?: (options: ControllerConnectOptions) => Promise<void>
  /** Responder used by the fake session's `pair.status`/`info` RPCs. */
  readonly rpc?: (method: string, params: unknown) => unknown
  /** Shorten the pairing request TTL (H2 timeout races). */
  readonly requestTtlMs?: number
  /** Shorten the first-contact approval watcher deadline (H3). */
  readonly pairingApprovalTimeoutMs?: number
  /** Shorten the session heartbeat/watchdog interval. */
  readonly sessionPingIntervalMs?: number
  /** Heartbeat misses before the broker force-closes a wedged session. */
  readonly heartbeatDeadAfter?: number
  /** Periodic route RTT probe interval (0 disables). */
  readonly routeProbeIntervalMs?: number
  /** Per-candidate dial + auth + ping budget. */
  readonly routeProbeTimeoutMs?: number
  /** Monotonic RTT clock for deterministic latency tests. */
  readonly rttNow?: () => number
  /** Session heartbeat responder, shared by every fake session. */
  readonly ping?: () => Promise<number>
  /** Simulated active portal traffic for a controlled device (defers switching). */
  readonly portalActivity?: (deviceId: string) => { readonly activeStreams: number; readonly websockets: number }
  /** Replace the fake connector (used to wire a real transport into a session). */
  readonly connector?: ControllerSessionConnector
} = {}): Promise<BrokerFixture> {
  const temp = await makeTempDir()
  const store = await MeshStore.open({ home: temp.dir })
  const pairing = new PairingService({
    identity: store.getIdentity(),
    store,
    ...(options.requestTtlMs !== undefined ? { requestTtlMs: options.requestTtlMs } : {}),
  })
  await pairing.init()
  const workspaceRows = (options.workspaceIds ?? []).map(id => ({
    id,
    title: `Workspace ${id}`,
    path: `/${id}`,
    sessionIds: [],
  }))
  const workspaces = new WorkspaceProvider({
    getService: name => (name === 'workspaceRegistry' ? { list: () => workspaceRows } : undefined),
  })
  const portalDaemon = new PortalDaemon({
    origin: 'http://127.0.0.1:3080',
    getService: name => (name === 'connection'
      ? { authenticatedUrl: (base: string) => `${base}/?token=test-launch-token` }
      : undefined),
    fetchImpl: async () => new Response(null, {
      status: 303,
      headers: { 'set-cookie': 'dsh-auth-test=portal-cookie; Max-Age=3600; Path=/' },
    }),
  })
  const connected: FakeMeshSession[] = []
  const factories: BrokerTransportFactories = {
    startDirectListener: async (startOptions: DirectStartOptions): Promise<DirectListener> => ({
      port: startOptions.port === 0 ? (options.port ?? 45871) : startOptions.port,
      urls: [`ws://127.0.0.1:${String(startOptions.port === 0 ? (options.port ?? 45871) : startOptions.port)}/mesh`],
      close: async () => {},
    }),
    connectDirect: async () => new FakeTransport('direct'),
    startRelayDaemon: async (): Promise<RelayDaemon> => {
      let connectedFlag = true
      const disconnectListeners: Array<(info: { code?: number; reason?: string; local?: boolean }) => void> = []
      return {
        ready: Promise.resolve(),
        onClient: () => () => {},
        onDisconnect: (listener) => {
          disconnectListeners.push(listener)
          return () => {}
        },
        get connected() {
          return connectedFlag
        },
        async close() {
          connectedFlag = false
          for (const listener of disconnectListeners) listener({ local: true })
        },
      }
    },
    connectRelay: async () => new FakeTransport('relay'),
  }
  const defaultConnector: ControllerSessionConnector = {
    async connect(connectOptions: ControllerConnectOptions): Promise<{ session: MeshSession }> {
      if (options.connectDelay !== undefined) await options.connectDelay(connectOptions)
      const session = new FakeMeshSession({
        ...(options.sessionSas !== undefined ? { sas: options.sessionSas } : {}),
        ...(options.sessionPairing !== undefined ? { pairing: options.sessionPairing } : {}),
        ...(options.ping !== undefined ? { ping: options.ping } : {}),
      }, (method: string, params: unknown) => {
        if (options.rpc !== undefined) return options.rpc(method, params)
        if (method === 'workspaces.list') return WORKSPACES
        if (method === 'info') return { protocol: 1 }
        return {}
      })
      connected.push(session)
      return { session }
    },
  }
  const connector = options.connector ?? defaultConnector
  const portal: PortalOpener = {
    async open(portalOptions) {
      const activity = options.portalActivity
      const controller = fakePortalController(
        portalOptions.deviceId,
        activity === undefined ? undefined : () => activity(portalOptions.deviceId),
      )
      return controller
    },
  }
  const broker = new DeviceMeshBroker({
    store,
    pairing,
    workspaces,
    portalDaemon,
    factories,
    connector,
    portal,
    logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    appVersion: '9.9.9',
    directHost: '127.0.0.1',
    ...(options.sessionPingIntervalMs !== undefined
      ? { sessionPingIntervalMs: options.sessionPingIntervalMs }
      : {}),
    ...(options.heartbeatDeadAfter !== undefined
      ? { heartbeatDeadAfter: options.heartbeatDeadAfter }
      : {}),
    ...(options.routeProbeIntervalMs !== undefined
      ? { routeProbeIntervalMs: options.routeProbeIntervalMs }
      : {}),
    ...(options.routeProbeTimeoutMs !== undefined
      ? { routeProbeTimeoutMs: options.routeProbeTimeoutMs }
      : {}),
    ...(options.rttNow !== undefined ? { rttNow: options.rttNow } : {}),
    ...(options.pairingApprovalTimeoutMs !== undefined
      ? { pairingApprovalTimeoutMs: options.pairingApprovalTimeoutMs }
      : {}),
  })
  await broker.start()
  return {
    broker,
    store,
    pairing,
    connected,
    cleanup: async () => {
      await broker.stop()
      await temp.cleanup()
    },
  }
}

/** Persist a paired daemon peer record so controller flows have a target. */
function daemonRecord(descriptor: DeviceDescriptor, endpoints: Array<{ k: 'direct'; url: string }>) {
  return {
    deviceId: descriptor.deviceId,
    name: descriptor.name,
    platform: descriptor.platform,
    signPk: descriptor.signPk,
    dhPk: descriptor.dhPk,
    scope: { kind: 'control' as const, workspaces: 'all' as const, expiresAt: null },
    pairedAt: '2026-01-01T00:00:00.000Z',
    lastSeenAt: null,
    revokedAt: null,
    endpoints,
  }
}

describe('broker: daemon role and state', () => {
  it('starts the direct listener and advertises a pairing ticket', async () => {
    const fixture = await makeBroker()
    try {
      const state = fixture.broker.state()
      assert.equal(state.self.appVersion, '9.9.9')
      assert.equal(state.direct.enabled, true)
      assert.equal(state.direct.port, 45871)
      assert.equal(state.direct.urls.length, 1)

      const created = await fixture.broker.createPairingTicket()
      assert.match(created.link, /^dsh-mesh:\/\/pair\?d=/u)
      assert.equal(created.ticket.eps.length, 1)
      assert.equal(created.ticket.eps[0]?.k, 'direct')
      assert.equal(created.ticket.id, fixture.store.getIdentity().deviceId)
    } finally {
      await fixture.cleanup()
    }
  })

  it('advertises a relay endpoint only while this device serves relay (H3)', async () => {
    const fixture = await makeBroker()
    try {
      await fixture.store.updateSettings({ relay: { endpoint: 'wss://relay.example.com/ws', enabled: false } })
      await fixture.store.ensureRelayServerId(() => 'relay-sid')
      const before = await fixture.broker.createPairingTicket()
      assert.equal(
        before.ticket.eps.some(endpoint => endpoint.k === 'relay'),
        false,
        'an endpoint used only for outbound controller sessions must not be advertised',
      )

      await fixture.store.updateSettings({ relay: { enabled: true } })
      const after = await fixture.broker.createPairingTicket()
      const relay = after.ticket.eps.find(endpoint => endpoint.k === 'relay')
      assert.ok(relay !== undefined)
      assert.equal(relay.sid, 'relay-sid')
    } finally {
      await fixture.cleanup()
    }
  })

  it('never dials the local relay route for a peer with no cached endpoint (H3)', async () => {
    const fixture = await makeBroker()
    try {
      await fixture.store.updateSettings({ relay: { endpoint: 'wss://relay.example.com/ws', enabled: true } })
      await fixture.store.ensureRelayServerId(() => 'local-relay-sid')
      const daemonIdentity = generateDeviceIdentity({ name: 'Server' })
      await fixture.store.upsertPeer('daemons', daemonRecord(daemonIdentity, []))

      await assert.rejects(
        () => fixture.broker.connectDevice(daemonIdentity.deviceId),
        (error: unknown) => (error as { code?: string }).code === 'mesh/not-found',
      )
      const view = fixture.broker.state().devices.find(device => device.deviceId === daemonIdentity.deviceId)
      assert.match(view?.statusDetail ?? '', /no cached endpoint/u)
    } finally {
      await fixture.cleanup()
    }
  })

  it('cancels a first-contact request when its controller session closes (S4)', async () => {
    const fixture = await makeBroker()
    try {
      const pending = await beginPendingRequest(fixture)
      assert.equal(fixture.broker.state().pendingPairings.length, 1)
      let close!: () => void
      const session = {
        closed: new Promise<void>((resolve) => {
          close = resolve
        }),
      } as unknown as MeshSession
      fixture.broker.trackPendingPairing(pending.requestId, session)
      close()
      await waitFor(() => fixture.broker.state().pendingPairings.length === 0)
      assert.deepEqual(await pending.decide, { approved: false })
      assert.equal(fixture.pairing.getStatus(pending.requestId).state, 'denied')
    } finally {
      await fixture.cleanup()
    }
  })

  it('exposes the daemon RPC handlers with scope and pairing gates', async () => {
    const fixture = await makeBroker()
    try {
      const handlers = fixture.broker.createDaemonHandlers('dm_controller000000000001')
      // No peer record yet → everything except pair.status is unauthorized.
      await assert.rejects(
        () => handlers.rpc('workspaces.list', {}, new AbortController().signal),
        (error: unknown) => error instanceof Error && (error as { code?: string }).code === 'mesh/unauthorized',
      )

      const controllerIdentity = generateDeviceIdentity({ name: 'Pixel' })
      const paired = {
        ...daemonRecord(controllerIdentity, []),
        deviceId: 'dm_controller000000000001',
        signPk: controllerIdentity.signPk,
        dhPk: controllerIdentity.dhPk,
      }
      await fixture.store.upsertPeer('controllers', paired)
      const info = await handlers.rpc('info', {}, new AbortController().signal) as { protocol: number }
      assert.equal(info.protocol, 1)
      const routes = await handlers.rpc('routes.list', {}, new AbortController().signal) as {
        endpoints: Array<{ k: string; url: string }>
      }
      assert.ok(routes.endpoints.some(endpoint => endpoint.k === 'direct'))
      const workspaces = await handlers.rpc('workspaces.list', { refresh: true }, new AbortController().signal) as WorkspacesResult
      assert.equal(workspaces.workspaces.length, 0)
      const prepare = await handlers.rpc('portal.prepare', {}, new AbortController().signal) as { ok: boolean }
      assert.equal(prepare.ok, true)
      await assert.rejects(
        () => handlers.rpc('nope', {}, new AbortController().signal),
        (error: unknown) => (error as { code?: string }).code === 'mesh/not-found',
      )
    } finally {
      await fixture.cleanup()
    }
  })

  it('runs the first-contact pairing approval flow', async () => {
    const fixture = await makeBroker()
    try {
      const created = await fixture.broker.createPairingTicket()
      const controller = generateDeviceIdentity({ name: 'Pixel' })
      const outcome = await fixture.broker.beginPairToken(
        controller,
        created.ticket.tok,
        new Uint8Array(32).fill(1),
        '123-456',
      )
      assert.equal(outcome.kind, 'pair-approval-required')
      if (outcome.kind !== 'pair-approval-required') return
      const pending = fixture.broker.state().pendingPairings
      assert.equal(pending.length, 1)
      assert.equal(pending[0]?.sas, '123-456')
      assert.equal(pending[0]?.peer.deviceId, controller.deviceId)

      const status = fixture.pairing.getStatus(outcome.requestId)
      assert.equal(status.state, 'pending')
      fixture.broker.approvePairing(outcome.requestId)
      assert.deepEqual(await outcome.decide, { approved: true })
      await waitFor(() => fixture.store.findPeer('controllers', controller.deviceId) !== undefined)
      const record = fixture.store.findPeer('controllers', controller.deviceId)
      assert.ok(record)
      assert.equal(record.scope.kind, 'control')
      assert.equal(fixture.broker.state().pendingPairings.length, 0)
      // The daemon side may revoke/forget the controller, but cannot open it as
      // a remote host itself.
      const view = fixture.broker.state().devices.find(device => device.deviceId === controller.deviceId)
      assert.equal(view?.controllable, false)
      assert.equal(view?.controlsMe, true)
    } finally {
      await fixture.cleanup()
    }
  })
})

describe('broker: controller role', () => {
  it('reports both capabilities for a peer paired in both directions', async () => {
    const fixture = await makeBroker()
    try {
      const peer = generateDeviceIdentity({ name: 'Mutual peer' })
      const remoteTicket = createPairingTicket({
        identity: peer,
        endpoints: [{ k: 'direct', url: 'ws://192.0.2.2:45871/mesh' }],
        token: Buffer.alloc(32, 8).toString('base64url'),
        now: Date.now(),
      })
      // This machine controls the peer ...
      await fixture.broker.pairWithLink(remoteTicket.link)
      assert.equal(fixture.store.findPeer('daemons', peer.deviceId) !== undefined, true)

      // ... and the same peer also holds a controller grant over this machine.
      const created = await fixture.broker.createPairingTicket()
      const outcome = await fixture.broker.beginPairToken(
        peer,
        created.ticket.tok,
        new Uint8Array(32).fill(8),
        '654-321',
      )
      assert.equal(outcome.kind, 'pair-approval-required')
      if (outcome.kind !== 'pair-approval-required') return
      fixture.broker.approvePairing(outcome.requestId)
      assert.deepEqual(await outcome.decide, { approved: true })

      const view = fixture.broker.state().devices.find(device => device.deviceId === peer.deviceId)
      assert.equal(view?.controllable, true)
      assert.equal(view?.controlsMe, true)
    } finally {
      await fixture.cleanup()
    }
  })

  it('requires explicit confirmation before dialing a plaintext relay', async () => {
    const fixture = await makeBroker()
    try {
      const daemonSide = generateDeviceIdentity({ name: 'Plain relay daemon' })
      const remoteTicket = createPairingTicket({
        identity: daemonSide,
        endpoints: [{ k: 'relay', url: 'ws://relay.example.com/ws', sid: 'public-server-id', v: 2 }],
        token: Buffer.alloc(32, 6).toString('base64url'),
        now: Date.now(),
      })

      const inspection = fixture.broker.inspectPairingLink(remoteTicket.link)
      assert.equal(inspection.deviceId, daemonSide.deviceId)
      assert.equal(inspection.name, 'Plain relay daemon')
      assert.deepEqual(inspection.endpoints, ['ws://relay.example.com/ws'])
      assert.deepEqual(inspection.insecureEndpoints, ['ws://relay.example.com/ws'])
      // The preflight must not pin or dial anything.
      assert.equal(fixture.store.findPeer('daemons', daemonSide.deviceId), undefined)

      await assert.rejects(
        () => fixture.broker.pairWithLink(remoteTicket.link),
        (error: unknown) => error instanceof PairingError && error.code === 'mesh/insecure-transport',
      )
      assert.equal(fixture.store.findPeer('daemons', daemonSide.deviceId), undefined)

      const view = await fixture.broker.pairWithLink(remoteTicket.link, { confirmInsecure: true })
      assert.equal(view.deviceId, daemonSide.deviceId)
      assert.ok(fixture.store.findPeer('daemons', daemonSide.deviceId))
    } finally {
      await fixture.cleanup()
    }
  })

  it('pairs from a link, connects, lists remote workspaces and opens a portal', async () => {
    const fixture = await makeBroker()
    try {
      const daemonSide = generateDeviceIdentity({ name: 'Remote daemon' })
      const remoteTicket = createPairingTicket({
        identity: daemonSide,
        endpoints: [{ k: 'direct', url: 'ws://192.0.2.1:45871/mesh' }],
        token: Buffer.alloc(32, 5).toString('base64url'),
        now: Date.now(),
      })

      const view = await fixture.broker.pairWithLink(remoteTicket.link)
      assert.equal(view.deviceId, daemonSide.deviceId)
      // `pair.complete` is non-blocking: the record is pinned immediately and
      // the handshake finishes in the background.
      assert.ok(view.status === 'connecting' || view.status === 'online')
      assert.equal(view.direction, 'daemon')
      assert.equal(view.controllable, true)
      assert.equal(view.controlsMe, false)
      assert.ok(fixture.store.findPeer('daemons', daemonSide.deviceId))
      await waitFor(() => fixture.broker.state().devices
        .find(device => device.deviceId === daemonSide.deviceId)?.status === 'online')
      const online = fixture.broker.state().devices.find(device => device.deviceId === daemonSide.deviceId)
      assert.equal(online?.status, 'online')

      const workspaces = await fixture.broker.refreshWorkspaces(daemonSide.deviceId)
      assert.deepEqual(workspaces, WORKSPACES)
      // The controller-side sanitizer must preserve the archive flag; dropping
      // it makes the remote mirror's archive filter and unarchive action inert.
      assert.equal(workspaces.workspaces[0]?.sessions[0]?.archived, true)
      const stateWithWorkspaces = fixture.broker.state().devices.find(device => device.deviceId === daemonSide.deviceId)
      assert.equal(stateWithWorkspaces?.remoteWorkspaces?.length, 1)

      // Archive flows through the daemon RPC and then refreshes the listing.
      const archived = await fixture.broker.archiveSession(daemonSide.deviceId, 'session-x', true, true)
      assert.deepEqual(archived, WORKSPACES)
      const archiveCall = fixture.connected[0]?.rpcCalls.find(call => call.method === 'session.archive')
      assert.deepEqual(archiveCall?.params, { sessionId: 'session-x', stopActivity: true })

      const portal = await fixture.broker.openPortal(daemonSide.deviceId)
      assert.match(portal.url, /^http:\/\/127\.0\.0\.1:44444\//u)
      assert.equal(fixture.broker.state().portals.length, 1)
      const closed = await fixture.broker.closePortal(daemonSide.deviceId)
      assert.equal(closed.closed, true)
      assert.equal(fixture.broker.state().portals.length, 0)

      // A transient mesh loss keeps the portal alive so its capability URL can
      // be adopted by the reconnect instead of forcing the tab to be reopened.
      await fixture.broker.openPortal(daemonSide.deviceId)
      assert.equal(fixture.broker.state().portals.length, 1)
      fixture.connected[0]?.close()
      await waitFor(() => fixture.broker.state().devices
        .find(device => device.deviceId === daemonSide.deviceId)?.status !== 'online')
      assert.equal(fixture.broker.state().portals.length, 1)
    } finally {
      await fixture.cleanup()
    }
  })

  it('disconnects and reconnects a paired device', async () => {
    const fixture = await makeBroker()
    try {
      const daemonIdentity = generateDeviceIdentity({ name: 'Remote' })
      await fixture.store.upsertPeer('daemons', daemonRecord(daemonIdentity, [
        { k: 'direct', url: 'ws://192.0.2.9:45871/mesh' },
      ]))
      const connected = await fixture.broker.connectDevice(daemonIdentity.deviceId)
      assert.equal(connected.status, 'online')
      const disconnected = await fixture.broker.disconnectDevice(daemonIdentity.deviceId)
      assert.equal(disconnected.status, 'offline')
      assert.equal(fixture.connected[0]?.open, false)
    } finally {
      await fixture.cleanup()
    }
  })

  it('rejects an unknown device and a revoked one', async () => {
    const fixture = await makeBroker()
    try {
      await assert.rejects(
        () => fixture.broker.connectDevice('dm_unknown'),
        (error: unknown) => (error as { code?: string }).code === 'mesh/not-found',
      )
      const daemonIdentity = generateDeviceIdentity({ name: 'Remote' })
      await fixture.store.upsertPeer('daemons', daemonRecord(daemonIdentity, []))
      await fixture.broker.revokePeer(daemonIdentity.deviceId)
      await assert.rejects(
        () => fixture.broker.connectDevice(daemonIdentity.deviceId),
        (error: unknown) => (error as { code?: string }).code === 'mesh/revoked',
      )
      const revoked = fixture.broker.state().devices.find(device => device.deviceId === daemonIdentity.deviceId)
      assert.equal(revoked?.status, 'revoked')
      assert.equal(revoked?.revoked, true)
      const forgot = await fixture.broker.forgetPeer(daemonIdentity.deviceId)
      assert.equal(forgot.forgot, true)
    } finally {
      await fixture.cleanup()
    }
  })
})

describe('broker: settings and diagnostics', () => {
  it('reconfigures the direct listener and relay at runtime', async () => {
    const fixture = await makeBroker()
    try {
      const direct = await fixture.broker.configureDirect({ enabled: false })
      assert.equal(direct.enabled, false)
      assert.equal(fixture.broker.state().direct.enabled, false)

      const relay = await fixture.broker.configureRelay({
        endpoint: 'wss://relay.example.com/ws',
        enabled: true,
      })
      assert.equal(relay.configured, true)
      await flush()
      assert.equal(fixture.broker.state().relay.connected, true)
      assert.equal(fixture.broker.state().relay.endpoint, 'wss://relay.example.com/ws')
    } finally {
      await fixture.cleanup()
    }
  })

  it('reports diagnostics without any secret material', async () => {
    const fixture = await makeBroker()
    try {
      const created = await fixture.broker.createPairingTicket()
      const diagnostics = JSON.stringify(fixture.broker.diagnostics())
      assert.equal(diagnostics.includes(created.ticket.tok), false)
      assert.equal(diagnostics.includes(fixture.store.getIdentity().signSk), false)
      const audit = await fixture.broker.listAudit(10)
      assert.ok(Array.isArray(audit))
    } finally {
      await fixture.cleanup()
    }
  })

  it('closes inbound controller sessions when the controller is revoked', async () => {
    const fixture = await makeBroker()
    try {
      const controllerIdentity = generateDeviceIdentity({ name: 'Phone' })
      const descriptor: DeviceDescriptor = {
        deviceId: controllerIdentity.deviceId,
        name: controllerIdentity.name,
        platform: controllerIdentity.platform,
        signPk: controllerIdentity.signPk,
        dhPk: controllerIdentity.dhPk,
      }
      await fixture.store.upsertPeer('controllers', daemonRecord(descriptor, []))
      const session = new FakeMeshSession({ remote: descriptor })
      fixture.broker.noteInboundOpened(descriptor.deviceId, session)
      const online = fixture.broker.state().devices.find(device => device.deviceId === descriptor.deviceId)
      assert.equal(online?.status, 'online')

      await fixture.broker.revokePeer(descriptor.deviceId)

      assert.equal(session.open, false, 'revocation must close the inbound session')
      const revoked = fixture.broker.state().devices.find(device => device.deviceId === descriptor.deviceId)
      assert.equal(revoked?.status, 'revoked')
    } finally {
      await fixture.cleanup()
    }
  })
})

/** Persist a controller peer record with an explicit grant. */
function controllerRecord(descriptor: DeviceDescriptor, scope: PairingScope) {
  return { ...daemonRecord(descriptor, []), scope }
}

describe('broker: authorization model', () => {
  it('enforces view grants and workspace allowlists for controllers', async () => {
    const fixture = await makeBroker({ workspaceIds: ['ws-a', 'ws-b'] })
    try {
      const signal = new AbortController().signal
      const viewer = generateDeviceIdentity({ name: 'Viewer' })
      await fixture.store.upsertPeer('controllers', controllerRecord(viewer, {
        kind: 'view',
        workspaces: 'all',
        expiresAt: null,
      }))
      const viewHandlers = fixture.broker.createDaemonHandlers(viewer.deviceId)

      // Read-only RPCs stay available to a view grant.
      const info = await viewHandlers.rpc('info', {}, signal) as { protocol: number }
      assert.equal(info.protocol, 1)
      const viewed = await viewHandlers.rpc('workspaces.list', {}, signal) as WorkspacesResult
      assert.deepEqual(viewed.workspaces.map(workspace => workspace.id), ['ws-a', 'ws-b'])

      // Everything that can drive the device must be refused.
      for (const call of [
        () => viewHandlers.rpc('portal.prepare', {}, signal),
        () => viewHandlers.rpc('routes.list', {}, signal),
        () => viewHandlers.rpc('session.archive', { sessionId: 's1' }, signal),
        () => viewHandlers.rpc('session.unarchive', { sessionId: 's1' }, signal),
        () => viewHandlers.http({ method: 'GET', path: '/', headers: {} }, streamOf(), signal),
        () => viewHandlers.ws({ path: '/', headers: {} }, signal),
      ]) {
        await assert.rejects(call, (error: unknown) => (error as { code?: string }).code === 'mesh/unauthorized')
      }

      const limited = generateDeviceIdentity({ name: 'Limited' })
      await fixture.store.upsertPeer('controllers', controllerRecord(limited, {
        kind: 'control',
        workspaces: ['ws-a'],
        expiresAt: null,
      }))
      const limitedHandlers = fixture.broker.createDaemonHandlers(limited.deviceId)
      const allowed = await limitedHandlers.rpc('workspaces.list', { refresh: true }, signal) as WorkspacesResult
      assert.deepEqual(allowed.workspaces.map(workspace => workspace.id), ['ws-a'])
      // A portal exposes the whole origin, so it cannot be workspace-limited.
      await assert.rejects(
        () => limitedHandlers.rpc('portal.prepare', {}, signal),
        (error: unknown) => (error as { code?: string }).code === 'mesh/unauthorized',
      )
    } finally {
      await fixture.cleanup()
    }
  })

  it('rejects restricted pairing scopes instead of downgrading them', async () => {
    const fixture = await makeBroker()
    try {
      const created = await fixture.broker.createPairingTicket()
      const controller = generateDeviceIdentity({ name: 'Phone' })
      const outcome = await fixture.broker.beginPairToken(
        controller,
        created.ticket.tok,
        new Uint8Array(32).fill(2),
        '111-222',
      )
      assert.equal(outcome.kind, 'pair-approval-required')
      if (outcome.kind !== 'pair-approval-required') return

      for (const scope of [
        { kind: 'view', workspaces: 'all', expiresAt: null },
        { kind: 'control', workspaces: ['ws-a'], expiresAt: null },
      ] as const) {
        await assert.rejects(
          () => fixture.broker.approvePairing(outcome.requestId, scope),
          (error: unknown) => error instanceof PairingError && error.code === 'mesh/unsupported',
        )
        assert.equal(
          fixture.store.findPeer('controllers', controller.deviceId),
          undefined,
          'a rejected scope must not persist a controller record',
        )
      }
      // The request is still pending and a full grant can still approve it.
      assert.equal(fixture.broker.state().pendingPairings.length, 1)
      const approved = await fixture.broker.approvePairing(outcome.requestId)
      assert.equal(approved.approved, true)
      assert.equal(
        fixture.store.findPeer('controllers', controller.deviceId)?.scope.kind,
        'control',
      )
    } finally {
      await fixture.cleanup()
    }
  })

  it('refuses to re-pair a revoked controller until it is forgotten', async () => {
    const fixture = await makeBroker()
    try {
      const created = await fixture.broker.createPairingTicket()
      const controller = generateDeviceIdentity({ name: 'Phone' })
      await fixture.store.upsertPeer('controllers', {
        ...controllerRecord(controller, { kind: 'control', workspaces: 'all', expiresAt: null }),
        revokedAt: '2026-01-02T00:00:00.000Z',
      })

      await assert.rejects(
        () => fixture.broker.beginPairToken(
          controller,
          created.ticket.tok,
          new Uint8Array(32).fill(3),
          '333-444',
        ),
        (error: unknown) => error instanceof PairingError && error.code === 'mesh/revoked',
      )
      // The rejection happens before the one-time token is claimed.
      assert.equal(fixture.store.findPeer('controllers', controller.deviceId)?.revokedAt !== null, true)

      assert.equal((await fixture.broker.forgetPeer(controller.deviceId)).forgot, true)
      const outcome = await fixture.broker.beginPairToken(
        controller,
        created.ticket.tok,
        new Uint8Array(32).fill(3),
        '333-444',
      )
      assert.equal(outcome.kind, 'pair-approval-required')
    } finally {
      await fixture.cleanup()
    }
  })
})

describe('broker: inbound sessions', () => {
  it('exposes the pending SAS in the connecting controller-side view', async () => {
    const fixture = await makeBroker({
      sessionSas: '123-456',
      sessionPairing: { approval: 'pending' },
    })
    try {
      const daemonSide = generateDeviceIdentity({ name: 'Remote daemon' })
      const ticket = createPairingTicket({
        identity: daemonSide,
        endpoints: [{ k: 'direct', url: 'ws://192.0.2.1:45871/mesh' }],
        token: Buffer.alloc(32, 5).toString('base64url'),
        now: Date.now(),
      })
      const view = await fixture.broker.pairWithLink(ticket.link)
      assert.equal(view.status, 'connecting')
      await waitFor(() => fixture.broker.state().devices
        .find(device => device.deviceId === daemonSide.deviceId)?.sas === '123-456')
      const connecting = fixture.broker.state().devices.find(device => device.deviceId === daemonSide.deviceId)
      assert.equal(connecting?.status, 'connecting')
      assert.equal(connecting?.sas, '123-456')
    } finally {
      await fixture.cleanup()
    }
  })

  it('does not prune a first-contact pairing session that is still pending', async () => {
    const fixture = await makeBroker()
    try {
      const session = new FakeMeshSession({ pairing: { approval: 'pending' } })
      fixture.broker.noteInboundOpened('dm_pendingcontroller00001', session)
      prune(fixture.broker)
      assert.equal(session.open, true, 'a pending first pairing must survive the grant sweep')
    } finally {
      await fixture.cleanup()
    }
  })

  it('prunes a pending session once its controller is revoked', async () => {
    const fixture = await makeBroker()
    try {
      const controller = generateDeviceIdentity({ name: 'Phone' })
      await fixture.store.upsertPeer('controllers', {
        ...controllerRecord(controller, { kind: 'control', workspaces: 'all', expiresAt: null }),
        revokedAt: '2026-01-02T00:00:00.000Z',
      })
      const session = new FakeMeshSession({
        remote: controller,
        pairing: { approval: 'pending' },
      })
      fixture.broker.noteInboundOpened(controller.deviceId, session)
      prune(fixture.broker)
      assert.equal(session.open, false, 'revocation outranks a stale pending pairing state')
    } finally {
      await fixture.cleanup()
    }
  })

  it('prunes inbound sessions whose grant expired', async () => {
    const fixture = await makeBroker()
    try {
      const controller = generateDeviceIdentity({ name: 'Phone' })
      await fixture.store.upsertPeer('controllers', controllerRecord(controller, {
        kind: 'control',
        workspaces: 'all',
        expiresAt: Math.floor(Date.now() / 1000) - 60,
      }))
      const session = new FakeMeshSession({ remote: controller })
      fixture.broker.noteInboundOpened(controller.deviceId, session)
      prune(fixture.broker)
      assert.equal(session.open, false, 'an expired grant must close the established session')
    } finally {
      await fixture.cleanup()
    }
  })

  it('caps inbound sessions globally and per controller', async () => {
    const fixture = await makeBroker()
    try {
      assert.equal(fixture.broker.canAcceptInbound(), true)
      const controllerIds = Array.from(
        { length: Math.ceil(MAX_INBOUND_SESSIONS / MAX_INBOUND_SESSIONS_PER_CONTROLLER) },
        (_, index) => `dm_capcontroller${String(index).padStart(4, '0')}`,
      )
      for (const controllerId of controllerIds) {
        for (let index = 0; index < MAX_INBOUND_SESSIONS_PER_CONTROLLER; index += 1) {
          const session = new FakeMeshSession()
          fixture.broker.noteInboundOpened(controllerId, session)
          assert.equal(session.open, true, 'sessions below both caps are admitted')
        }
      }
      assert.equal(fixture.broker.canAcceptInbound(), false)

      const perController = new FakeMeshSession()
      fixture.broker.noteInboundOpened(controllerIds[0] as string, perController)
      assert.equal(perController.open, false, 'the per-controller cap closes the extra session')

      const total = new FakeMeshSession()
      fixture.broker.noteInboundOpened('dm_newcontroller000001', total)
      assert.equal(total.open, false, 'the global cap closes the extra session')
    } finally {
      await fixture.cleanup()
    }
  })

  it('closes inbound sessions when the controller is forgotten', async () => {
    const fixture = await makeBroker()
    try {
      const controller = generateDeviceIdentity({ name: 'Phone' })
      await fixture.store.upsertPeer('controllers', controllerRecord(controller, {
        kind: 'control',
        workspaces: 'all',
        expiresAt: null,
      }))
      const session = new FakeMeshSession({ remote: controller })
      fixture.broker.noteInboundOpened(controller.deviceId, session)
      assert.equal((await fixture.broker.forgetPeer(controller.deviceId)).forgot, true)
      assert.equal(session.open, false, 'forgetting a controller must close its inbound sessions')
    } finally {
      await fixture.cleanup()
    }
  })
})

describe('broker: pairing approval correctness (H2)', () => {
  it('does not approve when persisting the controller fails', async () => {
    const fixture = await makeBroker()
    try {
      const pending = await beginPendingRequest(fixture)
      const upsert = fixture.store.upsertPeer.bind(fixture.store)
      ;(fixture.store as unknown as { upsertPeer: typeof upsert }).upsertPeer = async () => {
        throw new Error('simulated disk failure')
      }
      try {
        await assert.rejects(
          () => fixture.broker.approvePairing(pending.requestId),
          /simulated disk failure/u,
        )
      } finally {
        ;(fixture.store as unknown as { upsertPeer: typeof upsert }).upsertPeer = upsert
      }
      assert.equal(fixture.store.findPeer('controllers', pending.controller.deviceId), undefined)
      assert.equal(fixture.pairing.getStatus(pending.requestId).state, 'pending')
      // The request was never approved, so it is still visible and deniable.
      assert.equal(fixture.broker.state().pendingPairings.length, 1)
      fixture.broker.denyPairing(pending.requestId)
    } finally {
      await fixture.cleanup()
    }
  })

  it('rolls the controller record back when a concurrent deny wins the race', async () => {
    const fixture = await makeBroker()
    try {
      const pending = await beginPendingRequest(fixture)
      const upsert = fixture.store.upsertPeer.bind(fixture.store)
      let denied = false
      ;(fixture.store as unknown as { upsertPeer: typeof upsert }).upsertPeer = async (kind, record) => {
        const result = await upsert(kind, record)
        if (!denied) {
          denied = true
          fixture.broker.denyPairing(pending.requestId)
        }
        return result
      }
      try {
        await assert.rejects(
          () => fixture.broker.approvePairing(pending.requestId),
          (error: unknown) => (error as { code?: string }).code === 'mesh/unauthorized',
        )
      } finally {
        ;(fixture.store as unknown as { upsertPeer: typeof upsert }).upsertPeer = upsert
      }
      assert.equal(denied, true)
      assert.equal(
        fixture.store.findPeer('controllers', pending.controller.deviceId),
        undefined,
        'an unapproved controller must not remain persisted',
      )
      assert.equal(fixture.broker.state().pendingPairings.length, 0)
      assert.deepEqual(await pending.decide, { approved: false })
    } finally {
      await fixture.cleanup()
    }
  })

  it('rolls back when the request timed out during persistence', async () => {
    const fixture = await makeBroker({ requestTtlMs: 100 })
    try {
      const pending = await beginPendingRequest(fixture)
      const upsert = fixture.store.upsertPeer.bind(fixture.store)
      ;(fixture.store as unknown as { upsertPeer: typeof upsert }).upsertPeer = async (kind, record) => {
        await new Promise(resolve => setTimeout(resolve, 200))
        return upsert(kind, record)
      }
      try {
        await assert.rejects(
          () => fixture.broker.approvePairing(pending.requestId),
          (error: unknown) => (error as { code?: string }).code === 'mesh/unauthorized',
        )
      } finally {
        ;(fixture.store as unknown as { upsertPeer: typeof upsert }).upsertPeer = upsert
      }
      assert.equal(fixture.store.findPeer('controllers', pending.controller.deviceId), undefined)
      assert.equal(fixture.pairing.getStatus(pending.requestId).state, 'denied')
      assert.deepEqual(await pending.decide, { approved: false })
    } finally {
      await fixture.cleanup()
    }
  })

  it('allows only one of two concurrent approvals and keeps the peer', async () => {
    const fixture = await makeBroker()
    try {
      const pending = await beginPendingRequest(fixture)
      const [first, second] = await Promise.allSettled([
        fixture.broker.approvePairing(pending.requestId),
        fixture.broker.approvePairing(pending.requestId),
      ])
      assert.equal(first.status, 'fulfilled')
      assert.equal(second.status, 'rejected')
      if (second.status === 'rejected') {
        assert.equal((second.reason as { code?: string }).code, 'mesh/unauthorized')
      }
      assert.ok(fixture.store.findPeer('controllers', pending.controller.deviceId))
      assert.deepEqual(await pending.decide, { approved: true })
    } finally {
      await fixture.cleanup()
    }
  })
})

describe('broker: first-contact terminal states (H3)', () => {
  it('cleans up the pinned peer and stops reconnecting when pairing is denied', async () => {
    const fixture = await makeBroker({
      sessionPairing: { approval: 'pending', requestId: 'req-denied' },
      rpc: method => (method === 'pair.status' ? { state: 'denied' } : { protocol: 1 }),
    })
    try {
      const daemonSide = generateDeviceIdentity({ name: 'Remote daemon' })
      const ticket = createPairingTicket({
        identity: daemonSide,
        endpoints: [{ k: 'direct', url: 'ws://192.0.2.1:45871/mesh' }],
        token: Buffer.alloc(32, 5).toString('base64url'),
        now: Date.now(),
      })
      const view = await fixture.broker.pairWithLink(ticket.link)
      assert.equal(view.status, 'connecting')
      await waitFor(() => fixture.store.findPeer('daemons', daemonSide.deviceId) === undefined)
      await waitFor(() => fixture.connected[0]?.open === false)
      assert.equal(
        fixture.broker.state().devices.some(device => device.deviceId === daemonSide.deviceId),
        false,
        'denied first contact must not remain visible as connecting',
      )
      // No automatic reconnect after the terminal failure (min backoff is 1 s).
      await new Promise(resolve => setTimeout(resolve, 1_200))
      assert.equal(fixture.connected.length, 1, 'a denied pairing must not dial again')
      const audit = await fixture.broker.listAudit(50)
      assert.ok(audit.some(entry => entry.action === 'session.closed' && entry.detail === 'pairing-denied'))
    } finally {
      await fixture.cleanup()
    }
  })

  it('cleans up and stays terminal when approval times out', async () => {
    const fixture = await makeBroker({
      pairingApprovalTimeoutMs: 25,
      sessionPairing: { approval: 'pending', requestId: 'req-timeout' },
      rpc: method => (method === 'pair.status' ? { state: 'pending' } : { protocol: 1 }),
    })
    try {
      const daemonSide = generateDeviceIdentity({ name: 'Remote daemon' })
      const ticket = createPairingTicket({
        identity: daemonSide,
        endpoints: [{ k: 'direct', url: 'ws://192.0.2.1:45871/mesh' }],
        token: Buffer.alloc(32, 6).toString('base64url'),
        now: Date.now(),
      })
      await fixture.broker.pairWithLink(ticket.link)
      await waitFor(() => fixture.connected[0]?.open === false, 3_000)
      await waitFor(() => fixture.store.findPeer('daemons', daemonSide.deviceId) === undefined)
      assert.equal(
        fixture.broker.state().devices.some(device => device.deviceId === daemonSide.deviceId),
        false,
      )
      await new Promise(resolve => setTimeout(resolve, 1_200))
      assert.equal(fixture.connected.length, 1, 'a timed-out pairing must not dial again')
      const audit = await fixture.broker.listAudit(50)
      assert.ok(audit.some(entry => entry.action === 'session.closed' && entry.detail === 'pairing-timeout'))
    } finally {
      await fixture.cleanup()
    }
  })
})

describe('broker: connection generations (H4/H5)', () => {
  it('single-flights concurrent connectDevice calls', async () => {
    const gate = deferred()
    let connectorCalls = 0
    const fixture = await makeBroker({
      connectDelay: async () => {
        connectorCalls += 1
        await gate.promise
      },
    })
    try {
      const daemonIdentity = generateDeviceIdentity({ name: 'Remote' })
      await fixture.store.upsertPeer('daemons', daemonRecord(daemonIdentity, [
        { k: 'direct', url: 'ws://192.0.2.9:45871/mesh' },
      ]))
      const first = fixture.broker.connectDevice(daemonIdentity.deviceId)
      const second = fixture.broker.connectDevice(daemonIdentity.deviceId)
      await waitFor(() => connectorCalls === 1)
      gate.resolve()
      const [firstView, secondView] = await Promise.all([first, second])
      assert.equal(connectorCalls, 1, 'duplicate connects must share one attempt')
      assert.equal(fixture.connected.length, 1)
      assert.equal(firstView.status, 'online')
      assert.equal(secondView.status, 'online')
    } finally {
      await fixture.cleanup()
    }
  })

  it('supersedes an in-flight pairWithLink and closes its late session', async () => {
    const firstGate = deferred()
    const secondGate = deferred()
    let connectorCalls = 0
    const fixture = await makeBroker({
      connectDelay: async () => {
        connectorCalls += 1
        await (connectorCalls === 1 ? firstGate.promise : secondGate.promise)
      },
    })
    try {
      const daemonSide = generateDeviceIdentity({ name: 'Remote daemon' })
      const ticket = createPairingTicket({
        identity: daemonSide,
        endpoints: [{ k: 'direct', url: 'ws://192.0.2.1:45871/mesh' }],
        token: Buffer.alloc(32, 7).toString('base64url'),
        now: Date.now(),
      })
      await fixture.broker.pairWithLink(ticket.link)
      await waitFor(() => connectorCalls === 1)
      await fixture.broker.pairWithLink(ticket.link)
      await waitFor(() => connectorCalls === 2)
      firstGate.resolve()
      secondGate.resolve()
      await waitFor(() => fixture.broker.state().devices
        .find(device => device.deviceId === daemonSide.deviceId)?.status === 'online')
      assert.equal(fixture.connected.length, 2)
      assert.equal(fixture.connected[0]?.open, false, 'the superseded session must be closed')
      assert.equal(fixture.connected[1]?.open, true, 'only the current generation stays live')
    } finally {
      await fixture.cleanup()
    }
  })

  it('closes the previous session when a newer one is adopted', async () => {
    const fixture = await makeBroker()
    try {
      const daemonIdentity = generateDeviceIdentity({ name: 'Remote' })
      await fixture.store.upsertPeer('daemons', daemonRecord(daemonIdentity, [
        { k: 'direct', url: 'ws://192.0.2.9:45871/mesh' },
      ]))
      await fixture.broker.connectDevice(daemonIdentity.deviceId)
      assert.equal(fixture.connected.length, 1)
      const ticket = createPairingTicket({
        identity: daemonIdentity,
        endpoints: [{ k: 'direct', url: 'ws://192.0.2.9:45871/mesh' }],
        token: Buffer.alloc(32, 8).toString('base64url'),
        now: Date.now(),
      })
      await fixture.broker.pairWithLink(ticket.link)
      await waitFor(() => fixture.connected.length === 2)
      await waitFor(() => fixture.connected[1]?.open === true)
      assert.equal(fixture.connected[0]?.open, false, 'adopting a new session must close the old one')
    } finally {
      await fixture.cleanup()
    }
  })

  it('discards a handshake that completes after forgetPeer', async () => {
    const gate = deferred()
    let observedSignal: AbortSignal | undefined
    let connectorCalls = 0
    const fixture = await makeBroker({
      connectDelay: async (connectOptions) => {
        connectorCalls += 1
        observedSignal = connectOptions.signal
        await gate.promise
      },
    })
    try {
      const daemonIdentity = generateDeviceIdentity({ name: 'Remote' })
      await fixture.store.upsertPeer('daemons', daemonRecord(daemonIdentity, [
        { k: 'direct', url: 'ws://192.0.2.9:45871/mesh' },
      ]))
      const connecting = fixture.broker.connectDevice(daemonIdentity.deviceId)
      await waitFor(() => connectorCalls === 1)
      assert.equal((await fixture.broker.forgetPeer(daemonIdentity.deviceId)).forgot, true)
      assert.equal(observedSignal?.aborted, true, 'forget must abort the in-flight dial')
      gate.resolve()
      await connecting.catch(() => undefined)
      await waitFor(() => fixture.connected.length === 1)
      assert.equal(fixture.connected[0]?.open, false, 'a late handshake must not stay connected')
      assert.equal(fixture.store.findPeer('daemons', daemonIdentity.deviceId), undefined)
      assert.equal(
        fixture.broker.state().devices.some(device => device.deviceId === daemonIdentity.deviceId),
        false,
      )
    } finally {
      await fixture.cleanup()
    }
  })

  it('keeps the device offline when a handshake completes after disconnectDevice', async () => {
    const gate = deferred()
    let connectorCalls = 0
    const fixture = await makeBroker({
      connectDelay: async () => {
        connectorCalls += 1
        await gate.promise
      },
    })
    try {
      const daemonIdentity = generateDeviceIdentity({ name: 'Remote' })
      await fixture.store.upsertPeer('daemons', daemonRecord(daemonIdentity, [
        { k: 'direct', url: 'ws://192.0.2.9:45871/mesh' },
      ]))
      const connecting = fixture.broker.connectDevice(daemonIdentity.deviceId)
      await waitFor(() => connectorCalls === 1)
      const disconnected = await fixture.broker.disconnectDevice(daemonIdentity.deviceId)
      assert.equal(disconnected.status, 'offline')
      gate.resolve()
      await connecting.catch(() => undefined)
      await new Promise(resolve => setTimeout(resolve, 100))
      assert.equal(fixture.connected[0]?.open, false, 'disconnect must win against the late handshake')
      const view = fixture.broker.state().devices.find(device => device.deviceId === daemonIdentity.deviceId)
      assert.equal(view?.status, 'offline')
    } finally {
      await fixture.cleanup()
    }
  })

  it('keeps a revoked device closed when a handshake completes after revokePeer', async () => {
    const gate = deferred()
    let connectorCalls = 0
    const fixture = await makeBroker({
      connectDelay: async () => {
        connectorCalls += 1
        await gate.promise
      },
    })
    try {
      const daemonIdentity = generateDeviceIdentity({ name: 'Remote' })
      await fixture.store.upsertPeer('daemons', daemonRecord(daemonIdentity, [
        { k: 'direct', url: 'ws://192.0.2.9:45871/mesh' },
      ]))
      const connecting = fixture.broker.connectDevice(daemonIdentity.deviceId)
      await waitFor(() => connectorCalls === 1)
      const revoked = await fixture.broker.revokePeer(daemonIdentity.deviceId)
      assert.equal(revoked.status, 'revoked')
      gate.resolve()
      await connecting.catch(() => undefined)
      await waitFor(() => fixture.connected.length === 1)
      assert.equal(fixture.connected[0]?.open, false)
      const view = fixture.broker.state().devices.find(device => device.deviceId === daemonIdentity.deviceId)
      assert.equal(view?.status, 'revoked')
    } finally {
      await fixture.cleanup()
    }
  })
})

describe('broker: revoke/forget cancel pending pairing (M8)', () => {
  it('cancels a pending request on revoke so it can no longer be approved', async () => {
    const fixture = await makeBroker()
    try {
      const controller = generateDeviceIdentity({ name: 'Phone' })
      await fixture.store.upsertPeer('controllers', controllerRecord(controller, {
        kind: 'control',
        workspaces: 'all',
        expiresAt: null,
      }))
      const created = await fixture.broker.createPairingTicket()
      const outcome = await fixture.broker.beginPairToken(
        controller,
        created.ticket.tok,
        new Uint8Array(32).fill(9),
        '999-000',
      )
      assert.equal(outcome.kind, 'pair-approval-required')
      if (outcome.kind !== 'pair-approval-required') return
      assert.equal(fixture.broker.state().pendingPairings.length, 1)

      await fixture.broker.revokePeer(controller.deviceId)

      assert.equal(fixture.broker.state().pendingPairings.length, 0)
      await assert.rejects(
        () => fixture.broker.approvePairing(outcome.requestId),
        (error: unknown) => {
          const code = (error as { code?: string }).code
          return code === 'mesh/unauthorized' || code === 'mesh/not-found'
        },
      )
      assert.notEqual(fixture.store.findPeer('controllers', controller.deviceId)?.revokedAt, null)
      assert.deepEqual(await outcome.decide, { approved: false })
    } finally {
      await fixture.cleanup()
    }
  })

  it('cancels a pending request on forget so it cannot recreate the peer', async () => {
    const fixture = await makeBroker()
    try {
      const controller = generateDeviceIdentity({ name: 'Phone' })
      await fixture.store.upsertPeer('controllers', controllerRecord(controller, {
        kind: 'control',
        workspaces: 'all',
        expiresAt: null,
      }))
      const created = await fixture.broker.createPairingTicket()
      const outcome = await fixture.broker.beginPairToken(
        controller,
        created.ticket.tok,
        new Uint8Array(32).fill(10),
        '888-111',
      )
      assert.equal(outcome.kind, 'pair-approval-required')
      if (outcome.kind !== 'pair-approval-required') return

      assert.equal((await fixture.broker.forgetPeer(controller.deviceId)).forgot, true)
      assert.equal(fixture.broker.state().pendingPairings.length, 0)
      await assert.rejects(
        () => fixture.broker.approvePairing(outcome.requestId),
        (error: unknown) => {
          const code = (error as { code?: string }).code
          return code === 'mesh/unauthorized' || code === 'mesh/not-found'
        },
      )
      assert.equal(fixture.store.findPeer('controllers', controller.deviceId), undefined)
      assert.deepEqual(await outcome.decide, { approved: false })
    } finally {
      await fixture.cleanup()
    }
  })
})

describe('broker: reconnect, concurrency and rollback regressions', () => {
  it('updates relay.connected back to true when the relay reconnects', async () => {
    const temp = await makeTempDir()
    const store = await MeshStore.open({ home: temp.dir })
    const pairing = new PairingService({ identity: store.getIdentity(), store })
    await pairing.init()
    let connectedFlag = true
    const connectListeners: Array<() => void> = []
    const disconnectListeners: Array<(info: { local?: boolean }) => void> = []
    const broker = new DeviceMeshBroker({
      store,
      pairing,
      workspaces: new WorkspaceProvider({ getService: () => undefined }),
      portalDaemon: new PortalDaemon({ origin: 'http://127.0.0.1:1', getService: () => undefined }),
      factories: {
        startRelayDaemon: async (): Promise<RelayDaemon> => ({
          ready: Promise.resolve(),
          onClient: () => () => {},
          onConnect: (listener) => {
            connectListeners.push(listener)
            return () => {}
          },
          onDisconnect: (listener) => {
            disconnectListeners.push(listener)
            return () => {}
          },
          get connected() {
            return connectedFlag
          },
          close: async () => { connectedFlag = false },
        }),
      },
    })
    await broker.start()
    try {
      await broker.configureRelay({ endpoint: 'wss://relay.example.com/ws', enabled: true })
      await flush()
      assert.equal(broker.state().relay.connected, true)
      connectedFlag = false
      for (const listener of disconnectListeners) listener({ local: false })
      assert.equal(broker.state().relay.connected, false)
      connectedFlag = true
      for (const listener of connectListeners) listener()
      assert.equal(broker.state().relay.connected, true)
      assert.equal((broker.diagnostics().relay as { connected: boolean }).connected, true)
    } finally {
      await broker.stop()
      await temp.cleanup()
    }
  })

  it('single-flights concurrent openPortal and closes the portal if revoked mid-open', async () => {
    const temp = await makeTempDir()
    const store = await MeshStore.open({ home: temp.dir })
    const pairing = new PairingService({ identity: store.getIdentity(), store })
    await pairing.init()
    let openCalls = 0
    let closeCalls = 0
    const gate = deferred()
    const broker = new DeviceMeshBroker({
      store,
      pairing,
      workspaces: new WorkspaceProvider({ getService: () => undefined }),
      portalDaemon: new PortalDaemon({ origin: 'http://127.0.0.1:1', getService: () => undefined }),
      factories: {
        connectDirect: async () => new FakeTransport('direct'),
      },
      connector: {
        connect: async () => ({
          session: new FakeMeshSession({}, method => (method === 'info' ? { protocol: 1 } : {})),
        }),
      },
      portal: {
        open: async (portalOptions) => {
          openCalls += 1
          await gate.promise
          const controller = fakePortalController(portalOptions.deviceId) as unknown as PortalController
          const origClose = controller.close.bind(controller)
          controller.close = async () => {
            closeCalls += 1
            await origClose()
          }
          return controller
        },
      },
    })
    await broker.start()
    try {
      const daemonIdentity = generateDeviceIdentity({ name: 'PortalPeer' })
      await store.upsertPeer('daemons', daemonRecord(daemonIdentity, [{ k: 'direct', url: 'ws://192.0.2.9:45871/mesh' }]))
      await broker.connectDevice(daemonIdentity.deviceId)

      const first = broker.openPortal(daemonIdentity.deviceId)
      const second = broker.openPortal(daemonIdentity.deviceId)
      await waitFor(() => openCalls === 1)
      await broker.revokePeer(daemonIdentity.deviceId)
      gate.resolve()
      await assert.rejects(first, (error: unknown) => (error as { code?: string }).code === 'mesh/revoked')
      await assert.rejects(second, (error: unknown) => (error as { code?: string }).code === 'mesh/revoked')
      assert.equal(openCalls, 1, 'concurrent openPortal calls must share one in-flight open')
      assert.equal(closeCalls, 1, 'portal opened after revocation must be closed immediately')
      assert.equal(broker.state().portals.length, 0)
    } finally {
      await broker.stop()
      await temp.cleanup()
    }
  })

  it('bounds pre-auth inbound handshakes via tryReserveInbound', async () => {
    const fixture = await makeBroker()
    try {
      const releases: Array<() => void> = []
      for (let i = 0; i < MAX_INBOUND_SESSIONS; i += 1) {
        const release = fixture.broker.tryReserveInbound()
        assert.ok(release, `reservation ${i} should succeed`)
        releases.push(release)
      }
      assert.equal(fixture.broker.canAcceptInbound(), false)
      assert.equal(fixture.broker.tryReserveInbound(), undefined)
      releases.pop()?.()
      assert.equal(fixture.broker.canAcceptInbound(), true)
      for (const release of releases) release()
    } finally {
      await fixture.cleanup()
    }
  })

  it('rolls back a newly pinned daemon when first-contact pairing fails on all endpoints', async () => {
    const temp = await makeTempDir()
    const store = await MeshStore.open({ home: temp.dir })
    const pairing = new PairingService({ identity: store.getIdentity(), store })
    await pairing.init()
    const broker = new DeviceMeshBroker({
      store,
      pairing,
      workspaces: new WorkspaceProvider({ getService: () => undefined }),
      portalDaemon: new PortalDaemon({ origin: 'http://127.0.0.1:1', getService: () => undefined }),
      factories: {
        connectDirect: async () => {
          throw new Error('ECONNREFUSED')
        },
      },
      connector: {
        connect: async () => ({ session: new FakeMeshSession() }),
      },
    })
    await broker.start()
    try {
      const daemonSide = generateDeviceIdentity({ name: 'Unreachable' })
      const ticket = createPairingTicket({
        identity: daemonSide,
        endpoints: [{ k: 'direct', url: 'ws://192.0.2.99:45871/mesh' }],
        token: Buffer.alloc(32, 11).toString('base64url'),
        now: Date.now(),
      })
      await broker.pairWithLink(ticket.link)
      await waitFor(() => store.findPeer('daemons', daemonSide.deviceId) === undefined)
      assert.equal(
        broker.state().devices.some(device => device.deviceId === daemonSide.deviceId),
        false,
        'unreachable first-contact daemon must not stay persisted in peers.json',
      )
    } finally {
      await broker.stop()
      await temp.cleanup()
    }
  })

  it('does not let a superseded first-contact failure roll back a newer pairWithLink', async () => {
    const temp = await makeTempDir()
    const store = await MeshStore.open({ home: temp.dir })
    const pairing = new PairingService({ identity: store.getIdentity(), store })
    await pairing.init()
    let failFirst!: (error: Error) => void
    let dialCalls = 0
    const liveSession = new FakeMeshSession()
    const broker = new DeviceMeshBroker({
      store,
      pairing,
      workspaces: new WorkspaceProvider({ getService: () => undefined }),
      portalDaemon: new PortalDaemon({ origin: 'http://127.0.0.1:1', getService: () => undefined }),
      factories: {
        connectDirect: async () => {
          dialCalls += 1
          if (dialCalls === 1) {
            return await new Promise<FakeTransport>((_resolve, reject) => {
              failFirst = reject
            })
          }
          return new FakeTransport('direct')
        },
      },
      connector: {
        connect: async () => ({ session: liveSession }),
      },
    })
    await broker.start()
    try {
      const daemonSide = generateDeviceIdentity({ name: 'Retried' })
      const ticket1 = createPairingTicket({
        identity: daemonSide,
        endpoints: [{ k: 'direct', url: 'ws://192.0.2.10:45871/mesh' }],
        token: Buffer.alloc(32, 12).toString('base64url'),
        now: Date.now(),
      })
      const ticket2 = createPairingTicket({
        identity: daemonSide,
        endpoints: [{ k: 'direct', url: 'ws://192.0.2.11:45871/mesh' }],
        token: Buffer.alloc(32, 13).toString('base64url'),
        now: Date.now(),
      })
      await broker.pairWithLink(ticket1.link)
      await waitFor(() => dialCalls === 1)
      await broker.pairWithLink(ticket2.link)
      failFirst(new Error('ECONNREFUSED'))
      await waitFor(() => broker.state().devices.find(device => device.deviceId === daemonSide.deviceId)?.status === 'online')
      assert.ok(store.findPeer('daemons', daemonSide.deviceId), 'newer pairing must survive superseded rollback')
    } finally {
      liveSession.close()
      await broker.stop()
      await temp.cleanup()
    }
  })

  it('does not let a failed re-pairing rollback resurrect a revoked or forgotten daemon', async () => {
    const temp = await makeTempDir()
    const store = await MeshStore.open({ home: temp.dir })
    const pairing = new PairingService({ identity: store.getIdentity(), store })
    await pairing.init()
    const daemonSide = generateDeviceIdentity({ name: 'Existing' })
    await store.upsertPeer('daemons', {
      deviceId: daemonSide.deviceId,
      name: daemonSide.name,
      platform: daemonSide.platform,
      signPk: daemonSide.signPk,
      dhPk: daemonSide.dhPk,
      scope: { kind: 'control', workspaces: 'all', expiresAt: null },
      pairedAt: '2026-01-01T00:00:00.000Z',
      lastSeenAt: '2026-01-01T00:00:00.000Z',
      revokedAt: null,
      endpoints: [{ k: 'direct', url: 'ws://192.0.2.1:45871/mesh' }],
    })
    let failDial!: (error: Error) => void
    const broker = new DeviceMeshBroker({
      store,
      pairing,
      workspaces: new WorkspaceProvider({ getService: () => undefined }),
      portalDaemon: new PortalDaemon({ origin: 'http://127.0.0.1:1', getService: () => undefined }),
      factories: {
        connectDirect: async () => await new Promise<FakeTransport>((_resolve, reject) => {
          failDial = reject
        }),
      },
      connector: {
        connect: async () => ({ session: new FakeMeshSession() }),
      },
    })
    await broker.start()
    try {
      const ticket = createPairingTicket({
        identity: daemonSide,
        endpoints: [{ k: 'direct', url: 'ws://192.0.2.2:45871/mesh' }],
        token: Buffer.alloc(32, 14).toString('base64url'),
        now: Date.now(),
      })
      await broker.pairWithLink(ticket.link)
      await waitFor(() => typeof failDial === 'function')
      await broker.revokePeer(daemonSide.deviceId)
      failDial(new Error('ECONNREFUSED'))
      await flush(10)
      assert.notEqual(
        store.findPeer('daemons', daemonSide.deviceId)?.revokedAt,
        null,
        'revoked daemon must remain revoked after failed re-pairing rollback',
      )
    } finally {
      await broker.stop()
      await temp.cleanup()
    }
  })
})

/** Invoke the broker's private 30 s sweep directly (timers are not faked here). */
function prune(broker: DeviceMeshBroker): void {
  ;(broker as unknown as { pruneInboundSessions(): void }).pruneInboundSessions()
}

/** One direct endpoint for a peer record, so reconnects have something to dial. */
function oneEndpoint(descriptor: DeviceDescriptor) {
  return daemonRecord(descriptor, [{ k: 'direct', url: 'ws://192.0.2.20:45871/mesh' }])
}

/** Isolate one runtime's connection state for stall injection in tests. */
function runtimeState(broker: DeviceMeshBroker, deviceId: string) {
  const internals = broker as unknown as {
    daemons: Map<string, {
      session: unknown
      status: string
      reconnectTimer: unknown
      connecting: unknown
      reconnectAttempt: number
      pairingTerminal: boolean
      manualDisconnect: boolean
    }>
  }
  const runtime = internals.daemons.get(deviceId)
  assert.ok(runtime !== undefined, 'runtime should exist once the device was connected')
  return runtime
}

interface ConnectionDiagnostics {
  readonly deviceId: string
  readonly reconnectAttempt: number
  readonly heartbeatFailures: number
  readonly lastClose: { readonly code: number | null; readonly local: boolean; readonly at: string | null } | null
}

/** Public diagnostics for one controller connection (preferred over private state). */
function connectionDiagnostics(broker: DeviceMeshBroker, deviceId: string): ConnectionDiagnostics {
  const diagnostics = broker.diagnostics() as { connections: ConnectionDiagnostics[] }
  const entry = diagnostics.connections.find(item => item.deviceId === deviceId)
  assert.ok(entry !== undefined, 'diagnostics should list the connection')
  return entry
}

describe('broker: connection supervision and liveness watchdogs', () => {
  it('reconnects after a session closes without user action (baseline)', async () => {
    // The pre-existing close hook schedules this reconnect; the supervisor's own
    // path is covered by the "stranded" test below.
    const fixture = await makeBroker({ sessionPingIntervalMs: 20 })
    try {
      const daemonSide = generateDeviceIdentity({ name: 'Remote' })
      await fixture.store.upsertPeer('daemons', oneEndpoint(daemonSide))
      const connected = await fixture.broker.connectDevice(daemonSide.deviceId)
      assert.equal(connected.status, 'online')
      fixture.connected[0]?.close()
      await waitFor(() => fixture.connected.length >= 2, 5_000)
      await waitFor(() => fixture.broker.state().devices
        .find(device => device.deviceId === daemonSide.deviceId)?.status === 'online', 2_000)
    } finally {
      await fixture.cleanup()
    }
  })

  it('force-closes a session that stops answering heartbeats and reconnects', async () => {
    const fixture = await makeBroker({
      sessionPingIntervalMs: 10,
      heartbeatDeadAfter: 2,
      ping: async () => {
        throw new Error('websocket is wedged')
      },
    })
    try {
      const daemonSide = generateDeviceIdentity({ name: 'Remote' })
      await fixture.store.upsertPeer('daemons', oneEndpoint(daemonSide))
      await fixture.broker.connectDevice(daemonSide.deviceId)
      assert.equal(fixture.connected.length, 1)
      // A wedged multiplexer never emits a transport close; only the heartbeat
      // watchdog can discover it.
      await waitFor(() => fixture.connected[0]?.open === false, 3_000)
      // The forced close is finalized through the normal close path: it is
      // audited with the watchdog cause and the reconnect is scheduled.
      await waitForAsync(async () => (await fixture.broker.listAudit(30))
        .some(entry => entry.action === 'session.closed' && entry.detail === 'heartbeat-timeout'))
      // A watchdog close has no carrier code, so a stale one from an older
      // session must not be attributed to it.
      assert.equal(connectionDiagnostics(fixture.broker, daemonSide.deviceId).lastClose, null)
      await waitFor(() => fixture.connected.length >= 2, 5_000)
    } finally {
      await fixture.cleanup()
    }
  })

  it('treats a missed heartbeat as advisory until the threshold is reached', async () => {
    let pings = 0
    let misses = 2
    const fixture = await makeBroker({
      sessionPingIntervalMs: 10,
      ping: async () => {
        pings += 1
        if (misses > 0) {
          misses -= 1
          throw new Error('transient heartbeat miss')
        }
        return Date.now()
      },
    })
    try {
      const daemonSide = generateDeviceIdentity({ name: 'Remote' })
      await fixture.store.upsertPeer('daemons', oneEndpoint(daemonSide))
      await fixture.broker.connectDevice(daemonSide.deviceId)
      // Two misses, then a successful heartbeat: below the threshold nothing
      // may close, and the failures reset.
      await waitFor(() => pings >= 3, 3_000)
      assert.equal(fixture.connected[0]?.open, true, 'two misses must not close the session')
      await waitFor(() => connectionDiagnostics(fixture.broker, daemonSide.deviceId).heartbeatFailures === 0, 2_000)
      const audit = await fixture.broker.listAudit(30)
      assert.equal(
        audit.some(entry => entry.action === 'session.closed'),
        false,
        'a recovered miss must not be audited as a close',
      )
    } finally {
      await fixture.cleanup()
    }
  })

  it('never reconnects a device the user disconnected manually', async () => {
    const fixture = await makeBroker({ sessionPingIntervalMs: 20 })
    try {
      const daemonSide = generateDeviceIdentity({ name: 'Remote' })
      await fixture.store.upsertPeer('daemons', oneEndpoint(daemonSide))
      await fixture.broker.connectDevice(daemonSide.deviceId)
      assert.equal(fixture.connected.length, 1)
      await fixture.broker.disconnectDevice(daemonSide.deviceId)
      // ~15 supervision ticks
      await new Promise(resolve => setTimeout(resolve, 300))
      assert.equal(fixture.connected.length, 1, 'manual disconnect must stay disconnected')
      const view = fixture.broker.state().devices.find(device => device.deviceId === daemonSide.deviceId)
      assert.equal(view?.status, 'offline')
    } finally {
      await fixture.cleanup()
    }
  })

  it('rolls back a pending first-contact when the heartbeat watchdog closes it', async () => {
    const fixture = await makeBroker({
      sessionPingIntervalMs: 10,
      heartbeatDeadAfter: 2,
      pairingApprovalTimeoutMs: 60_000,
      sessionPairing: { approval: 'pending', requestId: 'req-heartbeat' },
      rpc: method => (method === 'pair.status' ? { state: 'pending' } : { protocol: 1 }),
      ping: async () => {
        throw new Error('websocket is wedged')
      },
    })
    try {
      const daemonSide = generateDeviceIdentity({ name: 'Remote daemon' })
      const ticket = createPairingTicket({
        identity: daemonSide,
        endpoints: [{ k: 'direct', url: 'ws://192.0.2.1:45871/mesh' }],
        token: Buffer.alloc(32, 11).toString('base64url'),
        now: Date.now(),
      })
      await fixture.broker.pairWithLink(ticket.link)
      await waitForAsync(async () => (await fixture.broker.listAudit(30))
        .some(entry => entry.action === 'session.closed' && entry.detail === 'pairing-closed'), 4_000)
      // The pinned record is rolled back and the device disappears: a forced
      // close during first contact must reach H3's terminal cleanup.
      assert.equal(fixture.store.findPeer('daemons', daemonSide.deviceId), undefined)
      assert.equal(
        fixture.broker.state().devices.some(device => device.deviceId === daemonSide.deviceId),
        false,
      )
    } finally {
      await fixture.cleanup()
    }
  })

  it('recovers a device stranded without a session or a reconnect timer', async () => {
    const fixture = await makeBroker({ sessionPingIntervalMs: 20 })
    try {
      const daemonSide = generateDeviceIdentity({ name: 'Remote' })
      await fixture.store.upsertPeer('daemons', oneEndpoint(daemonSide))
      await fixture.broker.connectDevice(daemonSide.deviceId)
      assert.equal(fixture.connected.length, 1)
      // Reproduce the field stall: the runtime still points at a session that is
      // gone and nothing scheduled a reconnect. Without the watchdog this
      // survives until the DSH process restarts.
      const runtime = runtimeState(fixture.broker, daemonSide.deviceId)
      runtime.session = undefined
      runtime.reconnectTimer = undefined
      runtime.connecting = undefined
      await waitFor(() => fixture.connected.length >= 2, 5_000)
      await waitFor(() => fixture.broker.state().devices
        .find(device => device.deviceId === daemonSide.deviceId)?.status === 'online', 2_000)
    } finally {
      await fixture.cleanup()
    }
  })

  it('keeps escalating the backoff while sessions die immediately, and resets it once one is stable', async () => {
    // A long ping interval means no success can reset the counter inside the
    // window; a flapping link must not reconnect every second.
    const flapping = await makeBroker({ sessionPingIntervalMs: 60_000 })
    try {
      const daemonSide = generateDeviceIdentity({ name: 'Remote' })
      await flapping.store.upsertPeer('daemons', oneEndpoint(daemonSide))
      await flapping.broker.connectDevice(daemonSide.deviceId)
      flapping.connected[0]?.close()
      await waitFor(() => flapping.connected.length >= 2, 5_000)
      assert.equal(connectionDiagnostics(flapping.broker, daemonSide.deviceId).reconnectAttempt, 1)
      flapping.connected[1]?.close()
      await waitFor(() => flapping.connected.length >= 3, 5_000)
      assert.equal(connectionDiagnostics(flapping.broker, daemonSide.deviceId).reconnectAttempt, 2)
    } finally {
      await flapping.cleanup()
    }

    // A session that answers a heartbeat is healthy: the next drop gets the
    // short delay again instead of inheriting an ever-growing backoff.
    const stable = await makeBroker({ sessionPingIntervalMs: 20 })
    try {
      const daemonSide = generateDeviceIdentity({ name: 'Remote stable' })
      await stable.store.upsertPeer('daemons', oneEndpoint(daemonSide))
      await stable.broker.connectDevice(daemonSide.deviceId)
      stable.connected[0]?.close()
      await waitFor(() => stable.connected.length >= 2, 5_000)
      await waitFor(() => connectionDiagnostics(stable.broker, daemonSide.deviceId).reconnectAttempt === 0, 3_000)
    } finally {
      await stable.cleanup()
    }
  })

  it('records the carrier close code in the audit and diagnostics without the reason', async () => {
    const transports: MeshTransport[] = []
    const sessions: FakeMeshSession[] = []
    const fixture = await makeBroker({
      connector: {
        async connect(connectOptions: ControllerConnectOptions): Promise<{ session: MeshSession }> {
          const transport = connectOptions.transport
          transports.push(transport)
          const session = new FakeMeshSession()
          sessions.push(session)
          // Mirror the real channel: subscribe after the broker registered its
          // own listener, then end the session when the carrier dies.
          transport.onClose(() => {
            session.close()
          })
          return { session }
        },
      },
    })
    try {
      const daemonSide = generateDeviceIdentity({ name: 'Remote' })
      await fixture.store.upsertPeer('daemons', oneEndpoint(daemonSide))
      await fixture.broker.connectDevice(daemonSide.deviceId)
      assert.equal(transports.length, 1)
      transports[0]?.close(1006, 'relay close reason that must stay in the log')
      await waitFor(() => sessions[0]?.open === false, 2_000)
      await waitForAsync(async () => (await fixture.broker.listAudit(50))
        .some(entry => entry.action === 'session.closed' && entry.detail === 'disconnected:1006'))
      const connection = connectionDiagnostics(fixture.broker, daemonSide.deviceId)
      assert.equal(connection.lastClose?.code, 1006)
      assert.equal(typeof connection.lastClose?.at, 'string')
      // The peer-provided reason is never exposed in diagnostics.
      assert.equal(JSON.stringify(connection.lastClose).includes('must stay in the log'), false)
    } finally {
      await fixture.cleanup()
    }
  })

  it('keeps a restored pairing offline after a denied re-pairing instead of reconnecting it', async () => {
    const fixture = await makeBroker({
      sessionPingIntervalMs: 20,
      sessionPairing: { approval: 'pending', requestId: 'req-denied' },
      rpc: method => (method === 'pair.status' ? { state: 'denied' } : { protocol: 1 }),
    })
    try {
      const daemonSide = generateDeviceIdentity({ name: 'Remote daemon' })
      // The device is already paired; the user then tries to pair it again.
      await fixture.store.upsertPeer('daemons', oneEndpoint(daemonSide))
      const ticket = createPairingTicket({
        identity: daemonSide,
        endpoints: [{ k: 'direct', url: 'ws://192.0.2.1:45871/mesh' }],
        token: Buffer.alloc(32, 5).toString('base64url'),
        now: Date.now(),
      })
      await fixture.broker.pairWithLink(ticket.link)
      const runtime = runtimeState(fixture.broker, daemonSide.deviceId)
      await waitFor(() => runtime.pairingTerminal === true, 3_000)
      // The previous pairing record is restored, and the runtime is kept in its
      // terminal state so the supervision sweep cannot dial it again.
      assert.ok(fixture.store.findPeer('daemons', daemonSide.deviceId) !== undefined)
      assert.equal(runtimeState(fixture.broker, daemonSide.deviceId), runtime)
      const attempts = fixture.connected.length
      await new Promise(resolve => setTimeout(resolve, 500))
      assert.equal(fixture.connected.length, attempts, 'a terminal re-pairing must not auto-reconnect')
      const view = fixture.broker.state().devices.find(device => device.deviceId === daemonSide.deviceId)
      assert.equal(view?.status, 'offline')
      assert.match(view?.statusDetail ?? '', /denied/u)
      // An explicit connect (user action or DSH start) clears the terminal state
      // synchronously, before the dial starts, so the sweep cannot race it.
      void fixture.broker.connectDevice(daemonSide.deviceId).catch(() => undefined)
      assert.equal(runtime.pairingTerminal, false, 'connectDevice must clear pairingTerminal eagerly')
      assert.equal(runtime.manualDisconnect, false, 'connectDevice must clear manualDisconnect eagerly')
    } finally {
      await fixture.cleanup()
    }
  })
})

describe('broker: periodic route RTT probing', () => {
  interface CreatedProbeSession {
    readonly kind: 'direct' | 'relay'
    readonly session: FakeMeshSession
    readonly probe: boolean
  }

  function probeConnector(
    delay: (kind: 'direct' | 'relay') => number,
    hooks: {
      readonly failRelay?: boolean
      readonly failPing?: (kind: 'direct' | 'relay', deviceId: string) => boolean
      readonly onPingAttempt?: (kind: 'direct' | 'relay', deviceId: string) => void
      readonly hangRelay?: boolean
      readonly onPing?: (kind: 'direct' | 'relay', deviceId: string) => void
      readonly onRelayAbort?: () => void
      readonly beforeConnect?: (kind: 'direct' | 'relay', deviceId: string) => Promise<void> | void
      readonly rpc?: (method: string, params: unknown) => unknown
      readonly latencyClock?: { advance(deltaMs: number): void }
    } = {},
  ): {
    readonly connector: ControllerSessionConnector
    readonly created: CreatedProbeSession[]
    readonly attempts: Array<'direct' | 'relay'>
  } {
    const created: CreatedProbeSession[] = []
    const attempts: Array<'direct' | 'relay'> = []
    const connector: ControllerSessionConnector = {
      async connect(connectOptions: ControllerConnectOptions): Promise<{ session: MeshSession }> {
        const kind = connectOptions.transport.kind
        const deviceId = connectOptions.remote.deviceId
        attempts.push(kind)
        await hooks.beforeConnect?.(kind, deviceId)
        if (kind === 'relay' && hooks.failRelay === true) throw new Error('relay unreachable')
        if (kind === 'relay' && hooks.hangRelay === true) {
          await new Promise<never>((_resolve, reject) => {
            if (connectOptions.signal.aborted) {
              reject(new Error('relay dial aborted'))
              return
            }
            connectOptions.signal.addEventListener('abort', () => {
              hooks.onRelayAbort?.()
              reject(new Error('relay dial aborted'))
            }, { once: true })
          })
        }
        const session = new FakeMeshSession({
          ping: async () => {
            const ms = delay(kind)
            if (hooks.latencyClock !== undefined) hooks.latencyClock.advance(ms)
            else if (ms > 0) await new Promise(resolve => setTimeout(resolve, ms))
            hooks.onPingAttempt?.(kind, deviceId)
            if (hooks.failPing?.(kind, deviceId) === true) throw new Error('ping timed out')
            hooks.onPing?.(kind, deviceId)
            return 0
          },
        }, (method: string, params: unknown) => {
          if (method === 'info') return { protocol: 1 }
          return hooks.rpc?.(method, params) ?? {}
        })
        created.push({
          kind,
          session,
          probe: connectOptions.auth.kind === 'paired' && connectOptions.auth.probe === true,
        })
        return { session }
      },
    }
    return { connector, created, attempts }
  }

  function dualEndpointTicket(identity: ReturnType<typeof generateDeviceIdentity>): ReturnType<typeof createPairingTicket> {
    return createPairingTicket({
      identity,
      endpoints: [
        { k: 'direct', url: 'ws://192.0.2.1:45871/mesh' },
        { k: 'relay', url: 'wss://relay.example.com/ws', sid: 'route-probe-server', v: 2 },
      ],
      token: Buffer.alloc(32, 11).toString('base64url'),
      now: Date.now(),
    })
  }

  const deviceRoute = (fixture: BrokerFixture, deviceId: string) =>
    fixture.broker.state().devices.find(device => device.deviceId === deviceId)?.route

  it('switches to relay after it beats a slow direct route in consecutive probes', async () => {
    const { connector, created } = probeConnector(kind => (kind === 'relay' ? 3 : 80))
    const fixture = await makeBroker({
      connector,
      routeProbeIntervalMs: 120,
      routeProbeTimeoutMs: 600,
    })
    try {
      const daemonSide = generateDeviceIdentity({ name: 'Slow direct daemon' })
      const ticket = dualEndpointTicket(daemonSide)
      await fixture.broker.pairWithLink(ticket.link)
      await waitFor(() => deviceRoute(fixture, daemonSide.deviceId)?.kind === 'direct')
      const initialDirect = created.find(entry => entry.kind === 'direct')?.session
      assert.ok(initialDirect?.open)

      await waitFor(() => deviceRoute(fixture, daemonSide.deviceId)?.kind === 'relay', 4_000)
      const route = deviceRoute(fixture, daemonSide.deviceId)
      assert.equal(route?.kind, 'relay')
      assert.equal(route?.endpoint, 'wss://relay.example.com/ws')
      assert.ok((route?.rttMs ?? Infinity) < 80, 'the switched route reports its smoothed RTT')

      const relaySessions = created.filter(entry => entry.kind === 'relay')
      assert.ok(relaySessions.length >= 3, 'two probe rounds plus a fresh normal session')
      const probeSessions = relaySessions.filter(entry => entry.probe)
      assert.ok(probeSessions.length >= 2)
      assert.equal(probeSessions.every(entry => !entry.session.open), true, 'probe sessions never become the main session')
      const mainSession = relaySessions[relaySessions.length - 1]
      assert.equal(mainSession?.probe, false, 'the adopted session must be a normal audited session')
      assert.equal(mainSession?.session.open, true)
      assert.equal(initialDirect.open, false, 'the slower active session is closed after adoption')

      await waitFor(() => fixture.store.findPeer('daemons', daemonSide.deviceId)?.endpoints?.[0]?.k === 'relay')
      await waitForAsync(async () => (await fixture.broker.listAudit(100))
        .some(entry => entry.action === 'session.switched' && entry.peer === daemonSide.deviceId))

      // Relay stays clearly faster on later rounds, so the choice must not flap.
      await new Promise(resolve => setTimeout(resolve, 450))
      assert.equal(deviceRoute(fixture, daemonSide.deviceId)?.kind, 'relay')
      assert.equal(mainSession?.session.open, true)
    } finally {
      await fixture.cleanup()
    }
  })

  it('does not switch for a marginal improvement inside the hysteresis band', async () => {
    // Use a deterministic RTT clock: real Windows timer granularity can make a
    // 6 ms "improvement" look >20% faster and flake this hysteresis assertion.
    let rtt = 0
    const clock = { advance: (deltaMs: number) => { rtt += deltaMs } }
    const { connector, created } = probeConnector(kind => (kind === 'relay' ? 44 : 50), { latencyClock: clock })
    const fixture = await makeBroker({
      connector,
      rttNow: () => rtt,
      routeProbeIntervalMs: 80,
      routeProbeTimeoutMs: 600,
    })
    try {
      const daemonSide = generateDeviceIdentity({ name: 'Similar RTT daemon' })
      await fixture.broker.pairWithLink(dualEndpointTicket(daemonSide).link)
      await waitFor(() => deviceRoute(fixture, daemonSide.deviceId)?.kind === 'direct')
      await new Promise(resolve => setTimeout(resolve, 700))
      assert.equal(deviceRoute(fixture, daemonSide.deviceId)?.kind, 'direct')
      assert.equal(created[0]?.session.open, true)
    } finally {
      await fixture.cleanup()
    }
  })

  it('discovers newly advertised Tailscale routes over relay and switches to them', async () => {
    const relayEndpoint = { k: 'relay' as const, url: 'wss://relay.example.com/ws', sid: 'discover-server', v: 2 as const }
    const directEndpoint = { k: 'direct' as const, url: 'ws://100.64.0.4:45871/mesh' }
    const { connector, created } = probeConnector(
      kind => (kind === 'relay' ? 70 : 4),
      {
        rpc: (method) => {
          if (method === 'routes.list') return { endpoints: [relayEndpoint, directEndpoint] }
          return {}
        },
      },
    )
    const fixture = await makeBroker({
      connector,
      routeProbeIntervalMs: 60_000,
      routeProbeTimeoutMs: 800,
    })
    try {
      const daemonSide = generateDeviceIdentity({ name: 'Newly direct-capable daemon' })
      const ticket = createPairingTicket({
        identity: daemonSide,
        endpoints: [relayEndpoint],
        token: Buffer.alloc(32, 15).toString('base64url'),
        now: Date.now(),
      })
      await fixture.broker.pairWithLink(ticket.link)
      await waitFor(() => deviceRoute(fixture, daemonSide.deviceId)?.kind === 'relay')
      assert.equal(fixture.store.findPeer('daemons', daemonSide.deviceId)?.endpoints?.length, 1)
      await waitFor(() => deviceRoute(fixture, daemonSide.deviceId)?.kind === 'direct', 4_000)
      assert.equal(deviceRoute(fixture, daemonSide.deviceId)?.endpoint, directEndpoint.url)
      await waitFor(() => fixture.store.findPeer('daemons', daemonSide.deviceId)?.endpoints?.[0]?.k === 'direct')
      const endpoints = fixture.store.findPeer('daemons', daemonSide.deviceId)?.endpoints ?? []
      assert.deepEqual(endpoints.map(endpoint => endpoint.k), ['direct', 'relay'])
      assert.equal(endpoints[0]?.url, directEndpoint.url)
      const directSessions = created.filter(entry => entry.kind === 'direct')
      assert.equal(directSessions[0]?.probe, true)
      assert.equal(directSessions[1]?.probe, true)
      const main = directSessions[directSessions.length - 1]
      assert.equal(main?.probe, false)
      assert.equal(main?.session.open, true)
    } finally {
      await fixture.cleanup()
    }
  })

  it('requires consecutive wins and resets when the active direct route recovers', async () => {
    let relayFast = true
    let relayPings = 0
    const { connector, created } = probeConnector(
      kind => (kind === 'relay' ? (relayFast ? 3 : 80) : (relayFast ? 80 : 3)),
      {
        onPing: (kind) => {
          if (kind === 'relay') relayPings += 1
        },
      },
    )
    const fixture = await makeBroker({
      connector,
      routeProbeIntervalMs: 160,
      routeProbeTimeoutMs: 600,
    })
    try {
      const daemonSide = generateDeviceIdentity({ name: 'Recovering direct daemon' })
      await fixture.broker.pairWithLink(dualEndpointTicket(daemonSide).link)
      await waitFor(() => deviceRoute(fixture, daemonSide.deviceId)?.kind === 'direct')
      const initialDirect = created[0]?.session
      await waitFor(() => relayPings >= 1, 3_000)
      // One winning probe is not enough; the next round arrives after the
      // direct path has recovered and the relay has regressed.
      assert.equal(deviceRoute(fixture, daemonSide.deviceId)?.kind, 'direct')
      relayFast = false
      await waitFor(() => relayPings >= 2, 3_000)
      await new Promise(resolve => setTimeout(resolve, 220))
      assert.equal(deviceRoute(fixture, daemonSide.deviceId)?.kind, 'direct')
      assert.equal(initialDirect?.open, true)
    } finally {
      await fixture.cleanup()
    }
  })

  it('keeps the active direct session when the relay cannot be probed', async () => {
    const { connector, created, attempts } = probeConnector(kind => (kind === 'relay' ? 2 : 8), {
      failRelay: true,
    })
    const fixture = await makeBroker({
      connector,
      routeProbeIntervalMs: 60,
      routeProbeTimeoutMs: 300,
    })
    try {
      const daemonSide = generateDeviceIdentity({ name: 'Relay-down daemon' })
      await fixture.broker.pairWithLink(dualEndpointTicket(daemonSide).link)
      await waitFor(() => deviceRoute(fixture, daemonSide.deviceId)?.kind === 'direct')
      const initialDirect = created[0]?.session
      await waitFor(() => attempts.filter(kind => kind === 'relay').length >= 2, 3_000)
      await new Promise(resolve => setTimeout(resolve, 150))
      assert.equal(deviceRoute(fixture, daemonSide.deviceId)?.kind, 'direct')
      assert.equal(initialDirect?.open, true, 'probe failures must not close the live session')
      assert.equal(fixture.broker.state().devices.find(device => device.deviceId === daemonSide.deviceId)?.status, 'online')
      const connection = fixture.broker.diagnostics().connections as Array<{
        readonly deviceId: string
        readonly routes: Array<{ readonly route: string; readonly failures: number; readonly ewmaMs: number | null }>
      }>
      const record = connection.find(item => item.deviceId === daemonSide.deviceId)
      const failed = record?.routes.find(item => item.route.startsWith('relay '))
      assert.ok((failed?.failures ?? 0) >= 1)
      assert.equal(failed?.ewmaMs, null, 'a failed probe must not leave a stale RTT visible')
    } finally {
      await fixture.cleanup()
    }
  })

  it('closes an in-flight candidate probe when the user disconnects', async () => {
    let relayPings = 0
    const { connector, created } = probeConnector(kind => (kind === 'relay' ? 2 : 60), {
      onPing: (kind) => {
        if (kind === 'relay') relayPings += 1
      },
    })
    const fixture = await makeBroker({
      connector,
      routeProbeIntervalMs: 250,
      routeProbeTimeoutMs: 800,
    })
    try {
      const daemonSide = generateDeviceIdentity({ name: 'Disconnecting controller daemon' })
      await fixture.broker.pairWithLink(dualEndpointTicket(daemonSide).link)
      await waitFor(() => deviceRoute(fixture, daemonSide.deviceId)?.kind === 'direct')
      await waitFor(() => relayPings >= 1, 3_000)
      await fixture.broker.disconnectDevice(daemonSide.deviceId)
      assert.equal(deviceRoute(fixture, daemonSide.deviceId), undefined)
      // Let any probe round that was already in flight settle.
      await new Promise(resolve => setTimeout(resolve, 450))
      assert.equal(created.every(entry => !entry.session.open), true, 'no probe session may survive a manual disconnect')
      assert.equal(fixture.broker.state().devices.find(device => device.deviceId === daemonSide.deviceId)?.status, 'offline')
    } finally {
      await fixture.cleanup()
    }
  })

  it('switches after consecutive active probe failures instead of a single timeout', async () => {
    let directFails = false
    const { connector, created } = probeConnector(() => 4, {
      failPing: kind => kind === 'direct' && directFails,
    })
    const fixture = await makeBroker({
      connector,
      routeProbeIntervalMs: 120,
      routeProbeTimeoutMs: 600,
    })
    try {
      const daemonSide = generateDeviceIdentity({ name: 'Failing-direct daemon' })
      await fixture.broker.pairWithLink(dualEndpointTicket(daemonSide).link)
      await waitFor(() => deviceRoute(fixture, daemonSide.deviceId)?.kind === 'direct')
      const initialDirect = created[0]?.session
      directFails = true
      await waitFor(() => deviceRoute(fixture, daemonSide.deviceId)?.kind === 'relay', 3_000)
      const relaySessions = created.filter(entry => entry.kind === 'relay')
      assert.equal(relaySessions.length, 3, 'first miss retry, second miss probe, then a fresh normal session')
      assert.deepEqual(relaySessions.map(entry => entry.probe), [true, true, false])
      assert.equal(relaySessions[0]?.session.open, false)
      assert.equal(relaySessions[1]?.session.open, false)
      assert.equal(relaySessions[2]?.session.open, true)
      assert.equal(initialDirect?.open, false)
    } finally {
      await fixture.cleanup()
    }
  })

  it('keeps a slower relay out when one active timeout recovers before the retry', async () => {
    let directFailuresLeft = 1
    const { connector, created, attempts } = probeConnector(
      kind => (kind === 'relay' ? 40 : 8),
      { failPing: kind => kind === 'direct' && directFailuresLeft-- > 0 },
    )
    const fixture = await makeBroker({
      connector,
      routeProbeIntervalMs: 140,
      routeProbeTimeoutMs: 600,
    })
    try {
      const daemonSide = generateDeviceIdentity({ name: 'Recovering direct daemon' })
      await fixture.broker.pairWithLink(dualEndpointTicket(daemonSide).link)
      await waitFor(() => deviceRoute(fixture, daemonSide.deviceId)?.kind === 'direct')
      const initialDirect = created[0]?.session
      // One probe timeout, then direct recovers; the slower relay must never
      // become the active route on that single miss.
      await waitFor(() => attempts.filter(kind => kind === 'relay').length >= 2, 3_000)
      await new Promise(resolve => setTimeout(resolve, 250))
      assert.equal(deviceRoute(fixture, daemonSide.deviceId)?.kind, 'direct')
      assert.equal(initialDirect?.open, true)
    } finally {
      await fixture.cleanup()
    }
  })

  it('keeps retrying a failed active route even when every candidate probe fails', async () => {
    let directAttempts = 0
    const { connector } = probeConnector(() => 2, {
      failRelay: true,
      failPing: kind => kind === 'direct',
      onPingAttempt: (kind) => {
        if (kind === 'direct') directAttempts += 1
      },
    })
    const fixture = await makeBroker({
      connector,
      routeProbeIntervalMs: 10_000,
      routeProbeTimeoutMs: 300,
    })
    try {
      const daemonSide = generateDeviceIdentity({ name: 'No fallback daemon' })
      await fixture.broker.pairWithLink(dualEndpointTicket(daemonSide).link)
      await waitFor(() => deviceRoute(fixture, daemonSide.deviceId)?.kind === 'direct')
      // Initial probe at 0.5s, then the 2s fast retries at ~2.5s and ~4.5s.
      // Before the fix, reaching the failure threshold with no candidate
      // silently stopped scheduling until the 10s regular tick.
      await waitFor(() => directAttempts >= 3, 7_000)
      assert.equal(deviceRoute(fixture, daemonSide.deviceId)?.kind, 'direct')
    } finally {
      await fixture.cleanup()
    }
  })

  it('never dials a relay v1 endpoint as a probe candidate', async () => {
    const { connector, attempts } = probeConnector(kind => (kind === 'relay' ? 2 : 6))
    const fixture = await makeBroker({
      connector,
      routeProbeIntervalMs: 70,
      routeProbeTimeoutMs: 300,
    })
    try {
      const daemonSide = generateDeviceIdentity({ name: 'Legacy v1 relay daemon' })
      const ticket = createPairingTicket({
        identity: daemonSide,
        endpoints: [
          { k: 'direct', url: 'ws://192.0.2.1:45871/mesh' },
          { k: 'relay', url: 'wss://relay.example.com/ws', sid: 'legacy-v1-server', v: 1 },
        ],
        token: Buffer.alloc(32, 12).toString('base64url'),
        now: Date.now(),
      })
      await fixture.broker.pairWithLink(ticket.link)
      await waitFor(() => deviceRoute(fixture, daemonSide.deviceId)?.kind === 'direct')
      await new Promise(resolve => setTimeout(resolve, 400))
      assert.equal(attempts.includes('relay'), false, 'probing v1 would replace another controller socket')
      assert.equal(deviceRoute(fixture, daemonSide.deviceId)?.kind, 'direct')
    } finally {
      await fixture.cleanup()
    }
  })

  it('defers switching while remote-control traffic is active, then switches when idle', async () => {
    let busy = true
    const { connector } = probeConnector(kind => (kind === 'relay' ? 3 : 70))
    const fixture = await makeBroker({
      connector,
      routeProbeIntervalMs: 90,
      routeProbeTimeoutMs: 600,
      portalActivity: () => ({ activeStreams: 0, websockets: busy ? 1 : 0 }),
    })
    try {
      const daemonSide = generateDeviceIdentity({ name: 'Busy portal daemon' })
      await fixture.broker.pairWithLink(dualEndpointTicket(daemonSide).link)
      await waitFor(() => deviceRoute(fixture, daemonSide.deviceId)?.kind === 'direct')
      await fixture.broker.openPortal(daemonSide.deviceId)
      await new Promise(resolve => setTimeout(resolve, 550))
      assert.equal(deviceRoute(fixture, daemonSide.deviceId)?.kind, 'direct', 'an active WebSocket must not be cut')
      busy = false
      await waitFor(() => deviceRoute(fixture, daemonSide.deviceId)?.kind === 'relay', 4_000)
    } finally {
      await fixture.cleanup()
    }
  })

  it('suppresses daemon audit and lastSeen churn for quiet probe inbound sessions', async () => {
    const fixture = await makeBroker()
    try {
      const descriptor = generateDeviceIdentity({ name: 'Probing controller' })
      const session = new FakeMeshSession()
      const before = (await fixture.broker.listAudit(100)).length
      fixture.broker.noteInboundOpened(descriptor.deviceId, session, true)
      assert.equal(fixture.broker.canAcceptInbound(), true)
      fixture.broker.noteInboundClosed(descriptor.deviceId, session, 'inbound', true)
      await new Promise(resolve => setTimeout(resolve, 50))
      const after = await fixture.broker.listAudit(100)
      assert.equal(after.length, before, 'probe sessions must not append session audit rows')
      assert.equal(after.some(entry => entry.peer === descriptor.deviceId), false)
    } finally {
      await fixture.cleanup()
    }
  })

  it('redacts query tokens from route endpoints in state and diagnostics', async () => {
    const { connector } = probeConnector(() => 5)
    const fixture = await makeBroker({ connector, routeProbeIntervalMs: 0 })
    try {
      const daemonSide = generateDeviceIdentity({ name: 'Query URL daemon' })
      const ticket = createPairingTicket({
        identity: daemonSide,
        endpoints: [{ k: 'direct', url: 'ws://192.0.2.1:45871/mesh?token=top-secret-token' }],
        token: Buffer.alloc(32, 13).toString('base64url'),
        now: Date.now(),
      })
      await fixture.broker.pairWithLink(ticket.link)
      await waitFor(() => deviceRoute(fixture, daemonSide.deviceId)?.kind === 'direct')
      assert.equal(deviceRoute(fixture, daemonSide.deviceId)?.endpoint, 'ws://192.0.2.1:45871/mesh')
      assert.equal(JSON.stringify(fixture.broker.state()).includes('top-secret-token'), false)
      assert.equal(JSON.stringify(fixture.broker.diagnostics()).includes('top-secret-token'), false)
    } finally {
      await fixture.cleanup()
    }
  })

  it('samples RTT shortly after connecting instead of waiting for the long interval', async () => {
    const { connector } = probeConnector(() => 5)
    const fixture = await makeBroker({
      connector,
      routeProbeIntervalMs: 60_000,
      routeProbeTimeoutMs: 600,
    })
    try {
      const daemonSide = generateDeviceIdentity({ name: 'Fast first sample daemon' })
      // Only one cached endpoint: the old `endpoints.length < 2` skip meant
      // such devices never got a latency sample at all.
      const singleEndpointTicket = createPairingTicket({
        identity: daemonSide,
        endpoints: [{ k: 'direct', url: 'ws://192.0.2.1:45871/mesh' }],
        token: Buffer.alloc(32, 14).toString('base64url'),
        now: Date.now(),
      })
      await fixture.broker.pairWithLink(singleEndpointTicket.link)
      await waitFor(() => deviceRoute(fixture, daemonSide.deviceId)?.kind === 'direct')
      // The regular interval is 60 s here; only the post-connect initial probe
      // can populate a fresh latency report this quickly.
      await waitFor(() => deviceRoute(fixture, daemonSide.deviceId)?.rttMs !== undefined, 2_000)
      assert.equal(deviceRoute(fixture, daemonSide.deviceId)?.kind, 'direct')
      assert.ok((deviceRoute(fixture, daemonSide.deviceId)?.rttMs ?? Infinity) < 500)
    } finally {
      await fixture.cleanup()
    }
  })

  it('runs a pending quick retry after a slow candidate on another device finishes', async () => {
    const flakyDevice = generateDeviceIdentity({ name: 'Flaky direct daemon' })
    const slowDevice = generateDeviceIdentity({ name: 'Slow candidate daemon' })
    let flakyFailuresLeft = 1
    let slowRelayFinishedAt: number | undefined
    let flakyRecoveredAt: number | undefined
    const { connector } = probeConnector(() => 5, {
      beforeConnect: async (kind, deviceId) => {
        if (kind === 'relay' && deviceId === slowDevice.deviceId) {
          await new Promise(resolve => setTimeout(resolve, 1_500))
          slowRelayFinishedAt = performance.now()
        }
      },
      failPing: (kind, deviceId) => {
        if (kind !== 'direct' || deviceId !== flakyDevice.deviceId || flakyFailuresLeft === 0) return false
        flakyFailuresLeft -= 1
        return true
      },
      onPing: (kind, deviceId) => {
        if (kind !== 'direct' || deviceId !== flakyDevice.deviceId || flakyFailuresLeft > 0) return
        if (flakyRecoveredAt === undefined) flakyRecoveredAt = performance.now()
      },
    })
    const fixture = await makeBroker({
      connector,
      routeProbeIntervalMs: 1_000,
      routeProbeTimeoutMs: 3_000,
    })
    try {
      await fixture.broker.pairWithLink(dualEndpointTicket(flakyDevice).link)
      await waitFor(() => deviceRoute(fixture, flakyDevice.deviceId)?.kind === 'direct')
      await fixture.broker.pairWithLink(dualEndpointTicket(slowDevice).link)
      await waitFor(() => deviceRoute(fixture, slowDevice.deviceId)?.kind === 'direct')
      assert.deepEqual(
        fixture.store.getPeers().daemons.map(peer => peer.deviceId),
        [flakyDevice.deviceId, slowDevice.deviceId],
        'the flaky device must be probed before the slow one for this timing check',
      )
      await waitFor(() => flakyRecoveredAt !== undefined, 5_000)
      assert.ok(slowRelayFinishedAt !== undefined)
      // The 1 s retry fired while the slow device was still probing. Pending
      // retry must run immediately after that pass instead of waiting for the
      // next 1 s regular tick (which would be ~0.5 s later here).
      assert.ok(
        (flakyRecoveredAt ?? Infinity) - slowRelayFinishedAt < 300,
        `quick retry was delayed: ${String((flakyRecoveredAt ?? 0) - slowRelayFinishedAt)} ms`,
      )
    } finally {
      await fixture.cleanup()
    }
  })

  it('aborts an in-flight candidate dial when the user disconnects', async () => {
    let relayAborts = 0
    const { connector, created, attempts } = probeConnector(() => 4, {
      hangRelay: true,
      onRelayAbort: () => { relayAborts += 1 },
    })
    const fixture = await makeBroker({
      connector,
      routeProbeIntervalMs: 80,
      routeProbeTimeoutMs: 1_000,
    })
    try {
      const daemonSide = generateDeviceIdentity({ name: 'Slow relay-dial daemon' })
      await fixture.broker.pairWithLink(dualEndpointTicket(daemonSide).link)
      await waitFor(() => deviceRoute(fixture, daemonSide.deviceId)?.kind === 'direct')
      const initialDirect = created[0]?.session
      // Wait until the probe is actually inside the hanging relay dial.
      await waitFor(() => attempts.includes('relay'), 2_000)
      await fixture.broker.disconnectDevice(daemonSide.deviceId)
      await waitFor(() => relayAborts >= 1, 1_000)
      await new Promise(resolve => setTimeout(resolve, 250))
      assert.equal(created.length, 1, 'the aborted candidate must never become a session')
      assert.equal(initialDirect?.open, false)
      assert.equal(fixture.broker.state().devices.find(device => device.deviceId === daemonSide.deviceId)?.status, 'offline')
      const diagnostics = fixture.broker.diagnostics() as {
        readonly connections: Array<{ readonly deviceId: string; readonly activeRoute: unknown }>
      }
      assert.equal(diagnostics.connections.find(item => item.deviceId === daemonSide.deviceId)?.activeRoute, null)
    } finally {
      await fixture.cleanup()
    }
  })
})
