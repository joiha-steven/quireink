// gzip and gunzip as web stream stages, through `node:zlib` (which both runtimes have) rather
// than `CompressionStream` / `DecompressionStream`.
//
// Measured 2026-10-03, the backup archive of 200,000 analytics events built in one Bun process:
// `CompressionStream('gzip')` added 18 MB of resident memory over zlib's own stream, and on
// 600,000 events 40 MB — it grows with what it is fed, where zlib holds a few MB whatever the
// input. On a 128 MB Durable Object that difference is whether the backup happens.
//
// Each write waits for zlib to take it (`drain`), and zlib is paused while its reader has a chunk
// waiting, so a slow reader at the far end holds the producer back rather than letting its
// output pile up here.
import { createGunzip, createGzip, type Gunzip, type Gzip } from 'node:zlib'

/**
 * A pair and not a `TransformStream`, because a transform has no way to hear that its reader wants
 * more. zlib inflates one written chunk to its end, and with `data` enqueued as it came, half a
 * megabyte of gzip off one socket read sat in the queue as everything it inflated to: 474 MiB of
 * resident memory for 512 MiB of rows, before the tar reader had asked for a block (2026-12-25).
 * Here zlib is paused once the reader has one chunk waiting and resumed when it pulls, and a paused
 * zlib stops taking input, so the hold reaches all the way back to whoever is sending the archive.
 */
function zlibStage(z: Gzip | Gunzip): ReadableWritablePair<Uint8Array, Uint8Array> {
  let failed: Error | null = null
  // The one write or close waiting on zlib, woken by `drain`/`end` — or by an error, which zlib
  // reports INSTEAD of either: a damaged gzip that only waited for `drain` would wait for ever.
  // By `close` too: a reader that went away destroys zlib, which then says neither.
  let waiting: ((error: Error | null) => void) | null = null
  const wake = (error: Error | null): void => {
    const w = waiting
    waiting = null
    w?.(error)
  }
  const wait = (event: 'drain' | 'end'): Promise<void> => new Promise<void>((done, fail) => {
    waiting = (error) => (error ? fail(error) : done())
    z.once(event, () => wake(null))
  })
  // What the reader is told when zlib stops without reaching its end: its own error, or the
  // reason the writer gave up (an upload cut off half-way), so nobody waits on a stream that
  // will never say anything again.
  let out: ReadableStreamDefaultController<Uint8Array> | null = null
  const fail = (error: Error): void => {
    failed ??= error
    try { out?.error(failed) } catch { /* already closed or errored */ }
    wake(failed)
  }
  z.on('error', fail)
  let ended = false
  z.on('close', () => { if (!ended) fail(new Error('gzip: closed before its end')) })
  const readable = new ReadableStream<Uint8Array>({
    start(controller) {
      out = controller
      z.on('data', (chunk: Buffer) => {
        // zlib may still be emptying its buffer after whoever reads this has gone away (a restore
        // that refused the archive half-way): enqueuing then throws inside an event emitter,
        // where nothing can catch it, so the stage stops zlib instead.
        try {
          controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength))
          if ((controller.desiredSize ?? 1) <= 0) z.pause()
        } catch {
          z.destroy()
        }
      })
      // Closed before `close` is heard, so a whole stream never reads as one that failed.
      z.on('end', () => {
        ended = true
        try { controller.close() } catch { /* the reader left first */ }
      })
    },
    pull() { z.resume() },
    cancel() { z.destroy() },
  })
  const writable = new WritableStream<Uint8Array>({
    async write(chunk) {
      if (failed) throw failed
      if (!z.write(chunk)) await wait('drain')
      if (failed) throw failed
    },
    async close() {
      if (failed) throw failed
      const ended = wait('end')
      z.end()
      await ended
    },
    abort(reason) {
      fail(reason instanceof Error ? reason : new Error('gzip: the writer gave up'))
      z.destroy()
    },
  })
  return { readable, writable }
}

export const gzipStage = (): ReadableWritablePair<Uint8Array, Uint8Array> => zlibStage(createGzip())

/** A damaged or truncated gzip fails the stream with zlib's own error. */
export const gunzipStage = (): ReadableWritablePair<Uint8Array, Uint8Array> => zlibStage(createGunzip())
