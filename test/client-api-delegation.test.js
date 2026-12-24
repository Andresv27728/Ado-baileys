import { test } from 'node:test'
import assert from 'node:assert/strict'
import { AdoClient } from '../src/client.js'

const syntheticMedia = { url: 'synthetic-image.jpg' }
const syntheticMessageKey = { id: 'synthetic-message', remoteJid: 'group@g.us' }
const syntheticInvite = { inviteCode: 'not-a-real-code' }

const delegatedMethods = {
  groupMetadata: ['group@g.us'],
  groupCreate: ['Grupo sintético', ['user@s.whatsapp.net'], { memberShareGroupHistoryMode: 'admin_share' }],
  groupLeave: ['group@g.us'],
  groupUpdateSubject: ['group@g.us', 'Nuevo asunto'],
  groupUpdateDescription: ['group@g.us', 'Descripción nueva'],
  groupParticipantsUpdate: ['group@g.us', ['user@s.whatsapp.net'], 'promote'],
  groupRequestParticipantsList: ['group@g.us'],
  groupRequestParticipantsUpdate: ['group@g.us', ['user@s.whatsapp.net'], 'approve'],
  groupInviteCode: ['group@g.us'],
  groupRevokeInvite: ['group@g.us'],
  groupAcceptInvite: ['synthetic-invite-code'],
  groupGetInviteInfo: ['synthetic-invite-code'],
  groupToggleEphemeral: ['group@g.us', 86400],
  groupSettingUpdate: ['group@g.us', 'announcement'],
  groupMemberAddMode: ['group@g.us', 'admin_add'],
  groupJoinApprovalMode: ['group@g.us', 'on'],
  groupFetchAllParticipating: [],

  communityMetadata: ['community@g.us'],
  communityCreate: ['Comunidad sintética', 'Descripción'],
  communityCreateGroup: ['Subgrupo sintético', ['user@s.whatsapp.net'], 'community@g.us'],
  communityLeave: ['community@g.us'],
  communityUpdateSubject: ['community@g.us', 'Nuevo nombre'],
  communityLinkGroup: ['group@g.us', 'community@g.us'],
  communityUnlinkGroup: ['group@g.us', 'community@g.us'],
  communityFetchLinkedGroups: ['community@g.us'],
  communityRequestParticipantsList: ['community@g.us'],
  communityRequestParticipantsUpdate: ['community@g.us', ['user@s.whatsapp.net'], 'reject'],
  communityParticipantsUpdate: ['community@g.us', ['user@s.whatsapp.net'], 'add'],
  communityUpdateDescription: ['community@g.us', 'Descripción actualizada'],
  communityInviteCode: ['community@g.us'],
  communityRevokeInvite: ['community@g.us'],
  communityAcceptInvite: ['synthetic-community-code'],
  communityGetInviteInfo: ['synthetic-community-code'],
  communityToggleEphemeral: ['community@g.us', 604800],
  communitySettingUpdate: ['community@g.us', 'locked'],
  communityMemberAddMode: ['community@g.us', 'all_member_add'],
  communityJoinApprovalMode: ['community@g.us', 'off'],
  communityFetchAllParticipating: [],

  profilePictureUrl: ['user@s.whatsapp.net', 'image', 1000],
  updateProfilePicture: ['self@s.whatsapp.net', syntheticMedia, { width: 640, height: 640 }],
  removeProfilePicture: ['self@s.whatsapp.net'],
  updateProfileStatus: ['Estado sintético'],
  updateProfileName: ['Nombre sintético'],
  getBusinessProfile: ['business@s.whatsapp.net'],

  fetchPrivacySettings: [true],
  updateLastSeenPrivacy: ['contacts'],
  updateOnlinePrivacy: ['match_last_seen'],
  updateProfilePicturePrivacy: ['contact_blacklist'],
  updateStatusPrivacy: ['none'],
  updateReadReceiptsPrivacy: ['all'],
  updateGroupsAddPrivacy: ['contacts'],
  updateDefaultDisappearingMode: [604800],
  updateDisableLinkPreviewsPrivacy: [true],
  updateCallPrivacy: ['known'],
  updateMessagesPrivacy: ['contacts'],

  fetchBlocklist: [],
  updateBlockStatus: ['user@s.whatsapp.net', 'unblock'],
  onWhatsApp: ['573000000001', '573000000002'],
  fetchStatus: ['user@s.whatsapp.net', 'other@s.whatsapp.net'],
  fetchDisappearingDuration: ['user@s.whatsapp.net'],
  presenceSubscribe: ['user@s.whatsapp.net'],
  sendPresenceUpdate: ['composing', 'user@s.whatsapp.net'],

  getUsername: [],
  setUsername: ['ado_bot'],
  removeUsername: [],
  checkUsernameAvailability: ['ado_bot'],
  resolveUsername: ['ado_bot', { key: 'synthetic-key' }],
  fetchUsernames: ['user@s.whatsapp.net', 'other@s.whatsapp.net'],

  chatModify: [{ archive: true, lastMessages: [] }, 'chat@s.whatsapp.net'],
  star: ['chat@s.whatsapp.net', [{ id: syntheticMessageKey.id, fromMe: true }], true],
  fetchAccountReachoutTimelock: [],
  fetchNewChatMessageCap: [],
}

test('las delegaciones nuevas pasan nombre y argumentos exactos al socket falso', async () => {
  const calls = []
  const client = new AdoClient({ autoReconnect: false })
  client.sock = Object.fromEntries(Object.keys(delegatedMethods).map((name) => [name, async (...args) => {
    calls.push({ name, args })
    return { delegated: name }
  }]))

  for (const [name, args] of Object.entries(delegatedMethods)) {
    assert.deepEqual(await client[name](...args), { delegated: name }, `${name} devuelve el resultado del socket`)
  }

  assert.deepEqual(calls, Object.entries(delegatedMethods).map(([name, args]) => ({ name, args })))
})

test('las delegaciones nuevas exigen un socket conectado', async () => {
  const client = new AdoClient({ autoReconnect: false })
  await assert.rejects(client.groupMetadata('group@g.us'), /AdoClient no está conectado/)
  await assert.rejects(client.updateLastSeenPrivacy('contacts'), /AdoClient no está conectado/)
  await assert.rejects(client.setUsername('ado_bot'), /AdoClient no está conectado/)
})

// Mantiene las variables sintéticas explícitas: nunca se usa una sesión ni una clave real.
assert.equal(syntheticInvite.inviteCode, 'not-a-real-code')
assert.equal(syntheticMessageKey.remoteJid, 'group@g.us')
