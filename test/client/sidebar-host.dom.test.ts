import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { Window } from 'happy-dom'

import { getMeshSnapshot, refreshMeshState } from '../../src/client/api.ts'
import { listenForSessionNavigation } from '../../src/client/deep-link.ts'
import { getSelectedHost, setSelectedHost } from '../../src/client/host-store.ts'
import {
  disposeRemotePane,
  externalPortalUrl,
  remotePaneDevice,
  remotePaneSession,
  showRemotePane,
} from '../../src/client/remote-pane.ts'
import { mountSidebarHost } from '../../src/client/sidebar-host.ts'
import type { ClientContext, RemotePaneActionRequest } from '../../src/client/types.ts'

const STATE = {
  self: {
    deviceId: 'dm_self',
    name: 'Laptop',
    platform: 'linux',
    signPk: '',
    dhPk: '',
    appVersion: '0.1.0',
  },
  protocol: 1,
  direct: { enabled: true, port: 45871, urls: [] },
  relay: { configured: false, endpoint: null, connected: false, useTls: true },
  devices: [{
    deviceId: 'dm_remote',
    name: 'Studio',
    platform: 'linux',
    direction: 'daemon',
    controllable: true,
    controlsMe: false,
    pairedAt: '2026-11-12T00:00:00.000Z',
    lastSeenAt: null,
    revoked: false,
    scope: { kind: 'control', workspaces: 'all', expiresAt: null },
    status: 'online',
    route: { kind: 'direct', endpoint: 'ws://100.64.0.4:6767/mesh', rttMs: 293 },
    remoteWorkspaces: {
      updatedAt: '2026-11-12T00:00:00.000Z',
      workspaces: [{
        id: 'ws-remote',
        title: 'Remote Demo Workspace',
        path: '/tmp/remote-demo',
        sessions: [{
          id: 'sess-remote',
          title: 'Running task',
          updatedAt: '2026-11-12T00:00:00.000Z',
          running: true,
          awaitingUser: false,
          unread: false,
        }, {
          id: 'sess-archived',
          title: 'Old task',
          updatedAt: '2026-11-11T00:00:00.000Z',
          running: false,
          awaitingUser: false,
          unread: false,
          archived: true,
        }],
      }],
    },
  }, {
    // Paired only as a controller of this machine: it can control us, but we
    // cannot open it as a remote host.
    deviceId: 'dm_controller',
    name: 'Phone',
    platform: 'ios',
    direction: 'controller',
    controllable: false,
    controlsMe: true,
    pairedAt: '2026-11-12T00:00:00.000Z',
    lastSeenAt: null,
    revoked: false,
    scope: { kind: 'control', workspaces: 'all', expiresAt: null },
    status: 'online',
  }],
  pendingPairings: [],
  portals: [],
} as const

let window: Window
let undoGlobals: Array<() => void> = []

/** Install a browser global for one test and remember how to restore it. */
function setGlobal(name: string, value: unknown): void {
  const previous = Object.getOwnPropertyDescriptor(globalThis, name)
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true })
  undoGlobals.push(() => {
    if (previous === undefined) Reflect.deleteProperty(globalThis, name)
    else Object.defineProperty(globalThis, name, previous)
  })
}

function setupDom(): void {
  window = new Window({ url: 'http://127.0.0.1:9/' })
  setGlobal('window', window)
  setGlobal('document', window.document)
  setGlobal('localStorage', window.localStorage)
  setGlobal('MutationObserver', window.MutationObserver)
  setGlobal('HTMLElement', window.HTMLElement)
  setGlobal('HTMLInputElement', window.HTMLInputElement)
  setGlobal('HTMLDialogElement', window.HTMLDialogElement)
  setGlobal('Node', window.Node)
  setGlobal('fetch', async (_input: unknown, init?: { body?: unknown }) => {
    const request = typeof init?.body === 'string'
      ? JSON.parse(init.body) as { endpoint?: string }
      : {}
    const value = request.endpoint === 'workspaces.refresh'
      ? STATE.devices[0].remoteWorkspaces
      : STATE
    return {
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => ({ ok: true, value }),
    }
  })
  window.document.body.innerHTML = '<div class="native-root"><div class="sectionHeader">Workspaces</div></div>'
  setSelectedHost('local')
}

afterEach(() => {
  for (const undo of undoGlobals.reverse()) undo()
  undoGlobals = []
  window.close()
})

