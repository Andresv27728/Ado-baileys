import makeWASocket, {
  DisconnectReason,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  useMultiFileAuthState,
} from 'baileys'
import Pino from 'pino'
import qrcode from 'qrcode-terminal'
import { CommandRegistry } from './commands.js'
import {
  classifyDisconnect,
  computeBackoffDelay,
  getDisconnectStatusCode,
  isRetryableSendError,
} from './reconnect.js'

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
 *
 * Reconexión automática: ante un cierre, AdoClient clasifica el código
 * (515 inmediato; 408/428/500/503 con backoff; 401/403/411/440 parada con
 * alerta) y reintenta con espera exponencial. Callbacks opcionales:
 * `onConnectionState`, `onReconnect`, `onFatalError`, `onCommandError`.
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
   * @param {boolean} [options.autoReconnect=true] Reconectar según la política por código de cierre.
   * @param {object} [options.reconnect] Ajustes de reintento: `{ baseDelay, maxDelay, factor, maxAttempts, immediateDelay }`.
   * @param {Function} [options.onConnectionState] `(state) => void` en cada cambio de estado.
   * @param {Function} [options.onReconnect] `({ attempt, delay, classification }) => void` antes de reintentar.
   * @param {Function} [options.onFatalError] `(classification) => void` cuando toca parar (401/403/411/440 o intentos agotados).
   * @param {Function} [options.onCommandError] `(error, msg) => void` cuando un comando falla.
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
    this.reconnectOptions = {
      baseDelay: options.reconnect?.baseDelay ?? 1000,
      maxDelay: options.reconnect?.maxDelay ?? 30000,
      factor: options.reconnect?.factor ?? 2,
      maxAttempts: options.reconnect?.maxAttempts ?? 0,
      immediateDelay: options.reconnect?.immediateDelay ?? 500,
    }
    this.onConnectionState = options.onConnectionState ?? null
    this.onReconnect = options.onReconnect ?? null
    this.onFatalError = options.onFatalError ?? null
    this.onCommandError = options.onCommandError ?? null

    this.logger = options.logger ?? Pino({ level: options.logLevel ?? 'silent' })
    this.commands = options.commands ?? new CommandRegistry({ prefix: this.prefix })

    this.sock = null
    this.creds = null
    this.saveCreds = null
    this.connectionState = 'closed'
    this._intentionalClose = false
    this._reconnectAttempt = 0
    this._listeners = []
    this._reconnectTimer = null
    this._connecting = false
    this._pairingRequested = false
  }

  registerCommand(name, handler, meta) {
    this.commands.register(name, handler, meta)
    return this
  }

  /** Registra un handler para una respuesta interactiva concreta (id de botón rápido o de fila de lista). */
  registerInteractive(id, handler) {
    this.commands.registerInteractive(id, handler)
    return this
  }

  /**
   * Registra un handler genérico de respuestas interactivas (botones/listas).
   * Recibe `ctx` con `ctx.interactive = { id, kind, displayText, params }`;
   * debe devolver `true` si gestiona la respuesta.
   */
  registerInteractiveHandler(handler) {
    this.commands.registerInteractiveHandler(handler)
    return this
  }

  _setConnectionState(state, detail = {}) {
    this.connectionState = state
    if (this.onConnectionState) {
      try {
        this.onConnectionState({ state, ...detail })
      } catch (error) {
        this.logger.error(error, 'falló onConnectionState')
      }
    }
  }

  _notifyFatal(classification) {
    this._setConnectionState('fatal', { classification })
    this.logger.error({ classification }, classification.message)
    if (this.onFatalError) {
      try {
        this.onFatalError(classification)
      } catch (error) {
        this.logger.error(error, 'falló onFatalError')
      }
    }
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
    this._intentionalClose = false
    this._setConnectionState('connecting')

    try {
      const { state, saveCreds } = await useMultiFileAuthState(this.authFolder)
      this.creds = state.creds
      this.saveCreds = saveCreds

      // Baileys 7.x: fetchLatestBaileysVersion() → { version, isLatest }
      // (en 6.x devolvía el array directamente). Se aceptan ambas formas y,
      // si no hay red para consultarla, se usa una versión conocida.
      let version = FALLBACK_WA_VERSION
      try {
        const latest = await fetchLatestBaileysVersion()
        const candidate = Array.isArray(latest) ? latest : latest?.version
        if (Array.isArray(candidate) && candidate.length >= 3) version = candidate
      } catch {
        // Sin red: se queda FALLBACK_WA_VERSION y la conexión sigue.
      }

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
        if (connection === 'open') {
          this._reconnectAttempt = 0
          this._setConnectionState('open')
        }
        if (connection === 'connecting') {
          this._setConnectionState('connecting')
        }
        if (connection === 'close') {
          this._handleDisconnect(lastDisconnect)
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
              this._handleCommandError(error, msg)
            }
          }
        })
      }

      return this.sock
    } catch (error) {
      this.sock = null
      this._setConnectionState('closed', { error })
      this.logger.error(error, 'falló la conexión')
      if (!this._intentionalClose && this.autoReconnect) {
        this._scheduleReconnect(classifyDisconnect(error))
      } else if (this.autoReconnect) {
        this._notifyFatal(classifyDisconnect(error))
      }
      throw error
    } finally {
      this._connecting = false
    }
  }

  _handleCommandError(error, msg) {
    this.logger.error({ err: error, msgId: msg?.key?.id }, 'error en un comando')
    if (this.onCommandError) {
      try {
        this.onCommandError(error, msg)
      } catch (callbackError) {
        this.logger.error(callbackError, 'falló onCommandError')
      }
    }
  }

  _handleDisconnect(lastDisconnect) {
    const classification = classifyDisconnect(lastDisconnect)
    this._setConnectionState('closed', { classification })
    this.logger.warn({ classification }, 'conexión cerrada')

    if (this._intentionalClose) return
    if (!this.autoReconnect) {
      if (classification.fatal) this._notifyFatal(classification)
      return
    }
    if (classification.action === 'stop') {
      this._notifyFatal(classification)
      return
    }
    this._scheduleReconnect(classification)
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

  _scheduleReconnect(classification = classifyDisconnect(undefined)) {
    if (this._reconnectTimer) return
    if (this._intentionalClose) return

    const { maxAttempts, immediateDelay, baseDelay, maxDelay, factor } = this.reconnectOptions
    const attempt = this._reconnectAttempt
    if (maxAttempts > 0 && attempt >= maxAttempts) {
      this._notifyFatal({
        ...classification,
        action: 'stop',
        fatal: true,
        message: `Reconexión agotada tras ${maxAttempts} intentos.`,
      })
      return
    }

    const delay = classification.action === 'immediate'
      ? immediateDelay
      : computeBackoffDelay(attempt, { baseDelay, maxDelay, factor })
    this._reconnectAttempt++
    this._setConnectionState('reconnecting', { attempt: this._reconnectAttempt, delay, classification })
    this.logger.info({ attempt: this._reconnectAttempt, delay, classification }, 'reconexión programada')
    if (this.onReconnect) {
      try {
        this.onReconnect({ attempt: this._reconnectAttempt, delay, classification })
      } catch (error) {
        this.logger.error(error, 'falló onReconnect')
      }
    }

    this._reconnectTimer = setTimeout(async () => {
      this._reconnectTimer = null
      this.sock = null
      if (this._intentionalClose) return
      try {
        await this.connect()
      } catch (error) {
        this.logger.error(error, 'falló la reconexión')
        if (!this._intentionalClose && this.autoReconnect) {
          this._scheduleReconnect(classifyDisconnect(error))
        }
      }
    }, delay)
    this._reconnectTimer.unref?.()
  }

  /** Cancela una reconexión pendiente, si la hay. */
  _cancelReconnect() {
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer)
      this._reconnectTimer = null
    }
  }

  _requireSock() {
    if (!this.sock) throw new Error('AdoClient no está conectado: llama primero a connect()')
    return this.sock
  }

  async sendMessage(jid, content, options = {}) {
    try {
      return await this._requireSock().sendMessage(jid, content, options)
    } catch (error) {
      this.logger.warn({ err: error, statusCode: getDisconnectStatusCode(error), retryable: isRetryableSendError(error) }, 'falló sendMessage')
      throw error
    }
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
    this._intentionalClose = true
    this._cancelReconnect()
    try {
      if (this.sock) await this.sock.end(undefined)
    } catch (error) {
      this.logger.error(error, 'error al desconectar')
    } finally {
      this.sock = null
      this._reconnectAttempt = 0
      this._setConnectionState('closed')
    }
  }

  /** Cierra sesión y borra el emparejamiento en el teléfono. */
  async logout() {
    this._intentionalClose = true
    this._cancelReconnect()
    try {
      if (this.sock) await this.sock.logout()
    } catch (error) {
      this.logger.error(error, 'error al cerrar sesión')
    } finally {
      this.sock = null
      this._reconnectAttempt = 0
      this._setConnectionState('closed')
    }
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

/**
 * Versión de WhatsApp Web de respaldo (Baileys 7.3.0) si no se puede
 * consultar la última con `fetchLatestBaileysVersion()` (sin red).
 */
export const FALLBACK_WA_VERSION = [2, 3000, 1015901307]

export { useMultiFileAuthState, DisconnectReason }
