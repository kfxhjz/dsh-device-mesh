/**
 * In-shell remote pane.
 *
 * The DSH desktop main window denies `window.open` and has no right-sidebar
 * surface while the Devices panel is open. Following the federation pattern
 * used by dsh-remote-workspace, the peer GUI is shown in an iframe over the
 * official center column; the Host portal proxy republishes the remote DSH UI
 * on loopback, so the iframe never needs a remote credential.
 */
import type { RemoteNewSessionRequest, RemotePaneActionRequest } from './types.js'

const PANE_ATTR = 'data-device-mesh-remote-pane'
const STYLE_ID = 'dm-remote-pane-style'
const CENTER_SELECTOR = '[class$="_centerCol"], [class$="_viewArea"]'

/** Window event fired whenever the pane's visible device changes. */
export const REMOTE_PANE_VISIBILITY_EVENT = 'dsh-device-mesh:remote-pane-visibility'

function notifyPaneVisibility(): void {
  if (typeof window === 'undefined') return
  window.dispatchEvent(new window.Event(REMOTE_PANE_VISIBILITY_EVENT))
}

/** Localized copy for the remote pane; the caller supplies it from `t()`. */
export interface RemotePaneStrings {
  readonly title: string
  readonly reload: string
  readonly openExternal: string
  readonly close: string
  readonly loading: string
  readonly slow: string
  readonly ariaLabel: string
}

/** English fallback used by tests and callers without a locale seat. */
const DEFAULT_STRINGS: RemotePaneStrings = {
  title: 'Remote DSH',
  reload: 'Reload',
  openExternal: 'Open in browser',
  close: 'Close',
  loading: 'Loading remote DSH…',
  slow: 'Remote DSH is taking a while: check the session, or press Reload.',
  ariaLabel: 'Remote control',
}

let paneStrings: RemotePaneStrings = DEFAULT_STRINGS
let reloadButton: HTMLButtonElement | null = null
let externalButton: HTMLButtonElement | null = null
let closeButton: HTMLButtonElement | null = null

const MAX_CACHED_REMOTE_PANES = 2

interface PaneEntry {
  readonly deviceId: string
  readonly iframe: HTMLIFrameElement
  origin: string | null
  identity: string | null
  loaded: boolean
  ready: boolean
  activeSession: string | null
}

const entries = new Map<string, PaneEntry>()
let entryOrder: string[] = []
let currentEntry: PaneEntry | null = null

let root: HTMLElement | null = null
let iframe: HTMLIFrameElement | null = null
let barNode: HTMLElement | null = null
let titleNode: HTMLElement | null = null
let currentDeviceId: string | null = null
let currentPortalOrigin: string | null = null
let activeSession: string | null = null
let pendingSession: string | null = null
let pendingNewSession: RemoteNewSessionRequest | null = null
let pendingAction: RemotePaneActionRequest | null = null
let sessionTimers: ReturnType<typeof setTimeout>[] = []
let loadingNode: HTMLElement | null = null
let loadingTimer: ReturnType<typeof setTimeout> | undefined
let keepAlive: ReturnType<typeof setInterval> | undefined
let boundsObserver: ResizeObserver | null = null
let observedHost: Element | null = null
let observedSeat: Element | null = null
let domObserver: MutationObserver | null = null
let domSyncScheduled = false
let resizeBound = false
let messageHandler: ((event: MessageEvent) => void) | null = null

function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, string> = {},
  ...children: Array<Node | string>
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value)
  for (const child of children) node.append(child)
  return node
}

