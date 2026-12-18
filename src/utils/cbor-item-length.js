// Default limit of a libp2p stream read buffer and a bitswap message.
const MaxHeadLength = 4 * 1024 * 1024 // 4 MiB
const MaxNestingDepth = 256

const PHASE_INITIAL = 0
const PHASE_ARGUMENT = 1
const PHASE_SKIP = 2

/**
 * Creates a resumable, iterative dag-cbor item boundary scanner.
 *
 * dag-cbor uses definite lengths only, so each item's length is determined by
 * its headers without decoding values. State (bytes read so far, remaining
 * items, pending header argument bytes, and string payload bytes to skip) is
 * preserved across chunks so scanning stays O(n) in total bytes and O(1) in
 * call-stack depth.
 *
 * @param {number} [maxLength=MaxHeadLength] Maximum allowed byte length for a single item.
 * @param {number} [maxDepth=MaxNestingDepth] Maximum allowed container/tag nesting depth.
 * @return {Object} Scanner with `advance(chunk, offset)` and `pendingBytes()`.
 * @private
 */
const createCborItemScanner = (maxLength = MaxHeadLength, maxDepth = MaxNestingDepth) => {
  if (typeof maxLength !== 'number' || Number.isNaN(maxLength) || maxLength < 0) {
    throw new RangeError(`Invalid maxLength: ${maxLength}`)
  }
  if (typeof maxDepth !== 'number' || Number.isNaN(maxDepth) || maxDepth < 0) {
    throw new RangeError(`Invalid maxDepth: ${maxDepth}`)
  }

  const maxBigInt = Number.isFinite(maxLength) ? BigInt(Math.floor(maxLength)) : null

  let phase = PHASE_INITIAL
  let itemBytes = 0
  let remaining = 1
  let stack = [1]
  let pendingMajor = 0
  let argRemaining = 0
  let argValue = 0n
  let skipRemaining = 0

  const reset = () => {
    phase = PHASE_INITIAL
    itemBytes = 0
    remaining = 1
    stack = [1]
    pendingMajor = 0
    argRemaining = 0
    argValue = 0n
    skipRemaining = 0
  }

  const assertWithinLimit = (extraBytes = 0n, extraItems = 0) => {
    if (maxBigInt === null) {
      return
    }
    // Every remaining item occupies at least 1 byte on the wire.
    const minTotal = BigInt(itemBytes + argRemaining + remaining + extraItems) + extraBytes
    if (minTotal > maxBigInt) {
      throw new Error(`CBOR item exceeds maximum length of ${maxLength} bytes`)
    }
  }

  const assertPendingArgumentLimit = () => {
    if (pendingMajor < 2 || pendingMajor > 5) {
      return
    }
    const factor = pendingMajor === 5 ? 2n : 1n
    const minArg = argValue << BigInt(argRemaining * 8)
    // Current sub-item is already counted in `remaining`, so subtract 1.
    assertWithinLimit(minArg * factor, -1)
  }

  const popCompletedFrames = () => {
    while (stack.length > 0 && stack[stack.length - 1] === 0) {
      stack.pop()
    }
  }

  const checkDepthLimit = () => {
    // Root slot sits at stack[0]; opening a non-empty container or tag pushes at stack[stack.length].
    if (Number.isFinite(maxDepth) && stack.length > maxDepth) {
      throw new Error(`CBOR item exceeds maximum nesting depth of ${maxDepth}`)
    }
  }

  const finishHeader = () => {
    remaining--
    stack[stack.length - 1]--

    if (pendingMajor === 2 || pendingMajor === 3) {
      assertWithinLimit(argValue)
      if (maxBigInt === null && argValue > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new Error(`CBOR string length exceeds safe integer range: ${argValue}`)
      }
      skipRemaining = Number(argValue)
      if (skipRemaining > 0) {
        popCompletedFrames()
        phase = PHASE_SKIP
        return
      }
    } else if (pendingMajor === 4 || pendingMajor === 5) {
      const factor = pendingMajor === 5 ? 2n : 1n
      const count = argValue * factor
      assertWithinLimit(count)
      if (maxBigInt === null && count > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new Error(`CBOR container item count exceeds safe integer range: ${count}`)
      }
      if (count > 0n) {
        checkDepthLimit()
        const itemCount = Number(count)
        stack.push(itemCount)
        remaining += itemCount
      }
    } else if (pendingMajor === 6) {
      remaining++
      assertWithinLimit()
      checkDepthLimit()
      stack.push(1)
    }

    popCompletedFrames()
    phase = PHASE_INITIAL
  }

  const completeIfDone = (offset) => {
    if (stack.length === 0 && phase === PHASE_INITIAL) {
      const itemLength = itemBytes
      reset()
      return { itemLength, offset }
    }
    return null
  }

  const advance = (chunk, offset = 0) => {
    while (offset < chunk.byteLength) {
      if (phase === PHASE_SKIP) {
        const take = Math.min(skipRemaining, chunk.byteLength - offset)
        offset += take
        itemBytes += take
        skipRemaining -= take
        if (skipRemaining === 0) {
          phase = PHASE_INITIAL
          const done = completeIfDone(offset)
          if (done) {
            return done
          }
        }
        continue
      }

      if (phase === PHASE_ARGUMENT) {
        const take = Math.min(argRemaining, chunk.byteLength - offset)
        for (let i = 0; i < take; i++) {
          argValue = (argValue << 8n) | BigInt(chunk[offset++])
        }
        itemBytes += take
        argRemaining -= take
        assertPendingArgumentLimit()
        if (argRemaining === 0) {
          finishHeader()
          const done = completeIfDone(offset)
          if (done) {
            return done
          }
        }
        continue
      }

      const initial = chunk[offset++]
      itemBytes++
      const major = initial >> 5
      const info = initial & 0x1f

      if (info === 31) {
        throw new Error('CBOR decode error: indefinite length is not allowed in dag-cbor')
      }
      if (info > 27) {
        throw new Error('CBOR decode error: reserved additional information ' + info)
      }

      pendingMajor = major
      argRemaining = info < 24 ? 0 : 1 << (info - 24)
      // Current sub-item header still needs argRemaining bytes; a tag also adds 1 child item.
      assertWithinLimit(0n, major === 6 ? 0 : -1)

      if (argRemaining === 0) {
        argValue = BigInt(info)
        finishHeader()
        const done = completeIfDone(offset)
        if (done) {
          return done
        }
      } else {
        argValue = 0n
        phase = PHASE_ARGUMENT
      }
    }

    return { itemLength: 0, offset }
  }

  const pendingBytes = () => itemBytes

  return {
    advance,
    pendingBytes
  }
}

/**
 * Returns the length in bytes of the first dag-cbor item in `bytes`,
 * or 0 if `bytes` does not yet hold a complete item.
 *
 * @param {Uint8Array|Uint8ArrayList} bytes
 * @param {number} [maxLength=MaxHeadLength]
 * @param {number} [maxDepth=MaxNestingDepth]
 * @return {number}
 * @private
 */
const cborItemLength = (bytes, maxLength = MaxHeadLength, maxDepth = MaxNestingDepth) => {
  const scanner = createCborItemScanner(maxLength, maxDepth)
  const chunks = bytes instanceof Uint8Array ? [bytes] : bytes
  for (const chunk of chunks) {
    if (chunk.byteLength === 0) {
      continue
    }
    const { itemLength } = scanner.advance(chunk, 0)
    if (itemLength > 0) {
      return itemLength
    }
  }
  return 0
}

export {
  MaxHeadLength,
  MaxNestingDepth,
  createCborItemScanner,
  cborItemLength
}
