import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import test from 'node:test'

import {
  createDirectory,
  installDirectoryPickerBrowseFallback,
  listDirectories,
  MAX_DIRECTORY_ENTRIES,
} from '../../src/host/directory-picker-bridge.ts'

test('listDirectories returns sorted child directories, hidden flags and breadcrumbs', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dm-picker-'))
  t.after(async () => { await rm(root, { recursive: true, force: true }) })
  await mkdir(join(root, 'zeta'))
  await mkdir(join(root, 'alpha'))
  await mkdir(join(root, '.hidden'))
  await writeFile(join(root, 'README.md'), 'not a directory')

  const listing = await listDirectories(root)
  assert.equal(listing.path, root)
  assert.equal(listing.home.length > 0, true)
  assert.deepEqual(listing.entries.map(entry => entry.name), ['.hidden', 'alpha', 'zeta'])
  assert.deepEqual(listing.entries.map(entry => entry.hidden), [true, false, false])
  assert.equal(listing.entries[0]?.path, join(root, '.hidden'))
  assert.equal(listing.crumbs.at(-1)?.path, root)
  assert.equal(listing.crumbs.at(-1)?.name, basename(root))
  assert.equal(listing.truncated, false)
  assert.equal(MAX_DIRECTORY_ENTRIES > 0, true)
})

test('createDirectory creates one child and rejects bad names and duplicates', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dm-picker-create-'))
  t.after(async () => { await rm(root, { recursive: true, force: true }) })

  const created = await createDirectory(root, 'new-folder')
  assert.equal(created, join(root, 'new-folder'))
  await assert.rejects(() => createDirectory(root, 'new-folder'), /already exists/u)
  await assert.rejects(() => createDirectory(root, '../escape'), /single path segment/u)
  await assert.rejects(() => createDirectory(root, ''), /single path segment/u)
  await assert.rejects(() => listDirectories('relative/path'), /fully qualified path/u)
})

test('installs browse RPC fallback only while the mounted capability is native', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dm-picker-bridge-'))
  t.after(async () => { await rm(root, { recursive: true, force: true }) })
  const originalList = async function (): Promise<unknown> { return 'original-list' }
  const originalCreate = async function (): Promise<string> { return 'original-create' }
  const controller: Record<PropertyKey, unknown> = {
    list: originalList,
    createDirectory: originalCreate,
  }
  let kind = 'native'
  const ctx = {
    get: (name: string) => {
      if (name === 'directoryPickerController') return controller
      if (name === 'directoryPicker') return { capability: () => ({ kind }) }
      return undefined
    },
  }
  const restore = installDirectoryPickerBrowseFallback(ctx)
  assert.ok(restore)
  try {
    const listing = await (controller.list as (path: string) => Promise<{ entries: unknown[] }>)(root)
    assert.ok(Array.isArray(listing.entries))
    const created = await (controller.createDirectory as (path: string, name: string) => Promise<string>)(root, 'made')
    assert.equal(created, join(root, 'made'))

    kind = 'browse'
    assert.equal(await (controller.list as () => Promise<unknown>)?.(), 'original-list')
    assert.equal(await (controller.createDirectory as () => Promise<unknown>)(), 'original-create')
  } finally {
    restore()
  }
  assert.equal(controller.list, originalList)
  assert.equal(controller.createDirectory, originalCreate)
})
