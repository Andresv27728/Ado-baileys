/**
 * Política de reconexión y clasificación de errores de conexión.
 *
 * Basada en los códigos de cierre documentados para Baileys v7:
 * - 515 restartRequired: reconectar enseguida (normal tras emparejar).
 * - 408 / 428 / 500 / 503: reconectar con backoff (la sesión sigue válida).
 * - 440 connectionReplaced: parar, hay otro proceso con la misma sesión.
 * - 401 loggedOut: parar y revisar el emparejamiento; no borrar auth local.
 * - 403 forbidden / 411 multideviceMismatch: parar y alertar a una persona.
 *
 * Este módulo es puro (sin importar `baileys`) para poder testearlo sin conexión.
 */

export const RECONNECT_POLICIES = {
  immediate: 'immediate',
  backoff: 'backoff',
  stop: 'stop',
}

/** Códigos que exigen intervención humana (parada + alerta). */
export const FATAL_STATUS_CODES = new Set([401, 403, 411, 440])

/**
 * Extrae el código HTTP de un error de Baileys/Boom.
 * Acepta el error directo, `lastDisconnect.error` o la actualización completa.
 */
export function getDisconnectStatusCode(input) {
  if (!input) return undefined
  const candidates = [
    input,
    input.error,
    input.lastDisconnect?.error,
    input.output,
    input.error?.output,
    input.lastDisconnect?.error?.output,
  ]
  for (const candidate of candidates) {
    if (candidate && Number.isFinite(candidate.statusCode)) return candidate.statusCode
  }
  return undefined
}

function reasonName(statusCode) {
  const names = {
    401: 'loggedOut',
    403: 'forbidden',
    408: 'connectionLost',
    411: 'multideviceMismatch',
    428: 'connectionClosed',
    440: 'connectionReplaced',
    500: 'badSession',
    503: 'unavailableService',
    515: 'restartRequired',
  }
  return names[statusCode] ?? 'unknown'
}

/**
 * Decide qué hacer tras un cierre.
 * Devuelve `{ action, statusCode, reason, fatal, message }` donde `action`
 * es `'immediate'`, `'backoff'` o `'stop'`.
 */
export function classifyDisconnect(input) {
  const statusCode = getDisconnectStatusCode(input)
  const reason = reasonName(statusCode)

  if (statusCode === 515) {
    return {
      action: RECONNECT_POLICIES.immediate,
      statusCode,
      reason,
      fatal: false,
      message: 'Reinicio requerido tras el emparejamiento: reconexión inmediata.',
    }
  }

  if (FATAL_STATUS_CODES.has(statusCode)) {
    const hints = {
      401: 'WhatsApp marcó la sesión como cerrada (loggedOut): puede requerir nuevo emparejamiento; no se borran los archivos locales automáticamente.',
      403: 'Prohibido (forbidden): revisa la cuenta; reconectar no ayuda.',
      411: 'Multidispositivo no coincidente (411): revisa la cuenta; reconectar no ayuda.',
      440: 'Conexión reemplazada (440): hay otro proceso con la misma sesión. Para este y localiza el otro.',
    }
    return {
      action: RECONNECT_POLICIES.stop,
      statusCode,
      reason,
      fatal: true,
      message: hints[statusCode],
    }
  }

  // 408, 428, 500, 503 y cualquier otro cierre transitorio: backoff.
  return {
    action: RECONNECT_POLICIES.backoff,
    statusCode,
    reason,
    fatal: false,
    message: statusCode
      ? `Cierre transitorio ${statusCode} (${reason}): reconexión con backoff.`
      : 'Cierre sin código conocido: reconexión con backoff.',
  }
}

/**
 * Calcula la espera del intento `attempt` (0-based) con backoff exponencial y jitter.
 * `delay = min(maxDelay, baseDelay * factor^attempt) + jitter`.
 */
export function computeBackoffDelay(attempt, { baseDelay = 1000, maxDelay = 30000, factor = 2, jitterRatio = 0.2 } = {}) {
  const safeAttempt = Math.max(0, Math.floor(attempt) || 0)
  const exponential = baseDelay * factor ** safeAttempt
  const capped = Math.min(exponential, maxDelay)
  const jitter = capped * jitterRatio * Math.random()
  return Math.round(capped + jitter)
}

/** ¿Debe un error de envío reintentarse tras reconectar? (conexión caída/timeout). */
export function isRetryableSendError(error) {
  const statusCode = getDisconnectStatusCode(error)
  return statusCode === 408 || statusCode === 428 || statusCode === 500 || statusCode === 503 || statusCode === 515
}
