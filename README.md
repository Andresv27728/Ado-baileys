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

En el primer arranque, la librería pide el código a WhatsApp, lo imprime en terminal y solo hay que teclearlo en el teléfono: WhatsApp → Dispositivos vinculados → Vincular con número. El código personalizado por defecto es **`12345678`** (sobreescribible con la opción `customPairingCode`, siempre de 8 caracteres). La petición se hace solo si la sesión aún no está registrada; un error al pedirlo permite reintentar y una petición exitosa no se repite en ese socket. También puedes pedir un código a demanda con `await client.requestPairingCode(phone)`.

## API

### `AdoClient`

- `new AdoClient({ authFolder, prefix, logLevel, authMode, phoneNumber, customPairingCode, printQR, handleCommands, autoReconnect })` — `authMode: 'qr' | 'pairing-code'`.
- `client.registerCommand(name, handler, { description, usage, aliases })` — registra un comando. El handler recibe `ctx` con `{ client, sock, msg, jid, sender, senderJid, pushName, isGroup, command, args, text, reply(text), react(emoji) }`. `ctx.sender` usa el JID telefónico (PN) si existe un JID alternativo o un mapeo LID↔PN de Baileys; `ctx.senderJid` conserva el remitente original del mensaje.
- `client.registerInteractive(id, handler)` / `client.registerInteractiveHandler(handler)` — gestiona respuestas de botones rápidos y filas de lista. El handler recibe el mismo `ctx` con `ctx.interactive = { id, kind, displayText, params }` (`kind`: `button` | `list` | `native-flow`); el genérico debe devolver `true` si gestiona el id (útil para patrones tipo `ado:song:3`).
- Envío interactivo desde cualquier handler: `ctx.sendReplyButtons({ body, footer?, header?, buttons: [{ id, text }] })` (máx. 10 botones, sin mezclar con CTA) y `ctx.sendList({ title, description, buttonText?, footer?, sections: [{ title, rows: [{ id, title, description? }] }] })`.
- `client.on(event, handler)` — escucha eventos de Baileys (`connection.update`, `messages.upsert`, `creds.update`…); se puede llamar antes de conectar.
- `client.onCall(handler)` — recibe updates entrantes `WACallEvent[]`. `client.rejectCall(callId, callFrom)` puede rechazar una llamada entrante y `client.createCallLink('audio' | 'video', event?, timeoutMs?)` solicita un enlace de invitación; crear un enlace no marca a un contacto.
- `client.connect()` / `client.disconnect()` / `client.logout()`
- Envío: `sendMessage`, `sendText`, `sendImage`, `sendVideo`, `sendAudio`, `sendDocument`, `sendSticker`, `sendStickerFromMessage(jid, quotedMessage, options?)`, `react(msg, emoji)`, `downloadMedia(message)`.
- `sendStickerFromMessage` acepta un `WebMessageInfo` citado con `message.stickerMessage` y `key`, descarga la media y la reenvía con `sendMessage({ sticker })`; por defecto conserva la cita. No usa `relayMessage` ni construye campos internos de protocolo. Las pruebas solo cubren mocks, no una descarga/envío real.
- Canales/newsletters: `newsletterCreate`, `newsletterUpdate`, `newsletterSubscribers`, `newsletterMetadata`, `newsletterFollow`/`newsletterUnfollow`, `newsletterMute`/`newsletterUnmute`, `newsletterUpdateName`, `newsletterUpdateDescription`, `newsletterUpdatePicture`, `newsletterRemovePicture`, `newsletterReactMessage`, `newsletterFetchMessages`, `subscribeNewsletterUpdates`, `newsletterAdminCount`, `newsletterChangeOwner`, `newsletterDemote`, `newsletterDelete`. Cada método requiere `sock` conectado y delega a la llamada homónima documentada por Baileys; invocarlos puede cambiar el estado de una cuenta real.
- Emparejamiento: `requestPairingCode(phone, customCode?)`, la utilidad `normalizePhoneNumber` y la constante `DEFAULT_PAIRING_CODE` (`'12345678'`).