test('mounts the host bar above the native header and drives the switcher menu', async () => {
  setupDom()
  await refreshMeshState()
  assert.notEqual(getMeshSnapshot().state, null)

  const opened: string[] = []
  const teardown = mountSidebarHost({
    t: (key: string) => key,
    openDevices: () => { opened.push('devices') },
    openPortal: () => { opened.push('portal') },
    connectDevice: () => { opened.push('connect') },
  })

  try {
    const bar = document.querySelector('[data-device-mesh-host-bar]')
    assert.ok(bar)
    const header = document.querySelector('.sectionHeader')
    assert.ok(header)
    assert.equal(bar.nextElementSibling, header)
    assert.equal(bar.querySelector('[data-dm-host-title]')?.textContent, 'host.section')
    assert.ok(bar.querySelector('[data-device-mesh-host-toggle]')?.textContent?.includes('Laptop'))
    const localView = bar.querySelector<HTMLButtonElement>('[data-device-mesh-view-options]')
    assert.ok(localView)
    assert.equal(localView.hidden, true, 'view options only apply to a remote mirror')
    assert.ok(document.querySelector('[data-device-mesh-remote-workspaces]'))

    const toggle = bar.querySelector('[data-device-mesh-host-toggle]')
    assert.ok(toggle)
    toggle.getBoundingClientRect = () => ({
      left: 16,
      right: 200,
      top: 0,
      bottom: 34,
      width: 184,
      height: 34,
      x: 16,
      y: 0,
      toJSON: () => ({}),
    })
    toggle.dispatchEvent(new window.MouseEvent('click', { bubbles: true }) as unknown as Event)
    const menu = document.querySelector('[data-device-mesh-host-menu]')
    assert.ok(menu)
    assert.equal((menu as HTMLElement).style.left, '24px', 'menu edge aligns with the toggle content, not its box')
    assert.ok(menu.textContent?.includes('Laptop'))
    assert.ok(menu.textContent?.includes('Studio'))
    assert.equal(
      menu.textContent?.includes('Phone'),
      false,
      'a controller-only peer must not be offered as a remote host',
    )
    assert.equal(menu.querySelector('[data-dm-host-id="dm_controller"]'), null)
    const remoteItem = menu.querySelector('[data-dm-host-id="dm_remote"]')
    assert.ok(remoteItem)
    assert.ok(remoteItem.querySelector('.dm-host-item-icon svg'), 'the platform icon must be rendered')
    assert.equal(remoteItem.querySelector('.dm-host-item-latency')?.textContent, '293ms')
    assert.equal(
      remoteItem.querySelector('.dm-host-item-network-text')?.textContent,
      'host.networkTailscale 100.64.0.4:6767',
    )
    assert.equal(
      remoteItem.getAttribute('aria-label'),
      'Studio, 293ms, host.networkTailscale 100.64.0.4:6767',
    )
    assert.ok(remoteItem.querySelector('.dm-host-item-network svg'))
    const localItem = menu.querySelector('[data-dm-host-id="local"]')
    assert.ok(localItem)
    assert.ok(localItem.querySelector('.dm-host-item-icon svg'))
    assert.equal(localItem.querySelector('.dm-host-item-network-text')?.textContent, 'host.networkLocal')
    assert.ok(localItem.querySelector('.dm-host-item-latency')?.textContent, 'the local API round-trip is shown')
    assert.equal(toggle.getAttribute('aria-expanded'), 'true')

    const add = menu.querySelector('[data-dm-add-host]')
    assert.ok(add)
    add.dispatchEvent(new window.MouseEvent('click', { bubbles: true }) as unknown as Event)
    assert.deepEqual(opened, ['devices'])
    assert.equal(document.querySelector('[data-device-mesh-host-menu]'), null)
  } finally {
    // Always tear down the interval, MutationObserver and store subscription,
    // even when an assertion above fails, so a failing test cannot hang CI.
    teardown()
  }

  assert.equal(document.querySelector('[data-device-mesh-host-bar]'), null)
  assert.equal(document.querySelector('[data-device-mesh-remote-workspaces]'), null)
})

test('host menu labels relay and LAN routes with their latency', async () => {
  setupDom()
  setGlobal('fetch', async () => {
    const devices = [
      {
        ...STATE.devices[0],
        route: { kind: 'relay', endpoint: 'wss://relay.paseo.sh/ws', rttMs: 42 },
      },
      {
        ...STATE.devices[0],
        deviceId: 'dm_lan',
        name: 'LAN box',
        route: { kind: 'direct', endpoint: 'ws://192.168.1.20:45871/mesh', rttMs: 5.4 },
      },
    ]
    return {
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => ({ ok: true, value: { ...STATE, devices } }),
    }
  })
  await refreshMeshState()
  const teardown = mountSidebarHost({
    t: (key: string) => key,
    openDevices: () => {},
    openPortal: () => {},
    connectDevice: () => {},
  })
  try {
    const toggle = document.querySelector('[data-device-mesh-host-toggle]')
    assert.ok(toggle)
    toggle.dispatchEvent(new window.MouseEvent('click', { bubbles: true }) as unknown as Event)
    const menu = document.querySelector('[data-device-mesh-host-menu]')
    assert.ok(menu)
    const relay = menu.querySelector('[data-dm-host-id="dm_remote"]')
    assert.ok(relay)
    assert.equal(relay.querySelector('.dm-host-item-network-text')?.textContent, 'host.networkRelay relay.paseo.sh')
    assert.equal(relay.querySelector('.dm-host-item-latency')?.textContent, '42ms')
    const lan = menu.querySelector('[data-dm-host-id="dm_lan"]')
    assert.ok(lan)
    assert.equal(lan.querySelector('.dm-host-item-network-text')?.textContent, 'host.networkLan 192.168.1.20:45871')
    assert.equal(lan.querySelector('.dm-host-item-latency')?.textContent, '5.4ms')
  } finally {
    teardown()
  }
})

