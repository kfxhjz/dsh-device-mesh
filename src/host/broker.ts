/**
 * Device-mesh broker: the runtime that ties persistence, pairing, the local
 * workspace model, both portal proxies and the bearer transports together.
 *
 * Everything that touches crypto/session construction or the physical carriers
 * is injected (`BrokerTransportFactories`, `ControllerSessionConnector`,
 * `PortalOpener`). The broker itself stays deterministic and unit-testable; the
 * host plugin (`index.ts`) supplies the real implementations.
 */

import type {
  AuditEntry,
  DeviceDescriptor,
  MeshDeviceView,
  MeshHostState,
  MeshInfo,
  PairStatusResult,
  PairingEndpoint,
  PairingLinkInspection,
  PairingScope,
  PairingTicket,
  PeerRecord,
  WorkspacesResult,
} from '../shared/protocol.ts'
import { PROTOCOL_VERSION } from '../shared/protocol.ts'
import type { DaemonAuthOutcome, DaemonSessionHandlers, MeshSession } from '../shared/mesh-session.ts'
import { MeshRpcError } from '../shared/mesh-session.ts'
import type {
  DirectListener,
  MeshTransport,
  RelayDaemon,
  RelayDaemonOptions,
  RelayClientOptions,
  TransportCloseInfo,
} from '../shared/transport.ts'
import { DIRECT_MAX_CONNECTIONS, HANDSHAKE_TIMEOUT_MS, isRecord, MAX_INBOUND_SESSIONS, MAX_INBOUND_SESSIONS_PER_CONTROLLER, ENDPOINT_DIAL_TIMEOUT_MS, PAIRING_APPROVAL_TIMEOUT_MS, PAIRING_CONNECT_TIMEOUT_MS, RECONNECT_MAX_MS, RECONNECT_MIN_MS, ROUTE_ACTIVE_FAILURE_THRESHOLD, ROUTE_ACTIVE_RETRY_MS, ROUTE_DISCOVERY_TIMEOUT_MS, ROUTE_INITIAL_PROBE_MS, ROUTE_PROBE_FAILURE_MAX_MS, ROUTE_PROBE_INTERVAL_MS, ROUTE_PROBE_TIMEOUT_MS, ROUTE_RTT_EWMA_ALPHA, ROUTE_SWITCH_MIN_DELTA_MS, ROUTE_SWITCH_MIN_IMPROVEMENT, ROUTE_SWITCH_WINS, SESSION_PING_INTERVAL_MS, silentLogger } from './config.ts'
import type { MeshLogger } from './config.ts'
import type { PairingService } from './pairing.ts'
import {
  assertSupportedPairingScope,
  computeSas,
  insecureRelayEndpointUrls,
  parseAdvertisedEndpoints,
  PairingError,
  parsePairingLink,
} from './pairing.ts'
import type { MeshStore } from './store.ts'
import type { PortalDaemon } from './portal-daemon.ts'
import type { PortalController } from './portal-controller.ts'
import type { WorkspaceProvider } from './workspaces.ts'

/** Status vocabulary exposed to the client plugin. */
export type DeviceStatus = 'online' | 'connecting' | 'offline' | 'revoked' | 'error'

/** Options for starting a direct listener, mapped by the composition root. */
export interface DirectStartOptions {
  readonly port: number
  readonly host?: string
  readonly maxConnections?: number
}

/** Physical transport factories (implemented by `src/host/transport/**`). */
export interface BrokerTransportFactories {
  readonly startDirectListener?: (
    options: DirectStartOptions,
    onAccept: (transport: MeshTransport) => void,
  ) => Promise<DirectListener>
  readonly connectDirect?: (
    url: string,
    options?: { readonly signal?: AbortSignal },
  ) => Promise<MeshTransport>
  readonly startRelayDaemon?: (
    options: RelayDaemonOptions,
    onClient: (transport: MeshTransport, connectionId: string) => void,
  ) => Promise<RelayDaemon>
  readonly connectRelay?: (
    options: RelayClientOptions & { readonly signal?: AbortSignal },
  ) => Promise<MeshTransport>
}

/** Authentication input for a controller-side connection. */
export type ControllerAuth =
  | { readonly kind: 'paired'; readonly probe?: boolean }
  | {
    readonly kind: 'pair-token'
    readonly token: string
    readonly ticket: PairingTicket
  }

/** Options handed to the session layer for a controller connection. */
export interface ControllerConnectOptions {
  readonly transport: MeshTransport
  readonly remote: DeviceDescriptor
  readonly auth: ControllerAuth
  readonly signal: AbortSignal
}

/** Session-layer seam: builds an authenticated MeshSession over a transport. */
export interface ControllerSessionConnector {
  connect(options: ControllerConnectOptions): Promise<{ readonly session: MeshSession }>
}

/** Portal seam: starts the loopback reverse proxy for one daemon session. */
export interface PortalOpener {
  open(options: {
    readonly session: MeshSession
    readonly deviceId: string
    readonly onClose: () => void
  }): Promise<PortalController>
}

/** Options for {@link DeviceMeshBroker}. */
export interface BrokerOptions {
  readonly store: MeshStore
  readonly pairing: PairingService
  readonly workspaces: WorkspaceProvider
  readonly portalDaemon: PortalDaemon
  readonly factories?: BrokerTransportFactories
  readonly connector?: ControllerSessionConnector
  readonly portal?: PortalOpener
  readonly logger?: MeshLogger
  readonly appVersion?: string
  readonly now?: () => number
  readonly offline?: boolean
  /**
   * Liveness/watchdog interval for open controller sessions.
   * Defaults to {@link SESSION_PING_INTERVAL_MS}; tests shorten it.
   */
  readonly sessionPingIntervalMs?: number
  /**
   * Consecutive application-heartbeat misses that force a reconnect.
   * Defaults to 3; tests shorten it.
   */
  readonly heartbeatDeadAfter?: number
  /** Bind address of the direct listener (default `0.0.0.0`). */
  readonly directHost?: string
  /**
   * Receives every accepted inbound daemon transport. The composition root
   * builds the Noise/session layer and the `DaemonSessionHandlers` returned by
   * {@link DeviceMeshBroker.createDaemonHandlers}.
   */
  readonly onInboundTransport?: (transport: MeshTransport, source: 'direct' | 'relay') => void
  /**
   * How long a first-contact controller may stay unapproved before the session
   * is treated as terminally failed. Defaults to
   * {@link PAIRING_APPROVAL_TIMEOUT_MS}; tests override it to stay fast.
   */
  readonly pairingApprovalTimeoutMs?: number
  /**
   * How often the controller re-measures every cached route and possibly
   * switches to a faster one. Defaults to {@link ROUTE_PROBE_INTERVAL_MS};
   * `0` disables periodic probing.
   */
  readonly routeProbeIntervalMs?: number
  /**
   * Bound for dialing + authenticating + pinging one candidate route.
   * Defaults to {@link ROUTE_PROBE_TIMEOUT_MS}; tests shorten it.
   */
  readonly routeProbeTimeoutMs?: number
  /** Monotonic clock for RTT samples; defaults to `performance.now`. */
  readonly rttNow?: () => number
}

/** Smoothed RTT and probe bookkeeping for one cached endpoint. */
interface RouteHealth {
  ewmaMs: number | undefined
  samples: number
  /** Consecutive probes where this route clearly beat the active one. */
  wins: number
  failures: number
  /** Wall-clock ms before which a failed route is skipped again. */
  nextProbeAt: number
  lastProbedAt: number | undefined
}

interface DaemonRuntime {
  status: DeviceStatus
  detail: string | undefined
  session: MeshSession | undefined
  /** Close code/reason of the current attempt's transport, for diagnostics only. */
  lastTransportClose: TransportCloseInfo | undefined
  /** Wall-clock ms when {@link lastTransportClose} was recorded. */
  lastTransportCloseAt: number | undefined
  /**
   * Why a watchdog (not the carrier) is closing the current session, e.g.
   * `heartbeat-timeout`. Consumed by the session-close finalizer so the audit
   * trail names the cause even though no transport close code exists yet.
   */
  pendingCloseDetail: string | undefined
  remoteWorkspaces: WorkspacesResult | undefined
  remoteWorkspacesAt: string | undefined
  reconnectAttempt: number
  reconnectTimer: NodeJS.Timeout | undefined
  manualDisconnect: boolean
  connecting: Promise<unknown> | undefined
  /**
   * Connection generation. Every new attempt and every explicit cancellation
   * increments it, so a late handshake that belonged to an older attempt can be
   * detected and discarded instead of adopting a session.
   */
  epoch: number
  /** Aborts the dial/handshake of the current attempt (H5). */
  attemptAbort: AbortController | undefined
  /**
   * Set once a first-contact (`pair-token`) attempt reached a terminal failure
   * (denied/timeout/not authorized). Guards against duplicate cleanup and
   * automatic reconnects; a new explicit `pairWithLink` clears it.
   */
  pairingTerminal: boolean
  /**
   * The daemon record to restore when a first-contact pairing fails. `undefined`
   * means this attempt did not pin a record (normal reconnect); a wrapper with
   * `previous: undefined` means the record was newly created and must be
   * removed instead of restored.
   */
  pairingRollback: { readonly previous: PeerRecord | undefined } | undefined
  /** The session still waiting for the daemon user's approval, if any. */
  pairingSession: MeshSession | undefined
  /** Consecutive heartbeat misses; a lone miss is tolerated (relay jitter). */
  heartbeatFailures: number
  /** Latest liveness timestamp kept in memory so heartbeats do not rewrite peers.json every 30s. */
  lastSeenAt: string | undefined
  /** Wall-clock ms of the last persisted `lastSeenAt` write for this daemon. */
  lastSeenPersistedAt: number
  /** The cached endpoint whose transport currently backs {@link session}. */
  activeEndpoint: PairingEndpoint | undefined
  /** RTT history used by the periodic route probe, keyed by {@link endpointKey}. */
  routeHealth: Map<string, RouteHealth>
  /** Aborts an in-flight candidate dial for this device (disconnect/revoke/close). */
  routeProbeAbort: AbortController | undefined
}

interface PortalRecord {
  readonly controller: PortalController
  readonly deviceId: string
}

/** Minimum interval between persisting heartbeat `lastSeenAt` updates to `peers.json`. */
const LAST_SEEN_PERSIST_INTERVAL_MS = 5 * 60 * 1000

/**
 * Upper bound on how long a terminal first-contact cleanup may keep the
 * supervision sweep away from its device. A stuck cleanup is itself abnormal;
 * after this long the sweep resumes (with a warning) instead of disabling
 * recovery until the next DSH restart.
 */
const PAIRING_FINALIZE_TIMEOUT_MS = 30_000

/**
 * Consecutive missed application heartbeats before a controller session is
 * force-closed. A missed `ping` alone is advisory (relay jitter), but three
 * misses over 90 s mean the multiplexer is wedged even if no transport close
 * ever arrived; leaving it online would strand the device until DSH restarts.
 */
const HEARTBEAT_DEAD_AFTER = 3

/** Result of opening the local pairing view. */
export interface CreatedPairingTicket {
  readonly link: string
  readonly expiresAt: string
  readonly ticket: PairingTicket
}

const CAPABILITIES = ['rpc', 'portal', 'workspaces', 'pairing', 'relay'] as const

function nowIso(now: () => number): string {
  return new Date(now()).toISOString()
}


function safeWorkspacesResult(value: unknown): WorkspacesResult | undefined {
  if (!isRecord(value) || typeof value.updatedAt !== 'string' || !Array.isArray(value.workspaces)) {
    return undefined
  }
  return {
    updatedAt: value.updatedAt,
    workspaces: value.workspaces.filter(isRecord).map(workspace => ({
      id: typeof workspace.id === 'string' ? workspace.id : '',
      title: typeof workspace.title === 'string' ? workspace.title : '',
      path: typeof workspace.path === 'string' ? workspace.path : '',
      sessions: Array.isArray(workspace.sessions)
        ? workspace.sessions.filter(isRecord).map(session => ({
          id: typeof session.id === 'string' ? session.id : '',
          title: typeof session.title === 'string' ? session.title : '',
          updatedAt: typeof session.updatedAt === 'string' ? session.updatedAt : '',
          running: session.running === true,
          awaitingUser: session.awaitingUser === true,
          unread: session.unread === true,
          ...(session.archived === true ? { archived: true } : {}),
        }))
        : [],
    })),
    ...(value.truncated === true ? { truncated: true } : {}),
  }
}

function relayEndpointOf(settings: {
  readonly relay: { readonly endpoint: string | null; readonly enabled: boolean }
}, serverId: string | undefined): PairingEndpoint | undefined {
  // A configured endpoint is also used for outbound controller sessions while
  // this device does not serve relay. Advertising it in a pairing ticket would
  // send the controller to a relay route that has no daemon socket attached.
  if (!settings.relay.enabled) return undefined
  const endpoint = settings.relay.endpoint
  if (endpoint === null || endpoint === undefined || serverId === undefined) return undefined
  return { k: 'relay', url: endpoint, sid: serverId, v: 2 }
}

/**
 * The daemon/controller runtime. Construct once per host plugin instance.
 */
export class DeviceMeshBroker {
  private readonly store: MeshStore
  private readonly pairing: PairingService
  private readonly workspaces: WorkspaceProvider
  private readonly portalDaemon: PortalDaemon
  private readonly factories: BrokerTransportFactories
  private readonly connector: ControllerSessionConnector | undefined
  private readonly portal: PortalOpener | undefined
  private readonly logger: MeshLogger
  private readonly appVersion: string
  private readonly now: () => number
  private readonly rttNow: () => number
  private readonly offline: boolean
  private readonly sessionPingIntervalMs: number
  private readonly heartbeatDeadAfter: number
  private readonly directHost: string
  private readonly pairingApprovalTimeoutMs: number
  private readonly routeProbeIntervalMs: number
  private readonly routeProbeTimeoutMs: number
  private readonly onInboundTransportCallback: ((transport: MeshTransport, source: 'direct' | 'relay') => void) | undefined

  private readonly daemons = new Map<string, DaemonRuntime>()
  /** Inbound controller sessions, tracked so revocation and expiry can close them. */
  private readonly inbound = new Map<string, Set<MeshSession>>()
  /** Inbound transports currently in Noise/app-auth before becoming a session. */
  private inFlightInbound = 0
  private readonly portals = new Map<string, PortalRecord>()
  /** Single-flight map for in-progress portal opens, keyed by deviceId. */
  private readonly openingPortals = new Map<string, Promise<{ readonly url: string }>>()
  /**
   * Tail of a promise chain that serializes pairing decisions which read and
   * then modify both the pairing queue and the persisted peer records
   * (approve/revoke/forget/first-contact). Without it, a `persistController`
   * await could interleave with a deny/revoke and resurrect a peer.
   */
  private pairingChain: Promise<unknown> = Promise.resolve()
  /** Serializes direct listener reconfiguration so concurrent updates never leak listeners. */
  private directConfigChain: Promise<unknown> = Promise.resolve()
  /** Serializes relay reconfiguration so concurrent updates never leak relay daemons. */
  private relayConfigChain: Promise<unknown> = Promise.resolve()

  private directListener: DirectListener | undefined
  private relayDaemon: RelayDaemon | undefined
  private relayConnected = false
  private listenPort = 0
  private started = false
  private pingTimer: NodeJS.Timeout | undefined
  private pruneTimer: NodeJS.Timeout | undefined
  private routeProbeTimer: NodeJS.Timeout | undefined
  private routeProbeAbort: AbortController | undefined
  private routeRetryTimer: NodeJS.Timeout | undefined
  private routeRetryPending = false
  /** Reentrancy guard: a slow heartbeat tick must not overlap the next one. */
  private polling = false
  /** Reentrancy guard: route probing may dial slow candidates and span ticks. */
  private routingPolling = false
  /**
   * Devices whose terminal first-contact cleanup is still in flight. The
   * supervision sweep must not recreate a runtime (and dial) for a record that
   * is about to be rolled back or restored. The value is the safety timer that
   * lifts the guard if the cleanup never settles.
   */
  private readonly pairingFinalizing = new Map<string, NodeJS.Timeout>()
  private readonly listeners = new Set<() => void>()

