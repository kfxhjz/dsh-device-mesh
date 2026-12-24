import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmod, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import type { PeerRecord } from '../../src/shared/protocol.ts'
import { fromBase64Url, toBase64Url } from '../../src/shared/protocol.ts'
import {
  MeshStore,
  acquireStateLock,
  atomicWriteFile,
  createDeviceIdentity,
  deriveDeviceId,
  signEd25519,
  verifyEd25519,
} from '../../src/host/store.ts'
import { makeTempDir } from './helpers.ts'

function peerRecord(deviceId: string, overrides: Partial<PeerRecord> = {}): PeerRecord {
  return {
    deviceId,
    name: 'Peer',
    platform: 'linux',
    signPk: toBase64Url(new Uint8Array(32).fill(1)),
    dhPk: toBase64Url(new Uint8Array(32).fill(2)),
    scope: { kind: 'control', workspaces: 'all', expiresAt: null },
    pairedAt: '2026-01-01T00:00:00.000Z',
    lastSeenAt: null,
    revokedAt: null,
    ...overrides,
  }
}

async function modeOf(path: string): Promise<number> {
  const info = await stat(path)
  return info.mode & 0o777
}

/** Windows ignores POSIX permission bits, so 0600 assertions only run on POSIX. */
const POSIX = process.platform !== 'win32'

describe('store: identity and defaults', () => {
  it('creates a 0600 identity whose deviceId derives from its signing key', async () => {
    const temp = await makeTempDir()
    try {
      const store = await MeshStore.open({ home: temp.dir })
      const identity = store.getIdentity()
      assert.equal(identity.version, 1)
      assert.match(identity.deviceId, /^dm_[a-z2-7]{22}$/u)
      assert.equal(deriveDeviceId(identity.signPk), identity.deviceId)
      if (POSIX) assert.equal((await modeOf(join(temp.dir, 'identity.json'))), 0o600)
      // Both key pairs are real and usable.
      const signature = signEd25519(identity.signSk, new Uint8Array([1, 2, 3]))
      assert.equal(verifyEd25519(identity.signPk, new Uint8Array([1, 2, 3]), signature), true)
      assert.equal(verifyEd25519(identity.signPk, new Uint8Array([1, 2, 4]), signature), false)
      assert.equal(fromBase64Url(identity.dhPk)?.byteLength, 32)
    } finally {
      await temp.cleanup()
    }
  })

  it('reuses the persisted identity on reopen', async () => {
    const temp = await makeTempDir()
    try {
      const first = await MeshStore.open({ home: temp.dir })
      const before = first.getIdentity()
      const second = await MeshStore.open({ home: temp.dir })
      assert.deepEqual(second.getIdentity(), before)
    } finally {
      await temp.cleanup()
    }
  })

  it('writes default settings and persists patches', async () => {
    const temp = await makeTempDir()
    try {
      const store = await MeshStore.open({ home: temp.dir })
      assert.equal(store.getSettings().direct.port, 45871)
      assert.equal(store.getSettings().relay.enabled, false)
      await store.updateSettings({
        direct: { enabled: false, port: 5000 },
        relay: { endpoint: 'wss://relay.example.com/ws', enabled: true },
        autoApprovePairing: true,
      })
      const reopened = await MeshStore.open({ home: temp.dir })
      assert.equal(reopened.getSettings().direct.enabled, false)
      assert.equal(reopened.getSettings().direct.port, 5000)
      assert.equal(reopened.getSettings().relay.endpoint, 'wss://relay.example.com/ws')
      assert.equal(reopened.getSettings().autoApprovePairing, true)
    } finally {
      await temp.cleanup()
    }
  })
})

