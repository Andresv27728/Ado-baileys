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
