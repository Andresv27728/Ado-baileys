/**
 * Utilidades puras para trabajar con mensajes de Baileys.
 * Este módulo no importa `baileys`, así que se puede testear sin conexión.
 */

/** Extrae el texto visible de un mensaje, quitando envoltorios habituales. */
export function getMessageText(message) {
  if (!message) return ''

  // Desenvuelve mensajes efímeros / con vista única / de documento con caption.
  const content =
    message.ephemeralMessage?.message ??
    message.viewOnceMessage?.message ??
    message.viewOnceMessageV2?.message ??
    message.viewOnceMessageV2Extension?.message ??
    message.documentWithCaptionMessage?.message ??
    message

  if (typeof content.conversation === 'string') return content.conversation
  if (content.extendedTextMessage?.text) return content.extendedTextMessage.text
  if (content.imageMessage?.caption) return content.imageMessage.caption
  if (content.videoMessage?.caption) return content.videoMessage.caption
  if (content.documentMessage?.caption) return content.documentMessage.caption

  // Respuestas a botones y listas.
  const buttonId =
    content.buttonsResponseMessage?.selectedButtonId ??
    content.templateButtonReplyMessage?.selectedId
  if (buttonId) return buttonId

  const listId = content.listResponseMessage?.singleSelectReply?.selectedRowId
  if (listId) return listId

  return ''
}

/** JID del chat donde ocurrió el mensaje. */
export function getChatJid(msg) {
  return msg?.key?.remoteJid ?? ''
}

/** JID de quien envió el mensaje (participante en grupos, remoteJid en privados). */
export function getSenderJid(msg) {
  return msg?.key?.participant ?? msg?.key?.remoteJid ?? ''
}

export function isGroupMessage(msg) {
  return getChatJid(msg).endsWith('@g.us')
}

export function isStatusMessage(msg) {
  return getChatJid(msg) === 'status@broadcast'
}

export function isFromMe(msg) {
  return Boolean(msg?.key?.fromMe)
}

/** Número de teléfono desde un JID PN (`34600111222@s.whatsapp.net` -> `34600111222`). */
export function jidToNumber(jid) {
  if (!jid) return ''
  return jid.split('@')[0].split(':')[0]
}

/**
 * Parsea un comando con prefijo.
 * `parseCommand('!ping hola', '!')` -> `{ command: 'ping', args: ['hola'], text: 'hola' }`
 * Devuelve `null` si el texto no empieza por el prefijo o no hay comando.
 */
export function parseCommand(text, prefix = '!') {
  if (typeof text !== 'string' || !prefix) return null
  const trimmed = text.trim()
  if (!trimmed.startsWith(prefix)) return null

  const body = trimmed.slice(prefix.length).trim()
  if (!body) return null

  const [rawCommand, ...rest] = body.split(/\s+/)
  const args = rest
  return {
    command: rawCommand.toLowerCase(),
    args,
    /** Texto completo tras el comando, sin recortar comillas internas. */
    text: args.join(' '),
    raw: trimmed,
  }
}
