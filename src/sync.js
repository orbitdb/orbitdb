import PQueue from 'p-queue'
import { EventEmitter } from 'events'
import { TimeoutController } from 'timeout-abort-controller'
import { Uint8ArrayList } from 'uint8arraylist'
import pathJoin from './utils/path-join.js'
import { MaxHeadLength, createCborItemScanner } from './utils/cbor-item-length.js'
import { Entry } from './oplog/index.js'

const DefaultTimeout = 30000 // 30 seconds

/** How many heads exchanges a peer starts at once. */
const DialConcurrency = 8

/** Longest wait, in ms, before heads learnt by exchange are announced on the topic. */
const AnnounceJitter = 1000

/** How long, in ms, a head that was on the topic is not announced again. */
const AnnounceMemory = 60000

/**
 * @module Sync
 * @description
 * The Sync Protocol for OrbitDB synchronizes the database operations {@link module:Log} between multiple peers.
 *
 * The Sync Protocol sends and receives heads between multiple peers,
 * both when opening a database and when a database is updated, ie.
 * new entries are appended to the log.
 *
 * When Sync is started, a peer subscribes to a pubsub topic of the log's id.
 * Upon subscribing to the topic, peers already connected to the topic receive
 * the subscription message and "dial" the subscribing peer using a libp2p
 * custom protocol. Once connected to the subscribing peer on a direct
 * peer-to-peer connection, the dialing peer and the subscribing peer exchange
 * the heads of the Log each peer currently has. Once completed, the peers have
 * the same "local state".
 *
 * Once the initial sync has completed, peers notify one another of updates to
 * the log, ie. updates to the database, using the initially opened pubsub
 * topic subscription. A peer with new heads broadcasts changes to other peers
 * by publishing the updated heads to the pubsub topic. Peers subscribed to the
 * same topic will then receive the update and will update their log's state,
 * the heads, accordingly.
 *
 * The Sync Protocol is eventually consistent. It guarantees that once all
 * messages have been sent and received, peers will observe the same log state
 * and values. The Sync Protocol does not guarantee the order in which messages
 * are received or even that a message is recieved at all, nor any timing on
 * when messages are received.
 *
 * @example
 * // Using defaults
 * const sync = await Sync({ ipfs, log, onSynced: (peerId, heads) => ... })
 *
 * @example
 * // Using all parameters
 * const sync = await Sync({ ipfs, log, events, onSynced: (peerId, heads) => ..., start: false })
 * sync.events.on('join', (peerId, heads) => ...)
 * sync.events.on('leave', (peerId) => ...)
 * sync.events.on('error', (err) => ...)
 * await sync.start()
 */

/**
 * Creates a Sync instance for sychronizing logs between multiple peers.
 *
 * @function
 * @param {Object} params One or more parameters for configuring Sync.
 * @param {IPFS} params.ipfs An IPFS instance.
 * @param {Log} params.log The log instance to sync.
 * @param {EventEmitter} [params.events] An event emitter to use. Events
 * emitted are 'join', 'leave' and 'error'. If the parameter is not provided,
 * an EventEmitter will be created.
 * @param {onSynced} [params.onSynced] A callback function that is called after
 * the peer has received heads from another peer.
 * @param {Boolean} [params.start] True if sync should start automatically,
 * false otherwise. Defaults to true.
 * @return {module:Sync~Sync} sync An instance of the Sync Protocol.
 * @throws "Syncing databases needs a libp2p pubsub service. ..." if start is not false and libp2p has no pubsub service.
 * @throws "Syncing databases needs a started IPFS instance. ..." if start is not false and libp2p is not running.
 * @memberof module:Sync
 * @instance
 */