  constructor(options: BrokerOptions) {
    this.store = options.store
    this.pairing = options.pairing
    this.workspaces = options.workspaces
    this.portalDaemon = options.portalDaemon
    this.factories = options.factories ?? {}
    this.connector = options.connector
    this.portal = options.portal
    this.logger = options.logger ?? silentLogger
    this.appVersion = options.appVersion ?? '0.0.0'
    this.now = options.now ?? Date.now
    this.rttNow = options.rttNow ?? (() => performance.now())
    this.offline = options.offline ?? false
    // Both are test seams on a public options object: a zero/NaN interval
    // would busy-loop the timer, so floor them instead of trusting the caller.
    const pingInterval = options.sessionPingIntervalMs
    this.sessionPingIntervalMs = typeof pingInterval === 'number' && Number.isFinite(pingInterval)
      ? Math.max(10, Math.floor(pingInterval))
      : SESSION_PING_INTERVAL_MS
    const deadAfter = options.heartbeatDeadAfter
    this.heartbeatDeadAfter = typeof deadAfter === 'number' && Number.isFinite(deadAfter)
      ? Math.max(1, Math.floor(deadAfter))
      : HEARTBEAT_DEAD_AFTER
    this.directHost = options.directHost ?? '0.0.0.0'
    this.pairingApprovalTimeoutMs = options.pairingApprovalTimeoutMs ?? PAIRING_APPROVAL_TIMEOUT_MS
    const routeInterval = options.routeProbeIntervalMs
    this.routeProbeIntervalMs = typeof routeInterval === 'number' && Number.isFinite(routeInterval)
      ? Math.max(0, Math.floor(routeInterval))
      : ROUTE_PROBE_INTERVAL_MS
    const routeTimeout = options.routeProbeTimeoutMs
    this.routeProbeTimeoutMs = typeof routeTimeout === 'number' && Number.isFinite(routeTimeout)
      ? Math.max(50, Math.floor(routeTimeout))
      : ROUTE_PROBE_TIMEOUT_MS
    this.onInboundTransportCallback = options.onInboundTransport
  }

