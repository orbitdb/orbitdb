import { deepStrictEqual, strictEqual, throws } from 'assert'
import * as dagCbor from '@ipld/dag-cbor'
import { CID } from 'multiformats/cid'
import { Uint8ArrayList } from 'uint8arraylist'
import { MaxHeadLength, createCborItemScanner, cborItemLength } from '../src/utils/cbor-item-length.js'

const list = (...parts) => new Uint8ArrayList(...parts.map((part) => Uint8Array.from(part)))

const scanChunks = (chunks, maxLength = MaxHeadLength) => {
  const scanner = createCborItemScanner(maxLength)
  const lengths = []
  for (const chunk of chunks) {
    let offset = 0
    while (offset < chunk.byteLength) {
      const result = scanner.advance(chunk, offset)
      offset = result.offset
      if (result.itemLength > 0) {
        lengths.push(result.itemLength)
      }
    }
  }
  return { lengths, pending: scanner.pendingBytes() }
}

const chunkBuffer = (bytes, size) => {
  const chunks = []
  for (let i = 0; i < bytes.byteLength; i += size) {
    chunks.push(bytes.subarray(i, Math.min(i + size, bytes.byteLength)))
  }
  return chunks
}

const concatAll = (...parts) => {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0)
  const merged = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    merged.set(part, offset)
    offset += part.byteLength
  }
  return merged
}

const cid = CID.parse('zdpuAsxVFKAoY6z8LnLsUtTKkGB4deEcXmhyAEbwkefaLsXR6')

const values = [
  0,
  23,
  24,
  255,
  65536,
  Number.MAX_SAFE_INTEGER,
  -1,
  -1000,
  1.5,
  true,
  false,
  null,
  '',
  'a text',
  'x'.repeat(300 * 1024),
  new Uint8Array(0),
  new Uint8Array(70000),
  [],
  [1, [2, [3, []]]],
  {},
  { a: 1, b: { c: [cid, cid], d: 'e' } },
  {
    id: 'log',
    payload: { op: 'PUT', key: null, value: 'from A' },
    next: [cid],
    refs: [cid, cid, cid],
    clock: { id: 'abc', time: 3 },
    v: 2,
    key: 'key',
    identity: 'identity',
    sig: 'sig'
  }
]

