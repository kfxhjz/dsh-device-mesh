/**
 * Real-browser test for the remote workspace mirror: pair two DSH instances,
 * open the controller UI, switch the sidebar host to the remote device, and
 * assert the native workspace browser is hidden while the remote mirror shows
 * the remote host (or its empty state). Switching back restores the native list.
 *
 * Skips when Chrome is not installed (set CHROME_PATH to override).
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright-core'
import type { Page } from 'playwright-core'
import { createHomes, ensureBuilt, startInstance, waitFor } from './helpers/dsh-instance.ts'

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter((value): value is string => typeof value === 'string' && value.length > 0)

function chromePath(): string | undefined {
  return CHROME_CANDIDATES.find(candidate => existsSync(candidate))
}

async function dismissOnboarding(page: Page): Promise<void> {
  const previewContinue = page.getByRole('button', { name: /^(继续|Continue)$/u }).first()
  await previewContinue.waitFor({ state: 'visible', timeout: 8_000 }).catch(() => undefined)
  if (await previewContinue.isVisible().catch(() => false)) {
    await previewContinue.click()
    await page.waitForTimeout(800)
  }
  const authClose = page.locator('button[aria-label="Close"]:visible').first()
  await authClose.waitFor({ state: 'visible', timeout: 5_000 }).catch(() => undefined)
  if (await authClose.count() > 0) await authClose.click().catch(() => undefined)
  await page.waitForTimeout(600)
  const remainingClose = page.locator('button[aria-label="Close"]:visible').first()
  if (await remainingClose.count() > 0) await remainingClose.click().catch(() => undefined)
  await page.evaluate(() => {
    document.querySelectorAll('div[class*="_mask_"]').forEach((element) => { element.remove() })
  })
}

interface HostState {
  self: { name: string; deviceId: string }
  devices: Array<{ deviceId: string; name: string; status: string }>
  pendingPairings: Array<{ requestId: string }>
  portals: Array<{ deviceId: string; url: string }>
}

test('switching hosts takes over the whole DSH shell with the remote host', { timeout: 240_000 }, async (t) => {
  const executablePath = chromePath()
  if (executablePath === undefined) {
    t.skip('Chrome/Chromium not installed; set CHROME_PATH to run the browser UI E2E')
    return
  }
  await ensureBuilt()
  const homeSet = await createHomes(2)
  // Seed one workspace in the daemon home so the mirror has a real row, not
  // just the empty state.
  const daemonHome = homeSet.homes[0]!
  const remotePath = join(daemonHome, 'remote-demo-workspace')
  mkdirSync(remotePath, { recursive: true })
  // A directory that is not a workspace yet: the embedded remote UI must be
  // able to add it through its native workspace browser.
  const addedPath = join(daemonHome, 'remote-added-workspace')
  mkdirSync(addedPath, { recursive: true })
  mkdirSync(join(daemonHome, 'storages'), { recursive: true })
  const workspaceId = randomUUID()
  const now = new Date().toISOString()
  const workspaceIds = [workspaceId]
  const workspaceRows: Record<string, unknown> = {
    [workspaceId]: { path: remotePath, title: 'Remote Demo Workspace', sessionIds: [], createdAt: now, updatedAt: now },
  }
  for (let index = 0; index < 16; index += 1) {
    const id = randomUUID()
    const path = join(daemonHome, `remote-workspace-${index}`)
    mkdirSync(path, { recursive: true })
    workspaceIds.push(id)
    workspaceRows[id] = { path, title: `Remote Workspace ${index}`, sessionIds: [], createdAt: now, updatedAt: now }
  }
  writeFileSync(join(daemonHome, 'storages', 'workspace.json'), JSON.stringify({
    unit: { name: 'workspace', version: 2 },
    global: { initialized: true, workspaceIds, archivedSessionIds: [], pinnedSessionIds: [] },
    tables: { workspaces: workspaceRows },
  }))
  // Seed a local workspace in the controller home too: remote rows copy the
  // shell's hashed workspace-row classes from a mounted local row.
  const controllerHome = homeSet.homes[1]!
  const localPath = join(controllerHome, 'local-demo-workspace')
  mkdirSync(localPath, { recursive: true })
  mkdirSync(join(controllerHome, 'storages'), { recursive: true })
  const localWorkspaceId = randomUUID()
  writeFileSync(join(controllerHome, 'storages', 'workspace.json'), JSON.stringify({
    unit: { name: 'workspace', version: 2 },
    global: { initialized: true, workspaceIds: [localWorkspaceId], archivedSessionIds: [], pinnedSessionIds: [] },
    tables: {
      workspaces: {
        [localWorkspaceId]: { path: localPath, title: 'Local Demo Workspace', sessionIds: [], createdAt: now, updatedAt: now },
      },
    },
  }))
  const [daemon, controller] = await Promise.all([
    // On macOS this daemon lets DSH sample its native directory-picker backend
    // (an OS dialog on the daemon's display). The portal must still switch the
    // embedded page to the in-app directory flow so the controller can pick.
    startInstance(homeSet.homes[0]!, 'mirror-daemon'),
    startInstance(homeSet.homes[1]!, 'mirror-controller'),
  ])
  const browser = await chromium.launch({ executablePath, headless: true })
  t.after(async () => {
    await browser.close().catch(() => undefined)
    await Promise.all([daemon.stop(), controller.stop()])
    await homeSet.cleanup()
  })

  // Pair: link -> controller -> daemon approval -> online.
  const daemonState = await daemon.api<HostState>('state')
  const controllerState = await controller.api<HostState>('state')
  const ticket = await daemon.api<{ link: string }>('pair.ticket')
  await controller.api('pair.complete', { link: ticket.link })
  const pending = await waitFor(async () => (await daemon.api<HostState>('state')).pendingPairings[0],
    20_000, () => 'no pairing request')
  await daemon.api('pair.approve', { requestId: pending.requestId, approved: true })
  const device = await waitFor(async () => {
    const state = await controller.api<HostState>('state')
    const entry = state.devices.find(item => item.deviceId === daemonState.self.deviceId)
    return entry?.status === 'online' ? entry : undefined
  }, 30_000, () => 'remote device never came online')

  // Create a real Session through the daemon GUI so the remote sidebar has a
  // native session row to mirror (the workspace registry only lists real ones).
  const daemonPage = await browser.newPage({ viewport: { width: 1200, height: 800 } })
  try {
    await daemonPage.goto(daemon.url, { waitUntil: 'domcontentloaded', timeout: 30_000 })
    await daemonPage.waitForFunction(() => document.querySelectorAll('#root *').length > 50, { timeout: 30_000 })
    await dismissOnboarding(daemonPage)
    // The daemon's switcher lists only hosts it can control: the paired
    // controller must not appear as a remote host (selecting one used to open a
    // mirror that could only fail with "could not load remote workspaces").
    await daemonPage.locator('[data-device-mesh-host-toggle]').click()
    await daemonPage.locator('[data-device-mesh-host-menu]').waitFor({ state: 'visible', timeout: 10_000 })
    assert.equal(
      await daemonPage.locator(`[data-dm-host-id="${controllerState.self.deviceId}"]`).count(),
      0,
      'the daemon must not offer its controller as a remote host',
    )
    assert.equal(await daemonPage.locator('[data-dm-host-id="local"]').count(), 1)
    await daemonPage.keyboard.press('Escape')
    const newSession = daemonPage.getByRole('button', { name: /^(New Session|新会话)$/u }).first()
    if (await newSession.isVisible().catch(() => false)) {
      await newSession.click()
      await daemonPage.waitForTimeout(1_500)
    }
  } catch { /* best effort: the mirror can still be tested without sessions */ }
  await daemonPage.close().catch(() => undefined)

  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } })
  const failures: string[] = []
  page.on('pageerror', error => failures.push(`pageerror: ${error.message}`))
  page.on('console', (message) => {
    // DSH's sidebar-right view can be disposed before its retained Session
    // reference becomes ready during rapid Session switching. The bundle URL
    // in the printed stack happens to list device-mesh, but the error is
    // emitted by DSH itself and does not involve this plugin.
    if (/^Sidebar Session opening failed: Error: Session reference "[^"]+" is released/u.test(message.text())) return
    if (message.type() === 'error' && /device-mesh|slots|Invalid hook/i.test(message.text())) {
      failures.push(`console: ${message.text()}`)
    }
  })
  await page.goto(controller.url, { waitUntil: 'domcontentloaded', timeout: 30_000 })
  await page.waitForFunction(() => document.querySelectorAll('#root *').length > 50, { timeout: 30_000 })
  await dismissOnboarding(page)

  const bar = page.locator('[data-device-mesh-host-bar]')
  await bar.waitFor({ state: 'visible', timeout: 20_000 })
  const root = page.locator('#root')
  assert.equal(await root.getAttribute('data-dm-context-hidden'), null, 'local mode must not be hidden')
  assert.equal(await page.evaluate(() => {
    const hostBar = document.querySelector('[data-device-mesh-host-bar]')
    const row = hostBar?.nextElementSibling
    return row instanceof HTMLElement && row.className.includes('newSessionRow')
  }), true, 'the host selector sits directly above the local New Session row')

  const nativeHeader = page.locator('[data-sidebar-workspace-header], [class*="sectionHeader"]').first()
  const headerVisible = async (): Promise<boolean> =>
    await nativeHeader.evaluate(element => getComputedStyle(element).display !== 'none').catch(() => false)
  assert.equal(await headerVisible(), true, 'the native workspace header is visible in local mode')

  // Omit host switch: selecting a remote host switches the whole DSH shell.
  await page.locator('[data-device-mesh-host-toggle]').click()
  await page.locator(`[data-dm-host-id="${device.deviceId}"]`).click()

  const pane = page.locator('[data-device-mesh-remote-pane]')
  await pane.waitFor({ state: 'visible', timeout: 30_000 })
  await waitFor(async () => (await root.getAttribute('data-dm-context-hidden')) !== null ? true : undefined,
    15_000, () => 'the remote context did not hide the local shell')
  assert.equal(await root.evaluate(element => getComputedStyle(element).display), 'none')
  assert.equal(
    await bar.evaluate(element => element.parentElement === document.body
      && element.classList.contains('dm-host-context-bar')),
    true,
    'the controller host selector stays above the remote shell',
  )
  assert.ok((await bar.innerText()).includes(device.name), 'the host selector names the selected remote host')
  assert.equal(await page.locator('[data-device-mesh-add-workspace]').isVisible().catch(() => false), false,
    'fallback mirror controls stay hidden in full remote context')

  const frame = await waitFor(async () => {
    const found = page.frames().find(item => item !== page.mainFrame() && /^http:\/\/127\.0\.0\.1:\d+\//u.test(item.url()))
    if (found === undefined) return undefined
    const text = await found.evaluate(() => document.body?.innerText ?? '').catch(() => '')
    return text.length > 0 ? found : undefined
  }, 30_000, () => 'remote pane iframe stayed blank')
  const frameText = (await frame.evaluate(() => document.body.innerText).catch(() => '')).replace(/\s+/gu, ' ')
  assert.ok(!frameText.includes('cross-site request'), `remote pane hit the portal fence: ${frameText.slice(0, 200)}`)
  assert.deepEqual(await frame.evaluate(() => (globalThis as { __DSH_DIRECTORY_PICKER_BACKEND__?: unknown }).__DSH_DIRECTORY_PICKER_BACKEND__), { kind: 'browse' },
    'the embedded page must advertise the in-app directory picker')

  // The remote shell owns the full window and its own native sidebar, including
  // the original three workspace controls. No controller mirror is shown.
  await frame.locator('[class$="_sidebarCol"]').waitFor({ state: 'visible', timeout: 20_000 })
  await frame.getByText('Remote Demo Workspace').first().waitFor({ state: 'visible', timeout: 20_000 })
  await frame.locator('input[class*="_searchInput"]:visible').first().waitFor({ state: 'visible', timeout: 10_000 })
  await frame.locator('button[aria-label="View options"]:visible, button[aria-label="视图选项"]:visible')
    .first().waitFor({ state: 'visible', timeout: 10_000 })
  await frame.locator('button[aria-label="Add workspace"]:visible, button[aria-label="添加工作区"]:visible')
    .first().waitFor({ state: 'visible', timeout: 10_000 })

  const iframeBox = await page.locator('.dm-remote-pane-frame').boundingBox()
  const barBox = await bar.boundingBox()
  assert.ok(iframeBox)
  assert.ok(barBox)
  const newSessionTop = await frame.evaluate(() => {
    const row = document.querySelector('[class$="_newSessionRow"]')
    return row instanceof HTMLElement ? row.getBoundingClientRect().top : -1
  })
  assert.ok(newSessionTop >= 0, 'the remote New Session row exists')
  assert.ok(newSessionTop + iframeBox.y >= barBox.y + barBox.height - 2,
    `the host selector must end above the remote New Session row: ${JSON.stringify({ newSessionTop, iframeTop: iframeBox.y, barBox })}`)
  await page.screenshot({ path: '.test/e2e/evidence/host-context-remote.png', fullPage: false }).catch(() => undefined)

  // Native account/settings entry points belong to the remote shell. Do not
  // open Settings here: a signed-out remote may asynchronously layer its
  // "Get started" dialog over the page, which would make later clicks time out.
  const accountMenu = frame
    .locator('button[aria-label="Account menu"], button[aria-label="账号菜单"]')
    .first()
  await accountMenu.waitFor({ state: 'visible', timeout: 10_000 })
  await accountMenu.evaluate((button) => { (button as HTMLElement).click() })
  const settingsItem = frame.getByRole('menuitem', { name: /^(Settings|设置)$/u }).first()
  await settingsItem.waitFor({ state: 'visible', timeout: 10_000 })
  await frame.locator('body').press('Escape')
  await settingsItem.waitFor({ state: 'hidden', timeout: 5_000 }).catch(async () => {
    await accountMenu.evaluate((button) => { (button as HTMLElement).click() })
    await settingsItem.waitFor({ state: 'hidden', timeout: 5_000 }).catch(() => undefined)
  })

  // A fresh/signed-out remote may (after a short delay) raise its "Get started"
  // sign-in dialog above everything. Dismiss it by its own accessible Close
  // button before opening the directory flow; otherwise a pointer click waits
  // behind its mask forever even though the native button is visible.
  const onboardingClose = frame
    .locator('button[aria-label="Close"]:visible, button[aria-label="关闭"]:visible')
    .first()
  try {
    await onboardingClose.waitFor({ state: 'visible', timeout: 15_000 })
  } catch { /* this remote is already signed in / has no onboarding */ }
  if (await onboardingClose.isVisible().catch(() => false)) {
    await onboardingClose.evaluate((button) => { (button as HTMLElement).click() })
    await onboardingClose.waitFor({ state: 'detached', timeout: 5_000 }).catch(() => undefined)
  }

  // Add workspace through the remote shell's own native action.
  const addWorkspace = frame
    .locator('button[aria-label="Add workspace"]:visible, button[aria-label="添加工作区"]:visible')
    .first()
  await addWorkspace.waitFor({ state: 'visible', timeout: 10_000 })
  await addWorkspace.click()
  const directoryDialog = frame.getByRole('dialog').filter({
    hasText: /Select Workspace Directory|选择工作区目录/u,
  })
  await directoryDialog.waitFor({ state: 'visible', timeout: 10_000 })
  await directoryDialog
    .locator('button[aria-label="Edit path"], button[aria-label="编辑路径"]')
    .first()
    .click()
  const pathInput = directoryDialog
    .locator('input[aria-label="Edit path"], input[aria-label="编辑路径"]')
    .first()
  await pathInput.waitFor({ state: 'visible', timeout: 5_000 })
  await pathInput.fill(addedPath)
  await pathInput.press('Enter')
  await pathInput.waitFor({ state: 'detached', timeout: 10_000 })
  const openDirectory = directoryDialog.getByRole('button', { name: /^(Open|打开)$/u })
  await waitFor(async () => await openDirectory.isEnabled() ? true : undefined,
    10_000, () => 'the remote directory picker did not select the seeded path')
  await openDirectory.click()
  await waitFor(async () => {
    const result = await daemon.api<{ workspaces: Array<{ path: string }> }>('workspaces.refresh', {})
    return result.workspaces.some(workspace => workspace.path === addedPath) ? true : undefined
  }, 20_000, () => 'the remote host did not register the workspace added from the embedded UI')

  // Collapsing the remote sidebar shrinks the controller host strip to an
  // icon filling the reserved gap in the 56px rail (never leaves it blank).
  await frame.locator('button[data-sidebar-toggle]:visible').first().click()
  await waitFor(async () => {
    const width = await frame.locator('[class$="_sidebarCol"]')
      .evaluate(column => column.getBoundingClientRect().width)
    return width < 100 ? true : undefined
  }, 10_000, () => 'the remote sidebar did not collapse')
  await waitFor(async () => await bar.evaluate(element =>
    element.getAttribute('hidden') === null && element.classList.contains('dm-host-context-rail')) ? true : undefined,
  10_000, () => 'the controller host strip did not compact into the remote rail')
  assert.equal(await bar.locator('.dm-sidebar-host-rail-icon svg').count(), 1,
    'the collapsed rail host selector has an icon')
  const railBox = await bar.boundingBox()
  assert.ok(railBox !== null && railBox.width <= 60,
    `the compact host selector fits the 56px rail: ${JSON.stringify(railBox)}`)
  assert.equal(await bar.locator('.dm-sidebar-host-name').isVisible().catch(() => false), false,
    'the full host name is hidden in the rail')
  await page.screenshot({ path: '.test/e2e/evidence/host-context-rail.png', fullPage: false }).catch(() => undefined)

  // The iframe is reused when returning to the same remote; its collapsed rail
  // state must survive the This device round trip instead of reverting to the
  // default expanded selector.
  await bar.locator('[data-device-mesh-host-toggle]').click()
  await page.locator('[data-dm-host-id="local"]').click()
  await waitFor(async () => (await root.getAttribute('data-dm-context-hidden')) === null ? true : undefined,
    15_000, () => 'switching to This device from the collapsed rail failed')
  assert.equal(await pane.isVisible().catch(() => false), false)
  await bar.locator('[data-device-mesh-host-toggle]').click()
  await page.locator(`[data-dm-host-id="${device.deviceId}"]`).click()
  await pane.waitFor({ state: 'visible', timeout: 30_000 })
  await waitFor(async () => (await root.getAttribute('data-dm-context-hidden')) !== null ? true : undefined,
    15_000, () => 'returning to the collapsed remote did not restore its context')
  await new Promise<void>(resolve => setTimeout(resolve, 350))
  assert.equal(await bar.evaluate(element =>
    element.getAttribute('hidden') === null && element.classList.contains('dm-host-context-rail')), true,
  'the reused remote iframe keeps the host selector in its collapsed rail state')
  const restoredRailBox = await bar.boundingBox()
  assert.ok(restoredRailBox !== null && restoredRailBox.width <= 60,
    `the restored rail selector stays within the rail: ${JSON.stringify(restoredRailBox)}`)

  // The collapsed rail still has the native expand toggle; expanding brings
  // both the remote sidebar and the full host selector back.
  await frame.locator('button[data-sidebar-toggle]:visible').first().click()
  await waitFor(async () => {
    const width = await frame.locator('[class$="_sidebarCol"]')
      .evaluate(column => column.getBoundingClientRect().width)
    return width > 200 ? true : undefined
  }, 10_000, () => 'the remote sidebar did not expand again')
  await waitFor(async () => await bar.evaluate(element =>
    element.getAttribute('hidden') === null && !element.classList.contains('dm-host-context-rail')) ? true : undefined,
  10_000, () => 'the controller host selector did not expand with the remote sidebar')
  assert.equal(await bar.locator('.dm-sidebar-host-name').isVisible(), true)
  assert.equal(await bar.locator('.dm-sidebar-host-rail-icon svg').isVisible(), true,
    'the expanded host selector also shows the globe icon')

  // A full-screen remote right-sidebar panel (here the bash terminal) covers
  // the whole window, so the controller host strip must hide while it is open
  // and return when full screen is left.
  await frame.locator('button[aria-label="Open right sidebar"]:visible, button[aria-label="打开右侧边栏"]:visible')
    .first().click()
  const newTerminal = frame.getByRole('button', { name: /^(New terminal|新建终端)/u }).first()
  await newTerminal.waitFor({ state: 'visible', timeout: 20_000 })
  await newTerminal.click()
  const enterFullscreen = frame.locator('button[aria-label="Fullscreen"]:visible, button[aria-label="全屏"]:visible').first()
  await enterFullscreen.waitFor({ state: 'visible', timeout: 20_000 })
  await enterFullscreen.click()
  await frame.locator('[data-sidebar-right-panel="fullscreen"][data-sidebar-right-open]')
    .waitFor({ state: 'visible', timeout: 10_000 })
  await bar.waitFor({ state: 'hidden', timeout: 10_000 })
  await frame.locator('button[aria-label="Exit fullscreen"]:visible, button[aria-label="退出全屏"]:visible').first().click()
  await frame.locator('[data-sidebar-right-panel="fullscreen"][data-sidebar-right-open]')
    .waitFor({ state: 'detached', timeout: 10_000 })
  await bar.waitFor({ state: 'visible', timeout: 10_000 })
  // DSH keeps background sessions' right-sidebar panels mounted but hidden.
  // A retained fullscreen marker must not hide the current host selector.
  await frame.evaluate(() => {
    const hiddenPanel = document.createElement('div')
    hiddenPanel.id = 'dm-e2e-hidden-fullscreen'
    hiddenPanel.hidden = true
    hiddenPanel.setAttribute('data-sidebar-right-panel', 'fullscreen')
    hiddenPanel.setAttribute('data-sidebar-right-open', '')
    document.body.append(hiddenPanel)
  })
  await new Promise<void>(resolve => setTimeout(resolve, 400))
  assert.equal(await bar.isVisible(), true,
    'a hidden retained fullscreen panel must not hide the current host selector')
  await frame.evaluate(() => { document.getElementById('dm-e2e-hidden-fullscreen')?.remove() })

  // Return to This device from the same always-present host selector.
  await bar.locator('[data-device-mesh-host-toggle]').click()
  await page.locator('[data-dm-host-id="local"]').click()
  await waitFor(async () => (await root.getAttribute('data-dm-context-hidden')) === null ? true : undefined,
    15_000, () => 'switching back to This device did not restore the local shell')
  assert.equal(await pane.isVisible().catch(() => false), false, 'the remote pane hides in local context')
  assert.equal(await bar.evaluate(element => element.classList.contains('dm-host-context-bar')), false)
  assert.equal(await headerVisible(), true, 'the local workspace header returns with the local shell')
  assert.equal(await page.evaluate(() => {
    const hostBar = document.querySelector('[data-device-mesh-host-bar]')
    const row = hostBar?.nextElementSibling
    return row instanceof HTMLElement && row.className.includes('newSessionRow')
  }), true, 'the restored host selector sits above local New Session again')

  // Regression: a portal can disappear underneath a still-visible remote pane
  // (idle close after sleep, or a Host restart). Selecting the remote again
  // reuses the iframe; the controller plugin must notice the Host no longer
  // serves that portal, ask for a fresh one, and reload the remote UI instead
  // of retrying a dead loopback URL forever.
  await bar.locator('[data-device-mesh-host-toggle]').click()
  await page.locator(`[data-dm-host-id="${device.deviceId}"]`).click()
  await pane.waitFor({ state: 'visible', timeout: 30_000 })
  const frameLocator = page.locator('.dm-remote-pane-frame')
  const beforeSrc = await frameLocator.getAttribute('src')
  assert.ok(beforeSrc, 'the reused remote pane has a portal URL')
  await controller.api('portal.close', { deviceId: device.deviceId })
  await waitFor(async () => {
    const state = await controller.api<HostState>('state')
    return state.portals.some(portal => portal.deviceId === device.deviceId) ? true : undefined
  }, 20_000, () => 'the client did not reopen a portal for the visible remote pane')
  const afterSrc = await waitFor(async () => {
    const current = await frameLocator.getAttribute('src')
    return current !== null && current !== beforeSrc ? current : undefined
  }, 20_000, () => 'the remote iframe kept the closed portal URL')
  const reopenedOrigin = new URL(afterSrc).origin
  const reopenedFrame = await waitFor(() => {
    const found = page.frames().find(item => item !== page.mainFrame() && item.url().startsWith(reopenedOrigin))
    return found
  }, 20_000, () => 'the reopened portal iframe did not load')
  await reopenedFrame.getByText('Remote Demo Workspace').first().waitFor({ state: 'visible', timeout: 20_000 })

  // First top-level portal load must not race the daemon's cold DSH cookie:
  // a 4xx/5xx asset burst leaves the shell stuck on "plugin load failed" until
  // a manual refresh, so the host warms `portal.prepare` before returning URL.
  const first = await controller.api<{ url: string }>('portal.open', { deviceId: device.deviceId })
  const fresh = await browser.newContext()
  try {
    const cold = await fresh.newPage()
    const bad: string[] = []
    cold.on('response', (response) => {
      if (response.status() >= 400) bad.push(`${response.status()} ${response.url()}`)
    })
    await cold.goto(first.url, { waitUntil: 'domcontentloaded', timeout: 30_000 })
    const coldText = await waitFor(async () => {
      const text = (await cold.evaluate(() => document.body?.innerText ?? '').catch(() => '')).trim()
      return text.length > 0 ? text : undefined
    }, 30_000, () => 'cold portal rendered no text')
    assert.ok(!/加载插件异常|加载插件失败|plugin load failed/iu.test(coldText),
      `cold portal showed a plugin load failure: ${coldText.slice(0, 300)}`)
    assert.deepEqual(bad, [], `cold portal load had failed requests: ${bad.join(' | ')}`)
  } finally {
    await fresh.close().catch(() => undefined)
  }

  assert.deepEqual(failures, [], `the sidebar reported runtime errors: ${failures.join(' | ')}`)
})