  /** Register a listener notified on every user-visible state transition. */
  onStateChange(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private changed(): void {
    for (const listener of [...this.listeners]) {
      try {
        listener()
      } catch {
        // A broken observer must not break the mesh.
      }
    }
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  /** Start listeners, relay daemon and periodic maintenance. */
  async start(): Promise<void> {
    if (this.started) return
    this.started = true
    await this.pairing.init()
    if (this.offline) {
      this.logger.info('device-mesh: offline mode; no listener or relay will start')
      return
    }
    await this.startDirect()
    await this.startRelay()
    // A DSH restart should bring the mesh back up without requiring the user to
    // open the host menu first.
    for (const peer of this.store.getPeers().daemons) {
      if (peer.revokedAt !== null) continue
      void this.connectDevice(peer.deviceId).catch(() => undefined)
    }
    this.pingTimer = setInterval(() => {
      // The sweep runs watchdog code now (supervision, force-close): never let a
      // failure there become an unhandled rejection in the host process.
      void this.pollSessions().catch((error: unknown) => {
        this.logger.warn(`device-mesh: session maintenance failed: ${errorMessage(error)}`)
      })
    }, this.sessionPingIntervalMs)
    this.pingTimer.unref?.()
    if (this.routeProbeIntervalMs > 0) {
      this.routeProbeAbort = new AbortController()
      this.routeProbeTimer = setInterval(() => {
        const signal = this.routeProbeAbort?.signal
        if (signal === undefined || signal.aborted) return
        void this.probeRoutes(signal).catch((error: unknown) => {
          this.logger.warn(`device-mesh: route probe failed: ${errorMessage(error)}`)
        })
      }, this.routeProbeIntervalMs)
      this.routeProbeTimer.unref?.()
    }
    this.pruneTimer = setInterval(() => {
      this.pairing.pruneExpired()
      this.prunePortalIdle()
      // Inbound grants are re-checked at most this often, so a revoked or
      // expired controller's established session is closed within 30 s (the
      // upper bound) rather than surviving until its next RPC.
      this.pruneInboundSessions()
    }, 30_000)
    this.pruneTimer.unref?.()
  }

  /** Close every listener, session and portal. */
  async stop(): Promise<void> {
    if (!this.started) return
    this.started = false
    if (this.pingTimer !== undefined) clearInterval(this.pingTimer)
    if (this.routeProbeTimer !== undefined) clearInterval(this.routeProbeTimer)
    if (this.routeRetryTimer !== undefined) clearTimeout(this.routeRetryTimer)
    if (this.pruneTimer !== undefined) clearInterval(this.pruneTimer)
    this.pingTimer = undefined
    this.routeProbeTimer = undefined
    this.routeRetryTimer = undefined
    this.routeRetryPending = false
    this.routeProbeAbort?.abort()
    this.routeProbeAbort = undefined
    this.pruneTimer = undefined
    this.pairing.stop()
    for (const deviceId of [...this.portals.keys()]) {
      await this.closePortal(deviceId)
    }
    for (const runtime of this.daemons.values()) {
      runtime.epoch += 1
      runtime.attemptAbort?.abort()
      runtime.attemptAbort = undefined
      if (runtime.reconnectTimer !== undefined) clearTimeout(runtime.reconnectTimer)
      runtime.reconnectTimer = undefined
      runtime.session?.close()
    }
    for (const deviceId of [...this.inbound.keys()]) this.closeInboundSessions(deviceId)
    this.daemons.clear()
    this.inbound.clear()
    const relay = this.relayDaemon
    this.relayDaemon = undefined
    if (relay !== undefined) await relay.close().catch(() => {})
    const direct = this.directListener
    this.directListener = undefined
    if (direct !== undefined) await direct.close().catch(() => {})
    this.portalDaemon.close()
    this.changed()
  }

  // -------------------------------------------------------------------------
  // Daemon role: direct listener + relay daemon
  // -------------------------------------------------------------------------

  private async startDirect(): Promise<void> {
    const settings = this.store.getSettings()
    if (!settings.direct.enabled) return
    const start = this.factories.startDirectListener
    if (start === undefined) {
      this.logger.warn('device-mesh: direct transport is unavailable; listener not started')
      return
    }
    const attempt = async (port: number): Promise<DirectListener> => start(
      {
        port,
        host: this.directHost,
        maxConnections: DIRECT_MAX_CONNECTIONS,
      },
      (transport) => {
        this.onInboundTransport(transport, 'direct')
      },
    )
    try {
      this.directListener = await attempt(settings.direct.port)
    } catch (error) {
      if (settings.direct.port !== 0) {
        this.logger.warn(`device-mesh: could not bind direct port ${String(settings.direct.port)}; falling back to an OS-assigned port`)
        try {
          this.directListener = await attempt(0)
        } catch (fallbackError) {
          this.logger.warn(`device-mesh: direct listener unavailable: ${errorMessage(fallbackError)}`)
        }
      } else {
        this.logger.warn(`device-mesh: direct listener unavailable: ${errorMessage(error)}`)
      }
    }
    if (!this.started && this.directListener !== undefined) {
      const stale = this.directListener
      this.directListener = undefined
      await stale.close().catch(() => {})
    }
    this.listenPort = this.directListener?.port ?? 0
  }

  private async startRelay(): Promise<void> {
    const settings = this.store.getSettings()
    if (!settings.relay.enabled || settings.relay.endpoint === null) return
    const start = this.factories.startRelayDaemon
    if (start === undefined) {
      this.logger.warn('device-mesh: relay transport is unavailable; relay not started')
      return
    }
    const serverId = await this.store.ensureRelayServerId()
    try {
      const relay = await start(
        {
          url: settings.relay.endpoint,
          serverId,
          version: 2,
          minBackoffMs: RECONNECT_MIN_MS,
          maxBackoffMs: RECONNECT_MAX_MS,
        },
        (transport) => {
          this.onInboundTransport(transport, 'relay')
        },
      )
      if (!this.started) {
        await relay.close().catch(() => {})
        return
      }
      this.relayDaemon = relay
      this.relayConnected = relay.connected
      let announcedReady = false
      relay.onConnect?.(() => {
        if (this.relayDaemon !== relay) return
        this.relayConnected = true
        if (announcedReady) {
          void this.store.appendAudit({ action: 'relay.connected' })
        }
        this.changed()
      })
      relay.onDisconnect(() => {
        if (this.relayDaemon !== relay) return
        this.relayConnected = false
        void this.store.appendAudit({ action: 'relay.disconnected' })
        this.changed()
      })
      void relay.ready.then(() => {
        if (this.relayDaemon !== relay) return
        announcedReady = true
        this.relayConnected = relay.connected
        void this.store.appendAudit({ action: 'relay.connected' })
        this.changed()
      }).catch((error: unknown) => {
        this.logger.warn(`device-mesh: relay daemon failed: ${errorMessage(error)}`)
      })
    } catch (error) {
      this.logger.warn(`device-mesh: relay daemon unavailable: ${errorMessage(error)}`)
    }
  }

  private onInboundTransport(transport: MeshTransport, source: 'direct' | 'relay'): void {
    if (this.onInboundTransportCallback === undefined) {
      this.logger.warn(`device-mesh: inbound ${source} transport accepted but no session layer is wired; closing it`)
      transport.close(1011, 'session layer unavailable')
      return
    }
    try {
      this.onInboundTransportCallback(transport, source)
    } catch (error) {
      this.logger.warn(`device-mesh: inbound transport dispatch failed: ${errorMessage(error)}`)
      transport.close(1011, 'session layer failed')
    }
  }

  // -------------------------------------------------------------------------
  // Daemon handlers (mounted on an inbound session by the composition root)
  // -------------------------------------------------------------------------

  /**
   * Build the daemon-side handlers for one authenticated session.
   * @param controllerDeviceId - authenticated controller device id.
   * @returns handlers consumed by the session/channel layer.
   */
  createDaemonHandlers(
    controllerDeviceId: string | (() => string | undefined),
  ): DaemonSessionHandlers {
    const deviceIdOf = typeof controllerDeviceId === 'function'
      ? controllerDeviceId
      : () => controllerDeviceId
    const requireScope = (): PeerRecord => {
      const controllerDeviceIdValue = deviceIdOf()
      if (controllerDeviceIdValue === undefined) {
        throw new MeshRpcError('mesh/unauthorized', 'controller has not completed authentication')
      }
      const peer = this.store.findPeer('controllers', controllerDeviceIdValue)
      if (peer === undefined) throw new MeshRpcError('mesh/unauthorized', 'controller is not paired')
      if (peer.revokedAt !== null) throw new MeshRpcError('mesh/revoked', 'controller has been revoked')
      const expiresAt = peer.scope.expiresAt
      if (expiresAt !== null && expiresAt <= Math.floor(this.now() / 1000)) {
        throw new MeshRpcError('mesh/unauthorized', 'controller grant has expired')
      }
      return peer
    }
    /** Mutating/portal operations require the full control grant of v1. */
    const ensureControl = (peer: PeerRecord): void => {
      if (peer.scope.kind !== 'control') {
        throw new MeshRpcError('mesh/unauthorized', 'controller grant is view-only')
      }
    }
    /**
     * A portal is an unauthenticated view of the daemon's whole DSH origin, so
     * it cannot be narrowed to an allowlist. Only a full control grant may use
     * it; view or workspace-limited controllers are refused (fail closed).
     */
    const ensurePortalAllowed = (peer: PeerRecord): void => {
      ensureControl(peer)
      if (peer.scope.workspaces !== 'all') {
        throw new MeshRpcError(
          'mesh/unauthorized',
          'portal access requires a full control grant over all workspaces',
        )
      }
    }
    /** Apply the controller's workspace allowlist to a listing. */
    const filterWorkspaces = (peer: PeerRecord, result: WorkspacesResult): WorkspacesResult => {
      const allowed = peer.scope.workspaces
      if (allowed === 'all') return result
      const ids = new Set(allowed)
      return {
        updatedAt: result.updatedAt,
        workspaces: result.workspaces.filter(workspace => ids.has(workspace.id)),
        ...(result.truncated === true ? { truncated: true } : {}),
      }
    }
    /**
     * A workspace-limited grant may only mutate Sessions it can see. The
     * bounded listing is not authoritative, so resolve the Session's owning
     * workspace directly; an unknown owner fails closed.
     */
    const ensureSessionInScope = async (peer: PeerRecord, sessionId: string): Promise<void> => {
      const allowed = peer.scope.workspaces
      if (allowed === 'all') return
      const workspaceId = await this.workspaces.workspaceIdOf(sessionId)
      if (workspaceId === undefined || !allowed.includes(workspaceId)) {
        throw new MeshRpcError('mesh/unauthorized', 'Session is outside the controller workspace grant')
      }
    }
    const handlers: DaemonSessionHandlers = {
      rpc: async (method, params) => {
        // `pair.status` is the only call a not-yet-approved controller may make
        // (docs/PROTOCOL.md §4.2 rule 3), so it is answered before scope checks.
        if (method === 'pair.status') {
          const requestId = isRecord(params) && typeof params.requestId === 'string'
            ? params.requestId
            : ''
          if (requestId.length === 0) throw new MeshRpcError('mesh/bad-request', 'pair.status needs requestId')
          const status = this.pairing.getStatus(requestId)
          if (status.state === 'approved' && status.peer === undefined) {
            // Approval is persisted asynchronously; report pending until the
            // controller record exists so the next RPC can be authorized.
            return { state: 'pending' }
          }
          return status.peer !== undefined
            ? { state: status.state, peer: status.peer }
            : { state: status.state }
        }
        const peer = requireScope()
        switch (method) {
          case 'info':
            return this.info()
          case 'routes.list':
            // A paired controller may ask where this daemon is currently
            // reachable so a pairing ticket that only contained relay (direct
            // was disabled/unreachable at pairing time) can discover newly
            // enabled LAN/Tailscale listeners without requiring re-pairing.
            ensureControl(peer)
            return { endpoints: this.currentEndpoints() }
          case 'workspaces.list': {
            const refresh = isRecord(params) && params.refresh === true
            return filterWorkspaces(peer, await this.workspaces.list({ refresh }))
          }
          case 'session.archive': {
            ensureControl(peer)
            const sessionId = isRecord(params) && typeof params.sessionId === 'string'
              ? params.sessionId
              : ''
            if (sessionId.length === 0) throw new MeshRpcError('mesh/bad-request', 'session.archive needs sessionId')
            await ensureSessionInScope(peer, sessionId)
            const stopActivity = isRecord(params) && params.stopActivity === true
            await this.workspaces.archiveSession(sessionId, stopActivity ? { stopActivity: true } : {})
            return { archived: true }
          }
          case 'session.unarchive': {
            ensureControl(peer)
            const sessionId = isRecord(params) && typeof params.sessionId === 'string'
              ? params.sessionId
              : ''
            if (sessionId.length === 0) throw new MeshRpcError('mesh/bad-request', 'session.unarchive needs sessionId')
            await ensureSessionInScope(peer, sessionId)
            await this.workspaces.unarchiveSession(sessionId)
            return { archived: false }
          }
          case 'workspaces.subscribe':
            // v1 has no daemon→controller event channel in the session seam;
            // the controller polls `workspaces.list` instead.
            return { ok: true }
          case 'portal.prepare':
            ensurePortalAllowed(peer)
            await this.portalDaemon.prepare()
            return { ok: true }
          case 'ping':
            return { now: this.now() }
          default:
            throw new MeshRpcError('mesh/not-found', `unknown RPC method ${JSON.stringify(method)}`)
        }
      },
      http: async (params, body, signal) => {
        ensurePortalAllowed(requireScope())
        return this.portalDaemon.http(params, body, signal)
      },
      ws: async (params, signal) => {
        ensurePortalAllowed(requireScope())
        return this.portalDaemon.ws(params, signal)
      },
    }
    return handlers
  }

  /**
   * Whether one more inbound controller session may be admitted (total cap).
   * The host checks this before starting the Noise handshake so a flood of
   * accepted sockets is closed cheaply with 1013 "mesh busy".
   */
  canAcceptInbound(): boolean {
    let total = this.inFlightInbound
    for (const sessions of this.inbound.values()) {
      for (const session of sessions) {
        if (session.open) total += 1
      }
    }
    return total < MAX_INBOUND_SESSIONS
  }

  /**
   * Reserve one inbound slot before starting Noise/app-auth so a burst of
   * pre-auth sockets cannot bypass {@link MAX_INBOUND_SESSIONS}. Release the
   * reservation right before handing the authenticated session to
   * {@link noteInboundOpened} or when the handshake fails.
   */
  tryReserveInbound(): (() => void) | undefined {
    if (!this.canAcceptInbound()) return undefined
    this.inFlightInbound += 1
    let released = false
    return () => {
      if (released) return
      released = true
      this.inFlightInbound = Math.max(0, this.inFlightInbound - 1)
    }
  }

  /**
   * Record that an inbound controller session became usable.
   *
   * @param quiet - the peer is only RTT-probing this carrier. The session still
   * occupies its inbound slot and counts toward the per-controller cap, but it
   * must not rewrite `lastSeenAt`, append session audit entries, or trigger
   * state-change notifications every probe round.
   */
  noteInboundOpened(controllerDeviceId: string, session: MeshSession, quiet = false): void {
    const existing = this.inbound.get(controllerDeviceId)
    if ((existing?.size ?? 0) >= MAX_INBOUND_SESSIONS_PER_CONTROLLER) {
      this.logger.warn(
        `device-mesh: controller ${controllerDeviceId} reached the inbound session limit `
        + `(${MAX_INBOUND_SESSIONS_PER_CONTROLLER}); closing new session`,
      )
      session.close()
      return
    }
    if (!this.canAcceptInbound()) {
      this.logger.warn(
        `device-mesh: inbound session limit (${MAX_INBOUND_SESSIONS}) reached; closing new session`,
      )
      session.close()
      return
    }
    const sessions = existing ?? new Set<MeshSession>()
    sessions.add(session)
    this.inbound.set(controllerDeviceId, sessions)
    if (!quiet) {
      void this.store.patchPeer('controllers', controllerDeviceId, {
        lastSeenAt: nowIso(this.now),
      }).catch(() => {})
      void this.store.appendAudit({ action: 'session.opened', peer: controllerDeviceId, detail: 'inbound' })
      this.changed()
    }
  }

  /** Record that an inbound controller session ended. */
  noteInboundClosed(controllerDeviceId: string, session: MeshSession, detail = 'inbound', quiet = false): void {
    const sessions = this.inbound.get(controllerDeviceId)
    if (sessions !== undefined) {
      sessions.delete(session)
      if (sessions.size === 0) this.inbound.delete(controllerDeviceId)
    }
    if (!quiet) {
      void this.store.appendAudit({ action: 'session.closed', peer: controllerDeviceId, detail })
      this.changed()
    }
  }

  /**
   * Close every inbound session of one controller. Used by revocation and by the
   * periodic grant re-check so a long-lived portal WebSocket cannot outlive the
   * peer record that authorized it (docs/PROTOCOL.md §9).
   * @param controllerDeviceId - paired controller whose sessions should end.
   */
  private closeInboundSessions(controllerDeviceId: string): void {
    const sessions = this.inbound.get(controllerDeviceId)
    if (sessions === undefined) return
    this.inbound.delete(controllerDeviceId)
    for (const session of sessions) {
      try {
        session.close()
      } catch {
        // Already closed by the peer.
      }
    }
    this.changed()
  }

  /**
   * Re-check every inbound controller's grant. A session whose peer was revoked,
   * forgot, or whose grant expired is closed instead of waiting for its next RPC.
   */
  private pruneInboundSessions(): void {
    for (const [deviceId, sessions] of [...this.inbound.entries()]) {
      const record = this.store.findPeer('controllers', deviceId)
      const peer = this.lookupPairedController(deviceId)
      let changed = false
      for (const session of [...sessions]) {
        if (!session.open) {
          // The close listener (`noteInboundClosed`) normally removes it first.
          sessions.delete(session)
          changed = true
          continue
        }
        if (peer !== undefined) continue
        // A first-time pairing session is not a peer record yet; its live
        // `pairing` getter stays `pending` until the daemon user decides, and
        // the pairing service owns the approval timeout. Never prune it — but a
        // pending request from an already-revoked controller is not first
        // contact and must still be closed.
        const notRevoked = record === undefined || record.revokedAt === null
        if (notRevoked && session.pairing?.approval === 'pending') continue
        sessions.delete(session)
        changed = true
        try {
          session.close()
        } catch {
          // Already closed by the peer.
        }
      }
      if (sessions.size === 0) this.inbound.delete(deviceId)
      if (changed) this.changed()
    }
  }

  /**
   * Look up a paired controller (revocation/expiry aware).
   * @param deviceId - controller id from `client_auth`.
   * @returns the record, or `undefined` when not usable.
   */
  lookupPairedController(deviceId: string): PeerRecord | undefined {
    const peer = this.store.findPeer('controllers', deviceId)
    if (peer === undefined || peer.revokedAt !== null) return undefined
    const expiresAt = peer.scope.expiresAt
    if (expiresAt !== null && expiresAt <= Math.floor(this.now() / 1000)) return undefined
    return peer
  }

  /**
   * Handle a first-time `pair-token` authentication: claim the one-time token,
   * prompt the local user and, when approved, persist the controller.
   *
   * @param controller - controller descriptor from `client_auth`.
   * @param token - one-time token from the QR code.
   * @param handshakeHash - Noise handshake hash (used for the SAS).
   * @returns outcome consumed by the session layer's auth callback.
   */
  async beginPairToken(
    controller: DeviceDescriptor,
    token: string,
    handshakeHash: Uint8Array,
    sas?: string,
  ): Promise<DaemonAuthOutcome> {
    return this.exclusivePairing(async () => {
      // A revoked controller keeps its old record (and scope) until the local user
      // explicitly forgets it; re-pairing must not silently clear the revocation.
      const existing = this.store.findPeer('controllers', controller.deviceId)
      if (existing !== undefined && existing.revokedAt !== null) {
        throw new PairingError('mesh/revoked', 'controller was revoked; forget it before pairing again')
      }
      const claim = await this.pairing.beginPairToken(this.store.getIdentity().deviceId, token)
      if (!claim.ok) throw new MeshRpcError(claim.code, claim.message)
      const sasValue = sas ?? computeSas(
        handshakeHash,
        controller.signPk,
        this.store.getIdentity().signPk,
      )
      const pending = this.pairing.requestApproval(controller, sasValue)
      const requestId = pending.request.requestId
      // Auto-approval (and the manual path) both resolve through this wrapper, so
      // the decision only reaches the channel after the controller is persisted.
      // A persistence failure rejects `decide`, which makes the channel close the
      // session instead of reporting a bogus "approved" state.
      const decide = pending.decide.then(async (decision) => {
        if (!decision.approved) return decision
        // Persist under the same pairing lock as approve/revoke/forget and only
        // while the decision is still authoritative: a revoke/forget that
        // cancelled the request must not be undone by this late write (M8).
        return this.exclusivePairing(async () => {
          if (this.pairing.getStatus(requestId).state !== 'approved') {
            return { approved: false }
          }
          await this.persistController(
            controller,
            this.pairing.scopeOf(requestId) ?? defaultControlScope(),
          )
          return decision
        })
      })
      // Direct broker callers may never await `decide`; the channel observes the
      // rejection itself, so keep a handled branch to avoid an unhandled
      // rejection when persistence fails during shutdown.
      decide.catch(() => undefined)
      return { kind: 'pair-approval-required', requestId, decide }
    })
  }

  /** Persist (or refresh) a paired controller record. */
  private async persistController(peer: DeviceDescriptor, scope: PairingScope): Promise<void> {
    const existing = this.store.findPeer('controllers', peer.deviceId)
    if (existing !== undefined && existing.revokedAt !== null) {
      throw new PairingError('mesh/revoked', 'controller was revoked; forget it before pairing again')
    }
    assertSupportedPairingScope(scope)
    const record: PeerRecord = {
      deviceId: peer.deviceId,
      name: peer.name,
      platform: peer.platform,
      signPk: peer.signPk,
      dhPk: peer.dhPk,
      scope,
      pairedAt: existing?.pairedAt ?? nowIso(this.now),
      lastSeenAt: nowIso(this.now),
      revokedAt: null,
    }
    // Persistence failure must be visible to the caller: reporting an approval
    // without a peer record would authorize nothing and leave the UI lying.
    await this.store.upsertPeer('controllers', record)
    this.changed()
  }

  /**
   * Approve a pending pairing request from the local UI.
   *
   * The controller is persisted first so `pair.status` never reports "approved"
   * for a peer the daemon handlers cannot authorize. The request is re-checked
   * inside the pairing lock; if a concurrent deny/timeout won the race, the
   * freshly persisted record is rolled back and the call fails with
   * `mesh/unauthorized` (H2).
   *
   * @param requestId - request shown in `state().pendingPairings`.
   * @param scope - grant to persist once the controller is approved.
   */
  async approvePairing(
    requestId: string,
    scope?: PairingScope,
  ): Promise<{ readonly requestId: string; readonly approved: boolean }> {
    // v1 cannot enforce restricted grants; reject before persisting anything so
    // the UI never shows a limited pairing while the peer actually has control.
    const effectiveScope = scope ?? this.pairing.scopeOf(requestId) ?? defaultControlScope()
    assertSupportedPairingScope(effectiveScope)
    return this.exclusivePairing(async () => {
      const peer = this.pairing.peerOf(requestId)
      if (peer === undefined) {
        throw new MeshRpcError('mesh/not-found', 'no pending pairing request with that id')
      }
      // Re-validate under the lock: `getStatus` prunes expired requests, so a
      // timeout that elapsed while we waited is reported as no-longer-pending.
      const status = this.pairing.getStatus(requestId)
      if (status.state !== 'pending') {
        throw new MeshRpcError('mesh/unauthorized', 'pairing request is no longer pending')
      }
      const previous = this.store.findPeer('controllers', peer.deviceId)
      if (previous !== undefined && previous.revokedAt !== null) {
        throw new PairingError('mesh/revoked', 'controller was revoked; forget it before pairing again')
      }
      await this.persistController(peer, effectiveScope)
      let approved: ReturnType<PairingService['approve']>
      try {
        approved = this.pairing.approve(requestId, effectiveScope)
      } catch (error) {
        // Defensive: an unexpected throw from the decision layer must not leave
        // the controller persisted without an approval decision.
        await this.rollbackController(peer.deviceId, previous)
        throw error
      }
      if (approved === undefined) {
        // A concurrent deny/timeout resolved the request after the persistence
        // await. Undo the just-written record so an unapproved controller is
        // never left paired.
        await this.rollbackController(peer.deviceId, previous)
        throw new MeshRpcError('mesh/unauthorized', 'pairing request was denied before it could be approved')
      }
      this.changed()
      return { requestId, approved: true }
    })
  }

  /** Deny a pending pairing request from the local UI. */
  denyPairing(requestId: string): { readonly requestId: string; readonly approved: boolean } {
    const request = this.pairing.deny(requestId)
    if (request === undefined) {
      throw new MeshRpcError('mesh/not-found', 'no pending pairing request with that id')
    }
    this.changed()
    return { requestId, approved: false }
  }

  /**
   * Cancel a first-contact request when its controller session goes away before
   * the local user decides. Without this a prompt can outlive the session and
   * persist a controller that already gave up (and can never reconnect).
   * @param requestId - request carried by the pending `server_auth`.
   * @param session - authenticated controller session to watch.
   */
  trackPendingPairing(requestId: string, session: MeshSession): void {
    void session.closed.then(() => {
      this.cancelPendingPairing(requestId)
    })
  }

  /** Deny a still-pending first-contact request; no-op once decided. */
  cancelPendingPairing(requestId: string): void {
    if (this.pairing.getStatus(requestId).state !== 'pending') return
    this.pairing.deny(requestId, 'pairing session closed')
    this.changed()
  }

  /** Full `info` payload advertised to controllers. */
  info(): MeshInfo {
    const identity = this.store.getIdentity()
    return {
      device: {
        deviceId: identity.deviceId,
        name: identity.name,
        platform: identity.platform,
        signPk: identity.signPk,
        dhPk: identity.dhPk,
        appVersion: this.appVersion,
      },
      protocol: PROTOCOL_VERSION,
      capabilities: [...CAPABILITIES],
      hostLabel: identity.name,
    }
  }

  // -------------------------------------------------------------------------
  // Pairing (daemon view + controller link completion)
  // -------------------------------------------------------------------------

  /** Reachable endpoints advertised in a pairing ticket, in preference order. */
  currentEndpoints(): PairingEndpoint[] {
    const endpoints: PairingEndpoint[] = []
    for (const url of this.directListener?.urls ?? []) {
      endpoints.push({ k: 'direct', url })
    }
    const relay = relayEndpointOf(this.store.getSettings(), this.store.getRelayServerId())
    if (relay !== undefined) endpoints.push(relay)
    return endpoints
  }

  /** Create a signed pairing ticket / link for this device. */
  async createPairingTicket(): Promise<CreatedPairingTicket> {
    const endpoints = this.currentEndpoints()
    if (endpoints.length === 0) {
      throw new PairingError(
        'mesh/unsupported',
        'no reachable endpoint: enable the direct listener or configure the relay first',
      )
    }
    const created = await this.pairing.createTicket(endpoints)
    return {
      link: created.link,
      expiresAt: new Date(created.expiresAtMs).toISOString(),
      ticket: created.ticket,
    }
  }

  /**
   * Inspect a pairing link without pinning the peer or dialing anything.
   *
   * The client uses this preflight to show the plaintext-relay warning before
   * the controller calls {@link pairWithLink}; nothing is persisted here and an
   * invalid or expired link fails with the usual `PairingError` code.
   *
   * @param link - scanned/pasted pairing link.
   * @returns verified ticket facts plus the endpoints that need confirmation.
   */
  inspectPairingLink(link: string): PairingLinkInspection {
    const ticket = parsePairingLink(link, this.now())
    return {
      deviceId: ticket.id,
      name: ticket.name,
      platform: ticket.platform,
      endpoints: ticket.eps.map(endpoint => endpoint.url),
      insecureEndpoints: insecureRelayEndpointUrls(ticket.eps),
    }
  }

  /**
   * Finish pairing as the controller *without blocking the browser request*.
   *
   * The daemon record is pinned and persisted immediately, then the physical
   * dial/Noise handshake runs in the background. `state()` exposes progress:
   * `connecting` (+ statusDetail) while waiting, `online` once the daemon's
   * local user approved, `error` with a detail if it never connects.
   *
   * @param link - scanned/pasted pairing link.
   * @param options - `confirmInsecure: true` accepts a ticket that relays over
   *   plaintext `ws://` to a non-loopback host. The client sets it only after
   *   the user confirmed the affected relay URLs; without it such a link fails
   *   with `mesh/insecure-transport`, so a programmatic caller cannot pin a
   *   plaintext relay by accident.
   * @returns device view with the freshly pinned daemon (usually `connecting`).
   */
  async pairWithLink(
    link: string,
    options: { readonly confirmInsecure?: boolean } = {},
  ): Promise<MeshDeviceView> {
    const ticket = parsePairingLink(link, this.now())
    const insecure = insecureRelayEndpointUrls(ticket.eps)
    if (insecure.length > 0 && options.confirmInsecure !== true) {
      throw new PairingError(
        'mesh/insecure-transport',
        `pairing link uses an unencrypted relay: ${insecure.join(', ')}; confirm the plaintext relay warning to continue`,
      )
    }
    const view = await this.exclusivePairing(async () => {
      const existing = this.store.findPeer('daemons', ticket.id)
      if (existing !== undefined) {
        if (existing.revokedAt !== null) {
          throw new PairingError('mesh/revoked', 'this device was revoked; forget it before pairing again')
        }
        if (existing.signPk !== ticket.signPk || existing.dhPk !== ticket.dhPk) {
          throw new PairingError('mesh/unauthorized', 'paired device identity changed; forget it before pairing again')
        }
      }
      if (this.connector === undefined) {
        throw new PairingError('mesh/unsupported', 'session layer is unavailable')
      }
      const nextRecord: PeerRecord = {
        deviceId: ticket.id,
        name: ticket.name,
        platform: ticket.platform,
        signPk: ticket.signPk,
        dhPk: ticket.dhPk,
        scope: existing?.scope ?? defaultControlScope(),
        pairedAt: existing?.pairedAt ?? nowIso(this.now),
        lastSeenAt: nowIso(this.now),
        revokedAt: null,
        endpoints: ticket.eps,
      }
      await this.store.upsertPeer('daemons', nextRecord)
      const nextRuntime = this.runtimeFor(nextRecord.deviceId)
      nextRuntime.manualDisconnect = false
      nextRuntime.pairingTerminal = false
      // Remember what to restore if the first-contact handshake never becomes an
      // approved pairing (H3): a brand-new record is removed again, an existing
      // one is restored.
      nextRuntime.pairingRollback = { previous: existing }
      nextRuntime.pairingSession = undefined
      // A failed re-pair attempt must not hide an already working session (H4).
      if (nextRuntime.session?.open !== true) {
        nextRuntime.status = 'connecting'
        nextRuntime.detail = 'waiting for the controlled device to approve pairing'
      }
      // Start the attempt inside the pairing lock so concurrent `pairWithLink`
      // calls preserve strict write/epoch order and cannot race `forgetPeer`.
      const attempt = this.startAttempt(nextRuntime, (epoch, signal) =>
        this.establishPairing(nextRecord, ticket, nextRuntime, epoch, signal))
      attempt.catch(() => undefined)
      return this.requireView(nextRecord.deviceId)
    })
    this.changed()
    return view
  }

  /** Background half of {@link pairWithLink}: dial, handshake, adopt. */
  private async establishPairing(
    record: PeerRecord,
    ticket: PairingTicket,
    runtime: DaemonRuntime,
    epoch: number,
    signal: AbortSignal,
  ): Promise<void> {
    const connector = this.connector
    if (connector === undefined) return
    const remote: DeviceDescriptor = {
      deviceId: record.deviceId,
      name: record.name,
      platform: record.platform,
      signPk: record.signPk,
      dhPk: record.dhPk,
    }
    let lastError: unknown
    for (const endpoint of ticket.eps) {
      if (!this.isAttemptCurrent(runtime, record.deviceId, epoch)) return
      const timeout = new AbortController()
      // This timer only bounds one endpoint's dial/handshake; the approval
      // watcher below uses the (longer) pairing-approval window.
      const timer = setTimeout(() =>{  timeout.abort() }, PAIRING_CONNECT_TIMEOUT_MS)
      timer.unref?.()
      let transport: MeshTransport | undefined
      try {
        // Do not let one dead endpoint consume the whole approval window: dial
        // with a short per-endpoint budget, then keep the longer signal while
        // the daemon's local user decides.
        const dialTimeout = new AbortController()
        const dialTimer = setTimeout(() =>{  dialTimeout.abort() }, ENDPOINT_DIAL_TIMEOUT_MS)
        dialTimer.unref?.()
        let dialSignal: AbortSignal
        try {
          dialSignal = AbortSignal.any([signal, timeout.signal, dialTimeout.signal])
          transport = await this.dialEndpoint(endpoint, dialSignal)
        } finally {
          clearTimeout(dialTimer)
        }
        const sessionSignal = AbortSignal.any([signal, timeout.signal])
        if (!this.isAttemptCurrent(runtime, record.deviceId, epoch)) {
          transport.close(4001, 'pairing cancelled')
          return
        }
        const { session } = await connector.connect({
          transport,
          remote,
          auth: { kind: 'pair-token', token: ticket.tok, ticket },
          signal: sessionSignal,
        })
        if (!this.adoptSession(runtime, record, session, epoch)) {
          // A newer attempt (or an explicit cancel) superseded this handshake.
          session.close()
          return
        }
        runtime.activeEndpoint = endpoint
        this.scheduleRouteProbe(ROUTE_INITIAL_PROBE_MS)
        void this.store.patchPeer('daemons', record.deviceId, {
          lastSeenAt: nowIso(this.now),
          endpoints: [endpoint, ...ticket.eps.filter(item => item !== endpoint)],
        }).catch(() => {})
        await this.store.appendAudit({
          action: 'session.opened',
          peer: record.deviceId,
          detail: 'pair-token',
        })
        this.changed()
        return
      } catch (error) {
        lastError = error
        transport?.close(4001, 'pairing failed')
        if (!this.isAttemptCurrent(runtime, record.deviceId, epoch)) return
        this.logger.warn(`device-mesh: pairing attempt via ${endpoint.k} failed: ${errorCodeAndMessage(error)}`)
      } finally {
        clearTimeout(timer)
      }
    }
    if (!this.isAttemptCurrent(runtime, record.deviceId, epoch)) return
    // A session that is already online stays authoritative: an attempt that
    // could not even establish a session must not turn it into an error (H4).
    if (runtime.session?.open === true) return
    if (runtime.pairingTerminal) return
    const detail = lastError === undefined
      ? 'no endpoint was reachable'
      : `pairing failed: ${errorCodeAndMessage(lastError)}`
    runtime.pairingTerminal = true
    runtime.epoch += 1
    const rollbackEpoch = runtime.epoch
    runtime.attemptAbort?.abort()
    runtime.attemptAbort = undefined
    runtime.pairingSession = undefined
    runtime.connecting = undefined
    runtime.manualDisconnect = true
    runtime.status = 'error'
    runtime.detail = detail
    const rollback = runtime.pairingRollback
    runtime.pairingRollback = undefined
    if (rollback !== undefined) {
      if (this.daemons.get(record.deviceId) === runtime && rollback.previous === undefined) {
        this.daemons.delete(record.deviceId)
      }
      await this.rollbackFailedDaemonPeer(runtime, record.deviceId, rollbackEpoch, rollback)
      await this.store.appendAudit({ action: 'session.closed', peer: record.deviceId, detail: 'pairing-failed' })
    }
    this.changed()
  }

  // -------------------------------------------------------------------------
  // Controller role: connections
  // -------------------------------------------------------------------------

  /** Ensure a controller session to a paired daemon is up. */
  async connectDevice(deviceId: string): Promise<MeshDeviceView> {
    const peer = this.requireDaemon(deviceId)
    if (peer.revokedAt !== null) throw new MeshRpcError('mesh/revoked', 'device has been revoked')
    const runtime = this.runtimeFor(deviceId)
    runtime.manualDisconnect = false
    // An explicit connect (user action or DSH start) also ends a terminal
    // first-contact outcome, so the supervision sweep resumes afterwards.
    runtime.pairingTerminal = false
    if (runtime.session?.open === true) return this.requireView(deviceId)
    if (runtime.connecting !== undefined) {
      // Single-flight: a duplicate connect joins the attempt already running
      // instead of establishing a second session (H4).
      await runtime.connecting.catch(() => {})
      return this.requireView(deviceId)
    }
    const connecting = this.startAttempt(runtime, (epoch, signal) =>
      this.establish(runtime, peer, false, epoch, signal))
    await connecting
    return this.requireView(deviceId)
  }

  /** User-initiated disconnect: no automatic reconnect. */
  async disconnectDevice(deviceId: string): Promise<MeshDeviceView> {
    const runtime = this.runtimeFor(deviceId)
    runtime.manualDisconnect = true
    // Invalidate and abort an in-flight dial/handshake so its late success can
    // never re-adopt a session after the user disconnected (H5).
    this.cancelAttempt(runtime)
    if (runtime.reconnectTimer !== undefined) clearTimeout(runtime.reconnectTimer)
    runtime.reconnectTimer = undefined
    const session = runtime.session
    runtime.session = undefined
    runtime.status = 'offline'
    runtime.detail = undefined
    if (session !== undefined) session.close()
    await this.store.appendAudit({ action: 'session.closed', peer: deviceId, detail: 'manual' })
    this.changed()
    return this.requireView(deviceId)
  }

  private async establish(
    runtime: DaemonRuntime,
    peer: PeerRecord,
    automatic: boolean,
    epoch: number,
    signal: AbortSignal,
  ): Promise<MeshSession> {
    const connector = this.connector
    if (connector === undefined) {
      runtime.status = 'error'
      runtime.detail = 'session layer is unavailable'
      this.changed()
      throw new MeshRpcError('mesh/unsupported', runtime.detail)
    }
    // Dial only routes learned from that daemon's signed ticket. The local
    // relay configuration (and its own `serverId`) routes to this device, not to
    // the peer, so it can never stand in for a missing peer endpoint.
    const endpoints = peer.endpoints !== undefined && peer.endpoints.length > 0
      ? peer.endpoints
      : []
    if (endpoints.length === 0) {
      runtime.status = 'error'
      runtime.detail = 'no cached endpoint; re-pair with a fresh pairing link'
      this.changed()
      throw new MeshRpcError('mesh/not-found', runtime.detail)
    }
    if (!this.isAttemptCurrent(runtime, peer.deviceId, epoch)) {
      throw new MeshRpcError('mesh/internal', 'connection attempt was cancelled')
    }
    runtime.status = 'connecting'
    runtime.detail = undefined
    this.changed()
    let lastError: unknown
    for (const endpoint of endpoints) {
      if (!this.isAttemptCurrent(runtime, peer.deviceId, epoch)) {
        throw new MeshRpcError('mesh/internal', 'connection attempt was cancelled')
      }
      const timeout = new AbortController()
      const timer = setTimeout(() =>{  timeout.abort() }, HANDSHAKE_TIMEOUT_MS * 3)
      timer.unref?.()
      const sessionSignal = AbortSignal.any([signal, timeout.signal])
      let transport: MeshTransport | undefined
      try {
        const dialTimeout = new AbortController()
        const dialTimer = setTimeout(() =>{  dialTimeout.abort() }, ENDPOINT_DIAL_TIMEOUT_MS)
        dialTimer.unref?.()
        try {
          transport = await this.dialEndpoint(
            endpoint,
            AbortSignal.any([signal, timeout.signal, dialTimeout.signal]),
          )
        } finally {
          clearTimeout(dialTimer)
        }
        if (!this.isAttemptCurrent(runtime, peer.deviceId, epoch)) {
          transport.close(4001, 'connect cancelled')
          throw new MeshRpcError('mesh/internal', 'connection attempt was cancelled')
        }
        // Record why the carrier died. The session layer turns a transport close
        // into `session.closed` without the code, and "the device just went
        // offline" is not diagnosable after the fact.
        const closeInfo: { current: TransportCloseInfo | undefined } = { current: undefined }
        transport.onClose((info) => {
          closeInfo.current = info
        })
        const { session } = await connector.connect({
          transport,
          remote: peer,
          auth: { kind: 'paired' },
          signal: sessionSignal,
        })
        if (!this.adoptSession(runtime, peer, session, epoch, () => closeInfo.current)) {
          session.close()
          throw new MeshRpcError('mesh/internal', 'connection attempt was cancelled')
        }
        runtime.activeEndpoint = endpoint
        this.scheduleRouteProbe(ROUTE_INITIAL_PROBE_MS)
        const nowStamp = nowIso(this.now)
        runtime.lastSeenAt = nowStamp
        runtime.lastSeenPersistedAt = this.now()
        const patch: { lastSeenAt: string; endpoints: readonly PairingEndpoint[] } = {
          lastSeenAt: nowStamp,
          endpoints: [endpoint, ...endpoints.filter(item => item !== endpoint)],
        }
        void this.store.patchPeer('daemons', peer.deviceId, patch).catch(() => {})
        await this.store.appendAudit({
          action: 'session.opened',
          peer: peer.deviceId,
          detail: automatic ? 'reconnect' : 'manual',
        })
        this.changed()
        return session
      } catch (error) {
        lastError = error
        transport?.close(4001, 'connect failed')
        if (!this.isAttemptCurrent(runtime, peer.deviceId, epoch)) {
          // The attempt was cancelled by disconnect/forget/revoke or superseded;
          // never let its failure overwrite the live state.
          throw new MeshRpcError('mesh/internal', 'connection attempt was cancelled')
        }
        this.logger.warn(`device-mesh: connecting to ${peer.deviceId} via ${endpoint.k} failed: ${errorCodeAndMessage(error)}`)
      } finally {
        clearTimeout(timer)
      }
    }
    if (!this.isAttemptCurrent(runtime, peer.deviceId, epoch)) {
      throw new MeshRpcError('mesh/internal', 'connection attempt was cancelled')
    }
    runtime.status = 'error'
    runtime.detail = errorMessage(lastError)
    this.changed()
    if (!runtime.manualDisconnect) this.scheduleReconnect(peer.deviceId)
    throw lastError instanceof MeshRpcError
      ? lastError
      : new MeshRpcError('mesh/internal', runtime.detail ?? 'could not reach the device')
  }

  /**
   * Take over one freshly established session.
   *
   * @returns `false` when the attempt is stale (cancelled/superseded, peer
   * forgotten/revoked); the caller must close the session and discard it.
   */
  private adoptSession(
    runtime: DaemonRuntime,
    peer: PeerRecord,
    session: MeshSession,
    epoch: number,
    closeInfo?: () => TransportCloseInfo | undefined,
  ): boolean {
    if (!this.canAdopt(runtime, peer, epoch)) {
      session.close()
      return false
    }
    // Only one live session per device: close the previous one before storing
    // the new one so no orphan stays connected on the daemon side (H4).
    const previous = runtime.session
    if (previous !== undefined && previous !== session) {
      runtime.session = undefined
      previous.close()
    }
    runtime.session = session
    runtime.pendingCloseDetail = undefined
    runtime.heartbeatFailures = 0
    // Keep an open portal usable across a reconnect: swap its session instead
    // of closing the capability URL and forcing the user to reopen remote
    // control.
    this.portals.get(peer.deviceId)?.controller.adoptSession(session)
    const pendingPairing = session.pairing?.approval === 'pending'
    if (pendingPairing) {
      runtime.pairingSession = session
      runtime.status = 'connecting'
      runtime.detail = 'waiting for the controlled device to approve pairing'
    } else {
      runtime.pairingSession = undefined
      runtime.status = 'online'
      runtime.detail = undefined
    }
    // Do not reset the reconnect backoff here: a session that dies within
    // seconds must keep escalating it, or a flapping relay turns into a
    // reconnect storm that keeps the link saturated. A session that answers a
    // heartbeat is "stable" and resets the counter in {@link pollSessions}.
    if (runtime.reconnectTimer !== undefined) clearTimeout(runtime.reconnectTimer)
    runtime.reconnectTimer = undefined
    void session.closed.then(() => {
      if (runtime.session !== session) return
      runtime.session = undefined
      runtime.activeEndpoint = undefined
      runtime.routeProbeAbort?.abort()
      for (const health of runtime.routeHealth.values()) health.wins = 0
      const pendingDetail = runtime.pendingCloseDetail
      runtime.pendingCloseDetail = undefined
      const wasPending = runtime.pairingSession === session
      runtime.pairingSession = undefined
      if (wasPending) {
        // The daemon closed a first-contact session before approving it: this is
        // terminal, so clean up the pinned record and never reconnect (H3).
        void this.failFirstContact(
          runtime,
          peer,
          session,
          epoch,
          'pairing session closed before approval',
          'pairing-closed',
        )
        return
      }
      runtime.status = 'offline'
      const close = closeInfo?.()
      if (close !== undefined) {
        runtime.lastTransportClose = close
        runtime.lastTransportCloseAt = this.now()
      }
      const code = close?.code
      void this.store.appendAudit({
        action: 'session.closed',
        peer: peer.deviceId,
        detail: code !== undefined
          ? `disconnected:${String(code)}`
          : (pendingDetail ?? 'disconnected'),
      })
      this.changed()
      if (!runtime.manualDisconnect && this.isAttemptCurrent(runtime, peer.deviceId, epoch)) {
        this.scheduleReconnect(peer.deviceId)
      }
    })
    if (pendingPairing) this.watchPairingApproval(runtime, peer, session, epoch)
    return true
  }

  /**
   * First-contact sessions become usable only after the daemon user approves.
   * Poll `pair.status` and flip the device online once the daemon authorizes
   * the session. Denial, timeout, an unauthorized approval and unexpected
   * watcher failure are terminal: the session and the pinned peer record are
   * cleaned up and automatic reconnects stay disabled (H3).
   */
  private watchPairingApproval(
    runtime: DaemonRuntime,
    peer: PeerRecord,
    session: MeshSession,
    epoch: number,
  ): void {
    const requestId = session.pairing?.requestId
    if (requestId === undefined) return
    void (async () => {
      const deadline = this.now() + this.pairingApprovalTimeoutMs
      while (
        this.isAttemptCurrent(runtime, peer.deviceId, epoch)
        && runtime.session === session
        && session.open
        && this.now() < deadline
      ) {
        let state: PairStatusResult['state'] = 'pending'
        try {
          const status = await session.rpc<PairStatusResult>('pair.status', { requestId })
          state = status.state
        } catch {
          if (!session.open) break
        }
        if (state === 'approved') {
          // Wait until the daemon's authorization gate actually flips before
          // declaring the device online (the status and the gate settle in
          // separate steps).
          const authorized = await this.waitForAuthorizedSession(session)
          if (!authorized) {
            await this.failFirstContact(
              runtime,
              peer,
              session,
              epoch,
              'pairing was approved but the session did not become authorized',
              'pairing-not-authorized',
            )
            return
          }
          runtime.pairingSession = undefined
          runtime.pairingRollback = undefined
          runtime.status = 'online'
          runtime.detail = undefined
          this.scheduleRouteProbe(ROUTE_INITIAL_PROBE_MS)
          void this.store.patchPeer('daemons', peer.deviceId, { lastSeenAt: nowIso(this.now) }).catch(() => {})
          await this.store.appendAudit({ action: 'session.opened', peer: peer.deviceId, detail: 'pair-approved' })
          this.changed()
          return
        }
        if (state === 'denied') {
          await this.failFirstContact(
            runtime,
            peer,
            session,
            epoch,
            'pairing was denied on the controlled device',
            'pairing-denied',
          )
          return
        }
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 1_000)
          timer.unref?.()
        })
      }
      if (runtime.session === session) {
        await this.failFirstContact(
          runtime,
          peer,
          session,
          epoch,
          'pairing approval timed out',
          'pairing-timeout',
        )
      }
    })().catch(async (error: unknown) => {
      this.logger.warn(`device-mesh: pairing approval watcher failed: ${errorMessage(error)}`)
      await this.failFirstContact(
        runtime,
        peer,
        session,
        epoch,
        'pairing approval failed',
        'pairing-error',
      )
    })
  }

  /** Wait until the daemon answers a normal RPC again (authorization flip). */
  private async waitForAuthorizedSession(session: MeshSession): Promise<boolean> {
    const deadline = this.now() + 5_000
    while (session.open && this.now() < deadline) {
      try {
        // `info` goes through the daemon's authorization gate (`ping` is handled
        // below it by the session layer), so this is the honest readiness probe.
        await session.rpc('info')
        return true
      } catch {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 50)
          timer.unref?.()
        })
      }
    }
    return false
  }

  private scheduleReconnect(deviceId: string): void {
    const runtime = this.daemons.get(deviceId)
    if (runtime === undefined || runtime.manualDisconnect) return
    if (runtime.reconnectTimer !== undefined) return
    const peer = this.store.findPeer('daemons', deviceId)
    if (peer === undefined || peer.revokedAt !== null) return
    runtime.reconnectAttempt += 1
    const delay = Math.min(
      RECONNECT_MAX_MS,
      RECONNECT_MIN_MS * 2 ** Math.min(runtime.reconnectAttempt - 1, 5),
    )
    runtime.reconnectTimer = setTimeout(() => {
      runtime.reconnectTimer = undefined
      void this.connectDevice(deviceId).catch(() => {
        this.scheduleReconnect(deviceId)
      })
    }, delay)
    runtime.reconnectTimer.unref?.()
  }

  /** Health-check open controller sessions (PROTOCOL.md §3.2). */
  private async pollSessions(): Promise<void> {
    // Several wedged devices make one pass longer than the interval; a second
    // pass must not count the same misses twice.
    if (this.polling) return
    this.polling = true
    let forceClosed = false
    try {
      for (const [deviceId, runtime] of this.daemons) {
        const session = runtime.session
        if (session === undefined) continue
        try {
          await session.ping(5_000)
          runtime.heartbeatFailures = 0
          // The session answered a heartbeat, so the link is not flapping:
          // retry the next failure from the short backoff again.
          runtime.reconnectAttempt = 0
          const nowMs = this.now()
          const iso = new Date(nowMs).toISOString()
          runtime.lastSeenAt = iso
          if (nowMs - runtime.lastSeenPersistedAt >= LAST_SEEN_PERSIST_INTERVAL_MS) {
            runtime.lastSeenPersistedAt = nowMs
            void this.store.patchPeer('daemons', deviceId, { lastSeenAt: iso }).catch(() => {})
          }
        } catch {
          runtime.heartbeatFailures += 1
          // A lone miss is advisory: the transport close event is the authoritative
          // liveness signal, and a relay's RPC round-trip can be dropped/queued
          // while the tunnel itself is healthy. Sustained misses are different:
          // closing only after several of them means a wedged multiplexer (no close
          // event ever arrives) recovers instead of stranding the device until DSH
          // restarts, while the old single-miss 10s loop cannot come back.
          this.logger.warn(`device-mesh: session to ${deviceId} missed app heartbeat ${runtime.heartbeatFailures}`)
          if (runtime.heartbeatFailures >= this.heartbeatDeadAfter && runtime.session === session) {
            this.logger.warn(
              `device-mesh: closing unresponsive session to ${deviceId} after `
              + `${String(runtime.heartbeatFailures)} missed heartbeats`,
            )
            // The session layer resolves `session.closed` synchronously but runs
            // its close hooks as microtasks; let them finalize (audit, H3
            // rollback, reconnect) instead of being preempted by the sweep below.
            runtime.pendingCloseDetail = 'heartbeat-timeout'
            // No carrier close code describes a watchdog close: drop the stale
            // one so diagnostics cannot attribute an older code to it.
            runtime.lastTransportClose = undefined
            runtime.lastTransportCloseAt = undefined
            session.close()
            forceClosed = true
          }
        }
      }
      if (forceClosed) {
        // Yield a whole event-loop turn (not a microtask) so the close
        // finalizer has certainly run before the sweep decides the device has
        // no session; this does not depend on promise-reaction ordering.
        await new Promise<void>((resolve) => {
          setImmediate(resolve)
        })
      }
      this.superviseConnections()
    } finally {
      this.polling = false
    }
    this.changed()
  }

  // -------------------------------------------------------------------------
  // Controller role: periodic route RTT probing
  // -------------------------------------------------------------------------

  /**
   * Compare the active carrier with every other cached route.
   *
   * A candidate is measured over a short-lived second authenticated session so
   * the RTT covers the real data path (including relay hops), not just a TCP or
   * WebSocket handshake. Probes never disturb the live session: failures only
   * update that endpoint's backoff, and a switch happens solely after the
   * candidate is confirmed faster by {@link routeClearlyFaster} for
   * {@link ROUTE_SWITCH_WINS} consecutive rounds, or after the active route
   * fails {@link ROUTE_ACTIVE_FAILURE_THRESHOLD} consecutive probes. Switching
   * waits while remote-control traffic is active so portal streams stay intact.
   */
  private async probeRoutes(signal: AbortSignal): Promise<void> {
    if (this.routingPolling || !this.started || this.offline) return
    this.routingPolling = true
    try {
      for (const peer of this.store.getPeers().daemons) {
        if (signal.aborted || !this.started) break
        const runtime = this.daemons.get(peer.deviceId)
        if (runtime === undefined) continue
        const session = runtime.session
        if (session === undefined || !session.open || runtime.status !== 'online') continue
        if (runtime.manualDisconnect || runtime.pairingTerminal || runtime.connecting !== undefined) continue
        if (runtime.activeEndpoint === undefined) continue
        let endpoints = peer.endpoints ?? []
        endpoints = await this.refreshAdvertisedEndpoints(runtime, peer, session, signal) ?? endpoints
        if (signal.aborted || !this.started) break
        if (runtime.session !== session || !session.open || runtime.status !== 'online') continue
        try {
          await this.probeDeviceRoutes(runtime, peer, endpoints, signal)
        } catch (error) {
          this.logger.debug(`device-mesh: route probe for ${peer.deviceId} failed: ${errorMessage(error)}`)
        }
      }
    } finally {
      this.routingPolling = false
      if (this.routeRetryPending && this.routeRetryTimer === undefined && this.started && !this.offline) {
        // A retry timer that fired while this pass was still probing another
        // device only left its request pending; run it right after this pass.
        this.routeRetryTimer = setTimeout(() => {
          this.routeRetryTimer = undefined
          this.runScheduledRouteProbe()
        }, 0)
        this.routeRetryTimer.unref?.()
      }
    }
  }

  /**
   * Ask the paired daemon where it is reachable right now and merge the answer
   * into the cached endpoint list. Older daemons do not implement
   * `routes.list`; their cached ticket endpoints remain authoritative.
   */
  private async refreshAdvertisedEndpoints(
    runtime: DaemonRuntime,
    peer: PeerRecord,
    session: MeshSession,
    signal: AbortSignal,
  ): Promise<PairingEndpoint[] | undefined> {
    const activeEndpoint = runtime.activeEndpoint
    if (activeEndpoint === undefined) return undefined
    let raw: unknown
    try {
      raw = await session.rpc<unknown>('routes.list', undefined, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(ROUTE_DISCOVERY_TIMEOUT_MS)]),
      })
    } catch {
      // Old daemon (`mesh/not-found`) or a temporarily busy session: keep the
      // last cached endpoints and try again on the next probe pass.
      return undefined
    }
    if (!isRecord(raw)) return undefined
    let advertised: PairingEndpoint[]
    try {
      advertised = parseAdvertisedEndpoints(raw.endpoints)
    } catch {
      return undefined
    }
    const current = peer.endpoints ?? []
    // A newly advertised plaintext relay must not silently bypass the pairing
    // warning. A relay URL already accepted in the ticket may stay; new ones
    // need wss/loopback (insecureRelayEndpointUrls decides).
    const insecure = new Set(insecureRelayEndpointUrls(advertised))
    const accepted = advertised.filter(endpoint => !(endpoint.k === 'relay'
      && insecure.has(endpoint.url)
      && !current.some(item => item.k === 'relay' && item.url === endpoint.url)))
    if (accepted.length === 0) return undefined
    const merged: PairingEndpoint[] = []
    const seen = new Set<string>()
    const add = (endpoint: PairingEndpoint): void => {
      const key = endpointKey(endpoint)
      if (seen.has(key)) return
      seen.add(key)
      merged.push(endpoint)
    }
    add(activeEndpoint)
    for (const endpoint of accepted) add(endpoint)
    const before = current.map(endpointKey).join('\n')
    const after = merged.map(endpointKey).join('\n')
    if (before !== after) {
      void this.store.patchPeer('daemons', peer.deviceId, { endpoints: merged }).catch(() => {})
      this.logger.info(
        `device-mesh: refreshed advertised routes for ${peer.deviceId} (${String(merged.length)} routes)`,
      )
      // Newly advertised direct routes need two winning rounds; re-check soon
      // so a reachable faster path is adopted in the next second, not 30 s.
      this.scheduleRouteProbe(ROUTE_INITIAL_PROBE_MS)
    }
    return merged
  }

  private async probeDeviceRoutes(
    runtime: DaemonRuntime,
    peer: PeerRecord,
    endpoints: readonly PairingEndpoint[],
    signal: AbortSignal,
  ): Promise<void> {
    // A per-device abort lets disconnect/revoke/close cancel a candidate dial
    // promptly instead of letting it sit until the probe timeout.
    const controller = new AbortController()
    const abort = (): void => { controller.abort() }
    if (signal.aborted) controller.abort()
    else signal.addEventListener('abort', abort, { once: true })
    runtime.routeProbeAbort?.abort()
    runtime.routeProbeAbort = controller
    try {
      await this.probeDeviceRoutesInner(runtime, peer, endpoints, controller.signal)
    } finally {
      signal.removeEventListener('abort', abort)
      if (runtime.routeProbeAbort === controller) runtime.routeProbeAbort = undefined
    }
  }

  private async probeDeviceRoutesInner(
    runtime: DaemonRuntime,
    peer: PeerRecord,
    endpoints: readonly PairingEndpoint[],
    signal: AbortSignal,
  ): Promise<void> {
    const session = runtime.session
    const activeEndpoint = runtime.activeEndpoint
    if (session === undefined || activeEndpoint === undefined) return
    const expectedEpoch = runtime.epoch
    const activeKey = endpointKey(activeEndpoint)
    const activeHealth = this.routeHealthFor(runtime, activeEndpoint)
    const activeRtt = await measureSessionRtt(session, this.routeProbeTimeoutMs, this.rttNow)
    const activeOk = activeRtt !== undefined && session.open
    const nowMs = this.now()
    if (activeOk) this.recordRouteSuccess(activeHealth, activeRtt, nowMs)
    // An active-route miss is only a suspicion; do not apply candidate backoff
    // to it, and let consecutive misses decide whether to force a failover.
    else this.recordRouteFailure(activeHealth, nowMs, false)

    const isCurrent = (): boolean =>
      !signal.aborted
      && runtime.session === session
      && session.open
      && runtime.epoch === expectedEpoch
      && runtime.status === 'online'
      && !runtime.manualDisconnect

    let best: { readonly endpoint: PairingEndpoint; readonly session: MeshSession; readonly rttMs: number } | undefined
    let bestHealth: RouteHealth | undefined
    for (const endpoint of endpoints) {
      const key = endpointKey(endpoint)
      if (key === activeKey) continue
      // Relay v1 replaces an existing client socket for the same serverId (it
      // has no multi-client support). Dialing a v1 candidate would kick other
      // controllers off the daemon every probe round, so only v2 relays may be
      // probed as alternatives.
      if (endpoint.k === 'relay' && endpoint.v !== 2) continue
      if (!isCurrent()) break
      const health = this.routeHealthFor(runtime, endpoint)
      // A failed endpoint waits out its backoff, unless the active route is in
      // trouble: then every cached fallback is worth trying immediately.
      if (activeOk && health.nextProbeAt > this.now()) continue
      const candidate = await this.probeEndpoint(peer, endpoint, signal)
      if (!isCurrent()) {
        candidate?.session.close()
        break
      }
      if (candidate === undefined) {
        this.recordRouteFailure(health, this.now())
        continue
      }
      this.recordRouteSuccess(health, candidate.rttMs, this.now())
      if (best === undefined || (health.ewmaMs ?? Infinity) < (bestHealth?.ewmaMs ?? Infinity)) {
        best?.session.close()
        best = { ...candidate, endpoint }
        bestHealth = health
      } else {
        candidate.session.close()
      }
    }

    let adopted = false
    try {
      if (!isCurrent() || best === undefined || bestHealth === undefined || !best.session.open) {
        this.resetRouteWins(runtime)
        if (isCurrent() && !activeOk) {
          this.scheduleActiveRouteRetry(activeHealth.failures)
        }
        return
      }
      const candidateMs = bestHealth.ewmaMs
      if (candidateMs === undefined) return
      const activeSamples = activeOk ? activeHealth.ewmaMs : undefined
      if (activeSamples !== undefined) {
        if (this.portalHasActiveTraffic(peer.deviceId)) {
          // Closing the old session would abort in-flight portal HTTP streams
          // and WebSockets. Keep the healthy carrier while remote control is
          // active; a later probe round switches once it is idle again.
          this.logger.debug(`device-mesh: deferring route switch for ${peer.deviceId}: remote control is active`)
          this.resetRouteWins(runtime)
          return
        }
        // Compare both the smoothed history and this round's fresh samples.
        // The fresh check makes an abrupt reversal (the old route recovers
        // while the candidate regresses) win immediately instead of waiting
        // for an EWMA built from the previous network conditions to decay.
        if (activeRtt === undefined
          || !routeClearlyFaster(candidateMs, activeSamples)
          || !routeClearlyFaster(best.rttMs, activeRtt)) {
          this.resetRouteWins(runtime)
          return
        }
        const bestKey = endpointKey(best.endpoint)
        for (const [key, health] of runtime.routeHealth) {
          if (key !== bestKey) health.wins = 0
        }
        bestHealth.wins += 1
        if (bestHealth.wins < ROUTE_SWITCH_WINS) return
      } else if (activeHealth.failures < ROUTE_ACTIVE_FAILURE_THRESHOLD) {
        // One timeout can be transient congestion or packet loss. Re-check
        // quickly instead of moving a healthy session to a slower route.
        this.resetRouteWins(runtime)
        this.scheduleActiveRouteRetry(activeHealth.failures)
        return
      }
      const switched = await this.switchRoute(
        runtime,
        peer,
        best.endpoint,
        best.session,
        endpoints,
        signal,
        session,
        expectedEpoch,
        activeOk,
      )
      if (!switched) {
        this.resetRouteWins(runtime)
        return
      }
      adopted = true
      // The route we just left failed its way out. Give it a clean probe
      // history so recovery is noticed on the next regular round rather than
      // after an exponential candidate backoff.
      const previousActive = runtime.routeHealth.get(activeKey)
      if (previousActive !== undefined) {
        previousActive.failures = 0
        previousActive.nextProbeAt = 0
      }
      this.resetRouteWins(runtime)
      this.logger.info(
        `device-mesh: switched ${peer.deviceId} to ${best.endpoint.k} after RTT probe `
          + `(${formatRtt(candidateMs)} ms vs `
          + `${activeSamples === undefined ? 'active probe failed' : `${formatRtt(activeSamples)} ms`})`,
      )
    } finally {
      if (!adopted) best?.session.close()
    }
  }

  /**
   * Dial + authenticate one route. `probe` sessions are marked so the daemon
   * keeps them quiet and short-lived; a session that will carry user traffic
   * must always be opened with `probe = false`.
   */
  private async connectEndpoint(
    peer: PeerRecord,
    endpoint: PairingEndpoint,
    signal: AbortSignal,
    probe: boolean,
  ): Promise<MeshSession | undefined> {
    const connector = this.connector
    if (connector === undefined) return undefined
    const timeout = new AbortController()
    const timer = setTimeout(() => { timeout.abort() }, this.routeProbeTimeoutMs)
    timer.unref?.()
    const attemptSignal = AbortSignal.any([signal, timeout.signal])
    let transport: MeshTransport | undefined
    let session: MeshSession | undefined
    const abortAttempt = (): void => {
      session?.close()
      transport?.close(4001, probe ? 'route probe aborted' : 'route switch aborted')
    }
    attemptSignal.addEventListener('abort', abortAttempt, { once: true })
    try {
      transport = await this.dialEndpoint(endpoint, attemptSignal)
      if (attemptSignal.aborted) throw new MeshRpcError('mesh/internal', 'route dial aborted')
      const remote: DeviceDescriptor = {
        deviceId: peer.deviceId,
        name: peer.name,
        platform: peer.platform,
        signPk: peer.signPk,
        dhPk: peer.dhPk,
      }
      const connected = await connector.connect({
        transport,
        remote,
        auth: probe ? { kind: 'paired', probe: true } : { kind: 'paired' },
        signal: attemptSignal,
      })
      session = connected.session
      if (attemptSignal.aborted) throw new MeshRpcError('mesh/internal', 'route dial aborted')
      // Success: the attempt is over, so its timeout must not close a session
      // that is about to be used.
      attemptSignal.removeEventListener('abort', abortAttempt)
      return session
    } catch (error) {
      session?.close()
      transport?.close(4001, probe ? 'route probe failed' : 'route switch failed')
      this.logger.debug(
        `device-mesh: ${probe ? 'route probe' : 'route switch'} via ${endpoint.k} failed: ${errorMessage(error)}`,
      )
      return undefined
    } finally {
      clearTimeout(timer)
      attemptSignal.removeEventListener('abort', abortAttempt)
    }
  }

  /**
   * Ping a freshly authenticated candidate. The returned session is still open
   * for the winner decision, but is never adopted as the main session: its
   * `probe` auth marker is permanent on the daemon side.
   */
  private async probeEndpoint(
    peer: PeerRecord,
    endpoint: PairingEndpoint,
    signal: AbortSignal,
  ): Promise<{ readonly session: MeshSession; readonly rttMs: number } | undefined> {
    const startedAt = this.rttNow()
    const session = await this.connectEndpoint(peer, endpoint, signal, true)
    if (session === undefined) return undefined
    if (signal.aborted) {
      session.close()
      return undefined
    }
    const abortPing = (): void => { session.close() }
    signal.addEventListener('abort', abortPing, { once: true })
    let rttMs: number | undefined
    try {
      const remaining = Math.max(1, this.routeProbeTimeoutMs - (this.rttNow() - startedAt))
      rttMs = await measureSessionRtt(session, Math.min(this.routeProbeTimeoutMs, remaining), this.rttNow)
    } finally {
      signal.removeEventListener('abort', abortPing)
    }
    if (rttMs === undefined || !session.open) {
      session.close()
      this.logger.debug(`device-mesh: route probe via ${endpoint.k} failed: ping did not answer`)
      return undefined
    }
    return { session, rttMs }
  }

  private async switchRoute(
    runtime: DaemonRuntime,
    peer: PeerRecord,
    endpoint: PairingEndpoint,
    probeSession: MeshSession,
    endpoints: readonly PairingEndpoint[],
    signal: AbortSignal,
    activeSession: MeshSession,
    expectedEpoch: number,
    deferForPortal: boolean,
  ): Promise<boolean> {
    if (!probeSession.open) return false
    // A probe session is quiet on the daemon for its whole lifetime. Close it
    // and open a normal authenticated session before taking over user traffic.
    probeSession.close()
    const session = await this.connectEndpoint(peer, endpoint, signal, false)
    if (session === undefined) return false
    const stillCurrent = !signal.aborted
      && runtime.session === activeSession
      && activeSession.open
      && runtime.epoch === expectedEpoch
      && runtime.status === 'online'
      && !runtime.manualDisconnect
    if (!stillCurrent) {
      session.close()
      return false
    }
    // Remote control may have started while the normal session was dialing.
    // For a latency-driven switch keep the healthy old session; a forced
    // failover (deferForPortal = false) proceeds because the old route failed.
    if (deferForPortal && this.portalHasActiveTraffic(peer.deviceId)) {
      session.close()
      this.logger.debug(`device-mesh: deferring route switch for ${peer.deviceId}: remote control became active`)
      return false
    }
    if (!this.adoptSession(runtime, peer, session, runtime.epoch)) {
      session.close()
      return false
    }
    runtime.activeEndpoint = endpoint
    const nowMs = this.now()
    const stamp = new Date(nowMs).toISOString()
    runtime.lastSeenAt = stamp
    runtime.lastSeenPersistedAt = nowMs
    const ordered = [endpoint, ...endpoints.filter(item => endpointKey(item) !== endpointKey(endpoint))]
    void this.store.patchPeer('daemons', peer.deviceId, { lastSeenAt: stamp, endpoints: ordered }).catch(() => {})
    void this.store.appendAudit({
      action: 'session.switched',
      peer: peer.deviceId,
      detail: endpoint.k,
    }).catch(() => {})
    this.changed()
    return true
  }

  private routeHealthFor(runtime: DaemonRuntime, endpoint: PairingEndpoint): RouteHealth {
    const key = endpointKey(endpoint)
    let health = runtime.routeHealth.get(key)
    if (health === undefined) {
      health = {
        ewmaMs: undefined,
        samples: 0,
        wins: 0,
        failures: 0,
        nextProbeAt: 0,
        lastProbedAt: undefined,
      }
      runtime.routeHealth.set(key, health)
    }
    return health
  }

  private recordRouteSuccess(health: RouteHealth, rttMs: number, nowMs: number): void {
    health.ewmaMs = health.ewmaMs === undefined
      ? rttMs
      : health.ewmaMs * (1 - ROUTE_RTT_EWMA_ALPHA) + rttMs * ROUTE_RTT_EWMA_ALPHA
    health.samples += 1
    health.failures = 0
    health.nextProbeAt = 0
    health.lastProbedAt = nowMs
  }

  private recordRouteFailure(health: RouteHealth, nowMs: number, useBackoff = true): void {
    health.ewmaMs = undefined
    health.wins = 0
    health.failures += 1
    health.lastProbedAt = nowMs
    if (!useBackoff) {
      health.nextProbeAt = 0
      return
    }
    const base = this.routeProbeIntervalMs > 0 ? this.routeProbeIntervalMs : ROUTE_PROBE_INTERVAL_MS
    const backoff = base * 2 ** Math.min(health.failures - 1, 10)
    health.nextProbeAt = nowMs + Math.min(ROUTE_PROBE_FAILURE_MAX_MS, backoff)
  }

  private resetRouteWins(runtime: DaemonRuntime): void {
    for (const health of runtime.routeHealth.values()) health.wins = 0
  }

  /** Run a probe pass after `delayMs` (coalesced with any already-pending pass). */
  private scheduleRouteProbe(delayMs: number): void {
    if (!this.started || this.offline || this.routeProbeIntervalMs <= 0) return
    this.routeRetryPending = true
    if (this.routeRetryTimer !== undefined) return
    const delay = Math.max(10, Math.floor(delayMs))
    this.routeRetryTimer = setTimeout(() => {
      this.routeRetryTimer = undefined
      this.runScheduledRouteProbe()
    }, delay)
    this.routeRetryTimer.unref?.()
  }

  /**
   * Re-check a failing active route soon: one timeout is retried at the fast
   * cadence, and repeated failures with no usable candidate back off
   * exponentially (capped at 60 s) instead of waiting for the regular 30 s tick.
   */
  private scheduleActiveRouteRetry(failures: number): void {
    const regular = this.routeProbeIntervalMs > 0 ? this.routeProbeIntervalMs : ROUTE_ACTIVE_RETRY_MS
    const base = Math.min(ROUTE_ACTIVE_RETRY_MS, regular)
    const extraFailures = Math.max(0, failures - ROUTE_ACTIVE_FAILURE_THRESHOLD)
    const delay = Math.min(base * 2 ** Math.min(extraFailures, 5), 60_000)
    this.scheduleRouteProbe(delay)
  }

  private runScheduledRouteProbe(): void {
    if (!this.routeRetryPending) return
    if (!this.started || this.offline) {
      this.routeRetryPending = false
      return
    }
    const signal = this.routeProbeAbort?.signal
    if (signal === undefined || signal.aborted) {
      this.routeRetryPending = false
      return
    }
    // Another device's probe pass is still running. Leave the request pending;
    // probeRoutes() re-arms it from its finally block when that pass ends.
    if (this.routingPolling) return
    this.routeRetryPending = false
    void this.probeRoutes(signal).catch((error: unknown) => {
      this.logger.warn(`device-mesh: route probe retry failed: ${errorMessage(error)}`)
    })
  }

  /** Any open portal HTTP stream or WebSocket would be cut by closing the old session. */
  private portalHasActiveTraffic(deviceId: string): boolean {
    const portal = this.portals.get(deviceId)
    if (portal === undefined) return false
    try {
      const status = portal.controller.status()
      return status.activeStreams > 0 || status.websockets > 0
    } catch {
      // Status should not throw; if it does, prefer not interrupting the user.
      return true
    }
  }

  /**
   * Last-resort reconciliation of the controller role.
   *
   * Every disconnect path is supposed to schedule a reconnect, but a rare race
   * (a cancelled attempt bumping the generation, a failed attempt that throws
   * before its scheduling block, or a close hook that never runs) can leave a
   * device offline with no timer and no session. Before this watchdog existed
   * that state survived until the DSH process restarted. Running it on every
   * heartbeat tick turns any such stall into "offline for at most one tick".
   */
  private superviseConnections(): void {
    if (!this.started || this.offline) return
    for (const peer of this.store.getPeers().daemons) {
      if (peer.revokedAt !== null) continue
      // A terminal first-contact cleanup is still rolling this record back or
      // restoring it: dialing now would race the cleanup and resurrect it.
      if (this.pairingFinalizing.has(peer.deviceId)) continue
      // Without a cached endpoint a dial can only fail; `connectDevice` reports
      // that, so do not spin the backoff on it.
      if (peer.endpoints === undefined || peer.endpoints.length === 0) continue
      // Create on demand so every recovery goes through the backoff timer
      // below; a missing runtime must not mean an unthrottled dial every tick.
      const runtime = this.runtimeFor(peer.deviceId)
      if (runtime.manualDisconnect || runtime.pairingTerminal) continue
      if (runtime.session?.open === true) continue
      if (runtime.connecting !== undefined || runtime.reconnectTimer !== undefined) continue
      // The session object is still here but not open: its close hook is either
      // about to run (the normal case) or was lost. Do not clear the reference
      // here: the hook owns the audit entry, the H3 rollback and the status
      // transition, and stealing it would skip all three. Scheduling a
      // reconnect is enough; a successful adopt replaces the closed session.
      if (runtime.session !== undefined) {
        this.logger.warn(
          `device-mesh: session to ${peer.deviceId} closed without running its close hook; reconnecting`,
        )
      }
      if (runtime.status === 'online' || runtime.status === 'connecting') {
        runtime.status = 'offline'
        runtime.detail = undefined
      }
      this.scheduleReconnect(peer.deviceId)
    }
  }

  private prunePortalIdle(): void {
    for (const [deviceId, record] of this.portals) {
      if (!record.controller.open) {
        this.portals.delete(deviceId)
        this.changed()
      }
    }
  }

  // -------------------------------------------------------------------------
  // Workspaces / portals (controller role)
  // -------------------------------------------------------------------------

  /**
   * Read workspaces: local when `deviceId` is omitted, otherwise the remote
   * daemon's list over its session.
   */
  async refreshWorkspaces(deviceId?: string): Promise<WorkspacesResult> {
    if (deviceId === undefined) return this.workspaces.list({ refresh: true })
    const peer = this.requireDaemon(deviceId)
    if (peer.revokedAt !== null) throw new MeshRpcError('mesh/revoked', 'device has been revoked')
    const runtime = this.runtimeFor(deviceId)
    const session = runtime.session
    if (session === undefined || !session.open) {
      throw new MeshRpcError('mesh/not-found', 'device is not connected')
    }
    const raw = await session.rpc<unknown>('workspaces.list', { refresh: true })
    const result = safeWorkspacesResult(raw)
    if (result === undefined) throw new MeshRpcError('mesh/internal', 'device returned an invalid workspace list')
    runtime.remoteWorkspaces = result
    runtime.remoteWorkspacesAt = result.updatedAt
    this.changed()
    return result
  }

  /**
   * Archive or restore one Session on a connected daemon.
   *
   * Returns the refreshed remote listing so the sidebar can drop/add the row
   * without waiting for the next poll window.
   * @param deviceId - paired remote device.
   * @param sessionId - Session on that device.
   * @param archived - true archives, false restores.
   * @param stopActivity - allow archiving a Session with running work.
   */
  async archiveSession(
    deviceId: string,
    sessionId: string,
    archived: boolean,
    stopActivity = false,
  ): Promise<WorkspacesResult> {
    const peer = this.requireDaemon(deviceId)
    if (peer.revokedAt !== null) throw new MeshRpcError('mesh/revoked', 'device has been revoked')
    const session = this.runtimeFor(deviceId).session
    if (session === undefined || !session.open) {
      throw new MeshRpcError('mesh/not-found', 'device is not connected')
    }
    await session.rpc(
      archived ? 'session.archive' : 'session.unarchive',
      { sessionId, ...(stopActivity ? { stopActivity: true } : {}) },
    )
    try {
      return await this.refreshWorkspaces(deviceId)
    } catch (error) {
      // The mutation already succeeded; a failed follow-up listing must not turn
      // it into an error the sidebar would report. Reuse the last listing and let
      // the next poll catch up.
      const cached = this.runtimeFor(deviceId).remoteWorkspaces
      if (cached !== undefined) return cached
      throw error
    }
  }

  /** Open the loopback portal for one connected daemon. */
  async openPortal(deviceId: string): Promise<{ readonly url: string }> {
    const inFlight = this.openingPortals.get(deviceId)
    if (inFlight !== undefined) return inFlight
    const task = this.doOpenPortal(deviceId).finally(() => {
      if (this.openingPortals.get(deviceId) === task) this.openingPortals.delete(deviceId)
    })
    this.openingPortals.set(deviceId, task)
    return task
  }

  private async doOpenPortal(deviceId: string): Promise<{ readonly url: string }> {
    const peer = this.requireDaemon(deviceId)
    if (peer.revokedAt !== null) throw new MeshRpcError('mesh/revoked', 'device has been revoked')
    const runtime = this.runtimeFor(deviceId)
    const session = runtime.session
    if (session === undefined || !session.open) {
      throw new MeshRpcError('mesh/not-found', 'device is not connected')
    }
    const existing = this.portals.get(deviceId)
    if (existing !== undefined && existing.controller.open) {
      // Same device, possibly a reconnected Mesh session: keep the capability
      // URL and the loaded remote SPA, only adopt the new session.
      existing.controller.adoptSession(session)
      return { url: existing.controller.url }
    }
    await this.closePortal(deviceId)
    if (this.portal === undefined) {
      throw new MeshRpcError('mesh/unsupported', 'portal proxy is unavailable')
    }
    const checkStillAllowed = (): void => {
      if (!this.started) throw new MeshRpcError('mesh/internal', 'broker is stopped')
      const livePeer = this.store.findPeer('daemons', deviceId)
      if (livePeer === undefined) throw new MeshRpcError('mesh/not-found', 'device is no longer paired')
      if (livePeer.revokedAt !== null) throw new MeshRpcError('mesh/revoked', 'device has been revoked')
    }
    checkStillAllowed()
    // Warm the daemon-side DSH login cookie before the browser starts loading
    // the SPA. Without this, the first parallel asset burst can race the cold
    // cookie acquisition and surface the shell's "plugin load failed" state.
    // Run it alongside the portal's manifest fetch: both share the daemon's
    // single-flight cookie login, so serializing the two RPCs only added a
    // full round-trip to every cold portal open.
    const warm = new AbortController()
    const warmTimer = setTimeout(() => { warm.abort() }, 5_000)
    warmTimer.unref?.()
    const warmPromise = session.rpc('portal.prepare', {}, { signal: warm.signal })
      .catch(() => undefined)
      .finally(() => { clearTimeout(warmTimer) })
    const opened: { current: PortalController | undefined } = { current: undefined }
    const [controller] = await Promise.all([
      this.portal.open({
        session,
        deviceId,
        onClose: () => {
          if (opened.current !== undefined && this.portals.get(deviceId)?.controller === opened.current) {
            this.portals.delete(deviceId)
          }
          void this.store.appendAudit({ action: 'portal.closed', peer: deviceId })
          this.changed()
        },
      }),
      warmPromise,
    ])
    opened.current = controller
    try {
      checkStillAllowed()
    } catch (error) {
      await controller.close().catch(() => {})
      throw error
    }
    const previous = this.portals.get(deviceId)
    if (previous !== undefined && previous.controller !== controller) {
      this.portals.delete(deviceId)
      await previous.controller.close().catch(() => {})
    }
    this.portals.set(deviceId, { controller, deviceId })
    await this.store.appendAudit({ action: 'portal.opened', peer: deviceId })
    this.changed()
    return { url: controller.url }
  }

  /** Close the portal for one daemon (no-op when none is open). */
  async closePortal(deviceId: string): Promise<{ readonly closed: boolean }> {
    const record = this.portals.get(deviceId)
    if (record === undefined) return { closed: false }
    this.portals.delete(deviceId)
    // PortalController.close() invokes the onClose callback, which writes the
    // single `portal.closed` audit entry (doing it here too duplicated it).
    await record.controller.close().catch(() => {})
    this.changed()
    return { closed: true }
  }

  // -------------------------------------------------------------------------
  // Peer management
  // -------------------------------------------------------------------------

  /** Mark a peer revoked (immediately closing sessions/portals). */
  async revokePeer(deviceId: string): Promise<MeshDeviceView> {
    await this.closePortal(deviceId)
    this.closeInboundSessions(deviceId)
    // Serialized with pairing decisions: cancelling the pending requests and
    // revoking the record must be atomic against an approval that is already
    // past its first pending check (H2/M8).
    const records = await this.exclusivePairing(async () => {
      this.pairing.cancelPeer(deviceId, 'peer was revoked')
      const controllers = this.store.findPeer('controllers', deviceId)
      const daemons = this.store.findPeer('daemons', deviceId)
      if (controllers !== undefined) await this.store.revokePeer('controllers', deviceId)
      if (daemons !== undefined) await this.store.revokePeer('daemons', deviceId)
      const runtime = this.daemons.get(deviceId)
      if (runtime !== undefined) {
        runtime.manualDisconnect = true
        // Abort a dial/handshake still in flight under the lock so no queued
        // pairing rollback or late handshake can supersede revocation (H5).
        this.cancelAttempt(runtime)
        if (runtime.reconnectTimer !== undefined) clearTimeout(runtime.reconnectTimer)
        runtime.reconnectTimer = undefined
        runtime.session?.close()
        runtime.session = undefined
        runtime.connecting = undefined
        runtime.status = 'revoked'
        runtime.detail = undefined
      }
      return { controllers, daemons }
    })
    // Close again after persisting revocation so a session that finished
    // authenticating while the store write was awaiting cannot survive.
    this.closeInboundSessions(deviceId)
    await this.closePortal(deviceId)
    if (records.controllers === undefined && records.daemons === undefined) {
      throw new MeshRpcError('mesh/not-found', 'unknown peer')
    }
    await this.store.appendAudit({ action: 'peer.revoked', peer: deviceId })
    this.changed()
    const view = this.deviceView(deviceId)
    if (view !== undefined) return view
    const peer = records.daemons ?? records.controllers
    return buildPeerView(peer as PeerRecord, 'revoked', {
      controllable: records.daemons !== undefined,
      controlsMe: records.controllers !== undefined,
    })
  }

  /** Remove a peer from both directions (and close anything it owns). */
  async forgetPeer(deviceId: string): Promise<{ readonly forgot: boolean }> {
    await this.closePortal(deviceId)
    this.closeInboundSessions(deviceId)
    const runtime = this.daemons.get(deviceId)
    if (runtime !== undefined) {
      runtime.manualDisconnect = true
      // In-flight handshakes check their epoch/runtime before adopting, and the
      // abort shortens the dial; nothing this device owned may survive Forget.
      this.cancelAttempt(runtime)
      if (runtime.reconnectTimer !== undefined) clearTimeout(runtime.reconnectTimer)
      runtime.reconnectTimer = undefined
      runtime.session?.close()
      runtime.session = undefined
      runtime.connecting = undefined
    }
    this.daemons.delete(deviceId)
    const removed = await this.exclusivePairing(async () => {
      // A pending pairing request must not stay approvable after Forget (M8).
      this.pairing.cancelPeer(deviceId, 'peer was forgotten')
      const removedA = await this.store.removePeer('controllers', deviceId)
      const removedB = await this.store.removePeer('daemons', deviceId)
      return removedA || removedB
    })
    this.closeInboundSessions(deviceId)
    await this.closePortal(deviceId)
    if (removed) this.changed()
    return { forgot: removed }
  }

  /** Rename a peer in whichever direction it is paired. */
  async renamePeer(deviceId: string, name: string): Promise<{ readonly renamed: boolean }> {
    const clean = name.trim()
    if (clean.length === 0 || clean.length > 120) {
      throw new MeshRpcError('mesh/bad-request', 'peer name must be 1-120 characters')
    }
    const inControllers = this.store.findPeer('controllers', deviceId) !== undefined
    const inDaemons = this.store.findPeer('daemons', deviceId) !== undefined
    if (!inControllers && !inDaemons) throw new MeshRpcError('mesh/not-found', 'unknown peer')
    if (inControllers) await this.store.patchPeer('controllers', deviceId, { name: clean })
    if (inDaemons) await this.store.patchPeer('daemons', deviceId, { name: clean })
    this.changed()
    return { renamed: true }
  }

  // -------------------------------------------------------------------------
  // Settings
  // -------------------------------------------------------------------------

  /** Update the direct listener settings and restart it when needed. */
  async configureDirect(patch: { readonly enabled?: boolean; readonly port?: number }): Promise<MeshHostState['direct']> {
    const run = this.directConfigChain.then(async () => {
      const settings = await this.store.updateSettings({ direct: patch })
      const direct = this.directListener
      this.directListener = undefined
      if (direct !== undefined) await direct.close().catch(() => {})
      this.listenPort = 0
      if (settings.direct.enabled && this.started) {
        await this.startDirect()
      }
      this.changed()
      return this.state().direct
    })
    this.directConfigChain = run.then(() => undefined, () => undefined)
    return run
  }

  /** Update relay settings and restart the relay daemon when needed. */
  async configureRelay(patch: {
    readonly endpoint?: string | null
    readonly enabled?: boolean
    readonly useTls?: boolean
  }): Promise<MeshHostState['relay']> {
    const run = this.relayConfigChain.then(async () => {
      const settings = await this.store.updateSettings({ relay: patch })
      const relay = this.relayDaemon
      this.relayDaemon = undefined
      this.relayConnected = false
      if (relay !== undefined) await relay.close().catch(() => {})
      if (settings.relay.enabled && settings.relay.endpoint !== null && this.started) {
        await this.store.ensureRelayServerId()
        await this.startRelay()
      }
      this.changed()
      return this.state().relay
    })
    this.relayConfigChain = run.then(() => undefined, () => undefined)
    return run
  }

  // -------------------------------------------------------------------------
  // State / audit / diagnostics
  // -------------------------------------------------------------------------

  /** Snapshot for the browser plugin (`state` endpoint). */
  state(): MeshHostState {
    const identity = this.store.getIdentity()
    const settings = this.store.getSettings()
    const controllers = this.store.getPeers().controllers
    const daemons = this.store.getPeers().daemons
    const deviceMap = new Map<string, MeshDeviceView>()
    for (const peer of daemons) {
      deviceMap.set(peer.deviceId, this.buildDaemonView(peer))
    }
    for (const peer of controllers) {
      const existing = deviceMap.get(peer.deviceId)
      const view = this.buildControllerView(peer)
      deviceMap.set(peer.deviceId, existing === undefined ? view : mergeDeviceViews(existing, view))
    }
    const portals: { readonly deviceId: string; readonly url: string }[] = []
    for (const [deviceId, record] of this.portals) {
      try {
        if (record.controller.open) portals.push({ deviceId, url: record.controller.url })
      } catch {
        // A closing portal simply does not appear.
      }
    }
    return {
      self: {
        deviceId: identity.deviceId,
        name: identity.name,
        platform: identity.platform,
        signPk: identity.signPk,
        dhPk: identity.dhPk,
        appVersion: this.appVersion,
      },
      protocol: PROTOCOL_VERSION,
      direct: {
        enabled: settings.direct.enabled && this.directListener !== undefined,
        port: this.directListener?.port ?? this.listenPort,
        urls: [...(this.directListener?.urls ?? [])],
      },
      relay: {
        configured: settings.relay.enabled && settings.relay.endpoint !== null,
        endpoint: settings.relay.endpoint,
        connected: this.relayDaemon !== undefined ? this.relayDaemon.connected : this.relayConnected,
        useTls: settings.relay.useTls,
      },
      devices: [...deviceMap.values()],
      pendingPairings: this.pairing.listPending(),
      portals,
    }
  }

  /** Read the audit trail (newest first). */
  async listAudit(limit?: number): Promise<AuditEntry[]> {
    return this.store.listAudit(limit)
  }

  /** Diagnostics for the client plugin; never contains secrets. */
  diagnostics(): Record<string, unknown> {
    const settings = this.store.getSettings()
    return {
      plugin: 'dsh-device-mesh',
      appVersion: this.appVersion,
      protocol: PROTOCOL_VERSION,
      identity: {
        deviceId: this.store.getIdentity().deviceId,
        name: this.store.getIdentity().name,
        platform: this.store.getIdentity().platform,
      },
      paths: this.store.paths,
      direct: {
        configured: settings.direct.enabled,
        configuredPort: settings.direct.port,
        listening: this.directListener !== undefined,
        port: this.directListener?.port ?? 0,
        urls: [...(this.directListener?.urls ?? [])],
      },
      relay: {
        configured: settings.relay.enabled,
        endpoint: settings.relay.endpoint,
        serverIdPresent: this.store.getRelayServerId() !== undefined,
        connected: this.relayDaemon !== undefined ? this.relayDaemon.connected : this.relayConnected,
      },
      pairing: {
        pendingTickets: this.pairing.pendingTicketCount,
        pendingRequests: this.pairing.pendingRequestCount,
      },
      workspaces: {
        lastError: this.workspaces.lastError ?? null,
        partial: this.workspaces.partial,
        cacheAgeMs: this.workspaces.cacheAgeMs ?? null,
      },
      portalDaemon: this.portalDaemon.status(),
      connections: [...this.daemons.entries()].map(([deviceId, runtime]) => ({
        deviceId,
        status: runtime.status,
        detail: runtime.detail ?? null,
        reconnectAttempt: runtime.reconnectAttempt,
        heartbeatFailures: runtime.heartbeatFailures,
        activeRoute: runtime.activeEndpoint === undefined || runtime.session?.open !== true
          ? null
          : { kind: runtime.activeEndpoint.k, endpoint: publicEndpoint(runtime.activeEndpoint.url) },
        routes: [...runtime.routeHealth.entries()].map(([key, health]) => ({
          route: publicRouteKey(key),
          ewmaMs: health.ewmaMs ?? null,
          samples: health.samples,
          wins: health.wins,
          failures: health.failures,
        })),
        // Only the close code: a reason string comes from the peer (or the
        // relay) and must never carry routing secrets into a bug report.
        lastClose: runtime.lastTransportClose === undefined
          ? null
          : {
            code: runtime.lastTransportClose.code ?? null,
            local: runtime.lastTransportClose.local === true,
            at: runtime.lastTransportCloseAt === undefined
              ? null
              : new Date(runtime.lastTransportCloseAt).toISOString(),
          },
        remoteWorkspacesAt: runtime.remoteWorkspacesAt ?? null,
      })),
      inbound: [...this.inbound.entries()].map(([deviceId, sessions]) => ({ deviceId, sessions: sessions.size })),
      portals: [...this.portals.values()].map(record => record.controller.status()),
      started: this.started,
    }
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  /**
   * Serialize operations that read and then write the pairing queue or the
   * persisted controller records. The chain itself never rejects, so one failed
   * operation cannot poison the next.
   */
  private exclusivePairing<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.pairingChain.then(operation, operation)
    this.pairingChain = result.then(() => undefined, () => undefined)
    return result
  }

  /**
   * Undo a controller record written by a failed approval attempt.
   * @param deviceId - controller whose record was just persisted.
   * @param previous - record that existed before the attempt, if any.
   */
  private async rollbackController(deviceId: string, previous: PeerRecord | undefined): Promise<void> {
    try {
      if (previous === undefined) await this.store.removePeer('controllers', deviceId)
      else await this.store.upsertPeer('controllers', previous)
      this.changed()
    } catch (error) {
      this.logger.warn(`device-mesh: could not roll back unapproved controller: ${errorMessage(error)}`)
    }
  }

  /**
   * Start a new connection generation, aborting any attempt still in flight.
   * The returned promise is also stored in `runtime.connecting` so duplicate
   * callers can join it (single-flight).
   */
  private startAttempt<T>(
    runtime: DaemonRuntime,
    run: (epoch: number, signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    runtime.attemptAbort?.abort()
    runtime.epoch += 1
    const epoch = runtime.epoch
    const abort = new AbortController()
    runtime.attemptAbort = abort
    const attempt = run(epoch, abort.signal)
    runtime.connecting = attempt
    const settle = (): void => {
      if (runtime.attemptAbort === abort) runtime.attemptAbort = undefined
      if (runtime.connecting === attempt) runtime.connecting = undefined
    }
    void attempt.then(settle, settle)
    return attempt
  }

  /**
   * Invalidate the current generation and abort its dial/handshake. The actual
   * session is left to the caller so each cleanup path can close it with the
   * right audit detail.
   */
  private cancelAttempt(runtime: DaemonRuntime): void {
    runtime.epoch += 1
    runtime.attemptAbort?.abort()
    runtime.attemptAbort = undefined
    runtime.routeProbeAbort?.abort()
    runtime.pairingSession = undefined
    runtime.pairingRollback = undefined
    runtime.pairingTerminal = false
  }

  /** Whether one attempt still owns this runtime and device. */
  private isAttemptCurrent(runtime: DaemonRuntime, deviceId: string, epoch: number): boolean {
    return this.daemons.get(deviceId) === runtime && runtime.epoch === epoch
  }

  /**
   * A late handshake may only adopt a session when the runtime is still live, the
   * peer is still paired/unrevoked and the user has not disconnected.
   */
  private canAdopt(runtime: DaemonRuntime, peer: PeerRecord, epoch: number): boolean {
    if (!this.isAttemptCurrent(runtime, peer.deviceId, epoch)) return false
    if (runtime.manualDisconnect) return false
    const record = this.store.findPeer('daemons', peer.deviceId)
    return record !== undefined && record.revokedAt === null
  }

  private requireView(deviceId: string): MeshDeviceView {
    const view = this.deviceView(deviceId)
    if (view === undefined) throw new MeshRpcError('mesh/not-found', 'device is no longer paired')
    return view
  }

  /**
   * Terminally fail a first-contact pairing: close the session, stop reconnects,
   * restore/remove the pinned daemon record and audit the outcome (never the
   * token or SAS). Idempotent, so the watcher and the session close hook may
   * race safely.
   */
  private async failFirstContact(
    runtime: DaemonRuntime,
    peer: PeerRecord,
    session: MeshSession,
    epoch: number,
    detail: string,
    auditDetail: string,
  ): Promise<void> {
    if (!this.isAttemptCurrent(runtime, peer.deviceId, epoch)) return
    if (runtime.pairingTerminal) return
    runtime.pairingTerminal = true
    // The cleanup below deletes/replaces the runtime and rolls the record back
    // asynchronously; keep the supervision sweep away until it has finished.
    this.startPairingFinalize(peer.deviceId)
    try {
      await this.finalizeFirstContact(runtime, peer, session, detail, auditDetail)
    } finally {
      this.endPairingFinalize(peer.deviceId)
    }
  }

  /**
   * Keep the supervision sweep off a device while its terminal pairing cleanup
   * runs, with a safety timeout so a stuck cleanup cannot disable recovery.
   * @param deviceId - device whose record is being rolled back or restored.
   */
  private startPairingFinalize(deviceId: string): void {
    this.endPairingFinalize(deviceId)
    const timer = setTimeout(() => {
      this.pairingFinalizing.delete(deviceId)
      this.logger.warn(
        `device-mesh: terminal pairing cleanup for ${deviceId} did not finish; resuming supervision`,
      )
    }, PAIRING_FINALIZE_TIMEOUT_MS)
    timer.unref?.()
    this.pairingFinalizing.set(deviceId, timer)
  }

  /** Lift the terminal-cleanup guard once the cleanup settled. */
  private endPairingFinalize(deviceId: string): void {
    const timer = this.pairingFinalizing.get(deviceId)
    if (timer === undefined) return
    clearTimeout(timer)
    this.pairingFinalizing.delete(deviceId)
  }

  /** Cleanup half of {@link failFirstContact}, after the terminal guards. */
  private async finalizeFirstContact(
    runtime: DaemonRuntime,
    peer: PeerRecord,
    session: MeshSession,
    detail: string,
    auditDetail: string,
  ): Promise<void> {
    // Invalidate every other in-flight operation (and any watcher iteration).
    runtime.epoch += 1
    const rollbackEpoch = runtime.epoch
    runtime.attemptAbort?.abort()
    runtime.attemptAbort = undefined
    runtime.manualDisconnect = true
    runtime.pairingSession = undefined
    runtime.connecting = undefined
    runtime.reconnectAttempt = 0
    if (runtime.reconnectTimer !== undefined) clearTimeout(runtime.reconnectTimer)
    runtime.reconnectTimer = undefined
    if (runtime.session === session) runtime.session = undefined
    const rollback = runtime.pairingRollback
    runtime.pairingRollback = undefined
    if (rollback?.previous !== undefined) {
      // A re-pairing of a device that is already paired failed terminally. The
      // previous record is restored, so the device is still paired, but a denied
      // or timed-out pairing attempt must not be retried automatically: keep the
      // runtime in its terminal state so the supervision sweep skips it until
      // the user connects explicitly or pairs again.
      runtime.status = 'offline'
      runtime.detail = detail
    } else {
      runtime.status = 'error'
      runtime.detail = detail
      if (this.daemons.get(peer.deviceId) === runtime) this.daemons.delete(peer.deviceId)
    }
    try {
      session.close()
    } catch {
      // Already closed by the peer.
    }
    // Persist the rollback before any observer can react (and possibly start an
    // explicit connect that would bump the epoch and skip it).
    if (rollback !== undefined) {
      await this.rollbackFailedDaemonPeer(runtime, peer.deviceId, rollbackEpoch, rollback)
    }
    // No secret material: only the fixed reason code goes to the audit trail.
    await this.store.appendAudit({ action: 'session.closed', peer: peer.deviceId, detail: auditDetail })
    this.changed()
  }

  /**
   * Persist the rollback of a failed first-contact daemon record under
   * {@link exclusivePairing}, skipping the store mutation if a newer pairing
   * or connection attempt has already taken ownership of `deviceId`.
   */
  private async rollbackFailedDaemonPeer(
    runtime: DaemonRuntime,
    deviceId: string,
    rollbackEpoch: number,
    rollback: { readonly previous: PeerRecord | undefined },
  ): Promise<void> {
    await this.exclusivePairing(async () => {
      const current = this.daemons.get(deviceId)
      if (current !== undefined && (current !== runtime || current.epoch !== rollbackEpoch)) {
        return
      }
      // Never resurrect a peer that was concurrently forgotten or revoked.
      const live = this.store.findPeer('daemons', deviceId)
      if (live === undefined || live.revokedAt !== null) return
      try {
        if (rollback.previous === undefined) await this.store.removePeer('daemons', deviceId)
        else await this.store.upsertPeer('daemons', rollback.previous)
      } catch (error) {
        this.logger.warn(`device-mesh: could not roll back failed pairing: ${errorMessage(error)}`)
      }
    })
  }

  private runtimeFor(deviceId: string): DaemonRuntime {
    const existing = this.daemons.get(deviceId)
    if (existing !== undefined) return existing
    const created: DaemonRuntime = {
      status: 'offline',
      detail: undefined,
      session: undefined,
      lastTransportClose: undefined,
      lastTransportCloseAt: undefined,
      pendingCloseDetail: undefined,
      remoteWorkspaces: undefined,
      remoteWorkspacesAt: undefined,
      reconnectAttempt: 0,
      reconnectTimer: undefined,
      manualDisconnect: false,
      connecting: undefined,
      epoch: 0,
      attemptAbort: undefined,
      pairingTerminal: false,
      pairingRollback: undefined,
      pairingSession: undefined,
      heartbeatFailures: 0,
      lastSeenAt: undefined,
      lastSeenPersistedAt: 0,
      activeEndpoint: undefined,
      routeHealth: new Map(),
      routeProbeAbort: undefined,
    }
    this.daemons.set(deviceId, created)
    return created
  }

  private requireDaemon(deviceId: string): PeerRecord {
    const peer = this.store.findPeer('daemons', deviceId)
    if (peer === undefined) throw new MeshRpcError('mesh/not-found', 'device is not paired as a controllable daemon')
    return peer
  }

  private async dialEndpoint(endpoint: PairingEndpoint, signal: AbortSignal): Promise<MeshTransport> {
    if (endpoint.k === 'direct') {
      const connect = this.factories.connectDirect
      if (connect === undefined) throw new MeshRpcError('mesh/unsupported', 'direct transport is unavailable')
      return connect(endpoint.url, { signal })
    }
    const connect = this.factories.connectRelay
    if (connect === undefined) throw new MeshRpcError('mesh/unsupported', 'relay transport is unavailable')
    return connect({ url: endpoint.url, serverId: endpoint.sid, version: endpoint.v, signal })
  }



  private buildDaemonView(peer: PeerRecord): MeshDeviceView {
    const runtime = this.daemons.get(peer.deviceId)
    const sessionOpen = runtime?.session?.open === true
    // A session that is open but still waiting for the daemon's pairing
    // approval is `connecting`, never `online` (portals/RPCs would be refused).
    const status: DeviceStatus = peer.revokedAt !== null
      ? 'revoked'
      : runtime?.status === 'online'
        ? (sessionOpen ? 'online' : 'offline')
        : runtime?.status === 'connecting'
          ? 'connecting'
          : runtime?.status ?? 'offline'
    // Show the SAS while the daemon user is being asked to approve this
    // controller, so both humans can compare the same six digits (M-2).
    const connectingSas = status === 'connecting' ? runtime?.session?.sas : undefined
    const activeEndpoint = status === 'online' ? runtime?.activeEndpoint : undefined
    const activeHealth = activeEndpoint === undefined
      ? undefined
      : runtime?.routeHealth.get(endpointKey(activeEndpoint))
    const view: MeshDeviceView = {
      deviceId: peer.deviceId,
      name: peer.name,
      platform: peer.platform,
      direction: 'daemon',
      controllable: true,
      controlsMe: false,
      pairedAt: peer.pairedAt,
      lastSeenAt: runtime?.lastSeenAt ?? peer.lastSeenAt,
      revoked: peer.revokedAt !== null,
      scope: peer.scope,
      status,
      ...(runtime?.detail !== undefined && status !== 'online' ? { statusDetail: runtime.detail } : {}),
      ...(connectingSas !== undefined ? { sas: connectingSas } : {}),
      ...(runtime?.remoteWorkspaces !== undefined
        ? { remoteWorkspaces: runtime.remoteWorkspaces.workspaces }
        : {}),
      ...(runtime?.remoteWorkspacesAt !== undefined
        ? { remoteWorkspacesAt: runtime.remoteWorkspacesAt }
        : {}),
      ...(runtime?.remoteWorkspaces?.truncated === true ? { remoteWorkspacesTruncated: true } : {}),
      ...(activeEndpoint !== undefined
        ? {
          route: {
            kind: activeEndpoint.k,
            endpoint: publicEndpoint(activeEndpoint.url),
            ...(activeHealth?.ewmaMs !== undefined
              ? { rttMs: Math.round(activeHealth.ewmaMs * 10) / 10 }
              : {}),
          },
        }
        : {}),
    }
    return view
  }

  private buildControllerView(peer: PeerRecord): MeshDeviceView {
    const online = (this.inbound.get(peer.deviceId)?.size ?? 0) > 0
    const status: DeviceStatus = peer.revokedAt !== null ? 'revoked' : online ? 'online' : 'offline'
    return {
      deviceId: peer.deviceId,
      name: peer.name,
      platform: peer.platform,
      direction: 'controller',
      controllable: false,
      controlsMe: true,
      pairedAt: peer.pairedAt,
      lastSeenAt: peer.lastSeenAt,
      revoked: peer.revokedAt !== null,
      scope: peer.scope,
      status,
    }
  }

  private deviceView(deviceId: string): MeshDeviceView | undefined {
    const daemon = this.store.findPeer('daemons', deviceId)
    const controller = this.store.findPeer('controllers', deviceId)
    const daemonView = daemon !== undefined ? this.buildDaemonView(daemon) : undefined
    const controllerView = controller !== undefined ? this.buildControllerView(controller) : undefined
    if (daemonView !== undefined && controllerView !== undefined) {
      return mergeDeviceViews(daemonView, controllerView)
    }
    return daemonView ?? controllerView
  }
}