function injectStyle(): void {
  if (document.getElementById(STYLE_ID) !== null) return
  const style = h('style', { id: STYLE_ID })
  style.textContent = `
    /* A remote host owns the whole window: this pane covers the local shell.
       The controller moves its own host selector above the pane's sidebar. */
    [${PANE_ATTR}] { position: fixed; z-index: 2147482000; display: flex; flex-direction: column; background: var(--dsw-alias-bg-base, #fff); }
    [${PANE_ATTR}][hidden] { display: none; }
    /* The host selector replaces the pane chrome in full-window context mode. */
    .dm-remote-pane-bar { display: none; }
    .dm-remote-pane-title { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .dm-remote-pane-spacer { flex: 1; }
    .dm-remote-pane-btn { border: 1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.25)); background: transparent; color: inherit; border-radius: 6px; padding: 3px 9px; font: inherit; cursor: pointer; }
    .dm-remote-pane-btn:hover { background: var(--dsw-alias-bg-l2, rgba(127,127,127,.12)); }
    .dm-remote-pane-frame, .dm-remote-pane-frame-cached { flex: 1; width: 100%; border: 0; background: var(--dsw-alias-bg-base, #fff); }
    .dm-remote-pane-frame-cached { display: none; }
    .dm-remote-pane-loading { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; gap: 8px; background: var(--dsw-alias-bg-base, #fff); font: 13px/1.5 var(--dsw-font-family, system-ui); color: var(--dsw-alias-text-secondary, #888); }
    .dm-remote-pane-loading[hidden] { display: none; }
  `
  document.head.appendChild(style)
}

/** The portal cookie is SameSite=None/Secure, so the Desktop cross-site iframe works too. */
function canEmbed(): boolean {
  return typeof window !== 'undefined'
}

/** Whether the center-column iframe surface is currently available in the DOM. */
export function canShowRemotePane(): boolean {
  return canEmbed() && typeof document !== 'undefined' && centerHost() !== null
}

function originOf(url: string): string | null {
  try {
    return new URL(url).origin
  } catch {
    return null
  }
}

/**
 * Identity of one portal capability URL. A reopened portal can reuse the OS
 * port (same origin) with a different token; that is a new capability and the
 * iframe must reload rather than continue with the old cookie.
 */
function portalIdentityOf(url: string): string | null {
  try {
    const parsed = new URL(url)
    return `${parsed.origin}#${parsed.searchParams.get('token') ?? ''}`
  } catch {
    return null
  }
}

function syncActiveEntry(entry: PaneEntry): void {
  currentEntry = entry
  iframe = entry.iframe
  currentDeviceId = entry.deviceId
  currentPortalOrigin = entry.origin
  activeSession = entry.activeSession
}

function dropEntry(deviceId: string): void {
  const entry = entries.get(deviceId)
  if (entry === undefined) return
  entries.delete(deviceId)
  entryOrder = entryOrder.filter(id => id !== deviceId)
  entry.iframe.remove()
  if (currentEntry === entry) {
    currentEntry = null
    iframe = null
    currentDeviceId = null
    currentPortalOrigin = null
    activeSession = null
  }
}

function evictEntriesExcept(activeDeviceId: string): void {
  while (entryOrder.length > MAX_CACHED_REMOTE_PANES) {
    const oldest = entryOrder.find(id => id !== activeDeviceId)
    if (oldest === undefined) break
    dropEntry(oldest)
  }
}

function createEntry(deviceId: string): PaneEntry {
  const frame = h('iframe', {
    class: 'dm-remote-pane-frame-cached',
    title: paneStrings.title,
    allow: 'clipboard-read; clipboard-write',
    hidden: '',
  })
  const entry: PaneEntry = {
    deviceId,
    iframe: frame,
    origin: null,
    identity: null,
    loaded: false,
    ready: false,
    activeSession: null,
  }
  frame.addEventListener('load', () => {
    entry.loaded = true
    if (currentEntry !== entry) return
    if (loadingTimer !== undefined) {
      clearTimeout(loadingTimer)
      loadingTimer = undefined
    }
    if (loadingNode !== null) loadingNode.hidden = true
    // The remote shell may strip the URL query before its plugin boots; a
    // message sent when the document loads can still arrive before the
    // plugin's listener is installed, so retry briefly.
    scheduleSessionMessages()
  })
  entries.set(deviceId, entry)
  if (root !== null) root.insertBefore(frame, loadingNode)
  return entry
}

