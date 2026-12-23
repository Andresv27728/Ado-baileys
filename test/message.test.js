import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  getMessageText,
  getChatJid,
  getSenderJid,
  isGroupMessage,
  isStatusMessage,
  jidToNumber,
  parseCommand,
} from '../src/message.js'
import { CommandRegistry } from '../src/commands.js'

test('getMessageText lee conversación y texto extendido', () => {
  assert.equal(getMessageText({ conversation: 'hola' }), 'hola')
  assert.equal(getMessageText({ extendedTextMessage: { text: 'qué tal' } }), 'qué tal')
})

test('getMessageText desenvuelve efímeros y lee captions', () => {
  const msg = { ephemeralMessage: { message: { extendedTextMessage: { text: 'secreto' } } } }
  assert.equal(getMessageText(msg), 'secreto')
  assert.equal(getMessageText({ imageMessage: { caption: 'foto' } }), 'foto')
  assert.equal(getMessageText({}), '')
  assert.equal(getMessageText(undefined), '')
})

test('jids y tipos de chat', () => {
  const group = { key: { remoteJid: '120363@g.us', participant: '34600@s.whatsapp.net' } }
  assert.equal(getChatJid(group), '120363@g.us')
  assert.equal(getSenderJid(group), '34600@s.whatsapp.net')
  assert.equal(isGroupMessage(group), true)
  assert.equal(isStatusMessage({ key: { remoteJid: 'status@broadcast' } }), true)
  assert.equal(jidToNumber('34600111222@s.whatsapp.net'), '34600111222')
  assert.equal(jidToNumber('34600111222:5@s.whatsapp.net'), '34600111222')
})

test('parseCommand con prefijo', () => {
  assert.deepEqual(parseCommand('!ping hola mundo', '!'), {
    command: 'ping',
    args: ['hola', 'mundo'],
    text: 'hola mundo',
    raw: '!ping hola mundo',
  })
  assert.equal(parseCommand('hola', '!'), null)
  assert.equal(parseCommand('!', '!'), null)
  assert.equal(parseCommand('/menu', '!'), null)
  assert.equal(parseCommand('/menu', '/').command, 'menu')
})

test('CommandRegistry registra, busca por alias y ejecuta', async () => {
  const registry = new CommandRegistry({ prefix: '!' })
  registry.register('ping', async (ctx) => ctx.reply('pong'), { aliases: ['p'], description: 'Responde pong' })

  assert.equal(registry.has('PING'), true)
  assert.equal(registry.has('p'), true)
  assert.equal(registry.list().length, 1)
  assert.match(registry.helpText(), /!ping/)

  let replied = ''
  const fakeClient = { sendMessage: async (jid, content) => { replied = content.text } }
  const msg = {
    key: { remoteJid: '34600@s.whatsapp.net', fromMe: false, id: '1' },
    message: { conversation: '!p' },
  }
  const executed = await registry.execute({ client: fakeClient, msg })
  assert.equal(executed, true)
  assert.equal(replied, 'pong')

  const plain = await registry.execute({ client: fakeClient, msg: { key: msg.key, message: { conversation: 'hola' } } })
  assert.equal(plain, false)
})
