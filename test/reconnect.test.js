import { test } from 'node:test'
import assert from 'node:assert/strict'
import { AdoClient } from '../src/client.js'
import {
  classifyDisconnect,
  computeBackoffDelay,
  getDisconnectStatusCode,
  isRetryableSendError,
} from '../src/reconnect.js'

const boom = (statusCode) => ({ output: { statusCode } })

test('classifyDisconnect: 515 inmediato, transitorios con backoff, fatales paran', () => {
  assert.equal(classifyDisconnect({ error: boom(515) }).action, 'immediate')
  assert.equal(classifyDisconnect({ error: boom(515) }).reason, 'restartRequired')

  for (const code of [408, 428, 500, 503]) {
    const c = classifyDisconnect({ error: boom(code) })
    assert.equal(c.action, 'backoff', `código ${code}`)
    assert.equal(c.fatal, false)
  }

  for (const code of [401, 403, 411, 440]) {
    const c = classifyDisconnect({ error: boom(code) })
    assert.equal(c.action, 'stop', `código ${code}`)
    assert.equal(c.fatal, true)
  }

  const unknown = classifyDisconnect(undefined)
  assert.equal(unknown.action, 'backoff')
  assert.equal(unknown.statusCode, undefined)
})

test('getDisconnectStatusCode lee Boom, error directo y lastDisconnect', () => {
  assert.equal(getDisconnectStatusCode(boom(408)), 408)
  assert.equal(getDisconnectStatusCode({ error: boom(503) }), 503)
  assert.equal(getDisconnectStatusCode({ lastDisconnect: { error: boom(440) } }), 440)
  assert.equal(getDisconnectStatusCode(new Error('x')), undefined)
  assert.equal(getDisconnectStatusCode(null), undefined)
})

test('computeBackoffDelay crece exponencialmente y respeta el máximo', () => {
  const opts = { baseDelay: 1000, maxDelay: 30000, factor: 2, jitterRatio: 0 }
  assert.equal(computeBackoffDelay(0, opts), 1000)
  assert.equal(computeBackoffDelay(1, opts), 2000)
  assert.equal(computeBackoffDelay(2, opts), 4000)
  assert.equal(computeBackoffDelay(10, opts), 30000)
  const withJitter = computeBackoffDelay(2, { ...opts, jitterRatio: 0.2 })
  assert.ok(withJitter >= 4000 && withJitter <= 4800, `jitter dentro de rango: ${withJitter}`)
})

test('isRetryableSendError solo para caídas transitorias', () => {
  assert.equal(isRetryableSendError(boom(428)), true)
  assert.equal(isRetryableSendError(boom(401)), false)
  assert.equal(isRetryableSendError(new Error('x')), false)
})

test('_handleDisconnect: fatal notifica y no programa reconexión; transitorio sí', () => {
  const states = []
  let fatal = null
  const client = new AdoClient({
    reconnect: { baseDelay: 10, maxDelay: 50, immediateDelay: 1 },
    onConnectionState: (s) => states.push(s.state),
    onFatalError: (c) => { fatal = c },
  })

  client._handleDisconnect({ error: boom(401) })
  assert.equal(fatal?.statusCode, 401)
  assert.equal(client.connectionState, 'fatal')
  assert.equal(client._reconnectTimer, null)
  client._cancelReconnect()

  const transient = new AdoClient({
    reconnect: { baseDelay: 10, maxDelay: 50, immediateDelay: 1 },
    onReconnect: () => {},
  })
  transient._handleDisconnect({ error: boom(503) })
  assert.equal(transient.connectionState, 'reconnecting')
  assert.ok(transient._reconnectTimer, 'programa el temporizador')
  transient._cancelReconnect()
  assert.equal(transient._reconnectTimer, null)
  assert.ok(states.length >= 1)
})

test('_handleDisconnect respeta cierre manual y autoReconnect=false', () => {
  const manual = new AdoClient({ reconnect: { baseDelay: 10, maxDelay: 50 } })
  manual._intentionalClose = true
  manual._handleDisconnect({ error: boom(503) })
  assert.equal(manual._reconnectTimer, null)
  assert.equal(manual.connectionState, 'closed')

  const off = new AdoClient({ autoReconnect: false })
  off._handleDisconnect({ error: boom(503) })
  assert.equal(off._reconnectTimer, null)
  assert.equal(off.connectionState, 'closed')
})

test('_scheduleReconnect agota intentos y notifica fatal', () => {
  let fatal = null
  const client = new AdoClient({
    reconnect: { baseDelay: 10, maxDelay: 50, maxAttempts: 2 },
    onFatalError: (c) => { fatal = c },
  })
  const classification = classifyDisconnect({ error: boom(503) })
  client._scheduleReconnect(classification)
  assert.equal(client._reconnectAttempt, 1)
  client._cancelReconnect()
  client._scheduleReconnect(classification)
  assert.equal(client._reconnectAttempt, 2)
  client._cancelReconnect()
  client._scheduleReconnect(classification)
  assert.equal(fatal?.fatal, true)
  assert.match(fatal.message, /agotada/)
  client._cancelReconnect()
})

test('_handleCommandError captura el error y llama al callback sin romper el bucle', () => {
  const seen = []
  const client = new AdoClient({ onCommandError: (error, msg) => seen.push([error.message, msg.key.id]) })
  client._handleCommandError(new Error('boom'), { key: { id: 'm1' } })
  assert.deepEqual(seen, [['boom', 'm1']])
})

test('disconnect marca cierre intencional y cancela la reconexión', async () => {
  const client = new AdoClient({ reconnect: { baseDelay: 60000, maxDelay: 60000 } })
  client._scheduleReconnect(classifyDisconnect({ error: boom(503) }))
  assert.ok(client._reconnectTimer)
  await client.disconnect()
  assert.equal(client._intentionalClose, true)
  assert.equal(client._reconnectTimer, null)
  assert.equal(client.sock, null)
  assert.equal(client.connectionState, 'closed')
  assert.equal(client._reconnectAttempt, 0)
})