test('falls back to the local host for a controller-only selection', async () => {
  setupDom()
  setSelectedHost('dm_controller')
  await refreshMeshState()

  const teardown = mountSidebarHost({
    t: (key: string) => key,
    openDevices: () => {},
    openPortal: () => {},
    connectDevice: () => {},
  })
  try {
    assert.equal(getSelectedHost(), 'local', 'an unusable selection must fall back')
    const remoteRoot = document.querySelector<HTMLElement>('[data-device-mesh-remote-workspaces]')
    assert.ok(remoteRoot)
    assert.equal(remoteRoot.hidden, true)
    const toggle = document.querySelector('[data-device-mesh-host-toggle]')
    assert.ok(toggle?.textContent?.includes('Laptop'))
  } finally {
    teardown()
  }
})

test('renders the remote mirror with a spinner for a running remote session', async () => {
  setupDom()
  setSelectedHost('dm_remote')
  await refreshMeshState()

  const teardown = mountSidebarHost({
    t: (key: string) => key,
    openDevices: () => {},
    openPortal: () => {},
    connectDevice: () => {},
  })
  try {
    const remoteRoot = document.querySelector('[data-device-mesh-remote-workspaces]')
    assert.ok(remoteRoot)
    assert.equal((remoteRoot as HTMLElement).hidden, false)
    const session = remoteRoot.querySelector('[data-dm-remote-session="sess-remote"]')
    assert.ok(session)
    const spinner = session.querySelector('.dm-spinner.dm-remote-session-spinner')
    assert.ok(spinner, 'running session shows a spinner')
    assert.equal(spinner.getAttribute('title'), 'remote.running')
  } finally {
    teardown()
  }
})

test('remote workspace rows offer a new-session action', async () => {
  setupDom()
  setSelectedHost('dm_remote')
  await refreshMeshState()

  const started: Array<{
    readonly deviceId: string
    readonly workspaceId: string
    readonly requestId: string
  }> = []
  const teardown = mountSidebarHost({
    t: (key: string) => key,
    openDevices: () => {},
    openPortal: (deviceId: string, _sessionId?: string, newSession?: { workspaceId: string; requestId: string }) => {
      if (newSession !== undefined) started.push({ deviceId, ...newSession })
    },
    connectDevice: () => {},
  })
  try {
    const workspace = document.querySelector('[data-dm-remote-workspace="ws-remote"]')
    assert.ok(workspace)
    const newSession = workspace.querySelector<HTMLButtonElement>('.dm-remote-new-btn')
    assert.ok(newSession, 'remote workspace rows offer a new-session action')
    assert.equal(newSession.getAttribute('aria-label'), 'remote.newSessionIn')
    newSession.dispatchEvent(new window.MouseEvent('click', { bubbles: true }) as unknown as Event)
    assert.equal(started.length, 1)
    assert.equal(started[0]?.deviceId, 'dm_remote')
    assert.equal(started[0]?.workspaceId, 'ws-remote')
    assert.ok((started[0]?.requestId.length ?? 0) > 0)
  } finally {
    teardown()
  }
})

test('the remote host bar offers add-workspace and remote-settings actions', async () => {
  setupDom()
  setSelectedHost('dm_remote')
  await refreshMeshState()
  const actions: Array<{ deviceId: string; action: RemotePaneActionRequest | undefined }> = []
  const teardown = mountSidebarHost({
    t: (key: string) => key,
    openDevices: () => {},
    openPortal: (deviceId, _sessionId, _newSession, action) => {
      actions.push({ deviceId, action })
    },
    connectDevice: () => {},
  })
  try {
    const addWorkspace = document.querySelector<HTMLButtonElement>('[data-device-mesh-add-workspace]')
    const settings = document.querySelector<HTMLButtonElement>('[data-device-mesh-remote-settings]')
    assert.ok(addWorkspace)
    assert.ok(settings)
    assert.equal(addWorkspace.hidden, false)
    assert.equal(settings.hidden, false)
    assert.equal(addWorkspace.getAttribute('aria-label'), 'remote.addWorkspace')
    assert.equal(settings.getAttribute('aria-label'), 'remote.settings')

    addWorkspace.click()
    settings.click()
    const actionCalls = actions.filter(call => call.action !== undefined)
    assert.equal(actionCalls.length, 2)
    assert.equal(actionCalls[0]?.deviceId, 'dm_remote')
    assert.equal(actionCalls[0]?.action?.action, 'add-workspace')
    assert.equal(actionCalls[1]?.action?.action, 'open-settings')
    assert.ok((actionCalls[0]?.action?.requestId.length ?? 0) > 0)
    assert.notEqual(actionCalls[0]?.action?.requestId, actionCalls[1]?.action?.requestId)
  } finally {
    teardown()
  }
})

