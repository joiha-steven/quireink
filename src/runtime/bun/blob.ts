// Bun's binary store: the local filesystem — the self-host / Docker store. Provides the IO
// surface the storage facade (`media/blob.ts`) expects, writing files straight to a mounted
// directory (STORAGE_LOCAL_DIR, default ./uploads). Behind `@/runtime/impl/blob` (ADR 0066;
// Cloudflare's is R2), reached through a dynamic import() so node:fs never lands in a client
// bundle. SERVER-ONLY.
//
// Files are served back over HTTP by app/uploads/[...path]/route.ts under the
// `/uploads` prefix, which is the same prefix blob.ts uses to build public URLs.

import { promises as fs, createReadStream, mkdirSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { Readable } from 'node:stream'
import path from 'node:path'

// `@/env` and nothing more. `media/limits.ts` holds the same ceiling narrowed by the owner's
// settings, and importing THAT here would pull `content/settings.ts` — which imports the
// storage facade — into the driver underneath it, for one number that comes from the
// environment either way.
import { readEnv } from '@/env'
import type { BlobPort } from '@/runtime/ports'
import { isReservedBlobPath } from '@/runtime/blob-reserved'

// Read at USE, not at import. In the Docker image cwd is /app, so the default maps to
// /app/uploads — mount a volume there to persist binaries across deploys.
//
// It was a module-level `const`, which made the value depend on WHEN this file was first
// imported. That is invisible in production, where the environment is set before anything
// loads, and it silently broke a test: `bun test` shares one module registry across files, so
// a suite that set `STORAGE_LOCAL_DIR` and then imported this got whatever an earlier file
// had already frozen in — and wrote its fixtures into the repository's own uploads directory.
// A getenv per file operation is noise next to the I/O it precedes.
const storeDir = (): string => path.resolve(process.env.STORAGE_LOCAL_DIR || './uploads')

/**
 * Create the store if it is not there yet. Called at boot.
 *
 * A fresh install has no `uploads/` until something is uploaded, and `/api/health` checks
 * that the directory is WRITABLE — so a brand-new instance answered 503 and a reverse proxy
 * in front of it would refuse to route to it, before anyone had done anything wrong. CI
 * caught this on a clean checkout; every developer machine already had the directory from
 * the first time it ran.
 *
 * Read-only rather than throwing: a read-only mount is a real deployment, and the health
 * probe is the right place to report it.
 */
export function ensureBlobStore(): void {
  try {
    mkdirSync(storeDir(), { recursive: true })
  } catch {
    /* health reports it */
  }
}

// Confine every pathname under the store directory — a stored ref like `media/x.webp` must never
// escape via `..` into the rest of the container filesystem.
//
// No `:` anywhere: on Windows `themes::$INDEX_ALLOCATION/x` names the `themes` directory through
// an NTFS stream, which walked past the reserved-prefix check above. No path the store writes
// carries one.
export function resolveSafe(pathname: string): string {
  if (pathname.includes(':') || isReservedBlobPath(pathname)) throw new Error(`Invalid blob path: ${pathname}`)
  const base = storeDir()
  const abs = path.resolve(base, pathname)
  if (abs !== base && !abs.startsWith(base + path.sep)) throw new Error(`Invalid blob path: ${pathname}`)
  // Asked again of the path as RESOLVED: `media/../private/x` is `private/x` by the time it is opened.
  if (isReservedBlobPath(path.relative(base, abs).split(path.sep).join('/'))) throw new Error(`Invalid blob path: ${pathname}`)
  return abs
}

// Write a binary and return its store-relative public URL. `exclusive` uses an
// O_EXCL write (flag 'wx') that FAILS with EEXIST if the file already exists —
// the atomic gate that lets two concurrent uploads racing for the same name never
// overwrite each other (the loser retries a fresh name). Derivatives (thumb/variants)
// write without it, so a re-run harmlessly overwrites its own identical bytes.
//
// It also enforces the DEPLOYMENT'S upload ceiling, because this is the one function every
// stored byte passes through: the media library, attachments, icons, fonts, the derived
// variants, and the MCP tool that rehosts an image from a URL. A route that forgets to check
// still cannot write past it. The routes check first anyway — `media/limits.ts` explains why
// both — and what reaches here is either a caller that did not, or a size the owner's
// settings permitted and the operator's did not.
//
// The ceiling read here is the ENVIRONMENT'S, not the owner's: `content/settings.ts` imports
// the storage facade, so reading settings from the driver would close a cycle, and the driver
// has to keep working during a seed or a restore when there may be no settings row at all.
export async function put(
  pathname: string,
  body: ArrayBuffer | Buffer,
  opts?: { exclusive?: boolean },
): Promise<string> {
  const abs = resolveSafe(pathname)
  const ceiling = readEnv().maxUploadBytes
  if (ceiling > 0 && body.byteLength > ceiling) {
    throw new Error(
      `Blob too large: ${body.byteLength} bytes for ${pathname} exceeds MAX_UPLOAD_MB (${ceiling} bytes)`,
    )
  }
  await fs.mkdir(path.dirname(abs), { recursive: true })
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body)
  if (opts?.exclusive) {
    await fs.writeFile(abs, buf, { flag: 'wx' })
    return `/uploads/${pathname}`
  }
  // An overwrite goes through a temporary file and a rename. A plain `writeFile` truncates and
  // then writes, and these files are served `immutable` for a year: a reader or an edge that
  // fetched one mid-rewrite kept a truncated copy for that long (2026-09-30). A rename within
  // one directory swaps the whole file or nothing.
  const part = `${abs}.${randomBytes(6).toString('hex')}.part`
  try {
    await fs.writeFile(part, buf)
    await fs.rename(part, abs)
  } catch (error) {
    await fs.rm(part, { force: true }).catch(() => { /* already gone */ })
    throw error
  }
  return `/uploads/${pathname}`
}

