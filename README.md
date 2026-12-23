# Ado-baileys

> ⚠️ **En creación — no usar en producción.** Ado-baileys está en desarrollo activo y puede tener fallas; úsala bajo tu responsabilidad y asume que la API puede cambiar sin previo aviso.

Librería base para construir bots de WhatsApp sobre [Baileys](https://github.com/WhiskeySockets/Baileys) 7.3.0. Envuelve `makeWASocket` con un cliente sencillo, un registro de comandos con prefijo y utilidades de mensajes, para que el bot solo tenga que definir comandos.

Sin navegador ni Selenium: la conexión va directa por WebSocket a WhatsApp Web, igual que Baileys. Requiere Node.js 20 o posterior (o Bun 1.4.4+).

## Instalación

```bash
npm install ado-baileys
```

## Uso básico

```js
import { AdoClient } from 'ado-baileys'

const client = new AdoClient({ authFolder: './auth_info', prefix: '!' })

client.registerCommand('ping', async (ctx) => {
  await ctx.react('🏓')
  await ctx.reply('pong')
}, { description: 'Responde pong' })

client.on('connection.update', ({ connection }) => {
  if (connection === 'open') console.log('Bot conectado')
})

await client.connect()
```

Escanea el QR que aparece en terminal con WhatsApp → Dispositivos vinculados. La sesión queda en `auth_info/`; en producción se recomienda SQLite o una base transaccional propia (ver la guía de producción de Baileys).

### Conexión por código (sin QR)

```js
const client = new AdoClient({
  authMode: 'pairing-code',
  phoneNumber: '34600111222', // código de país + número, sin + ni espacios
})
await client.connect()
```

En el primer arranque, la librería pide el código a WhatsApp, lo imprime en terminal y solo hay que teclearlo en el teléfono: WhatsApp → Dispositivos vinculados → Vincular con número. El código personalizado por defecto es **`12345678`** (sobreescribible con la opción `customPairingCode`, siempre de 8 caracteres). La petición se hace una sola vez y solo si la sesión aún no está registrada; las siguientes veces la sesión guardada se reutiliza sin código. También puedes pedir un código a demanda con `await client.requestPairingCode(phone)`.

## API

### `AdoClient`

- `new AdoClient({ authFolder, prefix, logLevel, authMode, phoneNumber, customPairingCode, printQR, handleCommands, autoReconnect })` — `authMode: 'qr' | 'pairing-code'`.
- `client.registerCommand(name, handler, { description, usage, aliases })` — registra un comando. El handler recibe `ctx` con `{ client, sock, msg, jid, sender, pushName, isGroup, command, args, text, reply(text), react(emoji) }`.
- `client.registerInteractive(id, handler)` / `client.registerInteractiveHandler(handler)` — gestiona respuestas de botones rápidos y filas de lista. El handler recibe el mismo `ctx` con `ctx.interactive = { id, kind, displayText, params }` (`kind`: `button` | `list` | `native-flow`); el genérico debe devolver `true` si gestiona el id (útil para patrones tipo `ado:song:3`).
- Envío interactivo desde cualquier handler: `ctx.sendReplyButtons({ body, footer?, header?, buttons: [{ id, text }] })` (máx. 10 botones, sin mezclar con CTA) y `ctx.sendList({ title, description, buttonText?, footer?, sections: [{ title, rows: [{ id, title, description? }] }] })`.
- `client.on(event, handler)` — escucha eventos de Baileys (`connection.update`, `messages.upsert`, `creds.update`…); se puede llamar antes de conectar.
- `client.connect()` / `client.disconnect()` / `client.logout()`
- Envío: `sendMessage`, `sendText`, `sendImage`, `sendVideo`, `sendAudio`, `sendDocument`, `sendSticker`, `react(msg, emoji)`, `downloadMedia(message)`.
- Emparejamiento: `requestPairingCode(phone, customCode?)`, la utilidad `normalizePhoneNumber` y la constante `DEFAULT_PAIRING_CODE` (`'12345678'`).

### Reconexión automática y errores

Ante un cierre, el cliente clasifica el código y actúa:

| Código | Acción |
|---|---|
| 515 `restartRequired` | Reconexión inmediata (normal tras emparejar) |
| 408, 428, 500, 503 | Reconexión con backoff exponencial y jitter |
| 401 `loggedOut` | Parada: borra la sesión y empareja de nuevo |
| 403, 411 | Parada con alerta: reconectar no ayuda |
| 440 `connectionReplaced` | Parada: hay otro proceso con la misma sesión |

Ajustes con la opción `reconnect: { baseDelay, maxDelay, factor, maxAttempts, immediateDelay }` (`maxAttempts: 0` = sin límite). Callbacks opcionales: `onConnectionState` (`connecting`/`open`/`closed`/`reconnecting`/`fatal`), `onReconnect`, `onFatalError` y `onCommandError` (un comando que falla ya no tumba el proceso ni corta el lote de mensajes). `disconnect()` y `logout()` cancelan cualquier reconexión pendiente. Utilidades exportadas: `classifyDisconnect`, `computeBackoffDelay`, `getDisconnectStatusCode`, `isRetryableSendError`.

### Utilidades (`src/message.js`)

`getMessageText`, `getChatJid`, `getSenderJid`, `isGroupMessage`, `isStatusMessage`, `isFromMe`, `jidToNumber`, `parseCommand`, `unwrapMessageContent`, `getInteractiveResponse` (extrae el id pulsado de un botón, una fila de lista o un native flow), `buildReplyButtonsMessage` y `buildListMessage` (payloads de Baileys listos para `sendMessage`). No dependen de Baileys y se pueden testear sin conexión: `npm test`.

## Desarrollo

```bash
npm install
npm test          # tests unitarios sin conexión
npm run example   # bot mínimo de ejemplo (!ping -> pong)
```

## Aviso

Baileys es una librería no oficial, no afiliada a WhatsApp. Úsala bajo tu responsabilidad y respeta los términos de WhatsApp: nada de spam ni mensajería masiva.

## Licencia

MIT