test('run-action messages click the remote add-workspace and settings controls once', async () => {
  setupDom()
  const addButton = document.createElement('button')
  const addIcon = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  addIcon.setAttribute('data-icon', 'dsw-icon-project-add-outline-regular')
  addButton.append(addIcon)
  let addClicks = 0
  addButton.addEventListener('click', () => { addClicks += 1 })

  const settingsArea = document.createElement('div')
  settingsArea.className = 'x_settingsArea'
  const accountMenu = document.createElement('button')
  accountMenu.setAttribute('aria-haspopup', 'menu')
  let settingsClicks = 0
  accountMenu.addEventListener('click', () => {
    const item = document.createElement('div')
    item.setAttribute('role', 'menuitem')
    const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    icon.setAttribute('data-icon', 'dsw-icon-settings-outline-regular')
    item.append(icon)
    item.addEventListener('click', () => { settingsClicks += 1 })
    document.body.append(item)
  })
  settingsArea.append(accountMenu)
  document.body.append(addButton, settingsArea)

  const dispose = listenForSessionNavigation({ get: () => undefined } as unknown as ClientContext)
  try {
    const send = (action: string, requestId: string): void => {
      window.dispatchEvent(new window.MessageEvent('message', {
        source: window.parent,
        data: { source: 'dsh-device-mesh-parent', kind: 'run-action', action, requestId },
      }))
    }
    send('add-workspace', 'add-1')
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(addClicks, 1)
    send('add-workspace', 'add-1')
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(addClicks, 1, 'a retried request id must not click twice')

    send('open-settings', 'settings-1')
    await new Promise(resolve => setTimeout(resolve, 250))
    assert.equal(settingsClicks, 1)

    // An unknown action is ignored.
    send('delete-everything', 'bad-1')
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(addClicks + settingsClicks, 2)
  } finally {
    dispose()
  }
})

test('remote mirror view options expose archived sessions and archive actions', async () => {
  setupDom()
  const requests: Array<Record<string, unknown>> = []
  setGlobal('fetch', async (_input: unknown, init?: { body?: unknown }) => {
    const request = typeof init?.body === 'string'
      ? JSON.parse(init.body) as Record<string, unknown>
      : {}
    requests.push(request)
    const remote = request.endpoint === 'workspaces.refresh' || request.endpoint === 'session.archive'
    const value = remote ? STATE.devices[0].remoteWorkspaces : STATE
    return {
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => ({ ok: true, value }),
    }
  })
  setSelectedHost('dm_remote')
  await refreshMeshState()

  const opened: string[] = []
  const teardown = mountSidebarHost({
    t: (key: string) => key,
    openDevices: () => {},
    openPortal: (deviceId: string, sessionId?: string) => {
      opened.push(`${deviceId}:${sessionId ?? ''}`)
    },
    connectDevice: () => {},
  })
  try {
    const view = document.querySelector<HTMLButtonElement>('[data-device-mesh-view-options]')
    assert.ok(view, 'remote mode exposes the view options button')
    assert.equal(view.hidden, false)
    // The default view hides archived sessions, matching the native tree.
    assert.equal(document.querySelector('[data-dm-remote-session="sess-archived"]'), null)

    view.dispatchEvent(new window.MouseEvent('click', { bubbles: true }) as unknown as Event)
    const menu = document.querySelector('[data-dm-view-menu]')
    assert.ok(menu, 'view options menu opens')
    assert.equal(menu.getAttribute('role'), 'menu')
    assert.ok(menu.querySelector('[data-dm-view-item="group-workspace"]'))

    const showArchived = menu.querySelector('[data-dm-view-item="archived-show"]')
    assert.ok(showArchived)
    showArchived.dispatchEvent(new window.MouseEvent('click', { bubbles: true }) as unknown as Event)
    const archivedRow = document.querySelector('[data-dm-remote-session="sess-archived"]')
    assert.ok(archivedRow, 'show-archived reveals the archived session')
    assert.ok(archivedRow.classList.contains('dm-remote-session-archived'))

    const unarchive = archivedRow.querySelector<HTMLButtonElement>('.dm-remote-archive-btn')
    assert.ok(unarchive, 'archived rows offer unarchive')
    assert.equal(unarchive.getAttribute('aria-label'), 'remote.unarchive')
    unarchive.dispatchEvent(new window.MouseEvent('click', { bubbles: true }) as unknown as Event)
    await new Promise<void>(resolve => setTimeout(resolve, 10))
    const archiveCall = requests.find(request => request.endpoint === 'session.archive')
    assert.ok(archiveCall, 'the sidebar posts to the archive endpoint')
    assert.deepEqual(archiveCall.payload, {
      deviceId: 'dm_remote',
      sessionId: 'sess-archived',
      archived: false,
    })

    // Clicking an archived row explains instead of opening the remote pane.
    const openedBeforeArchived = opened.length
    archivedRow.dispatchEvent(new window.MouseEvent('click', { bubbles: true }) as unknown as Event)
    assert.equal(opened.length, openedBeforeArchived, 'archived rows are not openable')
    const notice = document.querySelector('.dm-remote-notice')
    assert.ok(notice)
    assert.match(notice.textContent ?? '', /remote\.archivedOpenBlocked/u)

    // Archiving a running session asks in a plugin-owned dialog instead of
    // relying on window.confirm (which is unreliable in the Desktop shell).
    const runningRow = document.querySelector('[data-dm-remote-session="sess-remote"]')
    assert.ok(runningRow)
    const archiveRunning = runningRow.querySelector<HTMLButtonElement>('.dm-remote-archive-btn')
    assert.ok(archiveRunning)
    archiveRunning.dispatchEvent(new window.MouseEvent('click', { bubbles: true }) as unknown as Event)
    const confirm = document.querySelector('.dm-confirm-dialog')
    assert.ok(confirm, 'a confirmation dialog opens for a running session')
    assert.equal(
      requests.filter(request => request.endpoint === 'session.archive').length,
      1,
      'no archive request is sent before confirmation',
    )
    const confirmButton = confirm.querySelector<HTMLButtonElement>('.dm-remote-action-primary')
    assert.ok(confirmButton)
    confirmButton.dispatchEvent(new window.MouseEvent('click', { bubbles: true }) as unknown as Event)
    await new Promise<void>(resolve => setTimeout(resolve, 10))
    const runningArchiveCall = requests
      .filter(request => request.endpoint === 'session.archive')
      .find(request => (request.payload as { sessionId?: string }).sessionId === 'sess-remote')
    assert.ok(runningArchiveCall)
    assert.deepEqual(runningArchiveCall.payload, {
      deviceId: 'dm_remote',
      sessionId: 'sess-remote',
      archived: true,
      stopActivity: true,
    })
    assert.equal(document.querySelector('.dm-confirm-dialog'), null, 'the dialog closes after confirming')
  } finally {
    teardown()
  }
})

