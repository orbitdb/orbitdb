import { deepStrictEqual, strictEqual, notStrictEqual } from 'assert'
import { rimraf } from 'rimraf'
import { copy } from 'fs-extra'
import Sync from '../src/sync.js'
import { Log, Entry, Identities, KeyStore } from '../src/index.js'
import connectPeers from './utils/connect-nodes.js'
import waitFor from './utils/wait-for.js'
import testKeysPath from './fixtures/test-keys-path.js'
import LRUStorage from '../src/storage/lru.js'
import IPFSBlockStorage from '../src/storage/ipfs-block.js'
import ComposedStorage from '../src/storage/composed.js'
import createHelia from './utils/create-helia.js'
import pathJoin from '../src/utils/path-join.js'
import { MaxNestingDepth } from '../src/utils/cbor-item-length.js'

const keysPath = './testkeys'

describe('Sync protocol', function () {
  this.timeout(10000)

  let ipfs1, ipfs2
  let keystore
  let identities
  let testIdentity1, testIdentity2
  let peerId1, peerId2

  before(async () => {
    [ipfs1, ipfs2] = await Promise.all([createHelia(), createHelia()])

    peerId1 = ipfs1.libp2p.peerId
    peerId2 = ipfs2.libp2p.peerId

    await connectPeers(ipfs1, ipfs2)

    await copy(testKeysPath, keysPath)
    keystore = await KeyStore({ path: keysPath })
    identities = await Identities({ keystore })
    testIdentity1 = await identities.createIdentity({ id: 'userA' })
    testIdentity2 = await identities.createIdentity({ id: 'userB' })
  })

  after(async () => {
    await ipfs1.stop()
    await ipfs2.stop()
    await rimraf('./ipfs1')
    await rimraf('./ipfs2')
    if (keystore) {
      await keystore.close()
    }
    await rimraf(keysPath)
  })

  describe('Creating an instance', () => {
    let sync
    let log

    before(async () => {
      log = await Log(testIdentity1)
      sync = await Sync({ ipfs: ipfs1, log })
    })

    after(async () => {
      if (sync) {
        await sync.stop()
      }
      if (log) {
        await log.close()
      }
    })

    it('creates an instance', async () => {
      notStrictEqual(sync, undefined)
    })

    it('has an add function', async () => {
      notStrictEqual(sync.add, undefined)
      strictEqual(typeof sync.add, 'function')
    })

    it('has a start function', async () => {
      notStrictEqual(sync.start, undefined)
      strictEqual(typeof sync.stop, 'function')
    })

    it('has a stop function', async () => {
      notStrictEqual(sync.stop, undefined)
      strictEqual(typeof sync.stop, 'function')
    })

    it('has events', async () => {
      notStrictEqual(sync.events, undefined)
    })

    it('has a set of peers', async () => {
      notStrictEqual(sync.peers, undefined)
      strictEqual(sync.peers instanceof Set, true)
    })
  })

  describe('Params', () => {
    it('throws an error when IPFS is not defined', async () => {
      let err
      try {
        await Sync({})
      } catch (e) {
        err = e.toString()
      }
      strictEqual(err, 'Error: An instance of ipfs is required.')
    })

    it('throws an error when log is not defined', async () => {
      let err
      try {
        await Sync({ ipfs: ipfs1 })
      } catch (e) {
        err = e.toString()
      }
      strictEqual(err, 'Error: An instance of log is required.')
    })
  })

  describe('Syncing automatically', () => {
    let sync1, sync2
    let log1, log2
    let joinEventFired = false
    let syncedEventFired = false
    let syncedHead
    let expectedEntry

    before(async () => {
      const entryStorage1 = await ComposedStorage(
        await LRUStorage({ size: 1000 }),
        await IPFSBlockStorage({ ipfs: ipfs1, pin: true })
      )

      const entryStorage2 = await ComposedStorage(
        await LRUStorage({ size: 1000 }),
        await IPFSBlockStorage({ ipfs: ipfs2, pin: true })
      )

      log1 = await Log(testIdentity1, { logId: 'synclog111', entryStorage: entryStorage1 })
      log2 = await Log(testIdentity2, { logId: 'synclog111', entryStorage: entryStorage2 })

      const onSynced = async (entry) => {
        if (await log2.joinEntry(entry)) {
          syncedHead = entry
          syncedEventFired = true
        }
      }

      const onJoin = (peerId, heads) => {
        joinEventFired = true
      }

      expectedEntry = await log1.append('hello1')

      sync1 = await Sync({ ipfs: ipfs1, log: log1, onSynced: () => {} })
      sync2 = await Sync({ ipfs: ipfs2, log: log2, onSynced })

      sync1.events.on('join', onJoin)
      sync2.events.on('join', onJoin)

      await waitFor(() => joinEventFired && syncedEventFired, () => true)
    })

    after(async () => {
      if (sync1) {
        await sync1.stop()
      }
      if (sync2) {
        await sync2.stop()
      }
      if (log1) {
        await log1.close()
      }
      if (log2) {
        await log2.close()
      }
    })

    it('syncs the head', async () => {
      deepStrictEqual(syncedHead, expectedEntry)
    })

    it('updates the set of connected peers', () => {
      strictEqual(sync2.peers.has(String(peerId1)), true)
      strictEqual(sync1.peers.has(String(peerId2)), true)
    })
  })

  describe('Eventual Consistency', () => {
    let sync1, sync2
    let log1, log2
    let joinEventFired = false
    let syncedHead

    before(async () => {
      const entryStorage1 = await ComposedStorage(
        await LRUStorage({ size: 1000 }),
        await IPFSBlockStorage({ ipfs: ipfs1, pin: true })
      )

      const entryStorage2 = await ComposedStorage(
        await LRUStorage({ size: 1000 }),
        await IPFSBlockStorage({ ipfs: ipfs2, pin: true })
      )

      log1 = await Log(testIdentity1, { logId: 'synclog7', entryStorage: entryStorage1 })
      log2 = await Log(testIdentity2, { logId: 'synclog7', entryStorage: entryStorage2 })

      const onSynced = async (entry) => {
        if (await log2.joinEntry(entry)) {
          syncedHead = entry
        }
      }

      const onJoin = (peerId, heads) => {
        joinEventFired = true
      }

      sync1 = await Sync({ ipfs: ipfs1, log: log1, onSynced: () => {} })
      sync2 = await Sync({ ipfs: ipfs2, log: log2, onSynced })

      sync1.events.on('join', onJoin)
      sync2.events.on('join', onJoin)

      await waitFor(() => joinEventFired, () => true)
    })

    after(async () => {
      if (sync1) {
        await sync1.stop()
      }
      if (sync2) {
        await sync2.stop()
      }
      if (log1) {
        await log1.close()
      }
      if (log2) {
        await log2.close()
      }
    })

    it('is eventually consistent', async () => {
      const e2 = await log1.append('hello2')
      const e3 = await log1.append('hello3')
      const e4 = await log1.append('hello4')
      const expected = await log1.append('hello5')

      await sync1.add(e3)
      await sync1.add(e2)
      await sync1.add(e4)
      await sync1.add(expected)

      await waitFor(() => Entry.isEqual(expected, syncedHead), () => true)

      deepStrictEqual(syncedHead, expected)

      deepStrictEqual(await log1.heads(), await log2.heads())

      const all1 = []
      for await (const item of log1.iterator()) {
        all1.unshift(item)
      }

      const all2 = []
      for await (const item of log2.iterator()) {
        all2.unshift(item)
      }

      deepStrictEqual(all1.map(e => e.payload), [
        'hello2',
        'hello3',
        'hello4',
        'hello5'
      ])

      deepStrictEqual(all1, all2)
    })
  })

  describe('Starting sync manually', () => {
    let sync1, sync2
    let log1, log2
    let syncedEventFired = false
    let syncedHead
    let expectedEntry

    before(async () => {
      log1 = await Log(testIdentity1, { logId: 'synclog1' })
      log2 = await Log(testIdentity2, { logId: 'synclog1' })

      const onSynced = async (entry) => {
        syncedHead = entry
        syncedEventFired = expectedEntry.hash === syncedHead.hash
      }

      sync1 = await Sync({ ipfs: ipfs1, log: log1 })
      sync2 = await Sync({ ipfs: ipfs2, log: log2, onSynced, start: false })

      expectedEntry = await log1.append('hello1')
    })

    after(async () => {
      if (sync1) {
        await sync1.stop()
      }
      if (sync2) {
        await sync2.stop()
      }
      if (log1) {
        await log1.close()
      }
      if (log2) {
        await log2.close()
      }
    })

    it('starts syncing', async () => {
      await sync2.start()

      await waitFor(() => syncedEventFired, () => true)

      strictEqual(syncedEventFired, true)
    })

    it('syncs the correct head', () => {
      deepStrictEqual(syncedHead, expectedEntry)
    })

    it('updates the set of connected peers', () => {
      strictEqual(sync2.peers.has(String(peerId1)), true)
      strictEqual(sync1.peers.has(String(peerId2)), true)
    })
  })

  describe('Stopping sync', () => {
    let sync1, sync2
    let log1, log2
    let syncedEventFired = false
    let leaveEventFired = false
    let syncedHead
    let expectedEntry
    let leavingPeerId

    before(async () => {
      log1 = await Log(testIdentity1, { logId: 'synclog1' })
      log2 = await Log(testIdentity2, { logId: 'synclog1' })

      const onSynced = async (entry) => {
        syncedHead = entry
        if (expectedEntry) {
          syncedEventFired = expectedEntry.hash === syncedHead.hash
        }
      }

      const onLeave = (peerId) => {
        leaveEventFired = true
        leavingPeerId = peerId
      }

      sync1 = await Sync({ ipfs: ipfs1, log: log1 })
      sync2 = await Sync({ ipfs: ipfs2, log: log2, onSynced })

      sync1.events.on('leave', onLeave)

      await sync1.add(await log1.append('hello1'))
      await sync1.add(await log1.append('hello2'))
      await sync1.add(await log1.append('hello3'))
      await sync1.add(await log1.append('hello4'))
      expectedEntry = await log1.append('hello5')
      await sync1.add(expectedEntry)
    })

    after(async () => {
      if (sync1) {
        await sync1.stop()
      }
      if (sync2) {
        await sync2.stop()
      }
      if (log1) {
        await log1.close()
      }
      if (log2) {
        await log2.close()
      }
    })

    it('starts syncing', async () => {
      await waitFor(() => syncedEventFired, () => true)

      strictEqual(syncedEventFired, true)
      deepStrictEqual(syncedHead, expectedEntry)

      strictEqual(sync1.peers.has(String(peerId2)), true)
      strictEqual(sync2.peers.has(String(peerId1)), true)
    })

    it('stops syncing', async () => {
      await sync2.stop()

      await sync1.add(await log1.append('hello6'))
      await sync1.add(await log1.append('hello7'))
      await sync1.add(await log1.append('hello8'))
      await sync1.add(await log1.append('hello9'))
      await sync1.add(await log1.append('hello10'))

      await waitFor(() => leaveEventFired, () => true)

      deepStrictEqual(syncedHead, expectedEntry)
    })

    it('the peerId passed by the \'leave\' event is the expected peer ID', () => {
      strictEqual(String(leavingPeerId), String(peerId2))
    })

    it('updates the set of connected peers', () => {
      strictEqual(sync2.peers.has(String(leavingPeerId)), false)
      strictEqual(sync1.peers.has(String(peerId2)), false)
    })
  })

  describe('Restarting sync after stopping it manually', () => {
    let sync1, sync2
    let log1, log2
    let syncedEventFired = false
    let leaveEventFired = false
    let syncedHead
    let expectedEntry

    before(async () => {
      log1 = await Log(testIdentity1, { logId: 'synclog1' })
      log2 = await Log(testIdentity2, { logId: 'synclog1' })

      const onSynced = async (entry) => {
        if (expectedEntry && !syncedEventFired) {
          syncedHead = entry
          syncedEventFired = expectedEntry.hash === syncedHead.hash
        }
      }

      const onLeave = (peerId) => {
        leaveEventFired = true
      }

      sync1 = await Sync({ ipfs: ipfs1, log: log1 })
      sync2 = await Sync({ ipfs: ipfs2, log: log2, onSynced })

      sync2.events.on('leave', onLeave)

      await sync1.add(await log1.append('hello1'))
      await sync1.add(await log1.append('hello2'))
      await sync1.add(await log1.append('hello3'))
      await sync1.add(await log1.append('hello4'))
      expectedEntry = await log1.append('hello5')
      await sync1.add(expectedEntry)

      await waitFor(() => syncedEventFired, () => true)

      strictEqual(syncedEventFired, true)
      deepStrictEqual(syncedHead, expectedEntry)

      await sync1.stop()

      await waitFor(() => leaveEventFired, () => true)

      strictEqual(leaveEventFired, true)
    })

    after(async () => {
      if (sync1) {
        await sync1.stop()
      }
      if (sync2) {
        await sync2.stop()
      }
      if (log1) {
        await log1.close()
      }
      if (log2) {
        await log2.close()
      }
    })

    it('restarts syncing', async () => {
      await log1.append('hello6')
      await log1.append('hello7')
      await log1.append('hello8')
      await log1.append('hello9')
      expectedEntry = await log1.append('hello10')

      syncedEventFired = false

      await sync1.start()

      await waitFor(() => syncedEventFired, () => true)

      strictEqual(syncedEventFired, true)
      deepStrictEqual(syncedHead, expectedEntry)
    })

    it('updates the set of connected peers', () => {
      strictEqual(sync1.peers.has(String(peerId2)), true)
      strictEqual(sync2.peers.has(String(peerId1)), true)
    })
  })

  describe('Syncing after initial sync', () => {
    let sync1, sync2
    let log1, log2
    let syncedEventFired = false
    let syncedHead
    let expectedEntry

    before(async () => {
      log1 = await Log(testIdentity1, { logId: 'synclog2' })
      log2 = await Log(testIdentity2, { logId: 'synclog2' })

      const onSynced = async (entry) => {
        syncedHead = entry
        if (expectedEntry) {
          syncedEventFired = expectedEntry ? expectedEntry.hash === syncedHead.hash : false
        }
      }

      sync1 = await Sync({ ipfs: ipfs1, log: log1 })
      sync2 = await Sync({ ipfs: ipfs2, log: log2, onSynced })

      await sync1.add(await log1.append('hello1'))
      await sync1.add(await log1.append('hello2'))
      await sync1.add(await log1.append('hello3'))
      await sync1.add(await log1.append('hello4'))
      expectedEntry = await log1.append('hello5')
      await sync1.add(expectedEntry)

      await waitFor(() => syncedEventFired, () => true)

      strictEqual(syncedEventFired, true)
      deepStrictEqual(syncedHead, expectedEntry)
    })

    after(async () => {
      if (sync1) {
        await sync1.stop()
      }
      if (sync2) {
        await sync2.stop()
      }
      if (log1) {
        await log1.close()
      }
      if (log2) {
        await log2.close()
      }

      await ipfs1.stop()
      await ipfs2.stop()
      await ipfs1.start()
      await ipfs2.start()
    })

    it('doesn\'t sync when an entry is added to a log', async () => {
      await log1.append('hello6')
      deepStrictEqual(syncedHead, expectedEntry)
    })

    it('syncs new entries', async () => {
      syncedEventFired = false
      await log1.append('hello7')
      await log1.append('hello8')
      await log1.append('hello9')
      const expectedEntry2 = await log1.append('hello10')
      await sync1.add(expectedEntry2)
      expectedEntry = expectedEntry2
      await waitFor(() => syncedEventFired, () => true)
      deepStrictEqual(syncedHead, expectedEntry2)
    })
  })

  describe('Events', () => {
    let sync1, sync2
    let log1, log2
    let joinEventFired = false
    let leaveEventFired = false
    let receivedHeads = []
    let joiningPeerId
    let leavingPeerId

    before(async () => {
      [ipfs1, ipfs2] = await Promise.all([createHelia(), createHelia()])

      peerId1 = ipfs1.libp2p.peerId
      peerId2 = ipfs2.libp2p.peerId

      await connectPeers(ipfs1, ipfs2)

      log1 = await Log(testIdentity1, { logId: 'synclog3' })
      log2 = await Log(testIdentity2, { logId: 'synclog3' })

      const onJoin = (peerId, heads) => {
        joinEventFired = true
        joiningPeerId = peerId
        receivedHeads = heads
      }

      const onLeave = (peerId) => {
        leaveEventFired = true
        leavingPeerId = peerId
      }

      await log1.append('hello!')

      sync1 = await Sync({ ipfs: ipfs1, log: log1 })
      sync2 = await Sync({ ipfs: ipfs2, log: log2 })
      sync1.events.on('join', onJoin)
      sync1.events.on('leave', onLeave)

      await waitFor(() => joinEventFired, () => true)

      await sync2.stop()

      await waitFor(() => leaveEventFired, () => true)
    })

    after(async () => {
      if (sync1) {
        await sync1.stop()
      }
      if (sync2) {
        await sync2.stop()
      }
      if (log1) {
        await log1.close()
      }
      if (log2) {
        await log2.close()
      }
      await ipfs1.stop()
      await ipfs2.stop()
    })

    it('emits \'join\' event when a peer starts syncing', () => {
      strictEqual(joinEventFired, true)
    })

    it('heads passed by the \'join\' event are the expected heads', () => {
      strictEqual(receivedHeads.length, 1)
      strictEqual(receivedHeads[0].payload, 'hello!')
    })

    it('the peerId passed by the \'join\' event is the expected peer ID', async () => {
      const id = ipfs2.libp2p.peerId
      strictEqual(String(joiningPeerId), String(id))
    })

    it('the peerId passed by the \'leave\' event is the expected peer ID', async () => {
      const id = ipfs2.libp2p.peerId
      strictEqual(String(leavingPeerId), String(id))
    })
  })

  describe('Heads exchange framing', () => {
    let framingIpfs1, framingIpfs2
    const activeCleanups = []

    const headsAddress = (targetLog) => pathJoin('/orbitdb/heads/', targetLog.id)

    const waitUntil = async (predicate, timeoutMs = 5000, description = 'condition') => {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        if (await predicate()) {
          return
        }
        await new Promise((resolve) => setTimeout(resolve, 25))
      }
      throw new Error(`Timed out after ${timeoutMs}ms waiting for ${description}`)
    }

    const headBytesOf = async (sourceLog, payload) => {
      await sourceLog.append(payload)
      const heads = await sourceLog.heads()
      return { hash: heads[0].hash, bytes: await sourceLog.storage.get(heads[0].hash) }
    }

    const recordSync = async (identityId, options = {}) => {
      const targetLog = await Log(await identities.createIdentity({ id: identityId }))
      const decoded = []
      const errors = []
      let joined = false
      const onSynced = 'onSynced' in options
        ? options.onSynced
        : async (entry) => { decoded.push(entry.hash) }
      const recorder = await Sync({
        ipfs: framingIpfs1,
        log: targetLog,
        onSynced
      })
      activeCleanups.push(async () => {
        await recorder.stop()
        await targetLog.close()
      })
      recorder.events.on('error', (error) => errors.push(error))
      recorder.events.on('join', () => { joined = true })
      return { recorder, targetLog, decoded, errors, isJoined: () => joined }
    }

    before(async () => {
      [framingIpfs1, framingIpfs2] = await Promise.all([createHelia(), createHelia()])
      await connectPeers(framingIpfs1, framingIpfs2)
    })

    afterEach(async () => {
      while (activeCleanups.length > 0) {
        const cleanup = activeCleanups.pop()
        await cleanup()
      }
    })

    after(async () => {
      await framingIpfs1.stop()
      await framingIpfs2.stop()
    })

    it('decodes every head when a stream delivers all of them in one chunk', async () => {
      const written = []
      for (let i = 0; i < 3; i++) {
        const sourceLog = await Log(await identities.createIdentity({ id: 'framing-merged-' + i }))
        try {
          written.push(await headBytesOf(sourceLog, { index: i }))
        } finally {
          await sourceLog.close()
        }
      }

      const { targetLog, decoded, errors, isJoined } = await recordSync('framing-merged-receiver')

      const stream = await framingIpfs2.libp2p.dialProtocol(framingIpfs1.libp2p.peerId, headsAddress(targetLog))
      activeCleanups.push(() => stream.close().catch(() => {}))

      const merged = new Uint8Array(written.reduce((sum, entry) => sum + entry.bytes.length, 0))
      let offset = 0
      for (const entry of written) {
        merged.set(entry.bytes, offset)
        offset += entry.bytes.length
      }
      stream.send(merged)
      await stream.close()

      await waitUntil(() => (decoded.length === written.length && isJoined()) || errors.length > 0, 5000, 'merged heads to decode')

      strictEqual(errors.length, 0, errors[0] && errors[0].message)
      strictEqual(isJoined(), true)
      deepStrictEqual(decoded.slice().sort(), written.map((entry) => entry.hash).sort())
    })

    it('decodes a head that a stream splits across chunks', async () => {
      const writerLog = await Log(await identities.createIdentity({ id: 'framing-split-writer' }))
      let written
      try {
        written = await headBytesOf(writerLog, { payload: 'y'.repeat(300 * 1024) })
      } finally {
        await writerLog.close()
      }

      let chunkCount = 0
      const originalHandle = framingIpfs1.libp2p.handle.bind(framingIpfs1.libp2p)
      framingIpfs1.libp2p.handle = (protocol, handler, options) => {
        return originalHandle(protocol, (stream, connection) => {
          const counted = new Proxy(stream, {
            get (target, prop) {
              if (prop === Symbol.asyncIterator) {
                return () => {
                  const iterator = target[Symbol.asyncIterator]()
                  return {
                    async next () {
                      const result = await iterator.next()
                      if (!result.done) {
                        chunkCount++
                      }
                      return result
                    },
                    return: iterator.return ? () => iterator.return() : undefined,
                    throw: iterator.throw ? (err) => iterator.throw(err) : undefined
                  }
                }
              }
              const value = Reflect.get(target, prop, target)
              return typeof value === 'function' ? value.bind(target) : value
            }
          })
          return handler(counted, connection)
        }, options)
      }
      activeCleanups.push(() => { framingIpfs1.libp2p.handle = originalHandle })

      const { targetLog, decoded, errors, isJoined } = await recordSync('framing-split-receiver')

      const stream = await framingIpfs2.libp2p.dialProtocol(framingIpfs1.libp2p.peerId, headsAddress(targetLog))
      activeCleanups.push(() => stream.close().catch(() => {}))

      const chunkSize = 64 * 1024
      for (let i = 0; i < written.bytes.length; i += chunkSize) {
        const previousChunks = chunkCount
        stream.send(written.bytes.subarray(i, Math.min(i + chunkSize, written.bytes.length)))
        await waitUntil(() => chunkCount > previousChunks || errors.length > 0, 5000, `chunk at offset ${i}`)
      }
      await stream.close()

      await waitUntil(() => (decoded.length === 1 && isJoined()) || errors.length > 0, 5000, 'split head to decode')

      strictEqual(errors.length, 0, errors[0] && errors[0].message)
      strictEqual(chunkCount > 1, true, `expected >1 chunk at receiveHeads, got ${chunkCount}`)
      strictEqual(isJoined(), true)
      deepStrictEqual(decoded, [written.hash])
    })

    it('reports an error when the stream ends in the middle of a head', async () => {
      const writerLog = await Log(await identities.createIdentity({ id: 'framing-truncated-writer' }))
      let written
      try {
        written = await headBytesOf(writerLog, { payload: 'truncated' })
      } finally {
        await writerLog.close()
      }

      const { recorder, targetLog, decoded, errors, isJoined } = await recordSync('framing-truncated-receiver')

      const stream = await framingIpfs2.libp2p.dialProtocol(framingIpfs1.libp2p.peerId, headsAddress(targetLog))
      activeCleanups.push(() => stream.close().catch(() => {}))

      stream.send(written.bytes.subarray(0, written.bytes.byteLength - 1))
      await stream.close()

      await waitUntil(() => errors.length > 0, 5000, 'truncated head error')

      strictEqual(errors.length, 1)
      strictEqual(decoded.length, 0)
      strictEqual(isJoined(), false)
      strictEqual(recorder.peers.has(String(framingIpfs2.libp2p.peerId)), false)
    })

    it('rejects a head larger than the 4 MiB limit immediately', async () => {
      const { recorder, targetLog, decoded, errors, isJoined } = await recordSync('framing-oversized-receiver')

      const stream = await framingIpfs2.libp2p.dialProtocol(framingIpfs1.libp2p.peerId, headsAddress(targetLog))
      activeCleanups.push(() => stream.close().catch(() => {}))

      // 5-byte CBOR header announcing a 4 MiB byte string (+5 byte header > 4 MiB)
      stream.send(new Uint8Array([0x5a, 0x00, 0x40, 0x00, 0x00]))

      await waitUntil(() => errors.length > 0, 5000, 'oversized head rejection')

      strictEqual(errors.length, 1)
      strictEqual(decoded.length, 0)
      strictEqual(isJoined(), false)
      strictEqual(recorder.peers.has(String(framingIpfs2.libp2p.peerId)), false)
    })

    it('rejects deeply nested heads exceeding MaxNestingDepth before Entry.decode', async () => {
      let decodeCalls = 0
      const originalDecode = Entry.decode
      Entry.decode = (...args) => {
        decodeCalls++
        return originalDecode(...args)
      }
      activeCleanups.push(() => { Entry.decode = originalDecode })

      const { recorder, targetLog, decoded, errors, isJoined } = await recordSync('framing-deep-nesting-receiver')

      const stream = await framingIpfs2.libp2p.dialProtocol(framingIpfs1.libp2p.peerId, headsAddress(targetLog))
      activeCleanups.push(() => stream.close().catch(() => {}))

      const deep = new Uint8Array(MaxNestingDepth + 2)
      deep.fill(0x81, 0, MaxNestingDepth + 1)
      deep[MaxNestingDepth + 1] = 0x00
      stream.send(deep)

      await waitUntil(() => errors.length > 0, 5000, 'excessive nesting depth rejection')

      strictEqual(errors.length, 1)
      strictEqual(/exceeds maximum nesting depth/.test(errors[0].message), true, errors[0].message)
      strictEqual(decodeCalls, 0)
      strictEqual(decoded.length, 0)
      strictEqual(isJoined(), false)
      strictEqual(recorder.peers.has(String(framingIpfs2.libp2p.peerId)), false)
    })

    it('reports an error for malformed CBOR when onSynced is defined', async () => {
      const { recorder, targetLog, decoded, errors, isJoined } = await recordSync('framing-invalid-onsynced')

      const stream = await framingIpfs2.libp2p.dialProtocol(framingIpfs1.libp2p.peerId, headsAddress(targetLog))
      activeCleanups.push(() => stream.close().catch(() => {}))

      stream.send(new Uint8Array([0x1f, 0x5f]))
      await stream.close()

      await waitUntil(() => errors.length > 0, 5000, 'malformed CBOR error')

      strictEqual(errors.length, 1)
      strictEqual(decoded.length, 0)
      strictEqual(isJoined(), false)
      strictEqual(recorder.peers.has(String(framingIpfs2.libp2p.peerId)), false)
    })

    it('drains and ignores stream bytes when onSynced is undefined', async () => {
      const { recorder, targetLog, errors, isJoined } = await recordSync('framing-unset-onsynced', { onSynced: undefined })

      const stream = await framingIpfs2.libp2p.dialProtocol(framingIpfs1.libp2p.peerId, headsAddress(targetLog))
      activeCleanups.push(() => stream.close().catch(() => {}))

      stream.send(new Uint8Array([0x1f, 0x5f, 0x9f, 0xff, 0xde, 0xad, 0xbe, 0xef]))
      await stream.close()

      await waitUntil(() => isJoined() || errors.length > 0, 5000, 'join with onSynced unset')

      strictEqual(errors.length, 0, errors[0] && errors[0].message)
      strictEqual(isJoined(), true)
      strictEqual(recorder.peers.has(String(framingIpfs2.libp2p.peerId)), true)
    })
  })

  describe('Heads exchange stream cleanup', () => {
    const headCount = 20
    const headSize = 1000
    const malformedHead = new Uint8Array([0xff])

    let localIpfs, remoteIpfs
    let cleanups

    before(async () => {
      [localIpfs, remoteIpfs] = await Promise.all([createHelia(), createHelia()])
      await connectPeers(localIpfs, remoteIpfs)
    })

    after(async () => {
      await localIpfs.stop()
      await remoteIpfs.stop()
    })

    beforeEach(() => {
      cleanups = []
    })

    afterEach(async () => {
      for (const cleanup of cleanups.reverse()) {
        await cleanup()
      }
    })

    // Opens a real libp2p stream and returns both of its ends
    const openStream = async (protocol) => {
      const inbound = new Promise((resolve) => {
        remoteIpfs.libp2p.handle(protocol, (stream) => resolve(stream))
      })
      cleanups.push(() => remoteIpfs.libp2p.unhandle(protocol))
      const local = await localIpfs.libp2p.dialProtocol(remoteIpfs.libp2p.peerId, protocol)
      const remote = await inbound
      cleanups.push(() => {
        local.abort(new Error('test ended'))
        remote.abort(new Error('test ended'))
      })
      return { local, remote }
    }

    // Reads everything the remote end receives
    const readAll = async (stream) => {
      let byteLength = 0
      try {
        for await (const chunk of stream) {
          byteLength += chunk.byteLength
        }
      } catch (error) {
        return { byteLength, error }
      }
      return { byteLength, error: null }
    }

    // Starts Sync with a log whose heads take 5 ms each to read from storage
    const createSync = async (logId, { dialProtocol, get } = {}) => {
      let handler
      const listeners = new Map()
      const pubsub = {
        addEventListener: (name, listener) => listeners.set(name, listener),
        removeEventListener: (name) => listeners.delete(name),
        subscribe: async () => {},
        unsubscribe: async () => {}
      }
      const libp2p = {
        status: 'started',
        services: { pubsub },
        handle: async (protocol, listener) => { handler = listener },
        unhandle: async () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dialProtocol
      }
      const readHead = async () => {
        await new Promise((resolve) => setTimeout(resolve, 5))
        return new Uint8Array(headSize)
      }
      const log = {
        id: logId,
        heads: async () => Array.from({ length: headCount }, (_, i) => ({ hash: `${i}` })),
        storage: { get: get ?? readHead },
        encryption: {}
      }
      const sync = await Sync({ ipfs: { libp2p }, log, onSynced: async () => {} })
      cleanups.push(() => sync.stop())
      const errors = []
      sync.events.on('error', (error) => errors.push(error))
      const changeSubscription = (peerId, subscribe) => listeners.get('subscription-change')({
        detail: { peerId, subscriptions: [{ topic: logId, subscribe }] }
      })
      return { sync, errors, handler, changeSubscription }
    }

    for (const side of ['receiving', 'dialing']) {
      it(`still sends every head when receiving fails on the ${side} side`, async () => {
        const name = `receive-fails-${side}`
        const { local, remote } = await openStream(`/test/${name}`)
        const { sync, errors, handler, changeSubscription } = await createSync(name, {
          dialProtocol: async () => local
        })

        // Send malformed data before Sync starts reading, while the outgoing
        // heads are still being read from storage.
        const received = readAll(remote)
        remote.send(malformedHead)
        if (side === 'receiving') {
          handler(local, { remotePeer: 'peer' })
        } else {
          changeSubscription('peer', true)
        }

        // The receive error must not reset the remote peer's read side.
        deepStrictEqual(await received, { byteLength: headCount * headSize, error: null })
        strictEqual(errors.length, 1)
        strictEqual(sync.peers.has('peer'), false)

        // Bytes sent after the receive error must be discarded.
        remote.send(new Uint8Array(headSize))
        await remote.close()
        await waitFor(() => local.remoteWriteStatus, () => 'closed', 10)
        strictEqual(local.readBufferLength, 0)
        strictEqual(local.status, 'closed')
      })

      it(`resets the stream when sending fails on the ${side} side`, async () => {
        const name = `send-fails-${side}`
        const { local, remote } = await openStream(`/test/${name}`)
        const failure = new Error('storage failed')
        const { sync, errors, handler, changeSubscription } = await createSync(name, {
          dialProtocol: async () => local,
          get: async () => { throw failure }
        })

        // The peer is waiting for heads, but storage fails before any are sent.
        const received = readAll(remote)
        if (side === 'receiving') {
          handler(local, { remotePeer: 'peer' })
        } else {
          changeSubscription('peer', true)
        }

        // A reset tells the peer that its exchange is incomplete.
        strictEqual((await received).error?.name, 'StreamResetError')
        deepStrictEqual(errors, [failure])
        strictEqual(local.status, 'aborted')
        strictEqual(sync.peers.has('peer'), false)
      })
    }

    it('resets the stream when sending fails after receiving has failed', async () => {
      const { local, remote } = await openStream('/test/both-fail')
      let failSend
      const { errors, handler } = await createSync('both-fail', {
        get: () => new Promise((resolve, reject) => { failSend = reject })
      })
      const received = readAll(remote)

      // Trigger a receive error while the storage read is pending.
      remote.send(malformedHead)
      await handler(local, { remotePeer: 'peer' })
      strictEqual(errors.length, 1)
      strictEqual(local.status, 'open')

      // The subsequent storage failure must still reset the stream.
      failSend(new Error('storage failed'))
      strictEqual((await received).error?.name, 'StreamResetError')
      strictEqual(local.status, 'aborted')
      strictEqual(errors.length, 1)
    })

    it('handles a dial failure before a stream exists', async () => {
      const unhandled = []
      const isBrowser = typeof window !== 'undefined'
      const onUnhandled = (event) => unhandled.push(isBrowser ? event.reason : event)
      if (isBrowser) {
        window.addEventListener('unhandledrejection', onUnhandled)
        cleanups.push(() => window.removeEventListener('unhandledrejection', onUnhandled))
      } else {
        process.on('unhandledRejection', onUnhandled)
        cleanups.push(() => process.off('unhandledRejection', onUnhandled))
      }

      const unsupported = new Error('protocol not supported')
      unsupported.name = 'UnsupportedProtocolError'
      const { sync, errors, changeSubscription } = await createSync('dial-fails', {
        dialProtocol: async () => { throw unsupported }
      })
      const left = new Promise((resolve) => sync.events.on('leave', resolve))

      // Tasks run in order, so the second one finishes after the failed dial
      changeSubscription('peer', true)
      changeSubscription('peer-after', false)
      strictEqual(await left, 'peer-after')
      // Unhandled rejections are reported after the microtask queue is empty
      await new Promise((resolve) => setTimeout(resolve, 50))

      deepStrictEqual(unhandled, [])
      deepStrictEqual(errors, [])
      strictEqual(sync.peers.has('peer'), false)
    })
  })

  describe('Timeouts', () => {
    let sync1, sync2
    let log1, log2

    const timeoutTime = 100 // 100 milliseconds

    before(async () => {
      [ipfs1, ipfs2] = await Promise.all([createHelia(), createHelia()])

      peerId1 = ipfs1.libp2p.peerId
      peerId2 = ipfs2.libp2p.peerId

      await connectPeers(ipfs1, ipfs2)

      log1 = await Log(testIdentity1, { logId: 'synclog5' })
      log2 = await Log(testIdentity2, { logId: 'synclog5' })
    })

    after(async () => {
      if (sync1) {
        await sync1.stop()
      }
      if (sync2) {
        await sync2.stop()
      }
      if (log1) {
        await log1.close()
      }
      if (log2) {
        await log2.close()
      }

      await ipfs1.stop()
      await ipfs2.stop()
    })

    it('emits an error when connecting to peer was cancelled due to timeout', async () => {
      let err = null

      const onError = (error) => {
        err ??= error
      }

      // Stall each dial until the timeout aborts it, then dial with the
      // aborted signal. Over the open connection, a dial can finish in about
      // 1 ms, before even a 0 ms timeout fires.
      for (const libp2p of [ipfs1.libp2p, ipfs2.libp2p]) {
        const dialProtocol = libp2p.dialProtocol.bind(libp2p)
        libp2p.dialProtocol = async (peerId, protocols, options) => {
          await new Promise(resolve => options.signal.addEventListener('abort', resolve, { once: true }))
          return dialProtocol(peerId, protocols, options)
        }
      }

      sync1 = await Sync({ ipfs: ipfs1, log: log1, timeout: timeoutTime })
      sync1.events.on('error', onError)

      sync2 = await Sync({ ipfs: ipfs2, log: log2, start: false, timeout: timeoutTime })
      sync2.events.on('error', onError)

      await log1.append('hello1')

      await sync2.start()

      await waitFor(() => err !== null, () => true)

      notStrictEqual(err, null)
      strictEqual(err.type, 'aborted')
      strictEqual(err.message.includes('aborted'), true)
    })
  })
})
