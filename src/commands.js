import { parseCommand, getMessageText, getChatJid, getSenderJid, isGroupMessage } from './message.js'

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
 * `ctx` = `{ client, sock, msg, jid, sender, pushName, isGroup, command, args, text, reply, react }`
 */
export class CommandRegistry {
  constructor({ prefix = '!' } = {}) {
    this.prefix = prefix
    /** @type {Map<string, {name: string, handler: Function, description: string, usage: string, aliases: string[]}>} */
    this.commands = new Map()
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
   * Intenta ejecutar el comando de un mensaje de Baileys.
   * Devuelve `true` si el mensaje era un comando registrado.
   */
  async execute(ctx) {
    const { msg, client } = ctx
    const text = getMessageText(msg?.message)
    const parsed = this.parse(text)
    if (!parsed) return false

    const entry = this.get(parsed.command)
    if (!entry) return false

    const jid = getChatJid(msg)
    const context = {
      client,
      sock: client?.sock ?? null,
      msg,
      jid,
      sender: getSenderJid(msg),
      pushName: msg?.pushName ?? '',
      isGroup: isGroupMessage(msg),
      command: parsed.command,
      args: parsed.args,
      text: parsed.text,
      reply: async (replyText, options) => client.sendMessage(jid, { text: replyText }, { quoted: msg, ...options }),
      react: async (emoji) => client.react(msg, emoji),
    }

    await entry.handler(context)
    return true
  }
}
