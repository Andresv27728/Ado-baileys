import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  getMessageText,
  getAIRichResponse,
  getAIRichResponseText,
  getInteractiveResponse,
  buildReplyButtonsMessage,
  buildListMessage,
  buildInteractiveMessage,
  buildNativeFlowResponse,
  getChatJid,
  getSenderJid,
  resolveSenderJid,
  isGroupMessage,
  isStatusMessage,
  jidToNumber,
  parseCommand,
} from '../src/message.js'
import { CommandRegistry } from '../src/commands.js'
import { proto } from 'baileys'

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

test('fixture protobuf sintético lee AI Rich Response entrante sin afirmar envío a Meta AI', () => {
  const synthetic = proto.Message.create({
    richResponseMessage: {
      messageType: proto.AIRichResponseMessageType.AI_RICH_RESPONSE_TYPE_STANDARD,
      submessages: [
        { messageType: proto.AIRichResponseSubMessageType.AI_RICH_RESPONSE_TEXT, messageText: 'Respuesta sintética de Ado.' },
        { messageType: proto.AIRichResponseSubMessageType.AI_RICH_RESPONSE_TEXT, messageText: 'Segundo párrafo.' },
      ],
    },
  })
  const decoded = proto.Message.decode(proto.Message.encode(synthetic).finish())

  assert.equal(getAIRichResponse(decoded).submessages.length, 2)
  assert.equal(getAIRichResponseText(decoded), 'Respuesta sintética de Ado.\nSegundo párrafo.')
  assert.equal(getMessageText({ ephemeralMessage: { message: decoded } }), 'Respuesta sintética de Ado.\nSegundo párrafo.')
  assert.equal(getAIRichResponse({ conversation: 'texto normal' }), null)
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

test('resolveSenderJid prioriza el JID telefónico y elimina el sufijo de dispositivo', async () => {
  const direct = { key: { remoteJid: '120363@g.us', participant: '34600111222:5@s.whatsapp.net' } }
  assert.equal(await resolveSenderJid(direct), '34600111222@s.whatsapp.net')

  const alternate = {
    key: {
      remoteJid: '120363@g.us',
      participant: '123456789@lid',
      participantAlt: '34600111222:7@s.whatsapp.net',
    },
  }
  assert.equal(await resolveSenderJid(alternate), '34600111222@s.whatsapp.net')
})

test('resolveSenderJid consulta el mapeo LID persistente de Baileys y conserva el LID si falla', async () => {
  const msg = { key: { remoteJid: '120363@g.us', participant: '123456789@lid' } }
  let requestedLid = ''
  const mapped = await resolveSenderJid(msg, {
    getPNForLID: async (lid) => {
      requestedLid = lid
      return '34600111222:9@s.whatsapp.net'
    },
  })
  assert.equal(requestedLid, '123456789@lid')
  assert.equal(mapped, '34600111222@s.whatsapp.net')

  assert.equal(await resolveSenderJid(msg), '123456789@lid')
  assert.equal(await resolveSenderJid(msg, { getPNForLID: async () => null }), '123456789@lid')
  assert.equal(await resolveSenderJid(msg, { getPNForLID: async () => { throw new Error('no mapping') } }), '123456789@lid')
})

test('CommandRegistry pasa el PN resuelto a comandos y conserva senderJid original', async () => {
  const registry = new CommandRegistry()
  let received
  registry.register('owner', async (ctx) => {
    received = { sender: ctx.sender, senderJid: ctx.senderJid }
  })
  const msg = {
    key: { remoteJid: '120363@g.us', participant: '123456789@lid' },
    message: { conversation: '!owner' },
  }
  const client = {
    sock: { signalRepository: { lidMapping: { getPNForLID: async () => '34600111222:3@s.whatsapp.net' } } },
  }

  assert.equal(await registry.execute({ client, msg }), true)
  assert.deepEqual(received, { sender: '34600111222@s.whatsapp.net', senderJid: '123456789@lid' })
})

test('CommandRegistry resuelve el remitente también en respuestas interactivas', async () => {
  const registry = new CommandRegistry()
  let received
  registry.registerInteractive('owner:check', async (ctx) => {
    received = { sender: ctx.sender, senderJid: ctx.senderJid }
  })
  const msg = {
    key: { remoteJid: '120363@g.us', participant: '123456789@lid' },
    message: { buttonsResponseMessage: { selectedButtonId: 'owner:check' } },
  }
  const client = {
    sock: { signalRepository: { lidMapping: { getPNForLID: async () => '34600111222@s.whatsapp.net' } } },
  }

  assert.equal(await registry.execute({ client, msg }), true)
  assert.deepEqual(received, { sender: '34600111222@s.whatsapp.net', senderJid: '123456789@lid' })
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

test('getInteractiveResponse lee botón, template, lista y native flow', () => {
  assert.deepEqual(
    getInteractiveResponse({ buttonsResponseMessage: { selectedButtonId: 'b1', selectedDisplayText: 'Hola' } }),
    { id: 'b1', kind: 'button', displayText: 'Hola' }
  )
  assert.equal(
    getInteractiveResponse({ templateButtonReplyMessage: { selectedId: 't1' } }).id,
    't1'
  )
  assert.deepEqual(
    getInteractiveResponse({ listResponseMessage: { singleSelectReply: { selectedRowId: 'r3' } } }),
    { id: 'r3', kind: 'list', displayText: '' }
  )
  const flow = getInteractiveResponse({
    interactiveResponseMessage: {
      nativeFlowResponseMessage: { paramsJson: JSON.stringify({ id: 'n1', display_text: 'Sí' }) },
    },
  })
  assert.equal(flow.id, 'n1')
  assert.equal(flow.kind, 'native-flow')
  assert.equal(getInteractiveResponse({ conversation: 'hola' }), null)
})

test('buildReplyButtonsMessage y buildListMessage arman payloads interactivos', () => {
  const buttons = buildReplyButtonsMessage({
    body: '¿Qué quieres?',
    buttons: [{ id: 'a', text: 'A' }, { id: 'b', text: 'B' }],
  })
  assert.equal(buttons.interactive.nativeFlow.buttons.length, 2)
  assert.deepEqual(buttons.interactive.nativeFlow.buttons[0], { type: 'quick_reply', id: 'a', text: 'A' })
  assert.throws(() => buildReplyButtonsMessage({ body: 'x', buttons: [] }), TypeError)
  assert.throws(
    () => buildReplyButtonsMessage({ body: 'x', buttons: Array.from({ length: 11 }, (_, i) => ({ id: String(i), text: 'x' })) }),
    TypeError
  )

  const list = buildListMessage({
    title: 'Elige',
    description: 'Opciones',
    sections: [{ title: 'Sección', rows: [{ id: 'r1', title: 'Uno', description: 'Primero' }] }],
  })
  assert.equal(list.list.title, 'Elige')
  assert.equal(list.list.body, 'Opciones')
  assert.deepEqual(list.list.sections[0].rows[0], { id: 'r1', title: 'Uno', description: 'Primero' })
  assert.throws(() => buildListMessage({ title: 'x', sections: [] }), TypeError)
})

test('builders rich conservan nativeFlow, carousel y respuesta documentados', () => {
  const nativeFlow = buildInteractiveMessage({
    body: 'Visita',
    nativeFlow: { buttons: [{ type: 'cta_url', text: 'Abrir', url: 'https://example.test' }] },
  })
  assert.deepEqual(nativeFlow.interactive.nativeFlow.buttons[0], {
    type: 'cta_url', text: 'Abrir', url: 'https://example.test',
  })
  const carousel = buildInteractiveMessage({ carousel: { cards: [{ header: { image: { url: 'card.jpg' } }, buttons: [] }] } })
  assert.equal(carousel.interactive.carousel.cards.length, 1)
  assert.throws(() => buildInteractiveMessage({}), TypeError)
  assert.throws(() => buildInteractiveMessage({ nativeFlow: {}, carousel: {} }), TypeError)
  assert.deepEqual(buildNativeFlowResponse({ name: 'galaxy_message', params: { id: 'x' } }), {
    nativeFlowResponse: { name: 'galaxy_message', params: { id: 'x' } },
  })
  assert.throws(() => buildNativeFlowResponse({}), TypeError)
})

test('CommandRegistry enruta respuestas interactivas por id y por handler genérico', async () => {
  const registry = new CommandRegistry({ prefix: '!' })
  registry.registerInteractive('exacto', async (ctx) => ctx.reply(`exacto:${ctx.interactive.kind}`))
  registry.registerInteractiveHandler(async (ctx) => {
    if (ctx.interactive.id.startsWith('ado:')) {
      await ctx.reply(`genérico:${ctx.interactive.id}`)
      return true
    }
    return false
  })

  const sent = []
  const fakeClient = { sendMessage: async (jid, content) => { sent.push(content.text) } }
  const baseKey = { remoteJid: '34600@s.whatsapp.net', fromMe: false, id: '1' }

  const byButton = await registry.execute({
    client: fakeClient,
    msg: { key: baseKey, message: { buttonsResponseMessage: { selectedButtonId: 'exacto' } } },
  })
  assert.equal(byButton, true)
  assert.equal(sent.at(-1), 'exacto:button')

  const byList = await registry.execute({
    client: fakeClient,
    msg: { key: baseKey, message: { listResponseMessage: { singleSelectReply: { selectedRowId: 'ado:song:3' } } } },
  })
  assert.equal(byList, true)
  assert.equal(sent.at(-1), 'genérico:ado:song:3')

  const unknown = await registry.execute({
    client: fakeClient,
    msg: { key: baseKey, message: { buttonsResponseMessage: { selectedButtonId: 'otro' } } },
  })
  assert.equal(unknown, false)
})
