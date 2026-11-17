import { decode as cborDecode } from 'cbor-x'
import { afterAll, describe, expect, it } from 'vitest'

import { encodeBase64 } from '../runtime/base64'
import { zeroBytes } from '../runtime/bytes'
import { deriveInviteKeyPair } from '../protocols/invite-key'
import {
  INVITE_KEY_COMMITMENT_KIND,
  INVITE_PREVIEW_AUTH_VERSION,
  ISSUED_INVITE_PREVIEW_AUTH_VERSION,
  KEY_UNBOUND_INVITE_PREVIEW_AUTH_VERSION,
  LEGACY_INVITE_PREVIEW_AUTH_VERSION,
  buildInvitePreviewAuthMessageFromPackageBody,
  createInvitePreviewAuthenticator,
  deriveInviteKeyCommitment,
  encodeInviteKeyCommitmentInfo,
  encodeInvitePreviewMacMessage,
  verifyInviteKeyCommitment,
  verifyInvitePreviewAuthenticator,
  type InvitePreviewAuthMessage,
  type InvitePreviewAuthenticator,
  type InvitePreviewMacParams,
} from './invite-auth'

const inviter = await deriveInviteKeyPair({
  dataKey: new Uint8Array(32).fill(0x19),
  userId: 'inviter-user',
})
const recipient = await deriveInviteKeyPair({
  dataKey: new Uint8Array(32).fill(0x83),
  userId: 'recipient-user',
})
const LIST_KEY = new Uint8Array(32).fill(0xa4)
const KEY_COMMITMENT_B64 = encodeBase64(await deriveInviteKeyCommitment({
  listKey: LIST_KEY,
  workListId: 'work-list-1',
  membershipId: 'membership-1',
}))

afterAll(() => {
  zeroBytes(inviter.privateKey)
  zeroBytes(inviter.publicKey)
  zeroBytes(recipient.privateKey)
  zeroBytes(recipient.publicKey)
})

describe('invite preview authenticator wire protocol', () => {
  it('preserves unknown package fields and omits only the authenticator', () => {
    const message = buildInvitePreviewAuthMessageFromPackageBody({
      signedBody: {
        work_list_id: 'work-list-1',
        membership_id: 'membership-1',
        title: 'Project',
        expires_at: null,
        unknown_top_level: { nested: ['kept', 42] },
        authenticator: { server_supplied: 'must-not-be-signed-twice' },
      },
      role: 'member',
      packageVersion: 2,
    })

    expect(message?.packageBody).toEqual({
      work_list_id: 'work-list-1',
      membership_id: 'membership-1',
      title: 'Project',
      expires_at: null,
      unknown_top_level: { nested: ['kept', 42] },
    })
  })

  it('creates and verifies the current authenticator version', async () => {
    const message = requireMessage()
    const authenticator = await signForRecipient(message)

    expect(authenticator.version).toBe(INVITE_PREVIEW_AUTH_VERSION)
    await expect(verifyAsRecipient(message, authenticator)).resolves.toBe(true)
  })

  it('issues the key-unbound version by default until every reader verifies version three', async () => {
    const message = requireMessage({ keyCommitment: undefined })
    const authenticator = await createInvitePreviewAuthenticator({
      message,
      inviterAuth: {
        privateKey: inviter.privateKey.slice(),
        publicKey: inviter.publicKey.slice(),
        generation: 4,
      },
      recipientPublicKey: recipient.publicKey.slice(),
    })

    expect(ISSUED_INVITE_PREVIEW_AUTH_VERSION).toBe(KEY_UNBOUND_INVITE_PREVIEW_AUTH_VERSION)
    expect(authenticator.version).toBe(KEY_UNBOUND_INVITE_PREVIEW_AUTH_VERSION)
    await expect(verifyAsRecipient(message, authenticator)).resolves.toBe(true)
  })

  it('refuses to create a current authenticator without a well-formed key commitment', async () => {
    for (const keyCommitment of [undefined, 42, 'not base64!', encodeBase64(new Uint8Array(16))]) {
      await expect(signForRecipient(requireMessage({ keyCommitment })))
        .rejects.toThrow('project-key commitment')
    }
  })

  it('rejects a current authenticator once the key commitment is stripped or replaced', async () => {
    const authenticator = await signForRecipient(requireMessage())
    const attackerCommitment = encodeBase64(await deriveInviteKeyCommitment({
      listKey: new Uint8Array(32).fill(0x55),
      workListId: 'work-list-1',
      membershipId: 'membership-1',
    }))

    for (const keyCommitment of [undefined, attackerCommitment]) {
      await expect(verifyAsRecipient(requireMessage({ keyCommitment }), authenticator))
        .resolves.toBe(false)
    }
  })

  it.each([
    ['key-unbound', KEY_UNBOUND_INVITE_PREVIEW_AUTH_VERSION],
    ['legacy', LEGACY_INVITE_PREVIEW_AUTH_VERSION],
  ] as const)('does not verify a current MAC relabeled as the %s version', async (_label, version) => {
    const message = requireMessage()
    const current = await signForRecipient(message)
    const relabeled: InvitePreviewAuthenticator = {
      ...current,
      version,
      body: { ...current.body },
    }

    await expect(verifyAsRecipient(message, relabeled)).resolves.toBe(false)
  })

  it('keeps signed package data separate from protocol-owned fields in CBOR', () => {
    const message = requireMessage()
    const encoded = encodeInvitePreviewMacMessage({
      message,
      privateKey: inviter.privateKey,
      peerPublicKey: recipient.publicKey,
      inviterUserId: 'inviter-user',
      inviterKeyGeneration: 4,
      inviterKeyFingerprintB64: 'inviter-fingerprint',
      recipientKeyFingerprintB64: 'recipient-fingerprint',
    } satisfies InvitePreviewMacParams, INVITE_PREVIEW_AUTH_VERSION)
    const decoded = cborDecode(encoded) as {
      body: {
        package: Record<string, unknown>
        protocol: Record<string, unknown>
      }
    }

    expect(decoded.body.package).toMatchObject({
      work_list_id: 'work-list-1',
      role: 'untrusted-package-field',
    })
    expect(decoded.body.protocol).toMatchObject({
      invite_protocol_version: 2,
      role: 'member',
      inviter_user_id: 'inviter-user',
    })
    expect(decoded).toMatchObject({ version: INVITE_PREVIEW_AUTH_VERSION })
    expect(decoded.body.package.key_commitment).toBe(KEY_COMMITMENT_B64)
  })
})

