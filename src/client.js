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
 *
 * Conexión por código de emparejamiento (sin QR):
 * ```js
 * const client = new AdoClient({ authMode: 'pairing-code', phoneNumber: '34600111222' })
 * await client.connect()
 * ```
 */
export class AdoClient {
  /**
   * @param {object} [options]
   * @param {string} [options.authFolder='./auth_info'] Carpeta de sesión (desarrollo).
   * @param {string} [options.prefix='!'] Prefijo de comandos.
   * @param {string} [options.logLevel='silent'] Nivel de pino.
   * @param {'qr'|'pairing-code'} [options.authMode='qr'] Método de emparejamiento inicial.
   * @param {string} [options.phoneNumber] Número para pairing-code, con código de país y sin `+` (ej. `34600111222`).
   * @param {string} [options.customPairingCode='12345678'] Código de 8 caracteres a medida.
   * @param {boolean} [options.printQR=true] Mostrar el QR en terminal (solo modo `qr`).
   * @param {boolean} [options.handleCommands=true] Ejecutar comandos ante mensajes entrantes.
   * @param {boolean} [options.autoReconnect=true] Reconectar salvo logout (401).
   */
  constructor(options = {}) {
    this.authFolder = options.authFolder ?? './auth_info'
    this.prefix = options.prefix ?? '!'
    this.authMode = options.authMode ?? 'qr'
    if (!['qr', 'pairing-code'].includes(this.authMode)) {
      throw new TypeError(`authMode debe ser 'qr' o 'pairing-code', recibido: ${this.authMode}`)
    }
    this.phoneNumber = options.phoneNumber ? normalizePhoneNumber(options.phoneNumber) : null
    this.customPairingCode = options.customPairingCode ?? DEFAULT_PAIRING_CODE
    if (typeof this.customPairingCode !== 'string' || this.customPairingCode.length !== 8) {
      throw new TypeError('customPairingCode debe tener exactamente 8 caracteres')
    }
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
    this._pairingRequested = false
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
        if (qr) {
          if (this.authMode === 'pairing-code') {
            this._requestPairingCodeOnce()
          } else if (this.printQR) {
            qrcode.generate(qr, { small: true })
          }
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

  /**
   * Pide el código de emparejamiento una sola vez por proceso.
   * Solo actúa si la sesión aún no está registrada (`creds.registered` falso).
   * Muestra el código en terminal y lo devuelve; si falta el número, lo lanza como error.
   */
  async _requestPairingCodeOnce() {
    if (this._pairingRequested) return null
    if (this.sock?.authState?.creds?.registered) return null
    this._pairingRequested = true
    try {
      if (!this.phoneNumber) {
        throw new Error(
          'Falta el número para el código de emparejamiento. Pásalo como phoneNumber / BOT_PHONE_NUMBER (con código de país, sin +).'
        )
      }
      const code = await this.sock.requestPairingCode(this.phoneNumber, this.customPairingCode)
      console.log(`Código de emparejamiento: ${code}`)
      console.log('En tu teléfono: WhatsApp → Dispositivos vinculados → Vincular con número → introduce el código.')
      return code
    } catch (error) {
      this.logger.error(error, 'WhatsApp rechazó la petición de código de emparejamiento')
      console.error(`No se pudo obtener el código de emparejamiento: ${error.message}`)
      return null
    }
  }

  /** Pide un código de emparejamiento a demanda. Devuelve el código de 8 caracteres. */
  async requestPairingCode(phoneNumber, customPairingCode) {
    this._requireSock()
    const phone = normalizePhoneNumber(phoneNumber ?? this.phoneNumber)
    return this.sock.requestPairingCode(phone, customPairingCode ?? this.customPairingCode)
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

/** Normaliza un teléfono a solo dígitos con código de país: `+34 600-111 222` -> `34600111222`. */
export function normalizePhoneNumber(phone) {
  const digits = String(phone ?? '').replace(/\D/g, '')
  if (digits.length < 7) {
    throw new TypeError(`Número de teléfono inválido: "${phone}". Usa código de país + número, sin espacios ni +.`)
  }
  return digits
}

/** Código de emparejamiento personalizado por defecto (8 caracteres). */
export const DEFAULT_PAIRING_CODE = '12345678'

export { useMultiFileAuthState }