describe('store: peers', () => {
  it('upserts, patches, revokes and removes peers', async () => {
    const temp = await makeTempDir()
    try {
      const store = await MeshStore.open({ home: temp.dir })
      const id = 'dm_peer000000000000000001'
      await store.upsertPeer('controllers', peerRecord(id))
      assert.equal(store.getPeers().controllers.length, 1)

      const patched = await store.patchPeer('controllers', id, {
        name: 'Renamed',
        lastSeenAt: '2026-01-02T00:00:00.000Z',
      })
      assert.equal(patched?.name, 'Renamed')
      assert.equal(store.findPeer('controllers', id)?.lastSeenAt, '2026-01-02T00:00:00.000Z')

      const revoked = await store.revokePeer('controllers', id)
      assert.equal(revoked?.revokedAt !== null, true)
      // Revoking again keeps the original timestamp.
      const second = await store.revokePeer('controllers', id)
      assert.equal(second?.revokedAt, revoked?.revokedAt)

      assert.equal(await store.removePeer('controllers', id), true)
      assert.equal(await store.removePeer('controllers', id), false)
    } finally {
      await temp.cleanup()
    }
  })

  it('persists and reuses the relay server id', async () => {
    const temp = await makeTempDir()
    try {
      const store = await MeshStore.open({ home: temp.dir })
      const generated = await store.ensureRelayServerId()
      assert.equal((fromBase64Url(generated) ?? new Uint8Array()).byteLength, 32)
      const reopened = await MeshStore.open({ home: temp.dir })
      assert.equal(await reopened.ensureRelayServerId(), generated)
      assert.equal(reopened.getRelayServerId(), generated)
    } finally {
      await temp.cleanup()
    }
  })

  it('serializes concurrent settings writes from two stores', async () => {
    const temp = await makeTempDir()
    try {
      const a = await MeshStore.open({ home: temp.dir })
      const b = await MeshStore.open({ home: temp.dir })
      await Promise.all([
        a.updateSettings({ direct: { enabled: false } }),
        b.updateSettings({ autoApprovePairing: true }),
      ])
      const reopened = await MeshStore.open({ home: temp.dir })
      // The file lock + reload before write keeps both patches.
      assert.equal(reopened.getSettings().direct.enabled, false)
      assert.equal(reopened.getSettings().autoApprovePairing, true)
    } finally {
      await temp.cleanup()
    }
  })
})