test('remote pane strips dm-embed for external URLs and reloads when portal origin changes', () => {
  setupDom()
  window.document.body.innerHTML = '<div class="shell_centerCol"></div>'
  try {
    assert.equal(
      externalPortalUrl('http://127.0.0.1:41111/?dm-embed=1&dm-session=s1&dm-new-session=w1&dm-new-session-request=r1'),
      'http://127.0.0.1:41111/?dm-session=s1',
    )
    assert.equal(showRemotePane('dm_remote', 'Studio', 'http://127.0.0.1:41111/?token=t1', 's1'), true)
    assert.equal(remotePaneDevice(), 'dm_remote')
    const iframe = document.querySelector<HTMLIFrameElement>('.dm-remote-pane-frame')
    assert.ok(iframe)
    assert.match(iframe.src, /^http:\/\/127\.0\.0\.1:41111\//u)
    // Simulate loaded state, then reopen with a new portal port for the same device.
    iframe.dispatchEvent(new window.Event('load') as unknown as Event)
    assert.equal(showRemotePane('dm_remote', 'Studio', 'http://127.0.0.1:42222/?token=t2', 's2'), true)
    assert.match(iframe.src, /^http:\/\/127\.0\.0\.1:42222\//u, 'new portal port must reload iframe')
    // A reopened portal may reuse the same OS port with a fresh capability
    // token. The old cookie must not be carried into the new portal.
    iframe.dispatchEvent(new window.Event('load') as unknown as Event)
    assert.equal(showRemotePane('dm_remote', 'Studio', 'http://127.0.0.1:42222/?token=t3', 's2'), true)
    assert.match(iframe.src, /[?&]token=t3(?:&|$)/u, 'a new capability token must reload iframe even on the same origin')
  } finally {
    disposeRemotePane()
  }
})

const markPaneReady = (frame: HTMLIFrameElement, origin: string): void => {
  window.dispatchEvent(new window.MessageEvent('message', {
    data: { source: 'dsh-device-mesh-remote-embed', kind: 'sidebar-layout', expanded: true, fullscreen: false },
    source: frame.contentWindow as unknown as Window,
    origin,
  }))
}

test('keeps two remote pane pages and reuses a cached device on switch back', () => {
  setupDom()
  document.body.innerHTML = '<div class="shell_centerCol"></div>'
  const frames = (): HTMLIFrameElement[] => [
    ...document.querySelectorAll<HTMLIFrameElement>('iframe.dm-remote-pane-frame, iframe.dm-remote-pane-frame-cached'),
  ]
  try {
    const aUrl = 'http://127.0.0.1:41111/?token=a1'
    const bUrl = 'http://127.0.0.1:42222/?token=b1'
    const cUrl = 'http://127.0.0.1:43333/?token=c1'
    assert.equal(showRemotePane('dm_a', 'Alpha', aUrl, 'sa'), true)
    const aFrame = document.querySelector<HTMLIFrameElement>('iframe.dm-remote-pane-frame')
    assert.ok(aFrame)
    aFrame.dispatchEvent(new window.Event('load') as unknown as Event)
    markPaneReady(aFrame, 'http://127.0.0.1:41111')
    assert.equal(showRemotePane('dm_b', 'Beta', bUrl, 'sb'), true)
    const bFrame = document.querySelector<HTMLIFrameElement>('iframe.dm-remote-pane-frame')
    assert.ok(bFrame)
    assert.notEqual(bFrame, aFrame, 'a new device gets its own iframe')
    bFrame.dispatchEvent(new window.Event('load') as unknown as Event)
    markPaneReady(bFrame, 'http://127.0.0.1:42222')
    assert.equal(frames().length, 2)
    assert.equal(aFrame.hidden, true)
    assert.equal(aFrame.className, 'dm-remote-pane-frame-cached')

    const aSrc = aFrame.src
    assert.equal(showRemotePane('dm_a', 'Alpha', aUrl, 'sa'), true)
    assert.equal(document.querySelector('iframe.dm-remote-pane-frame'), aFrame)
    assert.equal(aFrame.src, aSrc, 'switching back reuses the loaded A document without reloading')
    assert.equal(aFrame.hidden, false)
    assert.equal(bFrame.hidden, true)
    assert.equal(frames().length, 2)

    // Adding a third MRU device evicts the least-recently-used cached page
    // (B), while the active A survives.
    assert.equal(showRemotePane('dm_c', 'Gamma', cUrl), true)
    const afterEvict = frames()
    assert.equal(afterEvict.length, 2)
    assert.ok(afterEvict.includes(aFrame), 'the active page must not be evicted')
    assert.ok(!afterEvict.includes(bFrame), 'the least-recently-used page is evicted')
    assert.equal(document.querySelector<HTMLIFrameElement>('iframe.dm-remote-pane-frame')?.src.includes('43333'), true)
  } finally {
    disposeRemotePane()
  }
})

test('invalidates a cached page when its portal capability changes', () => {
  setupDom()
  document.body.innerHTML = '<div class="shell_centerCol"></div>'
  try {
    const aUrl = 'http://127.0.0.1:41111/?token=a1'
    showRemotePane('dm_a', 'Alpha', aUrl, 'sa')
    const aFrame = document.querySelector<HTMLIFrameElement>('iframe.dm-remote-pane-frame')
    assert.ok(aFrame)
    aFrame.dispatchEvent(new window.Event('load') as unknown as Event)
    markPaneReady(aFrame, 'http://127.0.0.1:41111')
    showRemotePane('dm_b', 'Beta', 'http://127.0.0.1:42222/?token=b1', 'sb')
    const bFrame = document.querySelector<HTMLIFrameElement>('iframe.dm-remote-pane-frame')
    assert.ok(bFrame)
    bFrame.dispatchEvent(new window.Event('load') as unknown as Event)
    markPaneReady(bFrame, 'http://127.0.0.1:42222')

    const reopenedUrl = 'http://127.0.0.1:41111/?token=a2'
    assert.equal(showRemotePane('dm_a', 'Alpha', reopenedUrl, 'sa'), true)
    assert.equal(document.querySelector('iframe.dm-remote-pane-frame'), aFrame)
    assert.match(aFrame.src, /[?&]token=a2(?:&|$)/u, 'a cached page must reload for a new capability token')
    assert.equal(bFrame.hidden, true)
  } finally {
    disposeRemotePane()
  }
})

test('isolates session reports from hidden cached remote pages', () => {
  setupDom()
  document.body.innerHTML = '<div class="shell_centerCol"></div>'
  const reportSession = (frame: HTMLIFrameElement, origin: string, sessionId: string): void => {
    window.dispatchEvent(new window.MessageEvent('message', {
      data: { source: 'dsh-device-mesh-remote', kind: 'session-changed', sessionId },
      source: frame.contentWindow as unknown as Window,
      origin,
    }))
  }
  try {
    const aOrigin = 'http://127.0.0.1:41111'
    const bOrigin = 'http://127.0.0.1:42222'
    showRemotePane('dm_a', 'Alpha', `${aOrigin}/?token=a1`, 'sa')
    const aFrame = document.querySelector<HTMLIFrameElement>('iframe.dm-remote-pane-frame')
    assert.ok(aFrame)
    aFrame.dispatchEvent(new window.Event('load') as unknown as Event)
    reportSession(aFrame, aOrigin, 'sa-live')
    assert.equal(remotePaneSession(), 'sa-live')

    showRemotePane('dm_b', 'Beta', `${bOrigin}/?token=b1`, 'sb')
    const bFrame = document.querySelector<HTMLIFrameElement>('iframe.dm-remote-pane-frame')
    assert.ok(bFrame)
    bFrame.dispatchEvent(new window.Event('load') as unknown as Event)
    reportSession(bFrame, bOrigin, 'sb-live')
    assert.equal(remotePaneSession(), 'sb-live')
    reportSession(aFrame, aOrigin, 'sa-updated')
    assert.equal(remotePaneSession(), 'sb-live', 'a hidden cached page must not change the visible session')

    showRemotePane('dm_a', 'Alpha', `${aOrigin}/?token=a1`, 'sa-live')
    assert.equal(document.querySelector('iframe.dm-remote-pane-frame'), aFrame)
    assert.equal(remotePaneSession(), 'sa-updated', 'switching back restores the cached page session')
  } finally {
    disposeRemotePane()
  }
})

test('restores each cached remote page sidebar layout after switching hosts', async () => {
  setupDom()
  const state = JSON.parse(JSON.stringify(STATE)) as {
    devices: Array<Record<string, unknown>>
  } & Record<string, unknown>
  state.devices.push({ ...state.devices[0], deviceId: 'dm_remote_b', name: 'Studio B' })
  setGlobal('fetch', async () => ({
    ok: true,
    status: 200,
    statusText: 'OK',
    json: async () => ({ ok: true, value: state }),
  }))
  await refreshMeshState()
  setSelectedHost('dm_remote')
  document.body.innerHTML = '<div id="root"><div class="native-root"><div class="x_newSessionRow"></div><div class="sectionHeader">Workspaces</div></div><div class="x_centerCol"></div></div>'
  const teardown = mountSidebarHost({
    t: (key: string) => key,
    openDevices: () => {},
    openPortal: () => {},
    connectDevice: () => {},
  })
  const layout = (frame: HTMLIFrameElement, origin: string, expanded: boolean): void => {
    window.dispatchEvent(new window.MessageEvent('message', {
      data: { source: 'dsh-device-mesh-remote-embed', kind: 'sidebar-layout', expanded, fullscreen: false },
      source: frame.contentWindow as unknown as Window,
      origin,
    }))
  }
  try {
    const bar = document.querySelector<HTMLElement>('[data-device-mesh-host-bar]')
    assert.ok(bar)
    assert.equal(showRemotePane('dm_remote', 'Studio A', 'http://127.0.0.1:41111/?token=a1'), true)
    const frameA = document.querySelector<HTMLIFrameElement>('iframe.dm-remote-pane-frame')
    assert.ok(frameA)
    layout(frameA, 'http://127.0.0.1:41111', false)
    assert.equal(bar.classList.contains('dm-host-context-rail'), true)

    setSelectedHost('dm_remote_b')
    assert.equal(showRemotePane('dm_remote_b', 'Studio B', 'http://127.0.0.1:42222/?token=b1'), true)
    const frameB = document.querySelector<HTMLIFrameElement>('iframe.dm-remote-pane-frame')
    assert.ok(frameB)
    layout(frameB, 'http://127.0.0.1:42222', true)
    assert.equal(bar.classList.contains('dm-host-context-rail'), false)

    setSelectedHost('dm_remote')
    assert.equal(showRemotePane('dm_remote', 'Studio A', 'http://127.0.0.1:41111/?token=a1'), true)
    assert.equal(bar.classList.contains('dm-host-context-rail'), true, 'A collapsed layout must be restored')

    setSelectedHost('dm_remote_b')
    assert.equal(showRemotePane('dm_remote_b', 'Studio B', 'http://127.0.0.1:42222/?token=b1'), true)
    assert.equal(bar.classList.contains('dm-host-context-rail'), false, 'B expanded layout must be restored')
  } finally {
    teardown()
    disposeRemotePane()
  }
})

test('a visible remote pane takes over the shell and lifts the host selector above New Session', async () => {
  setupDom()
  setSelectedHost('dm_remote')
  await refreshMeshState()
  document.body.innerHTML = '<div id="root"><div class="native-root"><div class="x_newSessionRow"></div><div class="sectionHeader">Workspaces</div></div><div class="x_centerCol"></div></div>'
  const teardown = mountSidebarHost({
    t: (key: string) => key,
    openDevices: () => {},
    openPortal: () => {},
    connectDevice: () => {},
  })
  try {
    const root = document.getElementById('root')
    const row = document.querySelector('.x_newSessionRow')
    const bar = document.querySelector<HTMLElement>('[data-device-mesh-host-bar]')
    assert.ok(root)
    assert.ok(row)
    assert.ok(bar)
    assert.equal(bar.nextElementSibling, row, 'local mode puts the host selector above New Session')

    assert.equal(showRemotePane('dm_remote', 'Studio', 'http://127.0.0.1:41111/?token=t1'), true)
    assert.equal(root.getAttribute('data-dm-context-hidden'), '', 'the local shell hides, not unmounts')
    assert.equal(root.hasAttribute('inert'), true)
    assert.equal(bar.parentElement, document.body)
    assert.equal(bar.classList.contains('dm-host-context-bar'), true)

    const remoteFrame = document.querySelector<HTMLIFrameElement>('iframe.dm-remote-pane-frame')
    assert.ok(remoteFrame)
    const dispatchLayout = (data: Record<string, unknown>, options: { source?: Window; origin?: string } = {}): void => {
      window.dispatchEvent(new window.MessageEvent('message', {
        data,
        source: (options.source ?? remoteFrame.contentWindow) as Window,
        origin: options.origin ?? 'http://127.0.0.1:41111',
      }))
    }
    // A message from any window other than the embedded remote document must
    // not be allowed to change the host selector's layout state.
    dispatchLayout({ source: 'dsh-device-mesh-remote-embed', kind: 'sidebar-layout', expanded: false }, { source: window })
    assert.equal(bar.hidden, false)
    assert.equal(bar.classList.contains('dm-host-context-rail'), false)
    dispatchLayout({ source: 'dsh-device-mesh-remote-embed', kind: 'sidebar-layout', expanded: false })
    assert.equal(bar.hidden, false, 'collapsed remote rail keeps a compact host selector')
    assert.equal(bar.classList.contains('dm-host-context-rail'), true)
    assert.ok(bar.querySelector('.dm-sidebar-host-rail-icon svg'), 'the rail selector has an icon')
    dispatchLayout({ source: 'dsh-device-mesh-remote-embed', kind: 'sidebar-layout', expanded: true })
    assert.equal(bar.classList.contains('dm-host-context-rail'), false)
    assert.equal(bar.hidden, false, 'expanding the remote sidebar restores the controller host strip')
    dispatchLayout({ source: 'dsh-device-mesh-remote-embed', kind: 'sidebar-layout', expanded: true, fullscreen: true })
    assert.equal(bar.hidden, true, 'a fullscreen remote right-sidebar panel covers the controller host strip')
    assert.equal(bar.classList.contains('dm-host-context-rail'), false)
    dispatchLayout({ source: 'dsh-device-mesh-remote-embed', kind: 'sidebar-layout', expanded: true, fullscreen: false })
    assert.equal(bar.hidden, false, 'leaving fullscreen restores the controller host strip')

    disposeRemotePane()
    assert.equal(root.hasAttribute('data-dm-context-hidden'), false)
    assert.equal(bar.classList.contains('dm-host-context-bar'), false)
    assert.equal(bar.nextElementSibling, row, 'closing the remote context restores the local sidebar')
  } finally {
    disposeRemotePane()
    teardown()
  }
})

test('reopens a visible remote pane when the Host no longer serves its portal', async () => {
  setupDom()
  const portals = STATE.portals as unknown as Array<{ deviceId: string; url: string }>
  portals.push({ deviceId: 'dm_remote', url: 'http://127.0.0.1:41111/?token=t1' })
  setSelectedHost('dm_remote')
  await refreshMeshState()
  document.body.innerHTML = '<div id="root"><div class="x_centerCol"></div></div>'
  assert.equal(showRemotePane('dm_remote', 'Studio', 'http://127.0.0.1:41111/?token=t1'), true)

  const opened: string[] = []
  const teardown = mountSidebarHost({
    t: (key: string) => key,
    openDevices: () => {},
    openPortal: (deviceId: string) => { opened.push(deviceId) },
    connectDevice: () => {},
  })
  try {
    assert.deepEqual(opened, [], 'an existing live portal is reused')

    // This is what the client sees after the portal idle-closed during sleep
    // (or after a Host restart): the iframe is still visible, but the Host's
    // portal list no longer contains it.
    portals.length = 0
    await refreshMeshState()
    assert.deepEqual(opened, ['dm_remote'], 'a missing portal must be reopened for the visible pane')
  } finally {
    portals.splice(0, portals.length)
    teardown()
    disposeRemotePane()
  }
})

test('retries a rejected portal reopen for the visible remote pane', async () => {
  setupDom()
  const portals = STATE.portals as unknown as Array<{ deviceId: string; url: string }>
  portals.push({ deviceId: 'dm_remote', url: 'http://127.0.0.1:41111/?token=t1' })
  setSelectedHost('dm_remote')
  await refreshMeshState()
  document.body.innerHTML = '<div id="root"><div class="x_centerCol"></div></div>'
  assert.equal(showRemotePane('dm_remote', 'Studio', 'http://127.0.0.1:41111/?token=t1'), true)

  let attempts = 0
  const teardown = mountSidebarHost({
    t: (key: string) => key,
    openDevices: () => {},
    openPortal: () => {
      attempts += 1
      // First reopen loses a race with another session blip; the retry wins.
      return Promise.resolve(attempts > 1)
    },
    connectDevice: () => {},
  })
  try {
    portals.length = 0
    await refreshMeshState()
    assert.equal(attempts, 1, 'the disappeared portal triggers one immediate reopen')
    const deadline = Date.now() + 4_000
    while (attempts < 2 && Date.now() < deadline) {
      await new Promise<void>(resolve => setTimeout(resolve, 25))
    }
    assert.equal(attempts, 2, 'a failed reopen is retried with backoff')
  } finally {
    portals.splice(0, portals.length)
    teardown()
    disposeRemotePane()
  }
})

test('switching to an online remote host refreshes workspaces exactly once', async () => {
  setupDom()
  let refreshCount = 0
  setGlobal('fetch', async (_input: unknown, init?: { body?: unknown }) => {
    const request = typeof init?.body === 'string'
      ? JSON.parse(init.body) as { endpoint?: string }
      : {}
    if (request.endpoint === 'workspaces.refresh') refreshCount += 1
    const value = request.endpoint === 'workspaces.refresh'
      ? STATE.devices[0].remoteWorkspaces
      : STATE
    return {
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => ({ ok: true, value }),
    }
  })
  await refreshMeshState()
  const teardown = mountSidebarHost({
    t: (key: string) => key,
    openDevices: () => {},
    openPortal: () => {},
    connectDevice: () => {},
  })
  try {
    const toggle = document.querySelector('[data-device-mesh-host-toggle]')
    assert.ok(toggle)
    toggle.dispatchEvent(new window.MouseEvent('click', { bubbles: true }) as unknown as Event)
    const remoteItem = document.querySelector('[data-dm-host-id="dm_remote"]')
    assert.ok(remoteItem)
    remoteItem.dispatchEvent(new window.MouseEvent('click', { bubbles: true }) as unknown as Event)
    await new Promise<void>(resolve => setTimeout(resolve, 20))
    assert.equal(refreshCount, 1, 'host switch must issue a single workspaces.refresh')
  } finally {
    teardown()
  }
})
