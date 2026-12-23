import makeWASocket, {
  DisconnectReason,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  useMultiFileAuthState,
} from 'baileys'
import Pino from 'pino'
import qrcode from 'qrcode-terminal'
import { CommandRegistry } from './commands.js'

/**
 * Cliente base sobre Baileys 7.3.0.
 *
 * ```js
 * const client = new AdoClient({ authFolder: './auth_info', prefix: '!' })
 * client.registerCommand('ping', async (ctx) => ctx.reply('pong'))
 * await client.connect()
 * ```
 */
export class AdoClient {
  /**
   * @param {object} [options]
   * @param {string} [options.authFolder='./auth_info'] Carpeta de sesión (desarrollo).
   * @param {string} [options.prefix='!'] Prefijo de comandos.
   * @param {string} [options.logLevel='silent'] Nivel de pino.
   * @param {boolean} [options.printQR=true] Mostrar el QR en terminal.
   * @param {boolean} [options.handleCommands=true] Ejecutar comandos ante mensajes entrantes.
   * @param {boolean} [options.autoReconnect=true] Reconectar salvo logout (401).
   */
  constructor(options = {}) {
    this.authFolder = options.authFolder ?? './auth_info'
    this.prefix = options.prefix ?? '!'
    this.printQR = options.printQR ?? true
    this.handleCommands = options.handleCommands ?? true
    this.autoReconnect = options.autoReconnect ?? true

    this.logger = options.logger ?? Pino({ level: options.logLevel ?? 'silent' })
    this.commands = options.commands ?? new CommandRegistry({ prefix: this.prefix })

    this.sock = null
    this.creds = null
    this.saveCreds = null
    this._listeners = []
    this._reconnectTimer = null
    this._connecting = false
  }

  registerCommand(name, handler, meta) {
    this.commands.register(name, handler, meta)
    return this
  }

  /** Suscribe un listener a un evento de Baileys (`sock.ev.on`). Se puede llamar antes de conectar. */
  on(event, handler) {
    this._listeners.push([event, handler])
    if (this.sock) this.sock.ev.on(event, handler)
    return this
  }

  async connect() {
    if (this.sock || this._connecting) return this.sock
    this._connecting = true

    try {
      const { state, saveCreds } = await useMultiFileAuthState(this.authFolder)
      this.creds = state.creds
      this.saveCreds = saveCreds

      const [version] = await fetchLatestBaileysVersion()

      this.sock = makeWASocket({
        version,
        logger: this.logger,
        auth: {
          creds: state.creds,
          keys: makeCacheableSignalKeyStore(state.keys, this.logger),
        },
        printQRInTerminal: false,
      })

      for (const [event, handler] of this._listeners) {
        this.sock.ev.on(event, handler)
      }

      this.sock.ev.on('creds.update', saveCreds)

      this.sock.ev.on('connection.update', (update) => {
        const { connection, lastDisconnect, qr } = update
        if (qr && this.printQR) {
          qrcode.generate(qr, { small: true })
        }
        if (connection === 'close') {
          const statusCode = lastDisconnect?.error?.output?.statusCode
          const loggedOut = statusCode === DisconnectReason.loggedOut
          this.logger.info({ statusCode, loggedOut }, 'conexión cerrada')
          if (this.autoReconnect && !loggedOut) this._scheduleReconnect()
        }
      })

      if (this.handleCommands) {
        this.sock.ev.on('messages.upsert', async ({ messages, type }) => {
          if (type !== 'notify') return
          for (const msg of messages) {
            if (msg.key?.fromMe) continue
            try {
              await this.commands.execute({ client: this, msg })
            } catch (error) {
              this.logger.error(error, 'error en un comando')
            }
          }
        })
      }

      return this.sock
    } finally {
      this._connecting = false
    }
  }

  _scheduleReconnect() {
    if (this._reconnectTimer) return
    this._reconnectTimer = setTimeout(async () => {
      this._reconnectTimer = null
      this.sock = null
      try {
        await this.connect()
      } catch (error) {
        this.logger.error(error, 'falló la reconexión')
        this._scheduleReconnect()
      }
    }, 3000)
    this._reconnectTimer.unref?.()
  }

  _requireSock() {
    if (!this.sock) throw new Error('AdoClient no está conectado: llama primero a connect()')
    return this.sock
  }

  async sendMessage(jid, content, options = {}) {
    return this._requireSock().sendMessage(jid, content, options)
  }

  async sendText(jid, text, options = {}) {
    return this.sendMessage(jid, { text }, options)
  }

  async sendImage(jid, image, caption = '', options = {}) {
    return this.sendMessage(jid, { image, caption }, options)
  }

  async sendVideo(jid, video, caption = '', options = {}) {
    return this.sendMessage(jid, { video, caption }, options)
  }

  async sendAudio(jid, audio, options = {}) {
    return this.sendMessage(jid, { audio, ptt: true, seconds: 0 }, options)
  }

  async sendDocument(jid, document, fileName = '', caption = '', options = {}) {
    return this.sendMessage(jid, { document, fileName, caption }, options)
  }

  async sendSticker(jid, sticker, options = {}) {
    return this.sendMessage(jid, { sticker }, options)
  }

  /** Reacciona a un mensaje con un emoji. */
  async react(msg, emoji) {
    return this.sendMessage(msg.key.remoteJid, { react: { text: emoji, key: msg.key } })
  }

  /** Descarga la media de un mensaje (imagen/vídeo/audio/documento) como Buffer. */
  async downloadMedia(message) {
    const { downloadContentFromMessage } = await import('baileys')
    const mediaType =
      message.imageMessage ? 'image'
      : message.videoMessage ? 'video'
      : message.audioMessage ? 'audio'
      : message.documentMessage ? 'document'
      : message.stickerMessage ? 'sticker'
      : null
    if (!mediaType) throw new Error('El mensaje no contiene media descargable')
    const stream = await downloadContentFromMessage(message, mediaType)
    const chunks = []
    for await (const chunk of stream) chunks.push(chunk)
    return Buffer.concat(chunks)
  }

  async disconnect() {
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer)
      this._reconnectTimer = null
    }
    if (this.sock) await this.sock.end(undefined)
    this.sock = null
  }

  /** Cierra sesión y borra el emparejamiento en el teléfono. */
  async logout() {
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer)
      this._reconnectTimer = null
    }
    if (this.sock) await this.sock.logout()
    this.sock = null
  }
}

export { useMultiFileAuthState }