function embedUrl(url: string): string {
  try {
    const parsed = new URL(url)
    parsed.searchParams.set('dm-embed', '1')
    return parsed.toString()
  } catch {
    return url
  }
}

/** Drop one-shot new-Session params before reloading inside the embedded pane. */
function reloadUrl(url: string): string {
  try {
    const parsed = new URL(url)
    parsed.searchParams.delete('dm-new-session')
    parsed.searchParams.delete('dm-new-session-request')
    return parsed.toString()
  } catch {
    return url
  }
}

/** Strip embed-only and one-shot params so an external browser tab shows the full remote UI. */
export function externalPortalUrl(url: string): string {
  try {
    const parsed = new URL(url)
    parsed.searchParams.delete('dm-embed')
    parsed.searchParams.delete('dm-new-session')
    parsed.searchParams.delete('dm-new-session-request')
    return parsed.toString()
  } catch {
    return url
  }
}

function centerHost(): Element | null {
  return document.querySelector(CENTER_SELECTOR)
}

function updateBounds(): void {
  if (root === null) return
  root.style.left = '0px'
  root.style.top = '0px'
  root.style.width = `${Math.max(0, window.innerWidth)}px`
  root.style.height = `${Math.max(0, window.innerHeight)}px`
}

function postNewSession(request: RemoteNewSessionRequest): void {
  if (iframe === null) return
  try {
    iframe.contentWindow?.postMessage({
      source: 'dsh-device-mesh-parent',
      kind: 'new-session',
      workspaceId: request.workspaceId,
      requestId: request.requestId,
    }, currentPortalOrigin ?? '*')
  } catch { /* ignore */ }
}

function postAction(request: RemotePaneActionRequest): void {
  if (iframe === null) return
  try {
    iframe.contentWindow?.postMessage({
      source: 'dsh-device-mesh-parent',
      kind: 'run-action',
      action: request.action,
      requestId: request.requestId,
    }, currentPortalOrigin ?? '*')
  } catch { /* ignore */ }
}

function postOpenSession(target: HTMLIFrameElement, origin: string | null, sessionId: string): void {
  try {
    target.contentWindow?.postMessage({
      source: 'dsh-device-mesh-parent',
      kind: 'open-session',
      sessionId,
    }, origin ?? '*')
  } catch { /* ignore */ }
}

/**
 * Deliver the pending navigation to the remote shell.
 *
 * The URL/sessionStorage path is sufficient on a cold load, but the remote SPA
 * may strip the query before its plugin boots. Retry the postMessage briefly;
 * new-Session requests carry a request id, so duplicates are harmless.
 */
function scheduleSessionMessages(): void {
  for (const timer of sessionTimers) clearTimeout(timer)
  sessionTimers = []
  if (pendingSession === null && pendingNewSession === null && pendingAction === null) return
  sessionTimers = [0, 300, 1_000, 2_000].map(delay => setTimeout(() => {
    if (pendingNewSession !== null) {
      postNewSession(pendingNewSession)
      // Stop retrying after the last attempt so a later manual iframe reload
      // cannot create another blank Session.
      if (delay === 2_000) pendingNewSession = null
      return
    }
    if (pendingAction !== null) {
      postAction(pendingAction)
      if (delay === 2_000) pendingAction = null
      return
    }
    if (pendingSession === null || iframe === null) return
    postOpenSession(iframe, currentPortalOrigin, pendingSession)
  }, delay))
}

function syncBoundsObserver(): void {
  if (boundsObserver === null) return
  const host = centerHost()
  const seat = document.querySelector('[data-shell-leading]')
  if (host === observedHost && seat === observedSeat) return
  boundsObserver.disconnect()
  if (host !== null) boundsObserver.observe(host)
  if (seat !== null) boundsObserver.observe(seat)
  observedHost = host
  observedSeat = seat
}

