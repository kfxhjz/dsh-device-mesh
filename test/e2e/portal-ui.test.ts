/**
 * Real-browser UI E2E: pair two stock DSH instances, open the controller's
 * portal in a headless browser, and assert that the daemon's actual DSH Web UI
 * boots through the encrypted mesh — including the text-frame WebSocket that the
 * Remote stream requires.
 *
 * The test skips when no Chrome/Chromium is installed. Set `CHROME_PATH` to
 * override the executable. Select a Playwright-managed browser explicitly with
 * DSH_PORTAL_BROWSER=firefox or webkit; a missing requested browser fails the test.
 */
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import test from 'node:test'
import { chromium, firefox, webkit } from 'playwright-core'
import { createHomes, ensureBuilt, recordEvidence, startInstance, waitFor } from './helpers/dsh-instance.ts'
import type { DshInstance } from './helpers/dsh-instance.ts'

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

interface HostState {
  self: { deviceId: string }
  devices: Array<{ deviceId: string; status: string }>
  pendingPairings: Array<{ requestId: string }>
}

/** Pair two fresh instances the same way a user would (link → approval). */
async function pair(daemon: DshInstance, controller: DshInstance): Promise<string> {
  const daemonState = await daemon.api<HostState>('state')
  const ticket = await daemon.api<{ link: string }>('pair.ticket')
  await controller.api('pair.complete', { link: ticket.link })
  const pending = await waitFor(async () => (await daemon.api<HostState>('state')).pendingPairings[0], 20_000, () => 'no pairing request')
  await daemon.api('pair.approve', { requestId: pending.requestId, approved: true })
  await waitFor(async () => {
    const state = await controller.api<HostState>('state')
    return state.devices.find(device => device.deviceId === daemonState.self.deviceId)?.status === 'online'
      ? true
      : undefined
  }, 30_000, () => 'device never came online')
  return daemonState.self.deviceId
}

test('the remote DSH UI boots through the portal in a real browser', { timeout: 180_000 }, async (t) => {
  const engine = process.env.DSH_PORTAL_BROWSER ?? 'chromium'
  if (engine !== 'chromium' && engine !== 'firefox' && engine !== 'webkit') {
    throw new Error('DSH_PORTAL_BROWSER must be chromium, firefox or webkit')
  }
  const executablePath = engine === 'chromium' ? chromePath() : undefined
  if (engine === 'chromium' && executablePath === undefined) {
    t.skip('Chrome/Chromium not installed; set CHROME_PATH to run the browser UI E2E')
    return
  }
  await ensureBuilt()
  const browser = await { chromium, firefox, webkit }[engine].launch({
    ...(executablePath === undefined ? {} : { executablePath }),
    headless: true,
  })
  t.after(() => browser.close())
  const homeSet = await createHomes(2)
  const instances: DshInstance[] = []
  t.after(async () => {
    await Promise.all(instances.map(instance => instance.stop()))
    await homeSet.cleanup()
  })
  const daemon = await startInstance(homeSet.homes[0]!, 'ui-daemon')
  instances.push(daemon)
  const controller = await startInstance(homeSet.homes[1]!, 'ui-controller')
  instances.push(controller)

  const deviceId = await pair(daemon, controller)
  const portal = await controller.api<{ url: string }>('portal.open', { deviceId })

  const page = await browser.newPage()
  let receivedRemoteText = false
  const failures: string[] = []
  page.on('websocket', (socket) => {
    if (new URL(socket.url()).pathname !== '/api/remote.mux') return
    socket.on('framereceived', ({ payload }) => {
      if (typeof payload === 'string') receivedRemoteText = true
    })
  })
  page.on('pageerror', () => failures.push('uncaught page error'))
  page.on('console', (message) => {
    if (message.type() !== 'error') return
    const text = message.text()
    // The DSH shell may log unrelated resource warnings; only protocol defects
    // that would indicate a broken relay are fatal for this assertion.
    if (/text messages required|invalid Remote stream frame|WebSocket/i.test(text)) failures.push('remote stream console error')
  })

  // The token URL performs the 303 + capability-cookie exchange, then the shell
  // boots the daemon's own DSH Web UI inside the portal origin.
  // Playwright navigation errors include the capability URL in their call log.
  const documentResponse = await page.goto(portal.url, { waitUntil: 'domcontentloaded', timeout: 30_000 })
    .catch(() => { throw new Error(`${engine} ${browser.version()} could not navigate to the portal document`) })
  if (documentResponse?.status() !== 200) {
    const detail = await documentResponse?.text().catch(() => '')
    const cookieNames = (await page.context().cookies()).map(cookie => cookie.name).join(',')
    throw new Error(
      `${engine} ${browser.version()} returned HTTP ${String(documentResponse?.status())} for the portal document`
        + ` (${detail?.slice(0, 200) ?? ''}; cookies: ${cookieNames})`,
    )
  }

  await page.waitForFunction(
    () => (document.querySelectorAll('#root *').length ?? 0) > 50,
    undefined,
    { timeout: 30_000 },
  )
  const title = await page.title()
  assert.match(title, /DeepSeek Harness|DSH/u)

  const bodyText = await page.evaluate(() => document.body.innerText)
  assert.ok(/New Session/u.test(bodyText), 'the daemon DSH shell should render its main navigation')

  // The DSH Remote stream requires text frames; this WebSocket only works when
  // the portal preserves the text/binary opcode across the mesh.
  await waitFor(() => receivedRemoteText || undefined,
    15_000, () => 'the remote UI did not receive a text frame on /api/remote.mux')

  // Read the daemon's own device state from the browser through the portal.
  const isRemoteDevice = await page.evaluate(async (expectedId) => {
    const response = await fetch('/api/device-mesh', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ endpoint: 'state' }),
    })
    if (!response.ok) return false
    const body = await response.json() as { ok: boolean; value?: HostState }
    return body.ok && body.value?.self.deviceId === expectedId
  }, deviceId)
  assert.ok(isRemoteDevice, 'the portal should return the paired daemon, not the controller')

  assert.deepEqual(failures, [], `the remote DSH page reported protocol errors: ${failures.join(' | ')}`)

  const evidence = engine === 'chromium' ? 'portal-ui' : `portal-ui-${engine}`
  await page.screenshot({ path: `.test/e2e/evidence/${evidence}.png`, fullPage: true }).catch(() => undefined)
  await recordEvidence(evidence, {
    engine,
    version: browser.version(),
    title,
    rootNodes: await page.evaluate(() => document.querySelectorAll('#root *').length),
    receivedRemoteText,
    isRemoteDevice,
  })
})
