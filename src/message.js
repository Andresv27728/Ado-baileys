/**
 * Utilidades puras para trabajar con mensajes de Baileys.
 * Este módulo no importa `baileys`, así que se puede testear sin conexión.
 */

/** Extrae el texto visible de un mensaje, quitando envoltorios habituales. */
export function getMessageText(message) {
  if (!message) return ''

  // Desenvuelve mensajes efímeros / con vista única / de documento con caption.
  const content = unwrapMessageContent(message)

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

  // AI Rich Response puede incluir texto en submensajes protobuf; el objeto completo
  // sigue disponible para que el consumidor inspeccione metadata y partes no textuales.
  return getAIRichResponseText(content)
}

/** Devuelve el payload `richResponseMessage` entrante de proto.Message, o null. */
export function getAIRichResponse(message) {
  const content = unwrapMessageContent(message)
  return content.richResponseMessage ?? null
}

/** Extrae y concatena las partes textuales de AI Rich Response; no interpreta UI/A2UI. */
export function getAIRichResponseText(message) {
  const rich = getAIRichResponse(message)
  if (!Array.isArray(rich?.submessages)) return ''
  return rich.submessages
    .map((part) => typeof part?.messageText === 'string' ? part.messageText : '')
    .filter((text) => text.trim().length > 0)
    .join('\n')
}

/** JID del chat donde ocurrió el mensaje. */
export function getChatJid(msg) {
  return msg?.key?.remoteJid ?? ''
}

/** JID de quien envió el mensaje (participante en grupos, remoteJid en privados). */
export function getSenderJid(msg) {
  return msg?.key?.participant ?? msg?.key?.remoteJid ?? ''
}

function isPhoneJid(value) {
  const jid = String(value ?? '').trim()
  if (/^\+?\d{7,15}$/.test(jid)) return true
  const at = jid.lastIndexOf('@')
  if (at <= 0) return false
  return ['s.whatsapp.net', 'c.us', 'hosted'].includes(jid.slice(at + 1).toLowerCase())
}

function normalizePhoneJid(value) {
  const jid = String(value ?? '').trim()
  if (/^\+?\d{7,15}$/.test(jid)) return `${jid.replace(/\D/g, '')}@s.whatsapp.net`
  const at = jid.lastIndexOf('@')
  if (at <= 0) return ''
  const user = jid.slice(0, at).split(':')[0]
  return user ? `${user}@${jid.slice(at + 1)}` : ''
}

function isLidJid(value) {
  const jid = String(value ?? '')
  const at = jid.lastIndexOf('@')
  return at > 0 && ['lid', 'hosted.lid'].includes(jid.slice(at + 1).toLowerCase())
}

/**
 * Resuelve el remitente a su JID de teléfono cuando Baileys conoce el mapeo LID↔PN.
 * Si no hay mapeo disponible, conserva el JID original en vez de inventar una identidad.
 */
