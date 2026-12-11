/**
 * Inbound (daemon-role) close diagnostics.
 *
 * The carrier close code is captured in `index.ts` before the session layer
 * subscribes, so `session.closed` can still report *why* a controller dropped.
 * This exercises that wiring through a real Noise channel over an in-memory
 * transport pair.
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import type { PeerRecord } from '../../src/shared/protocol.ts'
import { DeviceMeshBroker } from '../../src/host/broker.ts'
import { connectMeshChannel, NonceReplayCache } from '../../src/host/channel.ts'
import { deviceDescriptorOf, generateDeviceIdentity } from '../../src/host/crypto.ts'
import { acceptInboundTransport } from '../../src/host/index.ts'
import { PairingService } from '../../src/host/pairing.ts'
import { PortalDaemon } from '../../src/host/portal-daemon.ts'
import { MeshStore } from '../../src/host/store.ts'
import { WorkspaceProvider } from '../../src/host/workspaces.ts'
import { makeTempDir, pairedTransports } from './helpers.ts'

const logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for a condition')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

describe('inbound close diagnostics', () => {
  it('records the carrier close code for an inbound controller session', async () => {
    const temp = await makeTempDir()
    const store = await MeshStore.open({ home: temp.dir })
    const pairing = new PairingService({ identity: store.getIdentity(), store })
    await pairing.init()
    const broker = new DeviceMeshBroker({
      store,
      pairing,
      workspaces: new WorkspaceProvider({ getService: () => undefined }),
      portalDaemon: new PortalDaemon({ origin: 'http://127.0.0.1:1', getService: () => undefined }),
      logger,
      appVersion: 'test',
      offline: true,
    })
    await broker.start()
    const [daemonTransport, controllerTransport] = pairedTransports()
    try {
      const controller = generateDeviceIdentity({ name: 'Controller' })
      const controllerPeer: PeerRecord = {
        deviceId: controller.deviceId,
        name: controller.name,
        platform: controller.platform,
        signPk: controller.signPk,
        dhPk: controller.dhPk,
        scope: { kind: 'control', workspaces: 'all', expiresAt: null },
        pairedAt: new Date().toISOString(),
        lastSeenAt: null,
        revokedAt: null,
      }
      await store.upsertPeer('controllers', controllerPeer)

      const accepted = acceptInboundTransport({
        transport: daemonTransport,
        store,
        broker,
        logger,
        appVersion: 'test',
        nonceCache: new NonceReplayCache(),
        releaseSlot: () => {},
      })
      const connected = await connectMeshChannel({
        transport: controllerTransport,
        identity: controller,
        daemon: deviceDescriptorOf(store.getIdentity()),
        auth: { kind: 'paired' },
        appVersion: 'test',
        capabilities: ['rpc', 'portal', 'workspaces', 'pairing', 'relay'],
        hostLabel: 'controller',
      })
      await accepted
      assert.equal(connected.open, true)
      await waitFor(() => broker.state().devices.some(
        device => device.deviceId === controller.deviceId && device.status === 'online',
      ))

      daemonTransport.close(1001, 'network gone')
      // The in-memory pair does not propagate a close to the other side, so the
      // daemon half is what must observe the code (and what the audit records).
      let audit = await broker.listAudit(20)
      for (let attempt = 0; attempt < 100; attempt += 1) {
        if (audit.some(entry => entry.action === 'session.closed' && entry.detail === 'inbound:1001')) break
        await new Promise(resolve => setTimeout(resolve, 20))
        audit = await broker.listAudit(20)
      }
      assert.ok(
        audit.some(entry => entry.action === 'session.closed' && entry.detail === 'inbound:1001'),
        `audit should carry the inbound close code, got ${JSON.stringify(audit.slice(-5))}`,
      )
    } finally {
      controllerTransport.close(1000, 'test done')
      await broker.stop()
      await store.close()
      await temp.cleanup()
    }
  })
})
