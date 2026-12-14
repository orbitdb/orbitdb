import { strictEqual } from 'assert'
import { rimraf } from 'rimraf'
import { copy } from 'fs-extra'
import Sync from '../src/sync.js'
import { Log, Identities, KeyStore } from '../src/index.js'
import pathJoin from '../src/utils/path-join.js'
import connectPeers from './utils/connect-nodes.js'
import testKeysPath from './fixtures/test-keys-path.js'
import createHelia from './utils/create-helia.js'
import LRUStorage from '../src/storage/lru.js'
import IPFSBlockStorage from '../src/storage/ipfs-block.js'
import ComposedStorage from '../src/storage/composed.js'

const keysPath = './testkeys-exchanges'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const waitUntil = async (check, timeoutMs = 10000, intervalMs = 50) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await check()
    if (value) return value
    await sleep(intervalMs)
  }
  return null
}

/** A log whose entries the other peers can fetch, so that they can join them. */
const sharedLog = async (ipfs, identity, logId) => Log(identity, {
  logId,
  entryStorage: await ComposedStorage(await LRUStorage({ size: 1000 }), await IPFSBlockStorage({ ipfs, pin: true }))
})

const isHeadsProtocol = (protocols) =>
  (Array.isArray(protocols) ? protocols : [protocols]).some((p) => String(p).startsWith('/orbitdb/heads/'))

/**
 * Replace a node's heads dials. `decide(peer, options)` may return a promise,
 * which the dial waits for (it may reject), or nothing for a normal dial.
 * Returns a function that puts the original back.
 */
const interceptHeadsDials = (ipfs, decide) => {
  const original = ipfs.libp2p.dialProtocol.bind(ipfs.libp2p)
  ipfs.libp2p.dialProtocol = async (peer, protocols, options) => {
    if (isHeadsProtocol(protocols)) {
      const verdict = decide(peer, options)
      if (verdict) await verdict
    }
    return original(peer, protocols, options)
  }
  return () => { ipfs.libp2p.dialProtocol = original }
}

/** Resolves when the dial's signal aborts. */
const aborted = (options) => new Promise((resolve) => {
  if (options?.signal?.aborted) resolve()
  options?.signal?.addEventListener('abort', () => resolve())
})

const refused = () => {
  const error = new Error('heads dial refused by the test')
  error.name = 'LimitedConnectionError'
  return Promise.reject(error)
}

/** Hang up, and wait until neither side holds a connection to the other. */
const hangUp = async (ipfs1, ipfs2) => {
  await ipfs1.libp2p.hangUp(ipfs2.libp2p.peerId)
  await waitUntil(() =>
    ipfs1.libp2p.getConnections(ipfs2.libp2p.peerId).length === 0 &&
    ipfs2.libp2p.getConnections(ipfs1.libp2p.peerId).length === 0)
}

const isSubscriber = (ipfs, topic, other) =>
  ipfs.libp2p.services.pubsub.getSubscribers(topic).some((p) => p.equals(other.libp2p.peerId))

/** Count what a node publishes on a topic. */
const spyOnPublish = (ipfs, topic) => {
  const published = []
  const pubsub = ipfs.libp2p.services.pubsub
  const original = pubsub.publish.bind(pubsub)
  pubsub.publish = async (t, data, ...rest) => {
    if (t === topic) published.push(data)
    return original(t, data, ...rest)
  }
  published.restore = () => { pubsub.publish = original }
  return published
}

const isBrowser = () => typeof window !== 'undefined'