function syncVisiblePane(): void {
  if (root === null || root.hidden !== false) return
  if (!root.isConnected) mount()
  syncBoundsObserver()
  updateBounds()
}

function startBoundsTracking(): void {
  if (typeof window !== 'undefined' && !resizeBound) {
    window.addEventListener('resize', syncVisiblePane)
    resizeBound = true
  }
  const host = centerHost()
  if (typeof ResizeObserver === 'function' && host !== null) {
    if (boundsObserver === null) {
      boundsObserver = new ResizeObserver(syncVisiblePane)
    }
    syncBoundsObserver()
    if (domObserver === null && typeof MutationObserver === 'function'
      && typeof document !== 'undefined' && document.body !== null) {
      domObserver = new MutationObserver(() => {
        if (domSyncScheduled || root === null || root.hidden !== false) return
        if (root.isConnected && observedHost !== null && observedHost.isConnected
          && observedSeat !== null && observedSeat.isConnected) {
          return
        }
        domSyncScheduled = true
        queueMicrotask(() => {
          domSyncScheduled = false
          if (root === null || root.hidden !== false) return
          const latestHost = centerHost()
          const latestSeat = document.querySelector('[data-shell-leading]')
          if (root.isConnected && latestHost === observedHost && latestSeat === observedSeat) return
          syncVisiblePane()
        })
      })
      domObserver.observe(document.body, { childList: true, subtree: true })
    }
    return
  }
  if (keepAlive === undefined) {
    keepAlive = setInterval(syncVisiblePane, 500)
  }
}

function stopBoundsTracking(): void {
  if (boundsObserver !== null) {
    boundsObserver.disconnect()
    boundsObserver = null
  }
  if (domObserver !== null) {
    domObserver.disconnect()
    domObserver = null
  }
  observedHost = null
  observedSeat = null
  domSyncScheduled = false
  if (resizeBound && typeof window !== 'undefined') {
    window.removeEventListener('resize', syncVisiblePane)
    resizeBound = false
  }
  if (keepAlive !== undefined) {
    clearInterval(keepAlive)
    keepAlive = undefined
  }
}

function mount(): boolean {
  injectStyle()
  const host = centerHost()
  if (root === null) {
    titleNode = h('span', { class: 'dm-remote-pane-title' })
    reloadButton = h('button', { class: 'dm-remote-pane-btn', type: 'button' }, paneStrings.reload)
    reloadButton.addEventListener('click', () => {
      if (iframe === null) return
      if (currentEntry !== null) {
        currentEntry.loaded = false
        currentEntry.ready = false
      }
      if (loadingNode !== null) {
        loadingNode.hidden = false
        loadingNode.textContent = paneStrings.loading
      }
      iframe.src = reloadUrl(iframe.src)
    })
    externalButton = h('button', { class: 'dm-remote-pane-btn', type: 'button' }, paneStrings.openExternal)
    externalButton.addEventListener('click', () => {
      if (iframe === null) return
      try { window.open(externalPortalUrl(iframe.src), '_blank', 'noopener,noreferrer') } catch { /* ignore */ }
    })
    closeButton = h('button', { class: 'dm-remote-pane-btn', type: 'button' }, paneStrings.close)
    closeButton.addEventListener('click', () => { hideRemotePane() })
    loadingNode = h('div', { class: 'dm-remote-pane-loading', role: 'status' }, paneStrings.loading)
    barNode = h('div', { class: 'dm-remote-pane-bar' }, titleNode, h('span', { class: 'dm-remote-pane-spacer' }), reloadButton, externalButton, closeButton)
    root = h('div', { [PANE_ATTR]: '', role: 'region', 'aria-label': paneStrings.ariaLabel },
      barNode,
      loadingNode)
    messageHandler = (event: MessageEvent): void => {
      let entry: PaneEntry | undefined
      for (const candidate of entries.values()) {
        if (candidate.iframe.contentWindow === event.source
          && (candidate.origin === null || candidate.origin === event.origin)) {
          entry = candidate
          break
        }
      }
      if (entry === undefined) return
      const data = event.data as {
        source?: unknown
        kind?: unknown
        sessionId?: unknown
        message?: unknown
      } | null
      if (data?.source === 'dsh-device-mesh-remote-embed') {
        entry.ready = true
        return
      }
      if (data?.source === 'dsh-device-mesh-remote') entry.ready = true
      if (data?.source === 'dsh-device-mesh-remote' && data.kind === 'session-changed'
        && typeof data.sessionId === 'string' && data.sessionId.length > 0) {
        entry.activeSession = data.sessionId
        if (currentEntry === entry) activeSession = data.sessionId
        return
      }
      if (data?.source === 'dsh-device-mesh-remote' && data.kind === 'new-session-failed') {
        console.warn('[device-mesh] remote new session failed:', data.message)
        return
      }
      if (data?.source !== 'dsh-device-mesh-portal' || data.kind !== 'auth-failed') return
      if (currentEntry !== entry) {
        dropEntry(entry.deviceId)
        return
      }
      const url = entry.iframe.src
      hideRemotePane()
      if (url.length > 0) {
        try { window.open(externalPortalUrl(url), '_blank', 'noopener,noreferrer') } catch { /* ignore */ }
      }
    }
    window.addEventListener('message', messageHandler)
  }
  if (host === null) return false
  if (!root.isConnected) document.body.appendChild(root)
  updateBounds()
  return true
}