describe('store: corruption recovery and audit', () => {
  it('backs up a corrupt peers.json and rebuilds it empty', async () => {
    const temp = await makeTempDir()
    try {
      const store = await MeshStore.open({ home: temp.dir })
      await store.upsertPeer('controllers', peerRecord('dm_peer000000000000000002'))
      await writeFile(join(temp.dir, 'peers.json'), '{not json', { mode: 0o600 })

      const reopened = await MeshStore.open({ home: temp.dir })
      assert.deepEqual(reopened.getPeers().controllers, [])
      const files = await readdir(temp.dir)
      assert.equal(files.some(name => name.startsWith('peers.json.corrupt-')), true)
    } finally {
      await temp.cleanup()
    }
  })

  it('regenerates a corrupt identity and keeps a backup', async () => {
    const temp = await makeTempDir()
    try {
      const first = await MeshStore.open({ home: temp.dir })
      const oldId = first.getIdentity().deviceId
      await writeFile(join(temp.dir, 'identity.json'), JSON.stringify({ version: 1, deviceId: 'broken' }), { mode: 0o600 })

      const reopened = await MeshStore.open({ home: temp.dir })
      assert.notEqual(reopened.getIdentity().deviceId, oldId)
      const files = await readdir(temp.dir)
      assert.equal(files.some(name => name.startsWith('identity.json.corrupt-')), true)
      const audit = await reopened.listAudit(20)
      assert.equal(audit.some(row => row.action === 'identity.regenerated'), true, 'key rotation must be audited')
    } finally {
      await temp.cleanup()
    }
  })

  it('rejects an identity whose private key does not match its public half', async () => {
    const temp = await makeTempDir()
    try {
      const identity = createDeviceIdentity({ name: 'Mismatched' })
      const other = createDeviceIdentity({ name: 'Other' })
      await writeFile(
        join(temp.dir, 'identity.json'),
        JSON.stringify({ ...identity, dhPk: other.dhPk }),
        { mode: 0o600 },
      )

      const reopened = await MeshStore.open({ home: temp.dir })
      // A corrupted/mismatched identity is backed up and regenerated, never
      // loaded as-is (loading it would fail later inside Noise/signing).
      assert.notEqual(reopened.getIdentity().deviceId, identity.deviceId)
      const files = await readdir(temp.dir)
      assert.equal(files.some(name => name.startsWith('identity.json.corrupt-')), true)
    } finally {
      await temp.cleanup()
    }
  })

  it('appends audit rows and lists newest first with a limit', async () => {
    const temp = await makeTempDir()
    try {
      const store = await MeshStore.open({ home: temp.dir })
      await store.appendAudit({ action: 'pairing.ticket.created', peer: 'dm_a' })
      await store.appendAudit({ action: 'pairing.approved', peer: 'dm_b', detail: 'ok' })
      await store.appendAudit({ action: 'portal.opened', peer: 'dm_c' })

      const rows = await store.listAudit(2)
      assert.equal(rows.length, 2)
      assert.equal(rows[0]?.action, 'portal.opened')
      assert.equal(rows[1]?.action, 'pairing.approved')
      // Audit lines are JSON and never include a token field.
      const raw = await readFile(join(temp.dir, 'audit.jsonl'), 'utf8')
      const parsed = JSON.parse(raw.trim().split('\n').at(-1) ?? '{}') as Record<string, unknown>
      assert.equal(typeof parsed.at, 'string')
      assert.equal(Object.hasOwn(parsed, 'token'), false)
      if (POSIX) assert.equal((await modeOf(join(temp.dir, 'audit.jsonl'))), 0o600)
    } finally {
      await temp.cleanup()
    }
  })

  it('keeps private JSON documents behind the same lock', async () => {
    const temp = await makeTempDir()
    try {
      const store = await MeshStore.open({ home: temp.dir })
      await store.writePrivateJson('pairing.json', { version: 1, tickets: [{ hash: 'abc', exp: 1 }] })
      assert.deepEqual(await store.readPrivateJson('pairing.json'), {
        version: 1,
        tickets: [{ hash: 'abc', exp: 1 }],
      })
      await assert.rejects(() => store.writePrivateJson('../../escape.json', {}))
    } finally {
      await temp.cleanup()
    }
  })
})

describe('store: helpers', () => {
  it('atomicWriteFile replaces the target and applies the mode', async () => {
    const temp = await makeTempDir()
    try {
      const target = join(temp.dir, 'x.json')
      await atomicWriteFile(target, 'one', 0o600)
      assert.equal(await readFile(target, 'utf8'), 'one')
      await atomicWriteFile(target, 'two', 0o600)
      assert.equal(await readFile(target, 'utf8'), 'two')
      if (POSIX) assert.equal(await modeOf(target), 0o600)
    } finally {
      await temp.cleanup()
    }
  })

  it('createDeviceIdentity honors name and platform', () => {
    const identity = createDeviceIdentity({ name: 'My box', platform: 'darwin' })
    assert.equal(identity.name, 'My box')
    assert.equal(identity.platform, 'darwin')
    assert.equal(deriveDeviceId(identity.signPk), identity.deviceId)
  })

  it('serializes concurrent MeshStore.open() calls on an empty directory to one identity', async () => {
    const temp = await makeTempDir()
    try {
      const [first, second] = await Promise.all([
        MeshStore.open({ home: temp.dir }),
        MeshStore.open({ home: temp.dir }),
      ])
      assert.equal(first.getIdentity().deviceId, second.getIdentity().deviceId)
      assert.equal(first.getIdentity().signPk, second.getIdentity().signPk)
    } finally {
      await temp.cleanup()
    }
  })

  it('fails closed on non-ENOENT read errors instead of silently wiping peers', async () => {
    const temp = await makeTempDir()
    try {
      const store = await MeshStore.open({ home: temp.dir })
      await store.upsertPeer('controllers', peerRecord('dm_peer000000000000000003'))
      await rm(join(temp.dir, 'peers.json'))
      await mkdir(join(temp.dir, 'peers.json'))
      await assert.rejects(
        () => store.upsertPeer('controllers', peerRecord('dm_peer000000000000000004')),
        (error: unknown) => {
          const code = (error as { code?: string }).code
          return code === 'EISDIR' || code === 'EPERM' || code === 'EACCES'
        },
      )
    } finally {
      await temp.cleanup()
    }
  })
})

