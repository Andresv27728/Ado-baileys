/**
 * Ejemplo mínimo: conecta y responde a !ping con "pong".
 * Uso: npm install && npm run example
 */
import { AdoClient } from '../src/index.js'

const client = new AdoClient({ authFolder: './auth_info' })

client.registerCommand('ping', async (ctx) => {
  await ctx.react('🏓')
  await ctx.reply('pong')
}, { description: 'Responde pong' })

client.on('connection.update', ({ connection }) => {
  if (connection === 'open') console.log('Conectado. Envía !ping al número vinculado.')
})

await client.connect()
