import makeWASocket, {
  DisconnectReason,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  useMultiFileAuthState,
} from 'baileys'
import Pino from 'pino'
import qrcode from 'qrcode-terminal'
import { resolve as resolvePath } from 'node:path'
import { CommandRegistry } from './commands.js'
import {
  classifyDisconnect,
  computeBackoffDelay,
  getDisconnectStatusCode,
  isRetryableSendError,
} from './reconnect.js'

// `useMultiFileAuthState` solo coordina escrituras dentro del mismo proceso.
// Evita que dos instancias AdoClient de este proceso compartan la misma sesión.
const activeAuthFolders = new Map()

function getStickerMessageContent(messageInfo) {
  let content = messageInfo?.message ?? messageInfo
  for (let depth = 0; content && depth < 5; depth += 1) {
    if (content.stickerMessage) return content.stickerMessage
    if (content.lottieStickerMessage?.message?.stickerMessage) {
      return content.lottieStickerMessage.message.stickerMessage
    }
    content = content.ephemeralMessage?.message
      ?? content.viewOnceMessage?.message
      ?? content.viewOnceMessageV2?.message
      ?? content.viewOnceMessageV2Extension?.message
      ?? content.documentWithCaptionMessage?.message
  }
  return null
}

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
    // Factories inyectables: permiten pruebas deterministas sin WhatsApp real.
    this._authStateFactory = options.authStateFactory ?? useMultiFileAuthState
    this._versionFetcher = options.versionFetcher ?? fetchLatestBaileysVersion
    this._socketFactory = options.socketFactory ?? makeWASocket
    this._keyStoreFactory = options.keyStoreFactory ?? makeCacheableSignalKeyStore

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
    this._pairingPromise = null
    this._connectPromise = null
    this._disconnectPromise = null
    this._lifecycleGeneration = 0
    this._authFolderKey = resolvePath(this.authFolder)
    this._authLockHeld = false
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
    this._releaseAuthFolder()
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

  /** Registra el evento entrante `call` de Baileys; no inicia llamadas. */
  onCall(handler) {
    return this.on('call', handler)
  }

  /** Rechaza una llamada entrante por sus identificadores; no inicia ni acepta llamadas. */
  async rejectCall(callId, callFrom) {
    return this._requireSock().rejectCall(callId, callFrom)
  }

  /** Crea un enlace de invitación de audio/vídeo; no marca a un contacto. */
  async createCallLink(type, event, timeoutMs) {
    return this._requireSock().createCallLink(type, event, timeoutMs)
  }

  connect() {
    if (this._disconnectPromise) {
      return this._disconnectPromise.then(() => this.connect())
    }
    if (this._connectPromise) return this._connectPromise
    if (this.sock) return Promise.resolve(this.sock)

    try {
      this._acquireAuthFolder()
    } catch (error) {
      return Promise.reject(error)
    }

    this._intentionalClose = false
    const generation = ++this._lifecycleGeneration
    this._connecting = true
    this._setConnectionState('connecting')

    const promise = this._connect(generation)
    this._connectPromise = promise
    promise.then(
      () => this._clearConnectPromise(promise),
      () => this._clearConnectPromise(promise),
    )
    return promise
  }

  _clearConnectPromise(promise) {
    if (this._connectPromise !== promise) return
    this._connectPromise = null
    this._connecting = false
  }

  _acquireAuthFolder() {
    const owner = activeAuthFolders.get(this._authFolderKey)
    if (owner && owner !== this) {
      throw new Error(`La carpeta de sesión ya está en uso por otro AdoClient en este proceso: ${this._authFolderKey}`)
    }
    activeAuthFolders.set(this._authFolderKey, this)
    this._authLockHeld = true
  }

  _releaseAuthFolder() {
    if (activeAuthFolders.get(this._authFolderKey) === this) {
      activeAuthFolders.delete(this._authFolderKey)
    }
    this._authLockHeld = false
  }

  _isCancelled(generation) {
    return this._intentionalClose || generation !== this._lifecycleGeneration
  }

  async _connect(generation) {
    let socket = null
    let setupStage = 'auth'
    try {
      const { state, saveCreds } = await this._authStateFactory(this.authFolder)
      if (this._isCancelled(generation)) return null
      this.creds = state.creds
      this.saveCreds = saveCreds
      setupStage = 'socket'

      // Baileys 7.x: fetchLatestBaileysVersion() → { version, isLatest }
      // (en 6.x devolvía el array directamente). Se aceptan ambas formas y,
      // si no hay red para consultarla, se usa una versión conocida.
      let version = FALLBACK_WA_VERSION
      try {
        const latest = await this._versionFetcher()
        const candidate = Array.isArray(latest) ? latest : latest?.version
        if (Array.isArray(candidate) && candidate.length >= 3) version = candidate
      } catch {
        // Sin red: se queda FALLBACK_WA_VERSION y la conexión sigue.
      }
      if (this._isCancelled(generation)) return null

      socket = this._socketFactory({
        version,
        logger: this.logger,
        auth: {
          creds: state.creds,
          keys: this._keyStoreFactory(state.keys, this.logger),
        },
        printQRInTerminal: false,
      })
      this.sock = socket
      this._pairingRequested = Boolean(state.creds?.registered)

      for (const [event, handler] of this._listeners) {
        socket.ev.on(event, handler)
      }

      socket.ev.on('creds.update', saveCreds)

      socket.ev.on('connection.update', (update) => {
        if (this.sock !== socket) return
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
          this._handleDisconnect(lastDisconnect, socket)
        }
      })

      if (this.handleCommands) {
        socket.ev.on('messages.upsert', async ({ messages, type }) => {
          if (this.sock !== socket) return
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

      return socket
    } catch (error) {
      if (socket && this.sock === socket) {
        this.sock = null
        await Promise.resolve(socket.end?.(undefined)).catch(() => {})
      }
      if (!this._isCancelled(generation)) {
        this._setConnectionState('closed', { error })
        this.logger.error(error, 'falló la conexión')
        const classification = classifyDisconnect(error)
        const retryableStatus = [408, 428, 500, 503, 515].includes(classification.statusCode)
        if (classification.action === 'stop' || setupStage === 'auth' || !retryableStatus) {
          this._notifyFatal({
            ...classification,
            action: 'stop',
            fatal: true,
            message: `Falló la inicialización (${setupStage}): ${error?.message ?? 'error sin mensaje'}. Se detiene sin borrar la sesión ni reintentar automáticamente.`,
          })
        } else if (this.autoReconnect) {
          this._scheduleReconnect(classification)
        } else {
          this._releaseAuthFolder()
        }
      }
      throw error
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

  _handleDisconnect(lastDisconnect, socket = this.sock) {
    if (socket && this.sock !== socket) return
    if (socket) this.sock = null
    const classification = classifyDisconnect(lastDisconnect)
    this._setConnectionState('closed', { classification })
    this.logger.warn({ classification }, 'conexión cerrada')

    if (this._intentionalClose) return
    if (!this.autoReconnect) {
      if (classification.fatal) this._notifyFatal(classification)
      else this._releaseAuthFolder()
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
    if (this._pairingPromise) return this._pairingPromise
    const socket = this.sock
    if (!socket || this.creds?.registered || socket.authState?.creds?.registered) return null

    const request = (async () => {
      try {
        if (!this.phoneNumber) {
          throw new Error(
            'Falta el número para el código de emparejamiento. Pásalo como phoneNumber (con código de país, sin +).'
          )
        }
        const code = await socket.requestPairingCode(this.phoneNumber, this.customPairingCode)
        if (this.sock !== socket) return null
        this._pairingRequested = true
        console.log(`Código de emparejamiento: ${code}`)
        console.log('En tu teléfono: WhatsApp → Dispositivos vinculados → Vincular con número → introduce el código.')
        return code
      } catch (error) {
        this.logger.error(error, 'WhatsApp rechazó la petición de código de emparejamiento')
        console.error(`No se pudo obtener el código de emparejamiento: ${error.message}`)
        return null
      }
    })()
    this._pairingPromise = request
    try {
      return await request
    } finally {
      if (this._pairingPromise === request) this._pairingPromise = null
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
      if (this._intentionalClose) return
      try {
        await this.connect()
      } catch (error) {
        this.logger.error(error, 'falló la reconexión')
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

  /** Descarga un sticker citado y lo reenvía con sendMessage; no construye payloads relay internos. */
  async sendStickerFromMessage(jid, quotedMessage, options = {}) {
    const stickerMessage = getStickerMessageContent(quotedMessage)
    if (!stickerMessage) throw new Error('El mensaje citado no contiene un sticker compatible')
    const buffer = await this.downloadMedia({ stickerMessage })
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
      throw new Error('No se pudo descargar el sticker citado')
    }

    const sendOptions = { ...options }
    if (sendOptions.quoted === undefined && quotedMessage?.key) sendOptions.quoted = quotedMessage
    return this.sendSticker(jid, buffer, sendOptions)
  }

  /** Los métodos siguientes son delegaciones a Baileys; requieren conexión y realizan acciones reales al invocarse. */
  async newsletterCreate(name, description) { return this._requireSock().newsletterCreate(name, description) }
  async newsletterUpdate(jid, updates) { return this._requireSock().newsletterUpdate(jid, updates) }
  async newsletterSubscribers(jid) { return this._requireSock().newsletterSubscribers(jid) }
  async newsletterMetadata(type, key) { return this._requireSock().newsletterMetadata(type, key) }
  async newsletterFollow(jid) { return this._requireSock().newsletterFollow(jid) }
  async newsletterUnfollow(jid) { return this._requireSock().newsletterUnfollow(jid) }
  async newsletterMute(jid) { return this._requireSock().newsletterMute(jid) }
  async newsletterUnmute(jid) { return this._requireSock().newsletterUnmute(jid) }
  async newsletterUpdateName(jid, name) { return this._requireSock().newsletterUpdateName(jid, name) }
  async newsletterUpdateDescription(jid, description) { return this._requireSock().newsletterUpdateDescription(jid, description) }
  async newsletterUpdatePicture(jid, content) { return this._requireSock().newsletterUpdatePicture(jid, content) }
  async newsletterRemovePicture(jid) { return this._requireSock().newsletterRemovePicture(jid) }
  async newsletterReactMessage(jid, serverId, reaction) { return this._requireSock().newsletterReactMessage(jid, serverId, reaction) }
  async newsletterFetchMessages(jid, count, since, after) { return this._requireSock().newsletterFetchMessages(jid, count, since, after) }
  async subscribeNewsletterUpdates(jid) { return this._requireSock().subscribeNewsletterUpdates(jid) }
  async newsletterAdminCount(jid) { return this._requireSock().newsletterAdminCount(jid) }
  async newsletterChangeOwner(jid, newOwnerJid) { return this._requireSock().newsletterChangeOwner(jid, newOwnerJid) }
  async newsletterDemote(jid, userJid) { return this._requireSock().newsletterDemote(jid, userJid) }
  async newsletterDelete(jid) { return this._requireSock().newsletterDelete(jid) }

  /**
   * Delegaciones públicas a Baileys 7.3.0. No actúan hasta invocarse; las
   * operaciones mutadoras cambian datos o ajustes de una cuenta/grupo real.
   */
  async groupMetadata(jid) { return this._requireSock().groupMetadata(jid) }
  async groupCreate(subject, participants, options) { return this._requireSock().groupCreate(subject, participants, options) }
  async groupLeave(id) { return this._requireSock().groupLeave(id) }
  async groupUpdateSubject(jid, subject) { return this._requireSock().groupUpdateSubject(jid, subject) }
  async groupUpdateDescription(jid, description) { return this._requireSock().groupUpdateDescription(jid, description) }
  async groupParticipantsUpdate(jid, participants, action) { return this._requireSock().groupParticipantsUpdate(jid, participants, action) }
  async groupRequestParticipantsList(jid) { return this._requireSock().groupRequestParticipantsList(jid) }
  async groupRequestParticipantsUpdate(jid, participants, action) { return this._requireSock().groupRequestParticipantsUpdate(jid, participants, action) }
  async groupInviteCode(jid) { return this._requireSock().groupInviteCode(jid) }
  async groupRevokeInvite(jid) { return this._requireSock().groupRevokeInvite(jid) }
  async groupAcceptInvite(code) { return this._requireSock().groupAcceptInvite(code) }
  async groupGetInviteInfo(code) { return this._requireSock().groupGetInviteInfo(code) }
  async groupToggleEphemeral(jid, ephemeralExpiration) { return this._requireSock().groupToggleEphemeral(jid, ephemeralExpiration) }
  async groupSettingUpdate(jid, setting) { return this._requireSock().groupSettingUpdate(jid, setting) }
  async groupMemberAddMode(jid, mode) { return this._requireSock().groupMemberAddMode(jid, mode) }
  async groupJoinApprovalMode(jid, mode) { return this._requireSock().groupJoinApprovalMode(jid, mode) }
  async groupFetchAllParticipating() { return this._requireSock().groupFetchAllParticipating() }

  async communityMetadata(jid) { return this._requireSock().communityMetadata(jid) }
  async communityCreate(subject, description) { return this._requireSock().communityCreate(subject, description) }
  async communityCreateGroup(subject, participants, parentCommunityJid) { return this._requireSock().communityCreateGroup(subject, participants, parentCommunityJid) }
  async communityLeave(id) { return this._requireSock().communityLeave(id) }
  async communityUpdateSubject(jid, subject) { return this._requireSock().communityUpdateSubject(jid, subject) }
  async communityLinkGroup(groupJid, parentCommunityJid) { return this._requireSock().communityLinkGroup(groupJid, parentCommunityJid) }
  async communityUnlinkGroup(groupJid, parentCommunityJid) { return this._requireSock().communityUnlinkGroup(groupJid, parentCommunityJid) }
  async communityFetchLinkedGroups(jid) { return this._requireSock().communityFetchLinkedGroups(jid) }
  async communityRequestParticipantsList(jid) { return this._requireSock().communityRequestParticipantsList(jid) }
  async communityRequestParticipantsUpdate(jid, participants, action) { return this._requireSock().communityRequestParticipantsUpdate(jid, participants, action) }
  async communityParticipantsUpdate(jid, participants, action) { return this._requireSock().communityParticipantsUpdate(jid, participants, action) }
  async communityUpdateDescription(jid, description) { return this._requireSock().communityUpdateDescription(jid, description) }
  async communityInviteCode(jid) { return this._requireSock().communityInviteCode(jid) }
  async communityRevokeInvite(jid) { return this._requireSock().communityRevokeInvite(jid) }
  async communityAcceptInvite(code) { return this._requireSock().communityAcceptInvite(code) }
  async communityGetInviteInfo(code) { return this._requireSock().communityGetInviteInfo(code) }
  async communityToggleEphemeral(jid, ephemeralExpiration) { return this._requireSock().communityToggleEphemeral(jid, ephemeralExpiration) }
  async communitySettingUpdate(jid, setting) { return this._requireSock().communitySettingUpdate(jid, setting) }
  async communityMemberAddMode(jid, mode) { return this._requireSock().communityMemberAddMode(jid, mode) }
  async communityJoinApprovalMode(jid, mode) { return this._requireSock().communityJoinApprovalMode(jid, mode) }
  async communityFetchAllParticipating() { return this._requireSock().communityFetchAllParticipating() }

  async profilePictureUrl(jid, type, timeoutMs) { return this._requireSock().profilePictureUrl(jid, type, timeoutMs) }
  async updateProfilePicture(jid, content, dimensions) { return this._requireSock().updateProfilePicture(jid, content, dimensions) }
  async removeProfilePicture(jid) { return this._requireSock().removeProfilePicture(jid) }
  async updateProfileStatus(status) { return this._requireSock().updateProfileStatus(status) }
  async updateProfileName(name) { return this._requireSock().updateProfileName(name) }
  async getBusinessProfile(jid) { return this._requireSock().getBusinessProfile(jid) }

  async fetchPrivacySettings(force) { return this._requireSock().fetchPrivacySettings(force) }
  async updateLastSeenPrivacy(value) { return this._requireSock().updateLastSeenPrivacy(value) }
  async updateOnlinePrivacy(value) { return this._requireSock().updateOnlinePrivacy(value) }
  async updateProfilePicturePrivacy(value) { return this._requireSock().updateProfilePicturePrivacy(value) }
  async updateStatusPrivacy(value) { return this._requireSock().updateStatusPrivacy(value) }
  async updateReadReceiptsPrivacy(value) { return this._requireSock().updateReadReceiptsPrivacy(value) }
  async updateGroupsAddPrivacy(value) { return this._requireSock().updateGroupsAddPrivacy(value) }
  async updateDefaultDisappearingMode(duration) { return this._requireSock().updateDefaultDisappearingMode(duration) }
  async updateDisableLinkPreviewsPrivacy(disabled) { return this._requireSock().updateDisableLinkPreviewsPrivacy(disabled) }
  async updateCallPrivacy(value) { return this._requireSock().updateCallPrivacy(value) }
  async updateMessagesPrivacy(value) { return this._requireSock().updateMessagesPrivacy(value) }

  async fetchBlocklist() { return this._requireSock().fetchBlocklist() }
  async updateBlockStatus(jid, action) { return this._requireSock().updateBlockStatus(jid, action) }
  async onWhatsApp(...phoneNumbers) { return this._requireSock().onWhatsApp(...phoneNumbers) }
  async fetchStatus(...jids) { return this._requireSock().fetchStatus(...jids) }
  async fetchDisappearingDuration(...jids) { return this._requireSock().fetchDisappearingDuration(...jids) }
  async presenceSubscribe(jid) { return this._requireSock().presenceSubscribe(jid) }
  async sendPresenceUpdate(type, jid) { return this._requireSock().sendPresenceUpdate(type, jid) }

  async getUsername() { return this._requireSock().getUsername() }
  async setUsername(username) { return this._requireSock().setUsername(username) }
  async removeUsername() { return this._requireSock().removeUsername() }
  async checkUsernameAvailability(username) { return this._requireSock().checkUsernameAvailability(username) }
  async resolveUsername(username, options) { return this._requireSock().resolveUsername(username, options) }
  async fetchUsernames(...jids) { return this._requireSock().fetchUsernames(...jids) }

  async chatModify(modification, jid) { return this._requireSock().chatModify(modification, jid) }
  async star(jid, messages, starred) { return this._requireSock().star(jid, messages, starred) }
  async fetchAccountReachoutTimelock() { return this._requireSock().fetchAccountReachoutTimelock() }
  async fetchNewChatMessageCap() { return this._requireSock().fetchNewChatMessageCap() }

  /** Reacciona a un mensaje con un emoji. */
  async react(msg, emoji) {
    return this.sendMessage(msg.key.remoteJid, { react: { text: emoji, key: msg.key } })
  }

  /** Descarga media de un mensaje de Baileys (contenido o WebMessageInfo) como Buffer. */
  async downloadMedia(message) {
    const content = message?.message ?? message
    const media = content?.imageMessage ? ['image', content.imageMessage]
      : content?.videoMessage ? ['video', content.videoMessage]
      : content?.audioMessage ? ['audio', content.audioMessage]
      : content?.documentMessage ? ['document', content.documentMessage]
      : content?.stickerMessage ? ['sticker', content.stickerMessage]
      : null
    if (!media) throw new Error('El mensaje no contiene media descargable')
    const [mediaType, mediaContent] = media
    const downloadContentFromMessage = this._downloadContentFromMessage
      ?? (await import('baileys')).downloadContentFromMessage
    const stream = await downloadContentFromMessage(mediaContent, mediaType)
    const chunks = []
    for await (const chunk of stream) chunks.push(chunk)
    return Buffer.concat(chunks)
  }

  disconnect() {
    return this._close('end')
  }

  _close(method) {
    if (this._disconnectPromise) return this._disconnectPromise
    this._intentionalClose = true
    this._lifecycleGeneration++
    this._cancelReconnect()
    const pendingConnect = this._connectPromise
    const operation = (async () => {
      if (pendingConnect) await pendingConnect.catch(() => {})
      const socket = this.sock
      this.sock = null
      try {
        if (socket) await socket[method](...(method === 'end' ? [undefined] : []))
      } catch (error) {
        this.logger.error(error, method === 'end' ? 'error al desconectar' : 'error al cerrar sesión')
      } finally {
        this._releaseAuthFolder()
        this._reconnectAttempt = 0
        this._pairingRequested = false
        this._setConnectionState('closed')
      }
    })()
    const wrapped = operation.finally(() => {
      if (this._disconnectPromise === wrapped) this._disconnectPromise = null
    })
    this._disconnectPromise = wrapped
    return wrapped
  }

  /** Cierra sesión y borra el emparejamiento en el teléfono. */
  logout() {
    return this._close('logout')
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
