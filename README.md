# Ado-baileys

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

## API

### `AdoClient`

- `new AdoClient({ authFolder, prefix, logLevel, printQR, handleCommands, autoReconnect })`
- `client.registerCommand(name, handler, { description, usage, aliases })` — registra un comando. El handler recibe `ctx` con `{ client, sock, msg, jid, sender, pushName, isGroup, command, args, text, reply(text), react(emoji) }`.
- `client.on(event, handler)` — escucha eventos de Baileys (`connection.update`, `messages.upsert`, `creds.update`…); se puede llamar antes de conectar.
- `client.connect()` / `client.disconnect()` / `client.logout()`
- Envío: `sendMessage`, `sendText`, `sendImage`, `sendVideo`, `sendAudio`, `sendDocument`, `sendSticker`, `react(msg, emoji)`, `downloadMedia(message)`.

La reconexión es automática salvo cierre de sesión (401), que exige volver a emparejar.

### Utilidades (`src/message.js`)

`getMessageText`, `getChatJid`, `getSenderJid`, `isGroupMessage`, `isStatusMessage`, `isFromMe`, `jidToNumber` y `parseCommand`. No dependen de Baileys y se pueden testear sin conexión: `npm test`.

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
