import { test } from 'node:test'
import assert from 'node:assert/strict'
import { AdoClient, DEFAULT_PAIRING_CODE, normalizePhoneNumber } from '../src/client.js'

test('normalizePhoneNumber limpia + y espacios', () => {
  assert.equal(normalizePhoneNumber('+34 600-111 222'), '34600111222')
  assert.equal(normalizePhoneNumber('34600111222'), '34600111222')
  assert.throws(() => normalizePhoneNumber('123'), TypeError)
  assert.throws(() => normalizePhoneNumber(''), TypeError)
})

test('constructor valida authMode y normaliza el teléfono', () => {
  assert.throws(() => new AdoClient({ authMode: 'magia' }), TypeError)
  const client = new AdoClient({ authMode: 'pairing-code', phoneNumber: '+34 600111222' })
  assert.equal(client.authMode, 'pairing-code')
  assert.equal(client.phoneNumber, '34600111222')
  assert.equal(client._pairingRequested, false)
})

test('el código personalizado por defecto es 12345678 y se valida a 8 caracteres', async () => {
  assert.equal(DEFAULT_PAIRING_CODE, '12345678')
  const client = new AdoClient({ authMode: 'pairing-code', phoneNumber: '34600111222' })
  assert.equal(client.customPairingCode, '12345678')
  assert.throws(() => new AdoClient({ customPairingCode: '123' }), TypeError)

  let usedCode = null
  client.sock = {
    authState: { creds: { registered: false } },
    requestPairingCode: async (phone, code) => { usedCode = code; return code },
  }
  assert.equal(await client._requestPairingCodeOnce(), '12345678')
  assert.equal(usedCode, '12345678')
})

test('_requestPairingCodeOnce pide el código una sola vez y respeta sesiones registradas', async () => {
  const client = new AdoClient({ authMode: 'pairing-code', phoneNumber: '34600111222' })
  let calls = 0
  client.sock = {
    authState: { creds: { registered: false } },
    requestPairingCode: async (phone) => {
      calls++
      assert.equal(phone, '34600111222')
      return 'ABCD1234'
    },
  }
  const code = await client._requestPairingCodeOnce()
  assert.equal(code, 'ABCD1234')
  assert.equal(calls, 1)
  // Segunda llamada: no repite la petición.
  assert.equal(await client._requestPairingCodeOnce(), null)
  assert.equal(calls, 1)

  const registered = new AdoClient({ authMode: 'pairing-code', phoneNumber: '34600111222' })
  registered.sock = {
    authState: { creds: { registered: true } },
    requestPairingCode: async () => { throw new Error('no debería llamarse') },
  }
  assert.equal(await registered._requestPairingCodeOnce(), null)
})

test('_requestPairingCodeOnce sin número no llama a Baileys y devuelve null', async () => {
  const client = new AdoClient({ authMode: 'pairing-code' })
  client.sock = {
    authState: { creds: { registered: false } },
    requestPairingCode: async () => { throw new Error('no debería llamarse') },
  }
  assert.equal(await client._requestPairingCodeOnce(), null)
})

test('_requestPairingCodeOnce permite reintentar después de que Baileys rechaza la primera petición', async () => {
  const client = new AdoClient({ authMode: 'pairing-code', phoneNumber: '34600111222' })
  let calls = 0
  client.sock = {
    authState: { creds: { registered: false } },
    requestPairingCode: async () => {
      calls++
      if (calls === 1) throw new Error('rate limit temporal')
      return 'ABCD1234'
    },
  }

  const originalError = console.error
  console.error = () => {}
  try {
    assert.equal(await client._requestPairingCodeOnce(), null)
    assert.equal(client._pairingRequested, false)
    assert.equal(await client._requestPairingCodeOnce(), 'ABCD1234')
  } finally {
    console.error = originalError
  }
  assert.equal(calls, 2)
  assert.equal(client._pairingRequested, true)
})
