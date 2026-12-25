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

  // Reproduced 2026-12-25: the process killed 50 ms to 800 ms into a backup, six times. Each left
  // a `.part` the size of what it had written, no screen lists one, and nothing ever removed one.
  it('clears a half-written snapshot a killed process left, and leaves a fresh one alone', async () => {
    await chmod(DIR, 0o755)
    const old = join(DIR, 'quire-2026-12-01T000000-scheduled.tar.gz.part')
    const fresh = join(DIR, 'quire-2026-12-25T000000-manual.tar.gz.part')
    await writeFile(old, 'half')
    await writeFile(fresh, 'half, and still being written by another backup')
    const hoursAgo = new Date(Date.now() - 2 * 3_600_000)
    await utimes(old, hoursAgo, hoursAgo)

    await writeKept('quire-2026-12-25.tar.gz', body())
    expect((await readdir(DIR)).sort()).toEqual(['quire-2026-12-25.tar.gz', 'quire-2026-12-25T000000-manual.tar.gz.part'])
    await rm(fresh)
    await rm(join(DIR, 'quire-2026-12-25.tar.gz'))
  })

  it('still writes where it may', async () => {
    await chmod(DIR, 0o755)
    expect(await writeKept('quire-2026-12-25.tar.gz', body())).toBe(14)
    expect(await readdir(DIR)).toEqual(['quire-2026-12-25.tar.gz'])
  })
})