describe('store: cross-process state lock recovery', () => {
  async function exitedPid(): Promise<number> {
    const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' })
    const pid = child.pid
    await new Promise<void>((resolve, reject) => {
      child.once('exit', () => { resolve() })
      child.once('error', reject)
    })
    assert.ok(pid !== undefined && pid > 0)
    return pid
  }

  it('breaks a fresh lock immediately when its owning process is dead', async () => {
    const temp = await makeTempDir()
    try {
      const deadPid = await exitedPid()
      await writeFile(
        join(temp.dir, '.state.lock'),
        JSON.stringify({ pid: deadPid, at: Date.now() }),
        { mode: 0o600 },
      )
      const startedAt = Date.now()
      const store = await MeshStore.open({
        home: temp.dir,
        lockTimeoutMs: 1_500,
        staleLockMs: 15_000,
      })
      try {
        // Before this fix a fresh lock was only inspected after staleLockMs
        // (15 s), so a fast restart failed the 5 s plugin activation timeout.
        assert.ok(Date.now() - startedAt < 1_000)
        assert.ok(store.getIdentity().deviceId.length > 0)
      } finally {
        await store.close()
      }
      await assert.rejects(() => stat(join(temp.dir, '.state.lock')), { code: 'ENOENT' })
    } finally {
      await temp.cleanup()
    }
  })

  it('does not break a fresh lock owned by a live process', async () => {
    const temp = await makeTempDir()
    try {
      const lock = join(temp.dir, '.state.lock')
      await writeFile(lock, JSON.stringify({ pid: process.pid, at: Date.now() }), { mode: 0o600 })
      await assert.rejects(
        () => MeshStore.open({ home: temp.dir, lockTimeoutMs: 120, staleLockMs: 15_000 }),
        /timed out waiting for the state lock/u,
      )
      assert.equal(JSON.parse(await readFile(lock, 'utf8')).pid, process.pid)
    } finally {
      await temp.cleanup()
    }
  })

  it('fails with the original permission error instead of hot-looping on persistent Windows EPERM', {
    skip: !POSIX || (typeof process.getuid === 'function' && process.getuid() === 0)
      ? 'needs POSIX non-root permission enforcement'
      : false,
  }, async () => {
    const temp = await makeTempDir()
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')
    try {
      await chmod(temp.dir, 0o500)
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
      const startedAt = Date.now()
      await assert.rejects(
        () => acquireStateLock(join(temp.dir, '.state.lock'), 300, 15_000),
        (error: unknown) => {
          const code = (error as NodeJS.ErrnoException | undefined)?.code
          return code === 'EACCES' || code === 'EPERM'
        },
      )
      assert.ok(Date.now() - startedAt < 1_500, 'the lock timeout must bound persistent permission retries')
    } finally {
      if (platform !== undefined) Object.defineProperty(process, 'platform', platform)
      await chmod(temp.dir, 0o700).catch(() => undefined)
      await temp.cleanup()
    }
  })

  it('serializes concurrent openers when they all see the same dead-owner lock', async () => {
    const deadPid = await exitedPid()
    for (let round = 0; round < 8; round += 1) {
      const temp = await makeTempDir()
      try {
        await writeFile(
          join(temp.dir, '.state.lock'),
          JSON.stringify({ pid: deadPid, at: Date.now() }),
          { mode: 0o600 },
        )
        const stores = await Promise.all(Array.from({ length: 4 }, () => MeshStore.open({
          home: temp.dir,
          lockTimeoutMs: 2_000,
          staleLockMs: 15_000,
        })))
        try {
          const ids = new Set(stores.map(store => store.getIdentity().deviceId))
          assert.equal(ids.size, 1, `round ${round}: every concurrent opener must adopt one identity`)
        } finally {
          await Promise.all(stores.map(store => store.close()))
        }
      } finally {
        await temp.cleanup()
      }
    }
  })
})