`connect()` concurrentes sobre la misma instancia comparten la operación en curso. Si se llama `disconnect()` durante el arranque, la creación pendiente del socket se cancela antes de que pueda quedar activa. Dentro del mismo proceso, Ado-baileys rechaza que dos instancias usen el mismo `authFolder`; cada cuenta debe tener su propia carpeta estable. La exclusividad no coordina procesos separados: nunca ejecutes dos procesos con la misma carpeta de auth, pues el mutex de `useMultiFileAuthState` es por proceso.

`disconnect()` cancela reconexiones, cierra la conexión y conserva los archivos de sesión; es la operación para detener o reiniciar un bot sin volver a vincularlo. `logout()` es distinto: solicita cerrar la sesión vinculada en WhatsApp y debe usarse solo de forma explícita cuando se quiere desvincular la cuenta.

### Reconexión automática y errores

Ante un cierre, el cliente clasifica el código y actúa:

| Código | Acción |
|---|---|
| 515 `restartRequired` | Reconexión inmediata (normal tras emparejar) |
| 408, 428, 500, 503 | Reconexión con backoff exponencial y jitter |
| 401 `loggedOut` | Parada: WhatsApp indica que la sesión ya no es válida; puede ser necesario vincular otra vez |
| 403, 411 | Parada con alerta: reconectar no ayuda |
| 440 `connectionReplaced` | Parada: hay otro proceso con la misma sesión |

Ajustes con la opción `reconnect: { baseDelay, maxDelay, factor, maxAttempts, immediateDelay }` (`maxAttempts: 0` = sin límite). Callbacks opcionales: `onConnectionState` (`connecting`/`open`/`closed`/`reconnecting`/`fatal`), `onReconnect`, `onFatalError` y `onCommandError` (un comando que falla ya no tumba el proceso ni corta el lote de mensajes). Los errores locales al leer auth o al inicializar sin un código transitorio conocido se notifican como fatales y no generan un bucle de reintentos; los archivos se conservan para diagnóstico. `disconnect()` y `logout()` cancelan cualquier reconexión pendiente. Utilidades exportadas: `classifyDisconnect`, `computeBackoffDelay`, `getDisconnectStatusCode`, `isRetryableSendError`.

### Utilidades (`src/message.js`)

`getMessageText`, `getAIRichResponse`, `getAIRichResponseText`, `getChatJid`, `getSenderJid`, `resolveSenderJid`, `isGroupMessage`, `isStatusMessage`, `isFromMe`, `jidToNumber`, `parseCommand`, `unwrapMessageContent`, `getInteractiveResponse` (extrae el id pulsado de un botón, una fila de lista o un native flow), `buildReplyButtonsMessage`, `buildListMessage`, `buildInteractiveMessage` y `buildNativeFlowResponse` (payloads listos para `sendMessage`). `resolveSenderJid(msg, lidMapping)` prioriza los JID telefónicos alternativos de la clave del mensaje y luego consulta `lidMapping.getPNForLID()`; si no hay mapeo, conserva el JID original. Los helpers puros no requieren conexión; `npm test` usa además la definición protobuf instalada para el fixture AI Rich.

### Formatos Rich verificados

Baileys 7.3.0 declara en `AnyMessageContent` los formatos `interactive` (con exactamente uno de `nativeFlow` o `carousel`), `replyButtons`, `list`, `template` y `nativeFlowResponse`, además de contenido `poll` y `event`. `buildInteractiveMessage(options)` conserva la forma documentada de `nativeFlow` (incluidas CTA URL/call/copy, quick reply y single-select) o `carousel`; sus argumentos y medios quedan sujetos a los tipos y restricciones de Baileys. `buildNativeFlowResponse({ name, params?, paramsJson?, version?, body? })` crea la forma declarada para enviar una respuesta native flow. El constructor de comandos sigue ofreciendo solo `sendReplyButtons` y `sendList`; los demás se envían con `client.sendMessage(jid, payload)`.

### Canales/newsletters

La fachada expone delegaciones explícitas a los métodos de newsletter declarados en `baileys@7.3.0` y no los ejecuta por sí sola. Las pruebas verifican únicamente que nombre, argumentos y resultado de mock se deleguen correctamente; no prueban disponibilidad del servicio, permisos, aceptación por WhatsApp ni resultados con una cuenta.

### Funciones adicionales de Baileys 7.3.0

`AdoClient` también expone delegaciones directas —con el mismo nombre y argumentos que Baileys— para:

