// A snapshot that cannot be written says where, in words an owner can read.
//
// Reproduced 2026-12-25 with the backups directory made read-only: the scheduled backup's failure
// reached the log and the owner's activity list as "EACCES: permission denied, open '" followed by
// several hundred NUL bytes where Bun 1.3.14 puts the path. grep called the log a binary file.

import { describe, expect, it, afterAll } from 'bun:test'
import { chmod, mkdir, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { writeKept } from '@/runtime/bun/archive'

const DIR = resolve('./.tmp/test-archive-write')
const before = process.env.BACKUP_DIR

afterAll(async () => {
  if (before === undefined) delete process.env.BACKUP_DIR
  else process.env.BACKUP_DIR = before
  await chmod(DIR, 0o755).catch(() => undefined)
  await rm(DIR, { recursive: true, force: true })
})

const body = (): ReadableStream<Uint8Array> => new Response('snapshot bytes').body as ReadableStream<Uint8Array>

describe('writeKept into a directory it may not write to', () => {
  it('fails with the folder named and no control character in the message', async () => {
    await rm(DIR, { recursive: true, force: true })
    await mkdir(DIR, { recursive: true })
    await chmod(DIR, 0o555)
    process.env.BACKUP_DIR = DIR

    const error = await writeKept('quire-2026-12-25.tar.gz', body()).then(() => null, (e: unknown) => e)
    expect(error).toBeInstanceOf(Error)
    const message = (error as Error).message
    expect([...message].filter((ch) => ch.charCodeAt(0) < 32)).toEqual([])
    expect(message).toContain('EACCES')
    // The folder, not the file: the caller names the snapshot (`server/backup.ts`).
    expect(message).toBe(`EACCES: cannot write to ${DIR}`)
    expect(await readdir(DIR)).toEqual([])
  })

  // Bun words the same refusal differently on each system: a kilobyte of NULs where the path
  // belongs on macOS, nothing after "open" on Linux. The sentence is built from the code, never
  // from that wording, so a full disk or a read-only mount names the folder too.
  it('names the folder for any failure of the write, whatever the system calls it', async () => {
    const { writeFailure } = await import('@/runtime/bun/archive')
    const coded = (message: string, code: string): Error => Object.assign(new Error(message), { code })
    for (const [message, code] of [
      ['EACCES: permission denied, open', 'EACCES'],
      [`EACCES: permission denied, open '${'\0'.repeat(64)}'`, 'EACCES'],
      ['ENOSPC: no space left on device, write', 'ENOSPC'],
      ['EROFS: read-only file system, open', 'EROFS'],
    ] as const) {
      const original = coded(message, code)
      const said = writeFailure(original, '/srv/backups')
      expect((said as Error).message).toBe(`${code}: cannot write to /srv/backups`)
      expect((said as Error).cause).toBe(original)
    }
    // Already says where, or says nothing a code could stand for: left as it is.
    const whole = coded("ENOTDIR: not a directory, mkdir '/srv/backups'", 'ENOTDIR')
    expect(writeFailure(whole, '/srv/backups')).toBe(whole)
    const plain = new Error('the stream was cancelled')
    expect(writeFailure(plain, '/srv/backups')).toBe(plain)
  })

  // What is being READ is not the folder's fault: a failure of the archive stream keeps its words.
  it('leaves a failure of the stream it is copying from as it was said', async () => {
    await chmod(DIR, 0o755)
    const broken = Object.assign(new Error("ENOENT: no such file or directory, open '/uploads/gone.jpg'"), { code: 'ENOENT' })
    const stream = new ReadableStream<Uint8Array>({ pull(c) { c.error(broken) } })
    expect(await writeKept('quire-2026-12-25.tar.gz', stream).then(() => null, (e: unknown) => e)).toBe(broken)
    expect(await readdir(DIR)).toEqual([])
  })

  // Reproduced 2026-12-25: the process killed 50 ms to 800 ms into a backup, six times. Each left
  // a `.part` the size of what it had written, no screen lists one, and nothing ever removed one.
  it('clears a half-written snapshot a killed process left, and leaves a fresh one alone', async () => {
    await chmod(DIR, 0o755)
    const old = join(DIR, 'quire-2026-12-01T000000.tar.gz.part')
    const fresh = join(DIR, 'quire-2026-12-25T000000-manual.tar.gz.part')
    await writeFile(old, 'half')
    // Not ours: the folder is the installer's choice and may be shared. Old, and left alone.
    const theirs = join(DIR, 'holiday-video.mkv.part')
    await writeFile(theirs, 'someone else is downloading this')
    await writeFile(fresh, 'half, and still being written by another backup')
    const hoursAgo = new Date(Date.now() - 2 * 3_600_000)
    await utimes(old, hoursAgo, hoursAgo)
    await utimes(theirs, hoursAgo, hoursAgo)

    await writeKept('quire-2026-12-25.tar.gz', body())
    expect((await readdir(DIR)).sort()).toEqual(['holiday-video.mkv.part', 'quire-2026-12-25.tar.gz', 'quire-2026-12-25T000000-manual.tar.gz.part'])
    await rm(fresh)
    await rm(theirs)
    await rm(join(DIR, 'quire-2026-12-25.tar.gz'))
  })

  // Clearing up is a courtesy and the snapshot is the job. A folder that may be written to but
  // not listed (mode 0300) backed up before the sweep existed and failed with it: `EACCES, scandir`.
  it('still writes the snapshot when the folder cannot be listed, and says so once', async () => {
    const { spyOn } = await import('bun:test')
    const warnings = spyOn(console, 'warn').mockImplementation(() => undefined)
    await chmod(DIR, 0o300)
    try {
      expect(await writeKept('quire-2026-12-25.tar.gz', body())).toBe(14)
      expect(warnings.mock.calls.map((call) => String(call[0]).split(':')[0])).toEqual(['[WARN] archive.clearAbandoned'])
    } finally {
      warnings.mockRestore()
      await chmod(DIR, 0o755)
    }
    expect(await readdir(DIR)).toEqual(['quire-2026-12-25.tar.gz'])
    await rm(join(DIR, 'quire-2026-12-25.tar.gz'))
  })

  // A leftover that will not go (here a folder under a snapshot's `.part` name, which a plain
  // remove refuses on every system) cost every later backup too: the sweep ran first and threw.
  it('still writes the snapshot, this time and the next, past a leftover it cannot remove', async () => {
    const { spyOn } = await import('bun:test')
    const { mkdir } = await import('node:fs/promises')
    const stuck = join(DIR, 'quire-2026-12-01T000000.tar.gz.part')
    const gone = join(DIR, 'quire-2026-12-02T000000.tar.gz.part')
    await mkdir(stuck)
    await writeFile(gone, 'half')
    const hoursAgo = new Date(Date.now() - 2 * 3_600_000)
    await utimes(stuck, hoursAgo, hoursAgo)
    await utimes(gone, hoursAgo, hoursAgo)
    const warnings = spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      expect(await writeKept('quire-2026-12-25.tar.gz', body())).toBe(14)
      expect(warnings.mock.calls).toHaveLength(1)
      expect(String(warnings.mock.calls[0]?.[0])).toStartWith('[WARN] archive.clearAbandoned: ')
      // The one that can go still goes: one stuck leftover does not shelter the rest.
      expect((await readdir(DIR)).sort()).toEqual(['quire-2026-12-01T000000.tar.gz.part', 'quire-2026-12-25.tar.gz'])
      expect(await writeKept('quire-2026-12-26.tar.gz', body())).toBe(14)
      expect(warnings.mock.calls).toHaveLength(2)
    } finally {
      warnings.mockRestore()
      await rm(stuck, { recursive: true, force: true })
    }
    await rm(join(DIR, 'quire-2026-12-25.tar.gz'))
    await rm(join(DIR, 'quire-2026-12-26.tar.gz'))
  })

  it('still writes where it may', async () => {
    await chmod(DIR, 0o755)
    expect(await writeKept('quire-2026-12-25.tar.gz', body())).toBe(14)
    expect(await readdir(DIR)).toEqual(['quire-2026-12-25.tar.gz'])
  })
})