/** Show the remote DSH UI for a device in the center column. */
export function showRemotePane(
  deviceId: string,
  deviceName: string,
  url: string,
  sessionId?: string,
  strings: RemotePaneStrings = DEFAULT_STRINGS,
  newSession?: RemoteNewSessionRequest,
  action?: RemotePaneActionRequest,
): boolean {
  paneStrings = strings
  if (!canEmbed()) return false
  if (!mount() || root === null || titleNode === null) return false
  root.setAttribute('aria-label', paneStrings.ariaLabel)
  if (reloadButton !== null) reloadButton.textContent = paneStrings.reload
  if (externalButton !== null) externalButton.textContent = paneStrings.openExternal
  if (closeButton !== null) closeButton.textContent = paneStrings.close
  const nextOrigin = originOf(url)
  const nextIdentity = portalIdentityOf(url)
  const previous = currentEntry
  let entry = entries.get(deviceId)
  if (entry === undefined) entry = createEntry(deviceId)
  entryOrder = entryOrder.filter(id => id !== deviceId)
  entryOrder.push(deviceId)
  evictEntriesExcept(deviceId)
  if (previous !== null && previous !== undefined && previous !== entry) {
    // Cancel messages belonging to the outgoing entry; the cached document
    // stays alive but must not act on a navigation meant for the new host.
    for (const timer of sessionTimers) clearTimeout(timer)
    sessionTimers = []
    pendingAction = null
    pendingNewSession = null
    pendingSession = null
    if (loadingTimer !== undefined) {
      clearTimeout(loadingTimer)
      loadingTimer = undefined
    }
    previous.iframe.hidden = true
    previous.iframe.className = 'dm-remote-pane-frame-cached'
  }
  const samePage = entry.origin !== null
    && entry.origin === nextOrigin
    && entry.identity !== null
    && entry.identity === nextIdentity
    && (!entry.loaded || entry.ready)
  titleNode.textContent = deviceName
  if (samePage) {
    syncActiveEntry(entry)
    entry.iframe.hidden = false
    entry.iframe.className = 'dm-remote-pane-frame'
    // Keep the already-loaded remote SPA; only switch the Session inside it.
    if (action !== undefined) {
      pendingAction = action
      pendingNewSession = null
      pendingSession = null
      if (entry.loaded) scheduleSessionMessages()
    } else if (newSession !== undefined) {
      pendingAction = null
      pendingNewSession = newSession
      pendingSession = null
      if (entry.loaded) scheduleSessionMessages()
    } else {
      pendingAction = null
      pendingNewSession = null
      if (sessionId !== undefined && sessionId.length > 0) {
        for (const timer of sessionTimers) clearTimeout(timer)
        sessionTimers = []
        pendingSession = sessionId
        if (entry.loaded && entry.ready) scheduleSessionMessages()
      }
    }
    if (loadingNode !== null) {
      if (entry.loaded) {
        loadingNode.hidden = true
      } else {
        loadingNode.hidden = false
        loadingNode.textContent = paneStrings.loading
        if (loadingTimer === undefined) {
          loadingTimer = setTimeout(() => {
            if (currentEntry === entry && !entry.loaded && loadingNode !== null) {
              loadingNode.textContent = paneStrings.slow
            }
          }, 30_000)
        }
      }
    }
  } else {
    entry.origin = nextOrigin
    entry.identity = nextIdentity
    entry.loaded = false
    entry.ready = false
    entry.activeSession = null
    syncActiveEntry(entry)
    entry.iframe.hidden = false
    entry.iframe.className = 'dm-remote-pane-frame'
    for (const timer of sessionTimers) clearTimeout(timer)
    sessionTimers = []
    pendingAction = action ?? null
    pendingSession = action === undefined && newSession === undefined && sessionId !== undefined && sessionId.length > 0
      ? sessionId
      : null
    pendingNewSession = action === undefined ? newSession ?? null : null
    if (loadingNode !== null) {
      loadingNode.hidden = false
      loadingNode.textContent = paneStrings.loading
    }
    if (loadingTimer !== undefined) clearTimeout(loadingTimer)
    loadingTimer = setTimeout(() => {
      if (currentEntry === entry && !entry.loaded && loadingNode !== null) {
        loadingNode.textContent = paneStrings.slow
      }
    }, 30_000)
    entry.iframe.src = embedUrl(url)
  }
  entry.iframe.title = paneStrings.title
  root.hidden = false
  updateBounds()
  startBoundsTracking()
  notifyPaneVisibility()
  return true
}

