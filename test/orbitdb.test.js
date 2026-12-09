import { strictEqual, notStrictEqual } from 'assert'
import { rimraf } from 'rimraf'
import fs from 'fs'
import path from 'path'
import { createOrbitDB, isIdentity, KeyValueIndexed, IPFSBlockStorage } from '../src/index.js'
import connectPeers from './utils/connect-nodes.js'
import createHelia from './utils/create-helia.js'
import pathJoin from '../src/utils/path-join.js'
import { createHeliaLight } from 'helia'
import { withLibp2pLight } from '@helia/libp2p'
import { identify } from '@libp2p/identify'
import * as dagCbor from '@ipld/dag-cbor'

const isBrowser = () => typeof window !== 'undefined'

describe('OrbitDB', function () {
  this.timeout(5000)

  let ipfs1, ipfs2
  let orbitdb1

  before(async () => {
    [ipfs1, ipfs2] = await Promise.all([createHelia(), createHelia()])
    await connectPeers(ipfs1, ipfs2)
  })

  after(async () => {
    if (ipfs1) {
      await ipfs1.stop()
    }
    if (ipfs2) {
      await ipfs2.stop()
    }
    await rimraf('./ipfs1')
    await rimraf('./ipfs2')
  })

  describe('OrbitDB instance creation - defaults', () => {
    before(async () => {
      await rimraf('./orbitdb')
      orbitdb1 = await createOrbitDB({ ipfs: ipfs1 })
    })

    after(async () => {
      if (orbitdb1) {
        await orbitdb1.stop()
      }
      await rimraf('./orbitdb')
    })

    it('has an IPFS instance', async () => {
      notStrictEqual(orbitdb1.ipfs, undefined)
      strictEqual(typeof orbitdb1.ipfs, 'object')
    })

    it('has the IPFS instance given as a parameter', async () => {
      const { id: expectedId } = ipfs1.libp2p.peerId
      const { id: resultId } = orbitdb1.ipfs.libp2p.peerId
      strictEqual(expectedId, resultId)
    })

    it('has a directory', async () => {
      notStrictEqual(orbitdb1.directory, undefined)
      strictEqual(typeof orbitdb1.directory, 'string')
    })

    it('has the directory given as a parameter', async () => {
      strictEqual(orbitdb1.directory, './orbitdb')
    })

    it('has a keystore', async () => {
      notStrictEqual(orbitdb1.keystore, undefined)
      strictEqual(typeof orbitdb1.keystore, 'object')
    })

    it('has a keystore that contains a private key for the created identity', async () => {
      const privateKey = await orbitdb1.keystore.getKey(orbitdb1.identity.id)
      notStrictEqual(privateKey, undefined)
      strictEqual(privateKey.constructor.name, 'Secp256k1PrivateKey')
      notStrictEqual(privateKey.raw, undefined)
      notStrictEqual(privateKey.publicKey, undefined)
    })

    it('has a keystore that contains a public key that matches the identity\'s public key', async () => {
      const privateKey = await orbitdb1.keystore.getKey(orbitdb1.identity.id)
      const publicKey = await orbitdb1.keystore.getPublic(privateKey)
      notStrictEqual(publicKey, undefined)
      strictEqual(typeof publicKey, 'string')
      strictEqual(publicKey, orbitdb1.identity.publicKey)
    })

    it('creates a directory for the keystore', async () => {
      const directoryExists = fs.existsSync(path.join('./orbitdb/keystore'))
      strictEqual(directoryExists, true)
    })

    it('has an identity', async () => {
      notStrictEqual(orbitdb1.identity, undefined)
      strictEqual(typeof orbitdb1.identity, 'object')
    })

    it('creates a valid identity', async () => {
      strictEqual(isIdentity(orbitdb1.identity), true)
    })

    it('has a peerId', async () => {
      notStrictEqual(orbitdb1.peerId, undefined)
    })

    it('has a peerId of type Ed25519', async () => {
      strictEqual(orbitdb1.peerId.type, 'Ed25519')
    })

    it('has a peerId that matches the IPFS id', async () => {
      const id = ipfs1.libp2p.peerId
      strictEqual(orbitdb1.peerId, id)
    })

    it('has an open function', async () => {
      notStrictEqual(orbitdb1.open, undefined)
      strictEqual(typeof orbitdb1.open, 'function')
    })

    it('has a stop function', async () => {
      notStrictEqual(orbitdb1.stop, undefined)
      strictEqual(typeof orbitdb1.stop, 'function')
    })
  })

  describe('OrbitDB instance creation - user given parameters', () => {
    before(async () => {
      await rimraf('./orbitdb1')
      orbitdb1 = await createOrbitDB({ ipfs: ipfs1, id: 'user1', directory: './orbitdb1' })
    })

    after(async () => {
      if (orbitdb1) {
        await orbitdb1.stop()
      }
      await rimraf('./orbitdb1')
    })

    it('has an IPFS instance', async () => {
      notStrictEqual(orbitdb1.ipfs, undefined)
      strictEqual(typeof orbitdb1.ipfs, 'object')
    })

    it('has the IPFS instance given as a parameter', async () => {
      const { id: expectedId } = ipfs1.libp2p.peerId
      const { id: resultId } = orbitdb1.ipfs.libp2p.peerId
      strictEqual(expectedId, resultId)
    })

    it('has a directory', async () => {
      notStrictEqual(orbitdb1.directory, undefined)
      strictEqual(typeof orbitdb1.directory, 'string')
    })

    it('has the directory given as a parameter', async () => {
      strictEqual(orbitdb1.directory, './orbitdb1')
    })

    it('has a keystore', async () => {
      notStrictEqual(orbitdb1.keystore, undefined)
      strictEqual(typeof orbitdb1.keystore, 'object')
    })

    it('has a keystore that contains a private key for the created identity', async () => {
      const privateKey = await orbitdb1.keystore.getKey(orbitdb1.identity.id)
      notStrictEqual(privateKey, undefined)
      strictEqual(privateKey.constructor.name, 'Secp256k1PrivateKey')
      notStrictEqual(privateKey.raw, undefined)
      notStrictEqual(privateKey.publicKey, undefined)
    })

    it('has a keystore that contains a public key that matches the identity\'s public key', async () => {
      const privateKey = await orbitdb1.keystore.getKey(orbitdb1.identity.id)
      const publicKey = await orbitdb1.keystore.getPublic(privateKey)
      notStrictEqual(publicKey, undefined)
      strictEqual(typeof publicKey, 'string')
      strictEqual(publicKey, orbitdb1.identity.publicKey)
    })

    it('creates a directory for the keystore', async () => {
      const directoryExists = fs.existsSync(path.join('./orbitdb1/keystore'))
      strictEqual(directoryExists, true)
    })

    it('has an identity', async () => {
      notStrictEqual(orbitdb1.identity, undefined)
      strictEqual(typeof orbitdb1.identity, 'object')
    })

    it('creates a valid identity', async () => {
      strictEqual(isIdentity(orbitdb1.identity), true)
    })

    it('has a peerId', async () => {
      notStrictEqual(orbitdb1.peerId, undefined)
    })

    it('has a peerId of type Ed25519', async () => {
      strictEqual(orbitdb1.peerId.type, 'Ed25519')
    })

    it('has a peerId that matches the IPFS id', async () => {
      const id = ipfs1.libp2p.peerId
      strictEqual(orbitdb1.peerId, id)
    })

    it('has an open function', async () => {
      notStrictEqual(orbitdb1.open, undefined)
      strictEqual(typeof orbitdb1.open, 'function')
    })

    it('has a stop function', async () => {
      notStrictEqual(orbitdb1.stop, undefined)
      strictEqual(typeof orbitdb1.stop, 'function')
    })
  })

  describe('OrbitDB instance creation - errors', () => {
    after(async () => {
      if (orbitdb1) {
        await orbitdb1.stop()
      }
    })

    it('throws an error if given an empty parameters object', async () => {
      let err
      try {
        orbitdb1 = await createOrbitDB({})
      } catch (e) {
        err = e
      }
      notStrictEqual(err, undefined)
      strictEqual(err.message, 'IPFS instance is a required argument.')
    })

    it('throws an error if IPFS instance is not given', async () => {
      let err
      try {
        orbitdb1 = await createOrbitDB()
      } catch (e) {
        err = e
      }
      notStrictEqual(err, undefined)
      strictEqual(err.message, 'IPFS instance is a required argument.')
    })

    it('throws an error if IPFS instance has not been started', async () => {
      const ipfs = withLibp2pLight(createHeliaLight(), {})
      let err
      try {
        await createOrbitDB({ ipfs })
      } catch (e) {
        err = e
      }
      notStrictEqual(err, undefined)
      strictEqual(err.message, 'Helia 7\'s createHelia() no longer starts the node. Start the Helia node with const ipfs = await createHelia({ ... }).start().')
      strictEqual(err.cause.name, 'NotStartedError')
    })

    it('throws an error if IPFS instance has no libp2p node', async () => {
      const ipfs = createHeliaLight()
      let err
      try {
        await createOrbitDB({ ipfs })
      } catch (e) {
        err = e
      }
      notStrictEqual(err, undefined)
      strictEqual(err.message, 'OrbitDB needs an IPFS instance with libp2p. Use createHelia(), or add libp2p to createHeliaLight() with withLibp2p().')
    })

    it('throws an error if IPFS instance has no dag-cbor codec', async () => {
      const directory = './orbitdb-no-dag-cbor'
      const ipfs = await withLibp2pLight(createHeliaLight(), { services: { identify: identify() } }).start()
      let err
      try {
        await createOrbitDB({ ipfs, directory })
      } catch (e) {
        err = e
      } finally {
        await ipfs.stop()
      }
      notStrictEqual(err, undefined)
      strictEqual(err.message, 'Helia 7\'s createHeliaLight() does not include the dag-cbor codec. Pass codecs: [dagCbor] to createHeliaLight().')
      strictEqual(err.cause.name, 'UnknownCodecError')
      // fs is stubbed in the browser bundle
      if (!isBrowser()) {
        strictEqual(fs.existsSync(directory), false)
      }
    })

    describe('libp2p without pubsub', () => {
      const directory = './orbitdb-no-pubsub'
      let ipfs, orbitdb

      before(async () => {
        ipfs = await withLibp2pLight(createHeliaLight({ codecs: [dagCbor] }), { services: { identify: identify() } }).start()
        orbitdb = await createOrbitDB({ ipfs, directory })
      })

      after(async () => {
        if (orbitdb) {
          await orbitdb.stop()
        }
        if (ipfs) {
          await ipfs.stop()
        }
        await rimraf(directory)
      })

      const pubsubError = 'Syncing databases needs a libp2p pubsub service. Pass services: { ...libp2pDefaults().services, pubsub: gossipsub({ allowPublishToZeroTopicPeers: true }) } in the libp2p options (libp2pDefaults comes from @helia/libp2p, or helia in Helia 6), or open the database with { sync: false }.'

      it('opens a database that does not sync', async () => {
        const db = await orbitdb.open('local-only', { sync: false })
        await db.add('hello')
        strictEqual((await db.all())[0].value, 'hello')
        await db.close()
      })

      it('throws an error when a database starts syncing', async () => {
        let err
        try {
          await orbitdb.open('synced')
        } catch (e) {
          err = e
        }
        notStrictEqual(err, undefined)
        strictEqual(err.message, pubsubError)
      })

      it('reopens a database without sync after it failed to open with sync', async () => {
        let err
        try {
          await orbitdb.open('retried')
        } catch (e) {
          err = e
        }
        strictEqual(err.message, pubsubError)

        const db = await orbitdb.open('retried', { sync: false })
        await db.add('hello')
        strictEqual((await db.all())[0].value, 'hello')
        await db.close()
      })

      it('reopens a KeyValueIndexed database without sync after it failed to open with sync', async () => {
        let err
        try {
          await orbitdb.open('retried-kv', { Database: KeyValueIndexed() })
        } catch (e) {
          err = e
        }
        strictEqual(err.message, pubsubError)

        const db = await orbitdb.open('retried-kv', { Database: KeyValueIndexed(), sync: false })
        await db.put('key', 'value')
        strictEqual(await db.get('key'), 'value')
        await db.close()
      })

      it('keeps storages passed to open() usable after it failed to open with sync', async () => {
        const entryStorage = await IPFSBlockStorage({ ipfs, pin: true })
        let err
        try {
          await orbitdb.open('caller-storage', { entryStorage })
        } catch (e) {
          err = e
        }
        notStrictEqual(err, undefined)
        strictEqual(err.message, pubsubError)

        const db = await orbitdb.open('caller-storage', { entryStorage, sync: false })
        await db.add('hello')
        strictEqual((await db.all())[0].value, 'hello')
        await db.close()
      })

      it('throws an error when sync is started later and keeps the database usable', async () => {
        const db = await orbitdb.open('sync-later', { sync: false })
        let err
        try {
          await db.sync.start()
        } catch (e) {
          err = e
        }
        notStrictEqual(err, undefined)
        strictEqual(err.message, pubsubError)

        await db.add('hello')
        strictEqual((await db.all())[0].value, 'hello')
        await db.close()
      })
    })

    it('throws an error when a database starts syncing on a stopped IPFS instance', async () => {
      const directory = './orbitdb-stopped-ipfs'
      const ipfs = await createHelia()
      let orbitdb, err
      try {
        orbitdb = await createOrbitDB({ ipfs, directory })
        await ipfs.stop()
        await orbitdb.open('synced')
      } catch (e) {
        err = e
      } finally {
        if (orbitdb) {
          await orbitdb.stop()
        }
        if (ipfs.status !== 'stopped') {
          await ipfs.stop()
        }
        await rimraf(directory)
      }
      notStrictEqual(err, undefined)
      strictEqual(err.message, 'Syncing databases needs a started IPFS instance. Start it with await ipfs.start(), or open the database with { sync: false }.')
    })

    it('leaves the other database syncing when a second OrbitDB on the same IPFS instance opens it', async () => {
      const directory1 = './orbitdb-shared-ipfs-1'
      const directory2 = './orbitdb-shared-ipfs-2'
      const ipfs = await createHelia()
      const pubsub = ipfs.libp2p.services.pubsub
      let orbitdbA, orbitdbB, err
      try {
        orbitdbA = await createOrbitDB({ ipfs, directory: directory1 })
        orbitdbB = await createOrbitDB({ ipfs, directory: directory2 })
        const db = await orbitdbA.open('shared')
        const messageListeners = pubsub.listenerCount('message')
        const subscriptionListeners = pubsub.listenerCount('subscription-change')

        try {
          await orbitdbB.open(db.address)
        } catch (e) {
          err = e
        }

        notStrictEqual(err, undefined)
        strictEqual(err.name, 'DuplicateProtocolHandlerError')
        strictEqual(pubsub.listenerCount('message'), messageListeners)
        strictEqual(pubsub.listenerCount('subscription-change'), subscriptionListeners)
        strictEqual(pubsub.getTopics().includes(db.address), true)
        strictEqual(ipfs.libp2p.getProtocols().includes(pathJoin('/orbitdb/heads/', db.address)), true)
      } finally {
        if (orbitdbA) {
          await orbitdbA.stop()
        }
        if (orbitdbB) {
          await orbitdbB.stop()
        }
        await ipfs.stop()
        await rimraf(directory1)
        await rimraf(directory2)
      }
    })

    it('removes its listeners and heads handler when subscribing fails', async () => {
      const directory = './orbitdb-subscribe-fails'
      const ipfs = await createHelia()
      const pubsub = ipfs.libp2p.services.pubsub
      const error = new Error('subscribe failed')
      let orbitdb, err
      try {
        orbitdb = await createOrbitDB({ ipfs, directory })
        const messageListeners = pubsub.listenerCount('message')
        const subscriptionListeners = pubsub.listenerCount('subscription-change')
        const protocols = ipfs.libp2p.getProtocols()

        pubsub.subscribe = () => { throw error }
        try {
          await orbitdb.open('subscribe-fails')
        } catch (e) {
          err = e
        } finally {
          delete pubsub.subscribe
        }

        strictEqual(err, error)
        strictEqual(pubsub.listenerCount('message'), messageListeners)
        strictEqual(pubsub.listenerCount('subscription-change'), subscriptionListeners)
        strictEqual(ipfs.libp2p.getProtocols().length, protocols.length)

        const db = await orbitdb.open('subscribe-fails')
        strictEqual(pubsub.getTopics().includes(db.address), true)
      } finally {
        if (orbitdb) {
          await orbitdb.stop()
        }
        await ipfs.stop()
        await rimraf(directory)
      }
    })

    it('rethrows the subscribe error when removing the heads handler also fails', async () => {
      const directory = './orbitdb-unhandle-fails'
      const ipfs = await createHelia()
      const pubsub = ipfs.libp2p.services.pubsub
      const error = new Error('subscribe failed')
      let orbitdb, err
      try {
        orbitdb = await createOrbitDB({ ipfs, directory })
        pubsub.subscribe = () => { throw error }
        ipfs.libp2p.unhandle = async () => { throw new Error('unhandle failed') }
        try {
          await orbitdb.open('unhandle-fails')
        } catch (e) {
          err = e
        } finally {
          delete pubsub.subscribe
          delete ipfs.libp2p.unhandle
        }
        strictEqual(err, error)
      } finally {
        if (orbitdb) {
          await orbitdb.stop()
        }
        await ipfs.stop()
        await rimraf(directory)
      }
    })

    it('removes its heads handler when registering it fails partway', async () => {
      const directory = './orbitdb-handle-fails'
      const ipfs = await createHelia()
      const error = new Error('peer store write failed')
      let orbitdb, err
      try {
        orbitdb = await createOrbitDB({ ipfs, directory })
        const protocols = ipfs.libp2p.getProtocols()

        // Register the handler, then fail like a rejected peer store write
        const handle = ipfs.libp2p.handle.bind(ipfs.libp2p)
        ipfs.libp2p.handle = async (...args) => {
          await handle(...args)
          throw error
        }
        try {
          await orbitdb.open('handle-fails')
        } catch (e) {
          err = e
        } finally {
          delete ipfs.libp2p.handle
        }

        strictEqual(err, error)
        strictEqual(ipfs.libp2p.getProtocols().length, protocols.length)

        const db = await orbitdb.open('handle-fails')
        strictEqual(ipfs.libp2p.services.pubsub.getTopics().includes(db.address), true)
      } finally {
        if (orbitdb) {
          await orbitdb.stop()
        }
        await ipfs.stop()
        await rimraf(directory)
      }
    })

    it('rethrows other errors from reading the libp2p node unchanged', async () => {
      const error = new TypeError('broken getter')
      const ipfs = { get libp2p () { throw error } }
      let err
      try {
        await createOrbitDB({ ipfs })
      } catch (e) {
        err = e
      }
      strictEqual(err, error)
    })

    it('doesn\'t create the data directory when an error occurs', async () => {
      // A bit hacky but 🤷‍♂️
      if (isBrowser) {
        return
      }

      try {
        orbitdb1 = await createOrbitDB()
      } catch (e) {
      }
      const dataDirectoryExists = fs.existsSync(path.join('./orbitdb'))
      const keysDirectoryExists = fs.existsSync(path.join('./orbitdb/keystore'))
      strictEqual(dataDirectoryExists, false)
      strictEqual(keysDirectoryExists, false)
    })
  })
})