describe('Sync heads exchanges', function () {
  // These hang up, reconnect, open a second direct connection and start ten
  // nodes. In the browser every connection is WebRTC set up through one relay,
  // which makes those steps slow and their timing loose, and the bookkeeping
  // under test does not depend on the transport.
  if (isBrowser()) {
    return
  }

  this.timeout(60000)

  let keystore, identities
  let identityA, identityB

  before(async () => {
    await copy(testKeysPath, keysPath)
    keystore = await KeyStore({ path: keysPath })
    identities = await Identities({ keystore })
    identityA = await identities.createIdentity({ id: 'userA' })
    identityB = await identities.createIdentity({ id: 'userB' })
  })

  after(async () => {
    if (keystore) await keystore.close()
    await rimraf(keysPath)
  })

  /** Two connected nodes, torn down after each test. */
  const pair = () => {
    const nodes = {}
    beforeEach(async () => {
      [nodes.ipfs1, nodes.ipfs2] = await Promise.all([createHelia(), createHelia()])
      await connectPeers(nodes.ipfs1, nodes.ipfs2)
      nodes.cleanup = []
    })
    afterEach(async () => {
      for (const undo of nodes.cleanup.reverse()) await undo()
      await Promise.allSettled([nodes.ipfs1?.stop(), nodes.ipfs2?.stop()])
    })
    return nodes
  }

  describe('a peer that leaves while a dial to it is pending', () => {
    const nodes = pair()

    it('is called off without an error', async () => {
      const { ipfs1, ipfs2 } = nodes
      const log1 = await Log(identityA, { logId: 'exchanges-leave' })
      await log1.append('hello')
      let pending = 0
      nodes.cleanup.push(interceptHeadsDials(ipfs1, (peer, options) => {
        pending++
        return aborted(options).then(() => Promise.reject(Object.assign(new Error('aborted'), { name: 'AbortError' })))
      }))
      const sync1 = await Sync({ ipfs: ipfs1, log: log1 })
      nodes.cleanup.push(() => sync1.stop(), () => log1.close())
      const errors = []
      sync1.events.on('error', (e) => errors.push(e))
      let left = false
      sync1.events.on('leave', () => { left = true })

      await ipfs2.libp2p.services.pubsub.subscribe(log1.id)
      strictEqual(Boolean(await waitUntil(() => pending > 0)), true, 'peer 1 never dialled peer 2')
      await ipfs2.libp2p.services.pubsub.unsubscribe(log1.id)
      strictEqual(Boolean(await waitUntil(() => left)), true, 'peer 2 never left')
      await sleep(500)

      strictEqual(errors.length, 0, `leaving reported ${errors.map((e) => e.type ?? e.name).join(', ')}`)
    })
  })

  describe('a dial called off by a disconnect that fails once the peer is back', () => {
    const nodes = pair()

    it('leaves the newer exchange with that peer alone', async () => {
      const { ipfs1, ipfs2 } = nodes
      const log1 = await Log(identityA, { logId: 'exchanges-stale' })
      const log2 = await Log(identityB, { logId: 'exchanges-stale' })
      await log1.append('hello')

      // Only peer 1 starts exchanges, so its peer set says what its own did.
      nodes.cleanup.push(interceptHeadsDials(ipfs2, () => refused()))
      let releaseFirst
      const firstMayFail = new Promise((resolve) => { releaseFirst = resolve })
      let dials = 0
      nodes.cleanup.push(interceptHeadsDials(ipfs1, (peer, options) => {
        dials++
        if (dials === 1) {
          // The first dial hangs, and when called off, fails only on release.
          return aborted(options)
            .then(() => firstMayFail)
            .then(() => Promise.reject(Object.assign(new Error('aborted'), { name: 'AbortError' })))
        }
      }))

      const sync1 = await Sync({ ipfs: ipfs1, log: log1 })
      const sync2 = await Sync({ ipfs: ipfs2, log: log2 })
      nodes.cleanup.push(() => sync1.stop(), () => sync2.stop(), () => log1.close(), () => log2.close())
      sync2.events.on('error', () => {})
      const errors = []
      sync1.events.on('error', (e) => errors.push(e))
      const peer2 = String(ipfs2.libp2p.peerId)
      let joins = 0
      sync1.events.on('join', (peerId) => { if (String(peerId) === peer2) joins++ })

      strictEqual(Boolean(await waitUntil(() => dials >= 1)), true, 'peer 1 never dialled peer 2')
      await hangUp(ipfs1, ipfs2)
      await connectPeers(ipfs1, ipfs2)

      strictEqual(Boolean(await waitUntil(() => joins >= 1)), true, 'the exchange after reconnecting never ran')
      releaseFirst()
      await sleep(500)

      strictEqual(sync1.peers.has(peer2), true, 'the old dial removed the peer of the new exchange')
      strictEqual(joins, 1)
      strictEqual(errors.length, 0, `the old dial reported ${errors.map((e) => e.type ?? e.name).join(', ')}`)
    })
  })

  describe('a head the log does not take', () => {
    const nodes = pair()

    it('is not announced, and one it takes is', async () => {
      const { ipfs1, ipfs2 } = nodes
      const log1 = await sharedLog(ipfs1, identityA, 'exchanges-announce')
      const log2 = await sharedLog(ipfs2, identityB, 'exchanges-announce')
      const refusedHead = await log1.append('refused')

      let take = false
      const onSynced = async (entry) => { if (take) await log2.joinEntry(entry) }
      const published = spyOnPublish(ipfs2, log1.id)
      nodes.cleanup.push(published.restore)

      const sync1 = await Sync({ ipfs: ipfs1, log: log1 })
      const sync2 = await Sync({ ipfs: ipfs2, log: log2, onSynced })
      nodes.cleanup.push(() => sync1.stop(), () => sync2.stop(), () => log1.close(), () => log2.close())
      let joined = false
      sync2.events.on('join', () => { joined = true })

      strictEqual(Boolean(await waitUntil(() => joined)), true, 'no exchange')
      await sleep(1500)
      strictEqual(await log2.has(refusedHead.hash), false)
      strictEqual(published.length, 0, 'a head the log refused was announced')

      // The same path with a log that takes the head: it is announced, once.
      take = true
      await log1.append('taken')
      await hangUp(ipfs1, ipfs2)
      await connectPeers(ipfs1, ipfs2)
      strictEqual(Boolean(await waitUntil(async () => (await log2.values()).length === 2)), true, 'the head never joined')
      strictEqual(Boolean(await waitUntil(() => published.length >= 1, 3000)), true, 'a head the log took was not announced')
      await sleep(500)
      strictEqual(published.length, 1)
    })
  })

  describe('an exchange that ended without the entries', () => {
    const nodes = pair()

    it('runs again when an unlimited connection to the peer opens', async () => {
      const { ipfs1, ipfs2 } = nodes
      const log1 = await sharedLog(ipfs1, identityA, 'exchanges-again')
      const log2 = await sharedLog(ipfs2, identityB, 'exchanges-again')
      const entry = await log1.append('written-before-the-peers-met')

      // Until the direct connection, the heads arrive but the log cannot take
      // them -- like entries behind a head that bitswap may not fetch over a
      // limited connection.
      let direct = false
      let offered = 0
      const onSynced = async (head) => {
        offered++
        if (direct) await log2.joinEntry(head)
      }
      const sync1 = await Sync({ ipfs: ipfs1, log: log1 })
      const sync2 = await Sync({ ipfs: ipfs2, log: log2, onSynced })
      nodes.cleanup.push(() => sync1.stop(), () => sync2.stop(), () => log1.close(), () => log2.close())
      let joined = false
      sync2.events.on('join', () => { joined = true })

      strictEqual(Boolean(await waitUntil(() => joined)), true, 'no exchange')
      await sleep(1000)
      strictEqual(offered > 0, true)
      strictEqual(await log2.has(entry.hash), false)

      direct = true
      const addrs = ipfs1.libp2p.getMultiaddrs()
      const addr = addrs.find((ma) => ma.toString().includes('/ip4/127.0.0.1/')) ?? addrs[0]
      const before = ipfs2.libp2p.getConnections(ipfs1.libp2p.peerId).length
      await ipfs2.libp2p.dial(addr, { force: true })
      strictEqual(ipfs2.libp2p.getConnections(ipfs1.libp2p.peerId).length, before + 1, 'no second connection was opened')

      strictEqual(Boolean(await waitUntil(() => log2.has(entry.hash))), true, 'the exchange did not run again over the new connection')
    })
  })

  describe('stopping while an exchange is in flight', () => {
    const nodes = pair()

    it('waits for it, and nothing follows', async () => {
      const { ipfs1, ipfs2 } = nodes
      const log1 = await Log(identityA, { logId: 'exchanges-stop' })
      const log2 = await Log(identityB, { logId: 'exchanges-stop' })
      await log1.append('hello')

      let release
      const released = new Promise((resolve) => { release = resolve })
      let entered = 0
      const onSynced = async () => {
        entered++
        await released
      }
      const sync1 = await Sync({ ipfs: ipfs1, log: log1 })
      const sync2 = await Sync({ ipfs: ipfs2, log: log2, onSynced })
      nodes.cleanup.push(() => sync1.stop(), () => log1.close(), () => log2.close())
      const after = []
      let stopping = false
      let stopped = false
      sync2.events.on('join', () => { if (stopping) after.push('join') })
      sync2.events.on('error', (e) => { if (stopping) after.push(e.type ?? e.name) })

      strictEqual(Boolean(await waitUntil(() => entered > 0)), true, 'no exchange reached onSynced')
      stopping = true
      const stop = sync2.stop().then(() => { stopped = true })
      await sleep(500)
      strictEqual(stopped, false, 'stop() returned while an exchange was still in flight')

      release()
      await stop
      await sleep(500)
      strictEqual(after.length, 0, `after stop(): ${after.join(', ')}`)
    })

    it('takes no more heads from the chunk it is reading', async () => {
      const { ipfs1, ipfs2 } = nodes
      // Three heads in one chunk, as a stream delivers them when the receiver
      // is not reading yet.
      const heads = []
      for (let i = 0; i < 3; i++) {
        const source = await Log(identityA, { logId: 'exchanges-stop-chunk-' + i })
        await source.append('hello' + i)
        const [head] = await source.heads()
        heads.push(await source.storage.get(head.hash))
        await source.close()
      }
      const chunk = new Uint8Array(heads.reduce((sum, bytes) => sum + bytes.length, 0))
      let offset = 0
      for (const bytes of heads) {
        chunk.set(bytes, offset)
        offset += bytes.length
      }

      const log = await Log(identityB, { logId: 'exchanges-stop-chunk' })
      let release
      const released = new Promise((resolve) => { release = resolve })
      let entered = 0
      const onSynced = async () => {
        entered++
        await released
      }
      const sync = await Sync({ ipfs: ipfs1, log, onSynced })
      nodes.cleanup.push(() => sync.stop(), () => log.close())
      const errors = []
      sync.events.on('error', (e) => errors.push(e.type ?? e.name))

      const stream = await ipfs2.libp2p.dialProtocol(ipfs1.libp2p.peerId, pathJoin('/orbitdb/heads/', log.id))
      nodes.cleanup.push(() => stream.close().catch(() => {}))
      stream.send(chunk)

      strictEqual(Boolean(await waitUntil(() => entered > 0)), true, 'no head reached onSynced')
      const stop = sync.stop()
      await sleep(500)
      release()
      await stop
      await sleep(500)
      strictEqual(entered, 1, 'heads from the same chunk reached onSynced after stop()')
      strictEqual(errors.length, 0, `after stop(): ${errors.join(', ')}`)
    })
  })

  describe('a second exchange with a peer that fails', () => {
    const nodes = pair()

    it('does not undo the one that succeeded', async () => {
      const { ipfs1, ipfs2 } = nodes
      const log1 = await Log(identityA, { logId: 'exchanges-second' })
      const log2 = await Log(identityB, { logId: 'exchanges-second' })
      await log1.append('hello')
      const sync1 = await Sync({ ipfs: ipfs1, log: log1 })
      const sync2 = await Sync({ ipfs: ipfs2, log: log2 })
      nodes.cleanup.push(() => sync1.stop(), () => sync2.stop(), () => log1.close(), () => log2.close())
      sync1.events.on('error', () => {})
      const peer2 = String(ipfs2.libp2p.peerId)
      let joined = false
      sync1.events.on('join', (peerId) => { if (String(peerId) === peer2) joined = true })
      strictEqual(Boolean(await waitUntil(() => joined && sync1.peers.has(peer2))), true, 'no exchange')

      // Peer 2 opens another exchange and drops it half way.
      const stream = await ipfs2.libp2p.dialProtocol(ipfs1.libp2p.peerId, pathJoin('/orbitdb/heads/', log1.id))
      stream.abort(new Error('dropped by the test'))
      await sleep(500)

      strictEqual(sync1.peers.has(peer2), true, 'the failed exchange removed a peer that had synced')
    })
  })

  describe('heads that several peers learn from one joiner', () => {
    const nodes = {}

    beforeEach(async () => {
      nodes.cleanup = []
      nodes.all = await Promise.all(Array.from({ length: 5 }, () => createHelia()))
      const [, ...others] = nodes.all
      for (let i = 0; i < others.length; i++) {
        for (let j = i + 1; j < others.length; j++) {
          await connectPeers(others[i], others[j])
          // libp2p refuses more than a few inbound connections a second from one host
          await sleep(300)
        }
      }
    })

    afterEach(async () => {
      for (const undo of nodes.cleanup.reverse()) await undo()
      await Promise.allSettled(nodes.all.map((ipfs) => ipfs.stop()))
    })

    it('are announced by fewer peers than learnt them', async () => {
      const [a, ...others] = nodes.all
      const logA = await sharedLog(a, identityA, 'exchanges-joiner')
      const head = await logA.append('written-by-the-joiner')
      const logs = await Promise.all(others.map((ipfs) => sharedLog(ipfs, identityB, 'exchanges-joiner')))
      const spies = others.map((ipfs) => spyOnPublish(ipfs, logA.id))
      // On one machine the first announcement reaches the others before their
      // own exchanges end, and they stay quiet even without waiting. Over real
      // links the exchanges overlap. Each peer therefore joins the head only
      // once every peer has received it, so that they all learn it at once.
      const received = new Set()
      let everyoneHasIt
      const barrier = new Promise((resolve) => { everyoneHasIt = resolve })
      const syncs = await Promise.all(others.map((ipfs, i) => Sync({
        ipfs,
        log: logs[i],
        onSynced: async (entry) => {
          if (entry.hash === head.hash) {
            received.add(i)
            if (received.size === others.length) everyoneHasIt()
            await barrier
          }
          await logs[i].joinEntry(entry)
        }
      })))
      nodes.cleanup.push(...spies.map((spy) => spy.restore), ...syncs.map((s) => () => s.stop()), ...logs.map((l) => () => l.close()))
      // Let them form their mesh before the joiner arrives.
      await sleep(2000)

      const syncA = await Sync({ ipfs: a, log: logA })
      nodes.cleanup.push(() => syncA.stop(), () => logA.close())
      // The joiner reaches them all at once, so they all learn its head at once.
      await Promise.all(others.map((ipfs) => connectPeers(ipfs, a)))

      const all = await waitUntil(async () => (await Promise.all(logs.map((l) => l.has(head.hash)))).every(Boolean))
      strictEqual(Boolean(all), true, 'the joiner\'s head did not reach every peer')
      await sleep(2000)

      const announcements = spies.reduce((sum, spy) => sum + spy.length, 0)
      strictEqual(announcements > 0, true, 'nobody announced the head')
      strictEqual(announcements < others.length, true, `${announcements} of ${others.length} peers announced the same head`)
    })
  })

  describe('many subscribers whose dials hang', () => {
    const nodes = {}

    beforeEach(async () => {
      nodes.cleanup = []
      nodes.all = await Promise.all(Array.from({ length: 10 }, () => createHelia()))
      const [first, ...rest] = nodes.all
      for (const ipfs of rest) {
        await connectPeers(first, ipfs)
        // libp2p refuses more than a few inbound connections a second from one host
        await sleep(300)
      }
    })

    afterEach(async () => {
      for (const undo of nodes.cleanup.reverse()) await undo()
      await Promise.allSettled(nodes.all.map((ipfs) => ipfs.stop()))
    })

    it('are dialled a few at a time', async () => {
      const [first, ...rest] = nodes.all
      const log = await Log(identityA, { logId: 'exchanges-many' })
      await log.append('hello')
      let inFlight = 0
      let most = 0
      nodes.cleanup.push(interceptHeadsDials(first, (peer, options) => {
        inFlight++
        most = Math.max(most, inFlight)
        return aborted(options).then(() => {
          inFlight--
          return Promise.reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
        })
      }))
      for (const ipfs of rest) await ipfs.libp2p.services.pubsub.subscribe(log.id)
      await waitUntil(() => rest.every((ipfs) => isSubscriber(first, log.id, ipfs)))

      const sync = await Sync({ ipfs: first, log, timeout: 20000 })
      nodes.cleanup.push(() => sync.stop(), () => log.close())
      sync.events.on('error', () => {})
      await waitUntil(() => inFlight >= 8)
      await sleep(1000)

      strictEqual(most, 8, `${most} heads dials ran at once for ${rest.length} subscribers`)
    })
  })
})