describe('invite project-key commitment', () => {
  it('domain-separates the commitment by project and membership', async () => {
    expect(cborDecode(encodeInviteKeyCommitmentInfo({
      workListId: 'work-list-1',
      membershipId: 'membership-1',
    }))).toEqual({
      kind: INVITE_KEY_COMMITMENT_KIND,
      version: 1,
      body: { work_list_id: 'work-list-1', membership_id: 'membership-1' },
    })
    const base = await deriveInviteKeyCommitment({
      listKey: LIST_KEY,
      workListId: 'work-list-1',
      membershipId: 'membership-1',
    })
    expect(base).toHaveLength(32)
    expect(encodeBase64(base)).toBe(KEY_COMMITMENT_B64)
    await expect(deriveInviteKeyCommitment({
      listKey: LIST_KEY,
      workListId: 'work-list-1',
      membershipId: 'membership-2',
    })).resolves.not.toEqual(base)
    await expect(deriveInviteKeyCommitment({
      listKey: LIST_KEY,
      workListId: 'work-list-2',
      membershipId: 'membership-1',
    })).resolves.not.toEqual(base)
  })

  it('accepts only the committed project key', async () => {
    const signedBody = requireMessage().packageBody
    await expect(verifyInviteKeyCommitment({
      signedBody,
      listKey: LIST_KEY,
      workListId: 'work-list-1',
      membershipId: 'membership-1',
    })).resolves.toBe(true)
    await expect(verifyInviteKeyCommitment({
      signedBody,
      listKey: new Uint8Array(32).fill(0x55),
      workListId: 'work-list-1',
      membershipId: 'membership-1',
    })).resolves.toBe(false)
    await expect(verifyInviteKeyCommitment({
      signedBody,
      listKey: LIST_KEY,
      workListId: 'work-list-1',
      membershipId: 'membership-2',
    })).resolves.toBe(false)
    await expect(verifyInviteKeyCommitment({
      signedBody: requireMessage({ keyCommitment: undefined }).packageBody,
      listKey: LIST_KEY,
      workListId: 'work-list-1',
      membershipId: 'membership-1',
    })).resolves.toBe(false)
  })
})

function requireMessage(options: { keyCommitment?: unknown } = { keyCommitment: KEY_COMMITMENT_B64 }) {
  const message = buildInvitePreviewAuthMessageFromPackageBody({
    signedBody: {
      work_list_id: 'work-list-1',
      membership_id: 'membership-1',
      title: 'Project',
      expires_at: null,
      inviter: { id: 'inviter-user' },
      role: 'untrusted-package-field',
      ...(options.keyCommitment === undefined ? {} : { key_commitment: options.keyCommitment }),
    },
    role: 'member',
    packageVersion: 2,
  })
  if (!message) {
    throw new Error('test message did not validate')
  }
  return message
}

function signForRecipient(message: InvitePreviewAuthMessage) {
  return createInvitePreviewAuthenticator({
    message,
    inviterAuth: {
      privateKey: inviter.privateKey.slice(),
      publicKey: inviter.publicKey.slice(),
      generation: 4,
    },
    recipientPublicKey: recipient.publicKey.slice(),
    version: INVITE_PREVIEW_AUTH_VERSION,
  })
}

function verifyAsRecipient(
  message: InvitePreviewAuthMessage,
  authenticator: InvitePreviewAuthenticator,
) {
  return verifyInvitePreviewAuthenticator({
    message,
    authenticator,
    recipientPrivateKey: recipient.privateKey.slice(),
    recipientPublicKey: recipient.publicKey.slice(),
    inviterPublicKey: inviter.publicKey.slice(),
  })
}