/** Stable in-memory key for one cached endpoint (the relay `sid` stays out of it). */
function endpointKey(endpoint: PairingEndpoint): string {
  return endpoint.k === 'relay'
    ? `relay\u0000${endpoint.url}\u0000${endpoint.sid}\u0000${String(endpoint.v)}`
    : `direct\u0000${endpoint.url}`
}

/** Scheme + authority + path only: never expose query tokens or fragments in state/diagnostics. */
function publicEndpoint(url: string): string {
  try {
    const parsed = new URL(url)
    parsed.username = ''
    parsed.password = ''
    parsed.search = ''
    parsed.hash = ''
    return parsed.toString()
  } catch {
    return ''
  }
}

function publicRouteKey(key: string): string {
  const [kind, url] = key.split('\u0000')
  if (kind === undefined || url === undefined) return key
  return `${kind} ${publicEndpoint(url)}`
}

function formatRtt(ms: number): string {
  return ms < 10 ? ms.toFixed(1) : String(Math.round(ms))
}

/** RTT of one application ping, or `undefined` when it did not answer in time. */
async function measureSessionRtt(
  session: MeshSession,
  timeoutMs: number,
  now: () => number,
): Promise<number | undefined> {
  const startedAt = now()
  try {
    await session.ping(Math.max(1, Math.floor(timeoutMs)))
    return Math.max(0, now() - startedAt)
  } catch {
    return undefined
  }
}