// Read a binary back (used by backup + small whole-file reads).
export function read(pathname: string): Promise<Buffer> {
  return fs.readFile(resolveSafe(pathname))
}

// Size of a stored binary (throws when missing) — the serving route needs it for
// Content-Length and byte-range bounds.
export async function statSize(pathname: string): Promise<number> {
  const s = await fs.stat(resolveSafe(pathname))
  if (!s.isFile()) throw new Error(`Not a file: ${pathname}`)
  return s.size
}

// Stream a stored binary (optionally a byte range, inclusive bounds) as a web
// ReadableStream — the serving route pipes this straight into the Response so a
// large video never sits fully in memory the way read() would put it there.
export function stream(pathname: string, range?: { start: number; end: number }): ReadableStream {
  const rs = createReadStream(resolveSafe(pathname), range)
  // Through `unknown`: node:stream/web and the DOM both declare a ReadableStream and the
  // two are not assignable to each other. The server project has no DOM lib so the direct
  // cast compiled there, and only failed once the admin project — which does have DOM —
  // started following this file through a type import.
  return Readable.toWeb(rs) as unknown as ReadableStream
}

// Delete a binary. No-op when missing.
export async function del(pathname: string): Promise<void> {
  await fs.rm(resolveSafe(pathname), { force: true })
}

// List every stored binary (pathname + size), walking the directory tree.
/**
 * Every blob, or every blob under `under` — a directory name from this codebase's own
 * constants, never a request's. The whole store is walked only by the callers that need all of it.
 */
export async function list(under = ''): Promise<{ pathname: string; size: number }[]> {
  const out: { pathname: string; size: number }[] = []
  const walk = async (dir: string, base: string): Promise<void> => {
    let entries
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      return // dir does not exist yet → no blobs
    }
    for (const e of entries) {
      const abs = path.join(dir, e.name)
      const rel = base ? `${base}/${e.name}` : e.name
      if (isReservedBlobPath(rel)) continue
      if (e.isDirectory()) await walk(abs, rel)
      else {
        const { size } = await fs.stat(abs)
        out.push({ pathname: rel, size })
      }
    }
  }
  await walk(under ? path.join(storeDir(), under) : storeDir(), under)
  return out
}

/**
 * WRITABLE, not merely present: a full disk or a read-only mount is exactly the failure a health
 * probe exists to catch, and both pass an existence check. (Was inline in `web/admin/ops.ts`.)
 */
export async function storageWritable(): Promise<boolean> {
  try {
    await fs.access(path.resolve(process.env.STORAGE_LOCAL_DIR || './uploads'), (await import('node:fs')).constants.W_OK)
    return true
  } catch {
    return false
  }
}

// The contract, checked here so a missing or mistyped export fails to compile on this side.
void ({ ensureBlobStore, put, read, statSize, stream, del, list, storageWritable } satisfies BlobPort)