const Sync = async ({ ipfs, log, events, onSynced, start, timeout }) => {
  /**
   * @namespace module:Sync~Sync
   * @description The instance returned by {@link module:Sync}.
   */

  /**
   * Callback function when new heads have been received from other peers.
   * @callback module:Sync~Sync#onSynced
   * @param {PeerID} peerId PeerID of the peer who we received heads from
   * @param {Entry[]} heads An array of Log entries
   */

  /**
   * Event fired when when a peer has connected and the exchange of
   * heads has been completed.
   * @event module:Sync~Sync#join
   * @param {PeerID} peerId PeerID of the peer who we received heads from
   * @param {Entry[]} heads An array of Log entries
   * @example
   * sync.events.on('join', (peerID, heads) => ...)
   */

  /**
   * Event fired when a peer leaves the sync protocol.
   * @event module:Sync~Sync#leave
   * @param {PeerID} peerId PeerID of the peer who left
   * @example
   * sync.events.on('leave', (peerID) => ...)
   */

  /**
   * Event fired when an error occurs.
   * @event module:Sync~Sync#error
   * @param {Error} error The error that occured
   * @example
   * sync.events.on('error', (error) => ...)
   */

  if (!ipfs) throw new Error('An instance of ipfs is required.')
  if (!log) throw new Error('An instance of log is required.')

  const libp2p = ipfs.libp2p
  const pubsub = ipfs.libp2p.services.pubsub

  const address = log.id
  const headsSyncAddress = pathJoin('/orbitdb/heads/', address)

  const queue = new PQueue({ concurrency: 1 })

  /**
   * Set of currently connected peers for the log for this Sync instance.
   * @name peers
   * @†ype Set
   * @memberof module:Sync~Sync
   * @instance
   */
  const peers = new Set()

  /**
   * Event emitter that emits Sync changes. See Events section for details.
   * @†ype EventEmitter
   * @memberof module:Sync~Sync
   * @instance
   */
  events = events || new EventEmitter()

  timeout ??= DefaultTimeout

  let started = false

  /**
   * Peers a 'join' was emitted for since they last left or disconnected.
   * Both ends may start an exchange at the same moment -- one on seeing the
   * other subscribe, the other on finding it already subscribed at start --
   * and that is still one peer joining, not two.
   */
  const joined = new Set()

  const onPeerJoined = async (peerId) => {
    if (joined.has(peerId)) {
      return
    }
    joined.add(peerId)
    const heads = await log.heads()
    events.emit('join', peerId, heads)
  }

  const forgetPeer = (peerId) => {
    peers.delete(peerId)
    joined.delete(peerId)
  }

  /**
   * Heads exchanges in flight, in both directions, by peer. Each is
   * `{ controller, stream, cancelled, done, settle }`; only the side that
   * dialled has a `controller`.
   *
   * Tracked one by one rather than one per peer: an exchange that was called
   * off can still be failing while a newer one with the same peer runs, and
   * what the old one does on its way out must not touch the new one's state.
   */
  const exchanges = new Map()

  /**
   * Peers to exchange with once more when their last exchange in flight ends,
   * because a connection the exchange can use opened while it ran.
   */
  const again = new Set()

  /**
   * The exchanges this side starts, a few at a time. Not `queue`: that one
   * holds pubsub updates one at a time, and a dial can take the whole
   * `timeout` -- a peer reachable only over a limited (relayed) connection is
   * not refused at once, libp2p first tries to reach it some other way. Queued
   * there, one such peer held up the exchange with every other peer, a relay
   * included. Unbounded, a relay that restarts with a few hundred subscribers
   * would open that many streams at once.
   */
  const dials = new PQueue({ concurrency: DialConcurrency })

  const track = (peerId, exchange) => {
    exchange.cancelled = false
    exchange.done = new Promise((resolve) => { exchange.settle = resolve })
    let running = exchanges.get(peerId)
    if (!running) {
      running = new Set()
      exchanges.set(peerId, running)
    }
    running.add(exchange)
    return exchange
  }

  /** True if no other exchange with this peer is in flight. */
  const isOnly = (peerId, exchange) => {
    const running = exchanges.get(peerId)
    return !running || (running.size === 1 && running.has(exchange))
  }

  const cancel = (exchange) => {
    exchange.cancelled = true
    exchange.controller?.abort()
    exchange.stream?.abort(new Error('heads exchange called off'))
  }

  /** Call off every exchange with a peer, quietly: it left, or Sync stops. */
  const callOff = (peerId) => {
    again.delete(peerId)
    for (const exchange of exchanges.get(peerId) ?? []) {
      cancel(exchange)
    }
  }

  /**
   * Heads that were on the topic lately, by hash, with when: published by
   * another peer, written here, or announced from here. Kept in the order they
   * were seen, so the oldest are dropped first.
   */
  const onTopic = new Map()

  const markOnTopic = (hash) => {
    const now = Date.now()
    onTopic.delete(hash)
    onTopic.set(hash, now)
    for (const [seen, at] of onTopic) {
      if (now - at < AnnounceMemory) {
        break
      }
      onTopic.delete(seen)
    }
  }

  const wasOnTopic = (hash) => {
    const at = onTopic.get(hash)
    return at != null && Date.now() - at < AnnounceMemory
  }

  /** Heads waiting to be announced from here, and the timers that will. */
  const scheduled = new Set()
  const timers = new Set()

  /**
   * Publish heads on the topic that this peer received through the heads
   * exchange rather than through pubsub.
   *
   * Without this, a peer in the middle -- typically a relay that pins -- learns
   * an entry from one peer and keeps it to itself: the exchange is one-shot per
   * peer, so a reader that exchanged with it earlier, while it was still empty,
   * never hears of the entry. Only heads that were new here and that the log
   * took are published, and only from the exchange path, so pubsub deliveries
   * are never re-published and nothing loops.
   *
   * Every peer that exchanges with a joiner learns the joiner's heads the same
   * way, and each publishing them would put one copy per peer on the topic,
   * all of which gossipsub keeps, since each has its own sender. So a peer
   * waits a random moment first, and stays quiet about a head that reached it
   * on the topic in the meantime: gossipsub passes that copy on to its own
   * mesh peers anyway. Receivers de-duplicate through the log.
   *
   * See https://github.com/orbitdb/orbitdb/issues/1255
   */
  const announce = (heads) => {
    const fresh = heads.filter(({ hash }) => !scheduled.has(hash) && !wasOnTopic(hash))
    if (fresh.length === 0) {
      return
    }
    for (const { hash } of fresh) {
      scheduled.add(hash)
    }
    const timer = setTimeout(async () => {
      timers.delete(timer)
      for (const { hash, bytes } of fresh) {
        scheduled.delete(hash)
        if (!started || wasOnTopic(hash)) {
          continue
        }
        markOnTopic(hash)
        try {
          await pubsub.publish(address, bytes)
        } catch (e) {
          // Nobody else is subscribed: nobody to tell.
          if (!/NoPeersSubscribedToTopic/i.test(String(e?.message ?? e))) {
            events.emit('error', e)
          }
        }
      }
    }, Math.random() * AnnounceJitter)
    timers.add(timer)
  }

  const sendHeads = async (stream) => {
    const heads = await log.heads()
    for (const { hash } of heads) {
      const bytes = await log.storage.get(hash)
      if (bytes) {
        stream.send(bytes)
      }
    }
  }

  const receiveHeads = async (peerId, stream, exchange) => {
    if (!onSynced) {
      // Drain incoming bytes without buffering or parsing when no handler is registered.
      for await (const value of stream) {
        if (!value) continue
      }
      if (started && !exchange.cancelled) {
        await onPeerJoined(peerId)
      }
      return
    }

    const learnt = []
    const buffered = new Uint8ArrayList()
    const scanner = createCborItemScanner(MaxHeadLength)
    const appendBuffered = (bytes) => {
      buffered.append(bytes)
      if (buffered.byteLength > MaxHeadLength) {
        throw new Error(`CBOR item exceeds maximum length of ${MaxHeadLength} bytes`)
      }
    }

    for await (const value of stream) {
      if (!value) {
        continue
      }
      // A stream chunk does not always hold exactly one head. libp2p merges
      // heads that were sent separately into one chunk when the receiver is
      // not reading yet, and it splits a head that exceeds the muxer's
      // message size across chunks. Both lose the boundaries that used to be
      // implied by a chunk, so scan the definite-length dag-cbor items
      // incrementally as chunks arrive.
      const chunks = value instanceof Uint8Array ? [value] : value
      for (const chunk of chunks) {
        if (chunk.byteLength === 0) {
          continue
        }
        let offset = 0
        while (offset < chunk.byteLength) {
          // Called off: take no more heads. One chunk can hold many.
          if (exchange.cancelled) {
            return
          }
          const startOffset = offset
          const result = scanner.advance(chunk, offset)
          offset = result.offset
          if (result.itemLength > 0) {
            let headBytes
            if (buffered.byteLength > 0) {
              appendBuffered(chunk.subarray(startOffset, offset))
              headBytes = buffered.subarray()
              buffered.consume(buffered.byteLength)
            } else {
              headBytes = chunk.subarray(startOffset, offset)
            }
            const entry = await Entry.decode(headBytes, log.encryption.replication?.decrypt, log.encryption.data?.decrypt)
            const known = await log.has(entry.hash)
            await onSynced(entry)
            // Pass on only what the log took. `onSynced` reports a join that failed
            // -- refused by the access controller, or entries behind the head that
            // could not be fetched -- without throwing.
            if (!known && !exchange.cancelled && await log.has(entry.hash)) {
              learnt.push({ hash: entry.hash, bytes: headBytes })
            }
          } else {
            appendBuffered(startOffset === 0 ? chunk : chunk.subarray(startOffset))
          }
        }
      }
    }

    if (exchange.cancelled) {
      return
    }

    if (buffered.byteLength > 0) {
      throw new Error(`Heads exchange ended with ${buffered.byteLength} incomplete bytes`)
    }

    if (started) {
      await onPeerJoined(peerId)
      announce(learnt)
    }
  }

  /**
   * Send and receive heads over a stream, and return once both are done.
   * Waits for both even when one fails, so that nothing reads the log after
   * the exchange has ended.
   */
  const runExchange = async (peerId, stream, exchange) => {
    const results = await Promise.allSettled([
      receiveHeads(peerId, stream, exchange),
      sendHeads(stream).then(() => stream.close(), (e) => {
        stream.abort(e)
        throw e
      })
    ])
    const failed = results.find((result) => result.status === 'rejected')
    if (failed) {
      throw failed.reason
    }
  }

  /**
   * After an exchange ends: if a connection the exchange can use opened while
   * it ran, and it was the last one with this peer, run it once more.
   */
  const finish = (remotePeer, peerId, exchange) => {
    const running = exchanges.get(peerId)
    running?.delete(exchange)
    if (running?.size === 0) {
      exchanges.delete(peerId)
    }
    exchange.settle()
    if (started && !exchange.cancelled && !exchanges.has(peerId) && again.delete(peerId)) {
      startExchange(remotePeer, { force: true })
    }
  }

  /**
   * After an exchange failed rather than was called off: forget the peer so
   * that its next subscription tries again -- unless another exchange with it
   * is still in flight, or one has already succeeded since it joined. Only
   * leaving or disconnecting undoes that.
   */
  const failed = (peerId, exchange) => {
    if (isOnly(peerId, exchange) && !joined.has(peerId)) {
      peers.delete(peerId)
    }
  }

  const handleReceiveHeads = async (stream, connection) => {
    const remotePeer = connection.remotePeer
    const peerId = String(remotePeer)
    if (!started) {
      stream.abort(new Error('not syncing this database'))
      return
    }
    peers.add(peerId)
    const exchange = track(peerId, { stream })
    try {
      await runExchange(peerId, stream, exchange)
    } catch (e) {
      if (!exchange.cancelled) {
        failed(peerId, exchange)
        events.emit('error', e)
      }
    } finally {
      finish(remotePeer, peerId, exchange)
    }
  }

  /**
   * Dial a peer and exchange heads with it, once per peer until it leaves or
   * disconnects. `force` runs it again although one ran before, because a
   * connection the exchange can use has opened; if one is in flight, it runs
   * once that one ends.
   */
  const exchangeHeads = async (remotePeer, { force = false } = {}) => {
    const peerId = String(remotePeer)
    if (!started) {
      return
    }
    if (force && exchanges.has(peerId)) {
      again.add(peerId)
      return
    }
    if (!force && peers.has(peerId)) {
      return
    }
    peers.add(peerId)
    const controller = new TimeoutController(timeout)
    const exchange = track(peerId, { controller })
    try {
      // Heads are small and fit a circuit relay's limits, so they are
      // exchanged before a relayed connection is upgraded to a direct one.
      const stream = await libp2p.dialProtocol(remotePeer, headsSyncAddress, { signal: controller.signal, runOnLimitedConnection: true })
      exchange.stream = stream
      if (exchange.cancelled) {
        stream.abort(new Error('heads exchange called off'))
        return
      }
      await runExchange(peerId, stream, exchange)
    } catch (e) {
      if (exchange.cancelled) {
        // Called off because the peer left or Sync stopped: nobody's error.
      } else if (e.name === 'UnsupportedProtocolError') {
        // Skip peer, they don't have this database currently
        failed(peerId, exchange)
      } else {
        failed(peerId, exchange)
        if (e.name === 'AbortError' && e.type == null) {
          e.type = 'aborted'
        }
        events.emit('error', e)
      }
    } finally {
      controller.clear()
      finish(remotePeer, peerId, exchange)
    }
  }

  /** Start an exchange with a peer without waiting for it. */
  const startExchange = (remotePeer, options) => {
    // exchangeHeads catches and reports its own failures.
    dials.add(() => exchangeHeads(remotePeer, options)).catch(() => {})
  }

  /**
   * Exchange heads again with a subscriber of this database when an unlimited
   * connection to it opens.
   *
   * Two peers that a relay introduces meet over a limited connection first --
   * a circuit the relay carries -- and that is usually where they see each
   * other subscribe and exchange heads. The heads cross, but the entries behind
   * them follow by bitswap, which may not run on a limited connection, and the
   * relay caps how much and how long a circuit carries. So the exchange can end
   * without the entries, or fail. The direct connection that typically follows
   * (a WebRTC upgrade) brings no new `subscription-change` -- the subscription
   * was known already -- so without this nothing would try again, and entries
   * written before the two met would stay missing until the next write.
   */
  const handleConnectionOpen = (event) => {
    const connection = event.detail
    if (!started || connection?.limits != null) {
      return
    }
    const remotePeer = connection.remotePeer
    if (!pubsub.getSubscribers(address).some((p) => p.equals(remotePeer))) {
      return
    }
    startExchange(remotePeer, { force: true })
  }

  const handlePeerSubscribed = async (event) => {
    const { peerId: remotePeer, subscriptions } = event.detail
    const peerId = String(remotePeer)
    const subscription = subscriptions.find(e => e.topic === address)
    if (!subscription) {
      return
    }
    if (subscription.subscribe) {
      startExchange(remotePeer)
    } else {
      callOff(peerId)
      forgetPeer(peerId)
      events.emit('leave', peerId)
    }
  }

  const handleUpdateMessage = async message => {
    const { topic, data } = message.detail

    const task = async () => {
      try {
        if (data && onSynced) {
          const entry = await Entry.decode(data, log.encryption.replication?.decrypt, log.encryption.data?.decrypt)
          markOnTopic(entry.hash)
          await onSynced(entry)
        }
      } catch (e) {
        events.emit('error', e)
      }
    }

    if (topic === address) {
      queue.add(task)
    }
  }

  const handlePeerDisconnected = async event => {
    callOff(event.detail.toString())
    forgetPeer(event.detail.toString())
  }

  /**
   * Add a log entry to the Sync Protocol to be sent to peers.
   * @function add
   * @param {Entry} entry Log entry
   * @memberof module:Sync~Sync
   * @instance
   */
  const add = async (entry) => {
    if (started && entry && entry.hash) {
      const bytes = await log.storage.get(entry.hash)
      markOnTopic(entry.hash)
      await pubsub.publish(address, bytes)
    }
  }

  /**
   * Stop the Sync Protocol.
   *
   * Ends the heads exchanges in flight, in both directions, and waits for them,
   * so that none reads the log once this returns: `Database.close()` closes the
   * log next. An exchange waiting on `onSynced` is waited for, not interrupted.
   * @function stop
   * @memberof module:Sync~Sync
   * @instance
   */
  const stopSync = async () => {
    if (started) {
      started = false
      await queue.clear()
      dials.clear()
      for (const timer of timers) {
        clearTimeout(timer)
      }
      timers.clear()
      scheduled.clear()
      pubsub.removeEventListener('subscription-change', handlePeerSubscribed)
      pubsub.removeEventListener('message', handleUpdateMessage)
      await libp2p.unhandle(headsSyncAddress)
      await pubsub.unsubscribe(address)
      libp2p.removeEventListener('peer:disconnect', handlePeerDisconnected)
      libp2p.removeEventListener('connection:open', handleConnectionOpen)
      const running = []
      for (const peerId of [...exchanges.keys()]) {
        for (const exchange of exchanges.get(peerId) ?? []) {
          running.push(exchange.done)
        }
        callOff(peerId)
      }
      await Promise.allSettled(running)
      again.clear()
      peers.clear()
      joined.clear()
      onTopic.clear()
    }
  }

  /**
   * Start the Sync Protocol.
   * @function start
   * @memberof module:Sync~Sync
   * @instance
   * @throws "Syncing databases needs a libp2p pubsub service. ..." if libp2p has no pubsub service.
   * @throws "Syncing databases needs a started IPFS instance. ..." if libp2p is not running.
   */
  const startSync = async () => {
    if (!started) {
      if (pubsub == null) {
        throw new Error('Syncing databases needs a libp2p pubsub service. Pass services: { ...libp2pDefaults().services, pubsub: gossipsub({ allowPublishToZeroTopicPeers: true }) } in the libp2p options (libp2pDefaults comes from @helia/libp2p, or helia in Helia 6), or open the database with { sync: false }.')
      }
      if (libp2p.status !== 'started') {
        throw new Error('Syncing databases needs a started IPFS instance. Start it with await ipfs.start(), or open the database with { sync: false }.')
      }
      try {
        // Exchange heads with peers. Registered first: it throws if this node already syncs this database,
        // and a peer that sees the subscription dials at once, so the handler must already be there
        await libp2p.handle(headsSyncAddress, handleReceiveHeads, { runOnLimitedConnection: true })
        pubsub.addEventListener('subscription-change', handlePeerSubscribed)
        pubsub.addEventListener('message', handleUpdateMessage)
        // Subscribe to the pubsub channel for this database through which updates are sent
        await pubsub.subscribe(address)
      } catch (e) {
        // Undo the partial start
        pubsub.removeEventListener('subscription-change', handlePeerSubscribed)
        pubsub.removeEventListener('message', handleUpdateMessage)
        // A duplicate handler belongs to another OrbitDB instance
        if (e.name !== 'DuplicateProtocolHandlerError') {
          await libp2p.unhandle(headsSyncAddress).catch(console.error)
        }
        throw e
      }
      // Remove disconnected peers from `peers`, as otherwise they will not resync heads on reconnection
      libp2p.addEventListener('peer:disconnect', handlePeerDisconnected)
      // Exchange again with a subscriber once a connection the exchange can use opens.
      libp2p.addEventListener('connection:open', handleConnectionOpen)
      started = true
      // Peers that were subscribed before this start bring no
      // `subscription-change`, so nothing would start an exchange with them
      // from this side. Start it now. A peer may dial us at the same moment;
      // then each side runs one exchange in each direction. That costs a second
      // round of heads and nothing else: 'join' is emitted once per peer, and
      // one of the two failing does not undo the other.
      // See https://github.com/orbitdb/orbitdb/issues/1255
      for (const remotePeer of pubsub.getSubscribers(address)) {
        startExchange(remotePeer)
      }
    }
  }

  // Start Sync automatically
  if (start !== false) {
    await startSync()
  }

  return {
    add,
    stop: stopSync,
    start: startSync,
    events,
    peers
  }
}

export { Sync as default }