/** Hysteresis: a noticeably lower RTT for two consecutive rounds, not jitter. */
function routeClearlyFaster(candidateMs: number, activeMs: number): boolean {
  const saving = activeMs - candidateMs
  return saving >= ROUTE_SWITCH_MIN_DELTA_MS
    && candidateMs <= activeMs * (1 - ROUTE_SWITCH_MIN_IMPROVEMENT)
}

/** Default grant persisted for a newly paired controller. */
export function defaultControlScope(): PairingScope {
  return { kind: 'control', workspaces: 'all', expiresAt: null }
}

function mergeDeviceViews(daemon: MeshDeviceView, controller: MeshDeviceView): MeshDeviceView {
  const status: DeviceStatus = daemon.status === 'online' || controller.status === 'online'
    ? 'online'
    : daemon.status !== 'offline'
      ? daemon.status
      : controller.status
  return {
    ...controller,
    // A mutual pair is both a controllable daemon and a controller of this
    // machine; the merged view must not hide either capability.
    controllable: daemon.controllable || controller.controllable,
    controlsMe: daemon.controlsMe || controller.controlsMe,
    status,
    ...(daemon.statusDetail !== undefined ? { statusDetail: daemon.statusDetail } : {}),
    ...(daemon.status === 'connecting' && daemon.sas !== undefined ? { sas: daemon.sas } : {}),
    ...(daemon.remoteWorkspaces !== undefined ? { remoteWorkspaces: daemon.remoteWorkspaces } : {}),
    ...(daemon.remoteWorkspacesAt !== undefined ? { remoteWorkspacesAt: daemon.remoteWorkspacesAt } : {}),
    ...(daemon.remoteWorkspacesTruncated === true ? { remoteWorkspacesTruncated: true } : {}),
    ...(daemon.route !== undefined ? { route: daemon.route } : {}),
  }
}

function buildPeerView(
  peer: PeerRecord,
  status: DeviceStatus,
  role: { readonly controllable: boolean; readonly controlsMe: boolean },
): MeshDeviceView {
  return {
    deviceId: peer.deviceId,
    name: peer.name,
    platform: peer.platform,
    direction: 'daemon',
    controllable: role.controllable,
    controlsMe: role.controlsMe,
    pairedAt: peer.pairedAt,
    lastSeenAt: peer.lastSeenAt,
    revoked: peer.revokedAt !== null,
    scope: peer.scope,
    status,
  }
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

function errorCodeAndMessage(error: unknown): string {
  if (isRecord(error) && typeof error.code === 'string') return `${error.code}: ${errorMessage(error)}`
  return errorMessage(error)
}
