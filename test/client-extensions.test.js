import { test } from 'node:test'
import assert from 'node:assert/strict'
import { AdoClient } from '../src/client.js'

const newsletterMethods = {
  newsletterCreate: ['Canal', 'Descripción'],
  newsletterUpdate: ['newsletter@g.us', { name: 'Nuevo' }],
  newsletterSubscribers: ['newsletter@g.us'],
  newsletterMetadata: ['jid', 'newsletter@g.us'],
  newsletterFollow: ['newsletter@g.us'],
  newsletterUnfollow: ['newsletter@g.us'],
  newsletterMute: ['newsletter@g.us'],
  newsletterUnmute: ['newsletter@g.us'],
  newsletterUpdateName: ['newsletter@g.us', 'Nuevo'],
  newsletterUpdateDescription: ['newsletter@g.us', 'Texto'],
  newsletterUpdatePicture: ['newsletter@g.us', { url: 'synthetic.jpg' }],
  newsletterRemovePicture: ['newsletter@g.us'],
  newsletterReactMessage: ['newsletter@g.us', 'server-id', '👍'],
  newsletterFetchMessages: ['newsletter@g.us', 5, 10, 20],
  subscribeNewsletterUpdates: ['newsletter@g.us'],
  newsletterAdminCount: ['newsletter@g.us'],
  newsletterChangeOwner: ['newsletter@g.us', 'owner@s.whatsapp.net'],
  newsletterDemote: ['newsletter@g.us', 'user@s.whatsapp.net'],
  newsletterDelete: ['newsletter@g.us'],
}

test('métodos newsletter delegan método y argumentos exactos a sock falso', async () => {
  const calls = []
  const client = new AdoClient({ autoReconnect: false })
  client.sock = Object.fromEntries(Object.keys(newsletterMethods).map((name) => [name, async (...args) => {
    calls.push({ name, args })
    return { delegated: name }
  }]))

  for (const [name, args] of Object.entries(newsletterMethods)) {
    assert.deepEqual(await client[name](...args), { delegated: name })
  }
  assert.deepEqual(calls, Object.entries(newsletterMethods).map(([name, args]) => ({ name, args })))
})

test('sendStickerFromMessage descarga un sticker citado y lo reenvía como media normal', async () => {
  const client = new AdoClient({ autoReconnect: false })
  const stickerBytes = Buffer.from('sticker-fixture')
  const quotedMessage = {
    key: { remoteJid: 'grupo@g.us', id: 'sticker-1', fromMe: false, participant: 'user@s.whatsapp.net' },
    message: { stickerMessage: { mimetype: 'image/webp', isAnimated: false } },
  }
  const customOptions = { messageId: 'test-option' }
  const downloads = []
  const sends = []
  client.downloadMedia = async (message) => {
    downloads.push(message)
    return stickerBytes
  }
  client.sendSticker = async (...args) => {
    sends.push(args)
    return { key: { id: 'sent-sticker' } }
  }

  const result = await client.sendStickerFromMessage('grupo@g.us', quotedMessage, customOptions)

  assert.deepEqual(downloads, [{ stickerMessage: quotedMessage.message.stickerMessage }])
  assert.equal(sends.length, 1)
  assert.equal(sends[0][0], 'grupo@g.us')
  assert.equal(sends[0][1], stickerBytes)
  assert.deepEqual(sends[0][2], { ...customOptions, quoted: quotedMessage })
  assert.deepEqual(result, { key: { id: 'sent-sticker' } })
})

test('sendStickerFromMessage falla antes de descargar si el mensaje no contiene sticker', async () => {
  const client = new AdoClient({ autoReconnect: false })
  let downloads = 0
  client.downloadMedia = async () => { downloads += 1 }
  await assert.rejects(
    client.sendStickerFromMessage('grupo@g.us', { message: { imageMessage: {} } }),
    /no contiene un sticker compatible/,
  )
  assert.equal(downloads, 0)
})

test('downloadMedia pasa el nodo multimedia, no el contenedor, a downloadContentFromMessage', async () => {
  const client = new AdoClient({ autoReconnect: false })
  const stickerNode = { mediaKey: Buffer.from('key'), directPath: '/media/sticker' }
  const calls = []
  client._downloadContentFromMessage = async (...args) => {
    calls.push(args)
    return {
      async *[Symbol.asyncIterator]() {
        yield Buffer.from('sticker-')
        yield Buffer.from('bytes')
      },
    }
  }

  const result = await client.downloadMedia({ message: { stickerMessage: stickerNode } })

  assert.deepEqual(calls, [[stickerNode, 'sticker']])
  assert.equal(result.toString(), 'sticker-bytes')
})

test('onCall solo registra y entrega payload sintético del evento entrante', () => {
  const client = new AdoClient({ autoReconnect: false })
  const registrations = []
  client.sock = { ev: { on: (name, handler) => registrations.push({ name, handler }) } }
  let received
  assert.equal(client.onCall((payload) => { received = payload }), client)
  assert.equal(registrations[0].name, 'call')
  const syntheticEvent = [{
    chatId: 'owner@s.whatsapp.net',
    from: 'owner@s.whatsapp.net',
    id: 'synthetic-call',
    date: new Date('2026-12-23T18:00:00.000Z'),
    isVideo: false,
    status: 'offer',
    offline: false,
  }]
  registrations[0].handler(syntheticEvent)
  assert.equal(received, syntheticEvent)
})

test('métodos de llamada delegan solo rechazo entrante y creación de enlace a socket mock', async () => {
  const calls = []
  const client = new AdoClient({ autoReconnect: false })
  client.sock = {
    rejectCall: async (...args) => { calls.push({ method: 'rejectCall', args }) },
    createCallLink: async (...args) => { calls.push({ method: 'createCallLink', args }); return 'synthetic-link-token' },
  }

  await client.rejectCall('call-id', 'owner@s.whatsapp.net')
  assert.equal(await client.createCallLink('audio', { startTime: 1766500000 }, 5000), 'synthetic-link-token')
  assert.deepEqual(calls, [
    { method: 'rejectCall', args: ['call-id', 'owner@s.whatsapp.net'] },
    { method: 'createCallLink', args: ['audio', { startTime: 1766500000 }, 5000] },
  ])
})