- **Grupos:** `groupMetadata`, `groupCreate`, `groupLeave`, `groupUpdateSubject`, `groupUpdateDescription`, `groupParticipantsUpdate`, `groupRequestParticipantsList`, `groupRequestParticipantsUpdate`, `groupInviteCode`, `groupRevokeInvite`, `groupAcceptInvite`, `groupGetInviteInfo`, `groupToggleEphemeral`, `groupSettingUpdate`, `groupMemberAddMode`, `groupJoinApprovalMode` y `groupFetchAllParticipating`.
- **Comunidades:** `communityMetadata`, `communityCreate`, `communityCreateGroup`, `communityLeave`, `communityUpdateSubject`, `communityLinkGroup`, `communityUnlinkGroup`, `communityFetchLinkedGroups`, `communityRequestParticipantsList`, `communityRequestParticipantsUpdate`, `communityParticipantsUpdate`, `communityUpdateDescription`, `communityInviteCode`, `communityRevokeInvite`, `communityAcceptInvite`, `communityGetInviteInfo`, `communityToggleEphemeral`, `communitySettingUpdate`, `communityMemberAddMode`, `communityJoinApprovalMode` y `communityFetchAllParticipating`.
- **Perfil y negocio:** `profilePictureUrl`, `updateProfilePicture`, `removeProfilePicture`, `updateProfileStatus`, `updateProfileName` y `getBusinessProfile`.
- **Privacidad y bloqueos:** `fetchPrivacySettings`, `updateLastSeenPrivacy`, `updateOnlinePrivacy`, `updateProfilePicturePrivacy`, `updateStatusPrivacy`, `updateReadReceiptsPrivacy`, `updateGroupsAddPrivacy`, `updateDefaultDisappearingMode`, `updateDisableLinkPreviewsPrivacy`, `updateCallPrivacy`, `updateMessagesPrivacy`, `fetchBlocklist` y `updateBlockStatus`.
- **Contactos, presencia y nombres de usuario:** `onWhatsApp`, `fetchStatus`, `fetchDisappearingDuration`, `presenceSubscribe`, `sendPresenceUpdate`, `getUsername`, `setUsername`, `removeUsername`, `checkUsernameAvailability`, `resolveUsername` y `fetchUsernames`.
- **Chats y límites informativos:** `chatModify`, `star`, `fetchAccountReachoutTimelock` y `fetchNewChatMessageCap`.

Ejemplo de consultas sin mutación:

```js
const group = await client.groupMetadata('120363000000000000@g.us')
const privacy = await client.fetchPrivacySettings(true)
const availability = await client.checkUsernameAvailability('ado_bot')
```

Todos requieren una conexión activa. Los métodos de creación, salida, administración de participantes, invitaciones, perfil, privacidad, bloqueo, nombre de usuario, presencia y modificación/estrella de chats pueden cambiar datos o ajustes reales cuando se invocan; Ado-baileys no los ejecuta automáticamente ni garantiza permisos o aceptación del servidor. Las pruebas usan sockets falsos y validan solo la delegación y los argumentos; no hacen llamadas a WhatsApp.

### Llamadas, AI Rich y A2UI: límites verificados

Baileys 7.3.0 emite `call: WACallEvent[]`; el evento contiene updates como `offer`, `ringing`, `accept`, `reject`, `timeout` y `terminate`. La fachada expone `onCall` y la operación `rejectCall(callId, callFrom)` para una llamada entrante. También expone `createCallLink`, que pide al servidor un enlace de invitación de audio/vídeo; no inicia una llamada a un contacto. No se encontró una operación de marcado, aceptación o terminación saliente. Las pruebas son sintéticas/mock y no llaman al owner ni a una cuenta WhatsApp real.

El protobuf de Baileys integra `proto.Message.richResponseMessage` (`IAIRichResponseMessage`). `getAIRichResponse` devuelve el payload entrante y `getAIRichResponseText` extrae sus submensajes textuales. Un test crea, codifica y decodifica un `proto.Message` sintético; esto valida el esquema y el parser, no una conversación real con Meta AI. `AnyMessageContent` no ofrece este campo para enviar, así que no se implementa un builder ni envío AI Rich. A2UI no aparece en el código inspeccionado: no se declara ni se infiere soporte A2UI a partir de AI Rich.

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