describe('cborItemLength and createCborItemScanner', () => {
  it('returns the exact length of whole items of all dag-cbor types', () => {
    for (const value of values) {
      const bytes = dagCbor.encode(value)
      strictEqual(cborItemLength(bytes), bytes.byteLength)
      strictEqual(cborItemLength(new Uint8ArrayList(bytes)), bytes.byteLength)
    }
  })

  it('returns 0 while any byte of an item is missing', () => {
    for (const value of values) {
      const bytes = dagCbor.encode(value)
      const step = Math.max(1, Math.floor(bytes.byteLength / 25))
      for (let length = 0; length < bytes.byteLength; length += step) {
        strictEqual(cborItemLength(bytes.subarray(0, length)), 0)
      }
      strictEqual(cborItemLength(bytes.subarray(0, bytes.byteLength - 1)), 0)
    }
  })

  it('scans 3 heads delivered in 1 chunk', () => {
    const head1 = dagCbor.encode({ ...values[values.length - 1], payload: 'first' })
    const head2 = dagCbor.encode({ ...values[values.length - 1], payload: 'second' })
    const head3 = dagCbor.encode({ ...values[values.length - 1], payload: 'third' })
    const merged = concatAll(head1, head2, head3)

    const { lengths, pending } = scanChunks([merged])
    deepStrictEqual(lengths, [head1.byteLength, head2.byteLength, head3.byteLength])
    strictEqual(pending, 0)
  })

  it('scans a 300 KiB head across multi-chunk boundaries', () => {
    const head = dagCbor.encode({
      ...values[values.length - 1],
      payload: 'y'.repeat(300 * 1024)
    })

    for (const chunkSize of [64 * 1024, 1021, 7]) {
      const { lengths, pending } = scanChunks(chunkBuffer(head, chunkSize))
      deepStrictEqual(lengths, [head.byteLength])
      strictEqual(pending, 0)
    }
  })

  it('handles arbitrary chunk boundaries across headers, strings, and item seams', () => {
    const h1 = dagCbor.encode({ a: 1, b: [cid, 'hello'], c: new Uint8Array(300) })
    const h2 = dagCbor.encode({ big: 'z'.repeat(70000), num: 0x123456789abc })
    const h3 = dagCbor.encode([0, 24, 256, 65536, 1.5, null, true])
    const combined = concatAll(h1, h2, h3)

    // Irregular boundaries splitting 1/2/4/8-byte headers, payloads, and item seams
    const boundaries = [1, 2, 3, 5, 11, 17, 29, h1.byteLength - 1, h1.byteLength + 2, h1.byteLength + 300, h1.byteLength + h2.byteLength, combined.byteLength]
    const chunks = []
    let prev = 0
    for (const end of boundaries) {
      if (end > prev && end <= combined.byteLength) {
        chunks.push(combined.subarray(prev, end))
        prev = end
      }
    }
    if (prev < combined.byteLength) {
      chunks.push(combined.subarray(prev))
    }

    const { lengths, pending } = scanChunks(chunks)
    deepStrictEqual(lengths, [h1.byteLength, h2.byteLength, h3.byteLength])
    strictEqual(pending, 0)

    // Also verify 1-byte chunks across a full entry
    const entryBytes = dagCbor.encode(values[values.length - 1])
    const oneByteResult = scanChunks(chunkBuffer(entryBytes, 1))
    deepStrictEqual(oneByteResult.lengths, [entryBytes.byteLength])
    strictEqual(oneByteResult.pending, 0)
  })

  it('preserves pendingBytes across truncated input until completed', () => {
    const head = dagCbor.encode(values[values.length - 1])
    const scanner = createCborItemScanner()

    const first = scanner.advance(head.subarray(0, head.byteLength - 1))
    strictEqual(first.itemLength, 0)
    strictEqual(scanner.pendingBytes(), head.byteLength - 1)

    const second = scanner.advance(head.subarray(head.byteLength - 1))
    strictEqual(second.itemLength, head.byteLength)
    strictEqual(scanner.pendingBytes(), 0)
  })

  it('reads arguments of 1, 2, 4, and 8 bytes across split headers', () => {
    const headers = [
      new Uint8Array([0x18, 0xff]),
      new Uint8Array([0x19, 0xff, 0xff]),
      new Uint8Array([0x1a, 0xff, 0xff, 0xff, 0xff]),
      new Uint8Array([0x1b, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]),
      new Uint8Array([0xf9, 0x3c, 0x00]),
      new Uint8Array([0xfa, 0x3f, 0x80, 0x00, 0x00]),
      new Uint8Array([0xfb, 0x3f, 0xf8, 0, 0, 0, 0, 0, 0])
    ]

    for (const item of headers) {
      strictEqual(cborItemLength(item), item.byteLength)
      const { lengths, pending } = scanChunks(chunkBuffer(item, 1))
      deepStrictEqual(lengths, [item.byteLength])
      strictEqual(pending, 0)
    }
  })

  it('handles deep 0x81 nesting under 4 MiB without stack overflow', () => {
    const depth = 200 * 1024
    const deep = new Uint8Array(depth + 1)
    deep.fill(0x81, 0, depth)
    deep[depth] = 0x00

    strictEqual(cborItemLength(deep, MaxHeadLength), depth + 1)
    const { lengths, pending } = scanChunks(chunkBuffer(deep, 4096), MaxHeadLength)
    deepStrictEqual(lengths, [depth + 1])
    strictEqual(pending, 0)
  })

  it('scans many small items incrementally in linear time', () => {
    const count = 200000
    const bytes = new Uint8Array(5 + count)
    bytes[0] = 0x9a // 4-byte definite array
    bytes[1] = (count >>> 24) & 0xff
    bytes[2] = (count >>> 16) & 0xff
    bytes[3] = (count >>> 8) & 0xff
    bytes[4] = count & 0xff
    // Remaining 200,000 bytes are 0x00 (unsigned int 0)

    const { lengths, pending } = scanChunks(chunkBuffer(bytes, 16), MaxHeadLength)
    deepStrictEqual(lengths, [bytes.byteLength])
    strictEqual(pending, 0)
  })

  it('rejects items exceeding the 4 MiB limit immediately on header or size overflow', () => {
    // Byte string announcing 4 MiB + 1 bytes total (5-byte header + 4194300 payload)
    throws(
      () => scanChunks([new Uint8Array([0x5a, 0x00, 0x40, 0x00, 0x00])]),
      /exceeds maximum length/
    )
    // Even the first 2 bytes of a 5-byte header announcing >= 16 MiB reject immediately
    throws(
      () => scanChunks([new Uint8Array([0x5a, 0x01])]),
      /exceeds maximum length/
    )
    // Exact 4 MiB item succeeds while 4 MiB + 1 rejects
    const exactHeader = new Uint8Array([0x5a, 0x00, 0x3f, 0xff, 0xfb]) // 5 + (4 MiB - 5) = 4 MiB
    const exactPayload = new Uint8Array(MaxHeadLength - 5)
    const exact = scanChunks([exactHeader, exactPayload])
    deepStrictEqual(exact.lengths, [MaxHeadLength])
    strictEqual(exact.pending, 0)

    throws(
      () => scanChunks([new Uint8Array([0x5a, 0x00, 0x3f, 0xff, 0xfc])]),
      /exceeds maximum length/
    )
    // Giant array or map announced in header rejects immediately
    throws(
      () => scanChunks([new Uint8Array([0x9b, 0, 0, 0, 1, 0, 0, 0, 0])]),
      /exceeds maximum length/
    )
    throws(
      () => scanChunks([new Uint8Array([0xbb, 0, 0, 0, 0, 0x00, 0x20, 0x00, 0x01])]),
      /exceeds maximum length/
    )
    // Unbounded 0x81 nesting past 4 MiB rejects before reading 4 MiB + 1 bytes
    const overDeep = new Uint8Array(MaxHeadLength)
    overDeep.fill(0x81)
    throws(() => scanChunks([overDeep]), /exceeds maximum length/)
  })

  it('throws on indefinite lengths and reserved additional information', () => {
    throws(() => cborItemLength(list([0x1f])), /indefinite/)
    throws(() => cborItemLength(list([0x5f, 0x41, 0x00, 0xff])), /indefinite/)
    throws(() => cborItemLength(list([0x9f, 0x01, 0xff])), /indefinite/)
    throws(() => cborItemLength(list([0x82, 0x01, 0xbf])), /indefinite/)
    throws(() => cborItemLength(list([0xff])), /indefinite/)
    throws(() => cborItemLength(list([0x1c])), /reserved/)
    throws(() => cborItemLength(list([0x5c])), /reserved/)
  })
})
