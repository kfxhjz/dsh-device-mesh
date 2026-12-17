/**
 * Browse fallback for DSH's directory-picker RPC.
 *
 * A DSH host normally chooses one directory-picker backend at boot. On a
 * desktop host with a display that choice is the native OS chooser, which opens
 * on the daemon's physical display and is therefore unusable from a remote
 * controller. The portal serves the embedded remote page with DSH's in-app
 * (browse) client flow instead. When the Host mounted the native capability,
 * the browse RPC verbs still need a listing implementation; this module makes
 * only those two verbs fall back to Node's filesystem. The native `pick` verb
 * and local pages keep their existing backend.
 *
 * The bridge is intentionally additive: when the Host already mounted the
 * browse capability, the original controller methods are called unchanged.
 */
import { mkdir, readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, posix, resolve, win32 } from 'node:path'

import { getHostService } from './config.ts'
import type { HostContextLike } from './config.ts'

/** Matches DSH's default complete-result bound for one directory level. */
export const MAX_DIRECTORY_ENTRIES = 1_000

export interface DirectoryEntry {
  readonly name: string
  readonly path: string
  readonly hidden: boolean
}

export interface DirectoryListing {
  readonly path: string
  readonly home: string
  readonly crumbs: readonly DirectoryEntry[]
  readonly entries: readonly DirectoryEntry[]
  readonly truncated: boolean
}

interface DirectoryPickerCapabilityLike {
  readonly kind?: string
}

interface DirectoryPickerServiceLike {
  capability?: () => DirectoryPickerCapabilityLike
}

interface DirectoryPickerControllerLike {
  list?: (path?: string, signal?: AbortSignal) => Promise<unknown>
  createDirectory?: (path: string, name: string) => Promise<string>
  [key: symbol]: unknown
}

const INSTALLED = Symbol.for('dsh-device-mesh.directory-picker-browse-fallback')

function fullyQualified(path: string, platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'win32'
    ? win32.isAbsolute(path) && /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/]+[\\/]+[^\\/]+)/u.test(path)
    : posix.isAbsolute(path)
}

function ancestry(target: string): DirectoryEntry[] {
  const crumbs: DirectoryEntry[] = []
  let current = target
  for (;;) {
    const parent = dirname(current)
    crumbs.unshift({ name: parent === current ? current : basename(current), path: current, hidden: false })
    if (parent === current) return crumbs
    current = parent
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * List the child directories of one fully qualified path, plus breadcrumbs.
 * Symlinks are followed only to decide whether the target is a directory;
 * unreadable/broken links disappear from the list as in DSH's browse backend.
 */
export async function listDirectories(path?: string, signal?: AbortSignal): Promise<DirectoryListing> {
  const home = homedir()
  signal?.throwIfAborted()
  if (path !== undefined && !fullyQualified(path)) {
    throw new Error(`cannot list "${path}": not a fully qualified path`)
  }
  const target = resolve(path ?? home)
  let dirents
  try {
    dirents = await readdir(target, { withFileTypes: true })
  } catch (error: unknown) {
    throw new Error(`cannot list ${target}: ${messageOf(error)}`)
  }
  const candidates: Array<{ name: string; isDirectory: boolean; isSymbolicLink: boolean }> = []
  for (const dirent of dirents) {
    if (!dirent.isDirectory() && !dirent.isSymbolicLink()) continue
    candidates.push({
      name: dirent.name,
      isDirectory: dirent.isDirectory(),
      isSymbolicLink: dirent.isSymbolicLink(),
    })
  }
  candidates.sort((left, right) => left.name.localeCompare(right.name))
  const entries: DirectoryEntry[] = []
  let truncated = false
  for (const candidate of candidates) {
    signal?.throwIfAborted()
    let enterable = candidate.isDirectory
    if (!enterable && candidate.isSymbolicLink) {
      try {
        enterable = (await stat(join(target, candidate.name))).isDirectory()
      } catch {
        if (signal?.aborted === true) throw signal.reason
        continue
      }
    }
    if (!enterable) continue
    if (entries.length >= MAX_DIRECTORY_ENTRIES) {
      truncated = true
      break
    }
    entries.push({
      name: candidate.name,
      path: join(target, candidate.name),
      hidden: candidate.name.startsWith('.'),
    })
  }
  return { path: target, home, crumbs: ancestry(target), entries, truncated }
}

/** Create one child directory under an existing fully qualified parent. */
export async function createDirectory(path: string, name: string): Promise<string> {
  if (!fullyQualified(path)) {
    throw new Error(`cannot create under "${path}": not a fully qualified parent path`)
  }
  if (name.trim() === '' || name === '.' || name === '..' || /[/\\]/u.test(name)) {
    throw new Error(`"${name}" is not a single path segment`)
  }
  const parent = resolve(path)
  const target = join(parent, name)
  try {
    await mkdir(target)
    return target
  } catch (error: unknown) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'EEXIST') {
      throw new Error(`${target} already exists`)
    }
    throw new Error(`cannot create ${target}: ${messageOf(error)}`)
  }
}

/**
 * Make the browse RPC verbs usable when the Host mounted the native picker.
 *
 * Only `list` and `createDirectory` are replaced, and only while the mounted
 * capability is not already `browse`. `pick` is left untouched for local pages.
 * @param ctx - Host context carrying the directory-picker services.
 * @returns disposer restoring the original controller methods, or null when
 *   the controller service is not composed in this Host.
 */
export function installDirectoryPickerBrowseFallback(ctx: HostContextLike): (() => void) | null {
  const controller = getHostService(ctx, 'directoryPickerController') as DirectoryPickerControllerLike | undefined
  if (controller === undefined || typeof controller.list !== 'function'
    || typeof controller.createDirectory !== 'function') return null
  if (controller[INSTALLED] === true) return null

  const originalList = controller.list
  const originalCreateDirectory = controller.createDirectory
  const picker = getHostService(ctx, 'directoryPicker') as DirectoryPickerServiceLike | undefined
  const hostServesBrowse = (): boolean => {
    try {
      return picker?.capability?.().kind === 'browse'
    } catch {
      return false
    }
  }
  const list = async function (this: DirectoryPickerControllerLike, path?: string, signal?: AbortSignal): Promise<unknown> {
    if (hostServesBrowse()) return originalList.call(this, path, signal)
    return await listDirectories(path, signal)
  }
  const create = async function (this: DirectoryPickerControllerLike, path: string, name: string): Promise<string> {
    if (hostServesBrowse()) return originalCreateDirectory.call(this, path, name)
    return await createDirectory(path, name)
  }
  controller.list = list
  controller.createDirectory = create
  Object.defineProperty(controller, INSTALLED, { value: true, configurable: true })

  return () => {
    if (controller.list === list) controller.list = originalList
    if (controller.createDirectory === create) controller.createDirectory = originalCreateDirectory
    Reflect.deleteProperty(controller, INSTALLED)
  }
}