export async function resolveSenderJid(msg, lidMapping = null) {
  const rawSender = getSenderJid(msg)
  const key = msg?.key ?? {}
  const alternates = [
    key.participantPn,
    key.participantAlt,
    key.remoteJidPn,
    key.remoteJidAlt,
  ]
  const phoneJid = [rawSender, ...alternates].find(isPhoneJid)
  if (phoneJid) return normalizePhoneJid(phoneJid)

  if (!isLidJid(rawSender) || typeof lidMapping?.getPNForLID !== 'function') return rawSender
  try {
    const mappedJid = await lidMapping.getPNForLID(rawSender)
    return isPhoneJid(mappedJid) ? normalizePhoneJid(mappedJid) : rawSender
  } catch {
    return rawSender
  }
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

/** Desenvuelve un mensaje (efímero, vista única, documento con caption…). */
export function unwrapMessageContent(message) {
  if (!message) return {}
  return (
    message.ephemeralMessage?.message ??
    message.viewOnceMessage?.message ??
    message.viewOnceMessageV2?.message ??
    message.viewOnceMessageV2Extension?.message ??
    message.documentWithCaptionMessage?.message ??
    message
  )
}

/**
 * Extrae la respuesta interactiva de un mensaje, si la hay.
 * Devuelve `{ id, kind, displayText?, params? }` o `null`:
 * - `kind: 'button'` → botón rápido (`selectedButtonId`) o de template (`selectedId`)
 * - `kind: 'list'` → fila de lista (`selectedRowId`)
 * - `kind: 'native-flow'` → `nativeFlowResponseMessage` (paramsJson ya parseado)
 */
export function getInteractiveResponse(message) {
  const content = unwrapMessageContent(message)

  const buttonId = content.buttonsResponseMessage?.selectedButtonId
  if (buttonId) {
    return {
      id: buttonId,
      kind: 'button',
      displayText: content.buttonsResponseMessage.selectedDisplayText ?? '',
    }
  }

  const templateId = content.templateButtonReplyMessage?.selectedId
  if (templateId) {
    return {
      id: templateId,
      kind: 'button',
      displayText: content.templateButtonReplyMessage.selectedDisplayText ?? '',
    }
  }

  const rowId = content.listResponseMessage?.singleSelectReply?.selectedRowId
  if (rowId) {
    return { id: rowId, kind: 'list', displayText: '' }
  }

  const flow = content.interactiveResponseMessage?.nativeFlowResponseMessage
  if (flow) {
    let params = null
    if (flow.paramsJson) {
      try {
        params = JSON.parse(flow.paramsJson)
      } catch {
        params = null
      }
    }
    return {
      id: params?.id ?? '',
      kind: 'native-flow',
      displayText: params?.display_text ?? '',
      params,
    }
  }

  return null
}

/**
 * Construye el contenido de un mensaje con botones de respuesta rápida.
 * Baileys/WhatsApp Web limita los botones rápidos a 10 y no admite mezclarlos con CTA.
 * `buttons`: `[{ id, text }]` (ids cortos y estables, sin espacios).
 */
export function buildReplyButtonsMessage({ body, footer, header, buttons } = {}) {
  if (!Array.isArray(buttons) || buttons.length === 0) {
    throw new TypeError('buildReplyButtonsMessage: hace falta al menos un botón')
  }
  if (buttons.length > 10) {
    throw new TypeError('buildReplyButtonsMessage: máximo 10 botones de respuesta rápida')
  }
  return {
    interactive: {
      body: body ?? '',
      ...(footer ? { footer } : {}),
      ...(header ? { header } : {}),
      nativeFlow: {
        buttons: buttons.map((b) => ({ type: 'quick_reply', id: String(b.id), text: String(b.text) })),
      },
    },
  }
}

/**
 * Construye el contenido de un mensaje de lista (`listMessage`), visible en todos los clientes.
 * `sections`: `[{ title, rows: [{ id, title, description? }] }]`.
 */
export function buildListMessage({ title, description, buttonText = 'Ver opciones', footer, sections } = {}) {
  if (!Array.isArray(sections) || sections.length === 0) {
    throw new TypeError('buildListMessage: hace falta al menos una sección')
  }
  return {
    list: {
      title: title ?? '',
      body: description ?? '',
      buttonText,
      ...(footer ? { footer } : {}),
      sections: sections.map((section) => ({
        title: section.title ?? '',
        rows: (section.rows ?? []).map((row) => ({
          id: String(row.id),
          title: String(row.title),
          ...(row.description ? { description: String(row.description) } : {}),
        })),
      })),
    },
  }
}

/** Envuelve opciones nativas documentadas de Baileys (nativeFlow o carousel, exactamente una). */
export function buildInteractiveMessage(options = {}) {
  const hasNativeFlow = options.nativeFlow !== undefined
  const hasCarousel = options.carousel !== undefined
  if (hasNativeFlow === hasCarousel) {
    throw new TypeError('buildInteractiveMessage: especifica exactamente uno de nativeFlow o carousel')
  }
  return { interactive: { ...options } }
}

/** Payload de respuesta interactiva nativa admitido por AnyMessageContent. */
export function buildNativeFlowResponse(options = {}) {
  if (!options.name) throw new TypeError('buildNativeFlowResponse: hace falta name')
  return { nativeFlowResponse: { ...options } }
}
