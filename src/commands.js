import {
  parseCommand,
  getMessageText,
  getInteractiveResponse,
  buildReplyButtonsMessage,
  buildListMessage,
  getChatJid,
  getSenderJid,
  resolveSenderJid,
  isGroupMessage,
} from './message.js'

export { parseCommand }

/**
 * Registro de comandos del bot.
 *
 * Un handler recibe un contexto único:
 * ```js
 * registry.register('ping', async (ctx) => {
 *   await ctx.reply('pong')
 * }, { description: 'Responde pong', aliases: ['p'] })
 * ```
 * `ctx.sender` usa el JID telefónico resuelto si Baileys tiene el mapeo LID; `ctx.senderJid` conserva el JID original del mensaje.
 * `ctx` = `{ client, sock, msg, jid, sender, senderJid, pushName, isGroup, command, args, text, interactive, reply, react, sendReplyButtons, sendList }`
 *
 * Respuestas interactivas (botones rápidos, filas de lista, native flow):
 * ```js
 * registry.registerInteractiveHandler(async (ctx) => {
 *   if (ctx.interactive.id === 'menu') { await ctx.reply('menú'); return true }
 *   return false // no gestionado: se prueba el siguiente handler
 * })
 * ```
 */
export class CommandRegistry {
  constructor({ prefix = '!' } = {}) {
    this.prefix = prefix
    /** @type {Map<string, {name: string, handler: Function, description: string, usage: string, aliases: string[]}>} */
    this.commands = new Map()
    /** @type {Map<string, Function>} handlers por id exacto de botón/fila */
    this.interactiveHandlers = new Map()
    /** @type {Function[]} handlers genéricos, en orden de registro */
    this.interactiveFallbacks = []
  }

  register(name, handler, { description = '', usage = '', aliases = [] } = {}) {
    if (typeof name !== 'string' || !name.trim()) {
      throw new TypeError('El nombre del comando debe ser una cadena no vacía')
    }
    if (typeof handler !== 'function') {
      throw new TypeError(`El handler de "${name}" debe ser una función`)
    }
    const command = name.toLowerCase()
    const entry = { name: command, handler, description, usage, aliases: aliases.map((a) => a.toLowerCase()) }
    this.commands.set(command, entry)
    for (const alias of entry.aliases) this.commands.set(alias, entry)
    return entry
  }

  /**
   * Registra un handler para una respuesta interactiva concreta (id de botón rápido o de fila de lista).
   * El handler recibe el mismo `ctx` que un comando, con `ctx.interactive = { id, kind, displayText, params }`.
   */
  registerInteractive(id, handler) {
    if (typeof id !== 'string' || !id.trim()) {
      throw new TypeError('El id interactivo debe ser una cadena no vacía')
    }
    if (typeof handler !== 'function') {
      throw new TypeError(`El handler interactivo de "${id}" debe ser una función`)
    }
    this.interactiveHandlers.set(id, handler)
    return this
  }

  /**
   * Registra un handler genérico de respuestas interactivas.
   * Se llama (en orden) cuando ningún id exacto coincide; debe devolver `true` si gestiona la respuesta.
   * Útil para ids con patrón, tipo `ado:song:3`.
   */
  registerInteractiveHandler(handler) {
    if (typeof handler !== 'function') {
      throw new TypeError('El handler interactivo debe ser una función')
    }
    this.interactiveFallbacks.push(handler)
    return this
  }

  unregister(name) {
    const key = String(name).toLowerCase()
    const entry = this.commands.get(key)
    if (!entry) return false
    this.commands.delete(entry.name)
    for (const alias of entry.aliases) this.commands.delete(alias)
    return true
  }

  has(name) {
    return this.commands.has(String(name).toLowerCase())
  }

  get(name) {
    return this.commands.get(String(name).toLowerCase())
  }

  /** Lista sin duplicados por alias, en orden de registro. */
  list() {
    const seen = new Set()
    const out = []
    for (const entry of this.commands.values()) {
      if (seen.has(entry.name)) continue
      seen.add(entry.name)
      out.push(entry)
    }
    return out
  }

  parse(text) {
    return parseCommand(text, this.prefix)
  }

  /** Texto de ayuda con todos los comandos registrados. */
  helpText(header = 'Comandos disponibles') {
    const lines = this.list().map((cmd) => {
      const aliasText = cmd.aliases.length ? ` (${cmd.aliases.map((a) => this.prefix + a).join(', ')})` : ''
      const usageText = cmd.usage ? ` — ${cmd.usage}` : ''
      const descText = cmd.description ? `: ${cmd.description}` : ''
      return `${this.prefix}${cmd.name}${aliasText}${usageText}${descText}`
    })
    return [header, '', ...lines].join('\n')
  }

  /**
   * Construye el contexto (`ctx`) que reciben los handlers.
   */
  _buildContext({ client, msg, jid, sender = getSenderJid(msg), senderJid = getSenderJid(msg), command = null, args = [], text = '', interactive = null }) {
    return {
      client,
      sock: client?.sock ?? null,
      msg,
      jid,
      sender,
      senderJid,
      pushName: msg?.pushName ?? '',
      isGroup: isGroupMessage(msg),
      command,
      args,
      text,
      interactive,
      reply: async (replyText, options) => client.sendMessage(jid, { text: replyText }, { quoted: msg, ...options }),
      react: async (emoji) => client.react(msg, emoji),
      sendReplyButtons: async (opts, options) =>
        client.sendMessage(jid, buildReplyButtonsMessage(opts), { quoted: msg, ...options }),
      sendList: async (opts, options) =>
        client.sendMessage(jid, buildListMessage(opts), { quoted: msg, ...options }),
    }
  }

  /**
   * Intenta ejecutar un comando o una respuesta interactiva de un mensaje de Baileys.
   * Devuelve `true` si algún handler lo gestionó.
   */
  async execute(ctx) {
    const { msg, client } = ctx
    const jid = getChatJid(msg)
    const senderJid = ctx.senderJid ?? getSenderJid(msg)
    let resolvedSender = ctx.sender
    const getContextSender = async () => {
      if (resolvedSender == null) {
        const lidMapping = client?.sock?.signalRepository?.lidMapping ?? client?.signalRepository?.lidMapping
        resolvedSender = await resolveSenderJid(msg, lidMapping)
      }
      return resolvedSender
    }

    // 1) Respuesta interactiva (botón, fila de lista o native flow).
    const interactive = getInteractiveResponse(msg?.message)
    if (interactive?.id) {
      const context = this._buildContext({
        client,
        msg,
        jid,
        sender: await getContextSender(),
        senderJid,
        text: interactive.displayText ?? '',
        interactive,
      })
      const exact = this.interactiveHandlers.get(interactive.id)
      if (exact) {
        await exact(context)
        return true
      }
      for (const handler of this.interactiveFallbacks) {
        if (await handler(context)) return true
      }
      // Sin handler registrado: se sigue al parseo de comandos (compatibilidad).
    }

    // 2) Comando con prefijo.
    const text = getMessageText(msg?.message)
    const parsed = this.parse(text)
    if (!parsed) return false

    const entry = this.get(parsed.command)
    if (!entry) return false

    const context = this._buildContext({
      client,
      msg,
      jid,
      sender: await getContextSender(),
      senderJid,
      command: parsed.command,
      args: parsed.args,
      text: parsed.text,
      interactive,
    })

    await entry.handler(context)
    return true
  }
}