/** Hide the remote pane; cached device iframes are kept for a quick re-open. */
export function hideRemotePane(): void {
  // Do not let an unconsumed navigation leak into a later re-open/load.
  pendingNewSession = null
  pendingAction = null
  for (const timer of sessionTimers) clearTimeout(timer)
  sessionTimers = []
  if (root !== null) root.hidden = true
  stopBoundsTracking()
  notifyPaneVisibility()
}

/** Tear down all DOM nodes, observers and listeners owned by the remote pane. */
export function disposeRemotePane(): void {
  hideRemotePane()
  if (loadingTimer !== undefined) {
    clearTimeout(loadingTimer)
    loadingTimer = undefined
  }
  if (messageHandler !== null && typeof window !== 'undefined') {
    window.removeEventListener('message', messageHandler)
    messageHandler = null
  }
  root?.remove()
  if (typeof document !== 'undefined') {
    document.getElementById(STYLE_ID)?.remove()
  }
  for (const entry of entries.values()) entry.iframe.remove()
  entries.clear()
  entryOrder = []
  currentEntry = null
  root = null
  iframe = null
  barNode = null
  titleNode = null
  reloadButton = null
  externalButton = null
  closeButton = null
  loadingNode = null
  currentDeviceId = null
  currentPortalOrigin = null
  activeSession = null
  pendingSession = null
}

/** The device currently shown in the pane, if any. */
export function remotePaneDevice(): string | null {
  return root !== null && root.hidden === false ? currentDeviceId : null
}

/** Device owning a message source, including hidden cached pages (origin-checked). */
export function remotePaneDeviceForMessage(source: Window | null | undefined, origin: string): string | null {
  for (const entry of entries.values()) {
    if (entry.iframe.contentWindow === source
      && (entry.origin === null || entry.origin === origin)) return entry.deviceId
  }
  return null
}

/** Session the embedded remote shell currently shows, if reported. */
export function remotePaneSession(): string | null {
  return activeSession
}
