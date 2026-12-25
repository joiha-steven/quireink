// The gunzip stage holds back an inflate its reader has not asked for.
import { describe, expect, it } from 'bun:test'
import { gzipSync } from 'node:zlib'
import { gunzipStage, gzipStage } from '@/server/gzip'

const MiB = 1024 * 1024

/** `work`, or a plain failure after `ms`: a stage that never settles must turn a test red, not hang it. */
const within = <T>(ms: number, work: Promise<T>): Promise<T> => Promise.race([
  work,
  new Promise<never>((_, fail) => setTimeout(() => fail(new Error(`still waiting after ${ms} ms`)), ms)),
])

describe('the gunzip stage', () => {
  it('does not hold what one chunk inflates to: 256 MiB arriving as one 260 KB chunk, read slowly', async () => {
    // Half a megabyte of gzip is one read off a socket, and it was inflated whole into the stage's
    // queue before the tar reader had asked for a block: 474 MiB of resident memory for 512 MiB.
    const gz = gzipSync(Buffer.alloc(256 * MiB, 0x61))
    const source = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(gz); c.close() } })
    Bun.gc(true)
    const base = process.memoryUsage().rss
    let peak = base
    let got = 0
    let reads = 0
    const reader = source.pipeThrough(gunzipStage()).getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      got += value.length
      // A reader slower than inflate, as a loader writing rows is.
      if (++reads % 8 === 0) await new Promise((r) => setTimeout(r, 1))
      peak = Math.max(peak, process.memoryUsage().rss)
    }
    expect(got).toBe(256 * MiB)
    expect(Math.round((peak - base) / MiB)).toBeLessThan(64)
  }, 60_000)

  it('still round-trips, and a reader that leaves stops the writer instead of hanging it', async () => {
    const text = new TextEncoder().encode('one line of a backup\n'.repeat(50_000))
    const packed = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(text); c.close() } }).pipeThrough(gzipStage())
    const back = new Uint8Array(await new Response(packed.pipeThrough(gunzipStage())).arrayBuffer())
    expect(Buffer.from(back).equals(Buffer.from(text))).toBe(true)

    const gz = gzipSync(Buffer.alloc(32 * MiB, 0x61))
    const reader = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(gz); c.close() } }).pipeThrough(gunzipStage()).getReader()
    await reader.read()
    await reader.cancel()

    const damaged = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(gzipSync(text).subarray(0, 400)); c.close() } })
    await expect(within(5_000, new Response(damaged.pipeThrough(gunzipStage())).arrayBuffer())).rejects.toThrow(/unexpected end of file/)
  }, 30_000)
})

describe('a source that fails half-way', () => {
  it('fails the reader with the same error instead of leaving it waiting', async () => {
    // An upload cut off mid-archive: the load behind this stage has rows in and must hear about it,
    // or it holds the empty blog for ever with half a backup in it.
    const gz = gzipSync(crypto.getRandomValues(new Uint8Array(60_000)))
    const source = new ReadableStream<Uint8Array>({
      start(c) { c.enqueue(gz.subarray(0, 30_000)) },
      pull(c) { c.error(new Error('the client went away')) },
    })
    const reader = source.pipeThrough(gunzipStage()).getReader()
    const read = (async () => { for (;;) if ((await reader.read()).done) return 'ended' })()
    await expect(within(2_000, read)).rejects.toThrow('the client went away')
  }, 5_000)
})
