import { encode as cborEncode } from 'cbor-x'

import {
  decodeBase64,
  decodeBase64OfLength,
  encodeBase64,
  isBase64OfLength,
} from '../runtime/base64'
import { constantTimeEquals, toUint8Array, zeroBytes } from '../runtime/bytes'
import { hkdfExpand } from '../runtime/hkdf'
import { hmacSha256 } from '../runtime/hmac'
import { computeKeyFingerprint } from '../runtime/hpke'
import { deriveSharedSecret } from '../runtime/x25519'

export const INVITE_PREVIEW_AUTH_KIND = 'work_list.invite.preview_auth'
export const LEGACY_INVITE_PREVIEW_AUTH_VERSION = 1
/**
 * Authenticates package metadata but not the project key delivered beside it.
 * First-party clients still issue this version until every deployed reader
 * verifies version three (worklist-cyy7 rollout phase one).
 */
export const KEY_UNBOUND_INVITE_PREVIEW_AUTH_VERSION = 2
/**
 * Authenticates package metadata including `key_commitment`, which binds the
 * HPKE-delivered project key to the sender-authenticated package.
 */
export const INVITE_PREVIEW_AUTH_VERSION = 3
/**
 * Authenticator version that issuance emits when the caller does not choose
 * one. It stays at version two so recipients still running a client that
 * predates version three can verify new invitations; the next release switches
 * issuance to version three and stops accepting earlier versions.
 */
export const ISSUED_INVITE_PREVIEW_AUTH_VERSION = KEY_UNBOUND_INVITE_PREVIEW_AUTH_VERSION
export const INVITE_PREVIEW_AUTH_SCHEME = 'x25519-hkdf-sha256-hmac-sha256'
export const INVITE_KEY_COMMITMENT_KIND = 'work_list.invite.key_commitment'
export const INVITE_KEY_COMMITMENT_VERSION = 1

const AUTH_MESSAGE_KIND = 'work_list.invite.preview_auth.message'
const AUTH_KEY_KIND = 'work_list.invite.preview_auth.key'
const KEY_COMMITMENT_BYTES = 32

export type InviteRole = 'member' | 'admin'
export type InviteProtocolVersion = 1 | 2

export type InvitePreviewAuthenticatorVersion =
  | typeof LEGACY_INVITE_PREVIEW_AUTH_VERSION
  | typeof KEY_UNBOUND_INVITE_PREVIEW_AUTH_VERSION
  | typeof INVITE_PREVIEW_AUTH_VERSION

export type InvitePreviewAuthenticator = {
  kind: typeof INVITE_PREVIEW_AUTH_KIND
  version: InvitePreviewAuthenticatorVersion
  body: {
    scheme: typeof INVITE_PREVIEW_AUTH_SCHEME
    inviter_user_id: string
    inviter_key_generation: number
    inviter_key_fingerprint: string
    recipient_key_fingerprint: string
    mac: string
  }
}

/** Authenticator versions that issuance can emit. */
export type IssuableInvitePreviewAuthenticatorVersion =
  | typeof KEY_UNBOUND_INVITE_PREVIEW_AUTH_VERSION
  | typeof INVITE_PREVIEW_AUTH_VERSION

export type InvitePreviewAuthSignedBody = Readonly<Record<string, unknown>>

type ValidatedInvitePreviewAuthSignedBody = InvitePreviewAuthSignedBody & {
  work_list_id: string
  membership_id: string
}

export type InvitePreviewAuthMessage = {
  packageVersion: InviteProtocolVersion
  packageBody: ValidatedInvitePreviewAuthSignedBody
  role: InviteRole
}

export type InvitePreviewAuthenticatorInput = {
  privateKey: Uint8Array
  publicKey: Uint8Array
  generation: number
}

export type InvitePreviewMacParams = {
  message: InvitePreviewAuthMessage
  privateKey: Uint8Array
  peerPublicKey: Uint8Array
  inviterUserId: string
  inviterKeyGeneration: number
  inviterKeyFingerprintB64: string
  recipientKeyFingerprintB64: string
}

type InvitePreviewAuthProtocol = {
  invite_protocol_version?: 2
  role: InviteRole
  inviter_user_id: string
  inviter_key_generation: number
  inviter_key_fingerprint: string
  recipient_key_fingerprint: string
}

export function zeroInvitePreviewAuthenticatorInput(
  auth?: InvitePreviewAuthenticatorInput | null,
): void {
  zeroBytes(auth?.privateKey)
  zeroBytes(auth?.publicKey)
}

export function buildInvitePreviewAuthMessageFromPackageBody(params: {
  signedBody: InvitePreviewAuthSignedBody
  role: InviteRole
  packageVersion?: InviteProtocolVersion
}): InvitePreviewAuthMessage | null {
  const { signedBody, role, packageVersion = 1 } = params
  const workListId = signedBody.work_list_id
  const membershipId = signedBody.membership_id
  if (
    typeof workListId !== 'string'
    || typeof membershipId !== 'string'
    || typeof signedBody.title !== 'string'
    || (signedBody.expires_at !== null && typeof signedBody.expires_at !== 'string')
    || (packageVersion !== 1 && packageVersion !== 2)
  ) {
    return null
  }
  const { authenticator: _authenticator, ...packageBody } = signedBody
  return {
    packageVersion,
    packageBody: {
      ...packageBody,
      work_list_id: workListId,
      membership_id: membershipId,
    },
    role,
  }
}

export function isSupportedInvitePreviewAuthVersion(
  version: number,
): version is InvitePreviewAuthenticatorVersion {
  return version === LEGACY_INVITE_PREVIEW_AUTH_VERSION
    || version === KEY_UNBOUND_INVITE_PREVIEW_AUTH_VERSION
    || version === INVITE_PREVIEW_AUTH_VERSION
}

/**
 * Encodes the HKDF info for the project-key commitment carried in the signed
 * package body. The invitation identifiers keep the derivation separate from
 * every other `K_list`-derived key.
 */
export function encodeInviteKeyCommitmentInfo(params: {
  workListId: string
  membershipId: string
}): Uint8Array {
  return toUint8Array(cborEncode({
    kind: INVITE_KEY_COMMITMENT_KIND,
    version: INVITE_KEY_COMMITMENT_VERSION,
    body: {
      work_list_id: params.workListId,
      membership_id: params.membershipId,
    },
  }))
}

/**
 * Derives the 32-byte commitment to `K_list` that authenticator v3 signs.
 * HKDF-SHA256 is collision resistant in its input key material, so a server
 * cannot deliver a different project key that matches the signed commitment.
 */
export async function deriveInviteKeyCommitment(params: {
  listKey: Uint8Array
  workListId: string
  membershipId: string
}): Promise<Uint8Array> {
  if (params.listKey.length === 0) {
    throw new Error('Invite key commitment requires a project key.')
  }
  return hkdfExpand({
    parent: params.listKey,
    info: encodeInviteKeyCommitmentInfo(params),
    length: KEY_COMMITMENT_BYTES,
  })
}

/**
 * Checks the HPKE-delivered project key against the commitment in an
 * already-authenticated package body. Callers must only trust the result after
 * a version-three authenticator verified that same body.
 */
export async function verifyInviteKeyCommitment(params: {
  signedBody: InvitePreviewAuthSignedBody
  listKey: Uint8Array
  workListId: string
  membershipId: string
}): Promise<boolean> {
  const provided = decodeBase64OfLength(params.signedBody.key_commitment, KEY_COMMITMENT_BYTES)
  if (!provided) {
    return false
  }
  let expected: Uint8Array | null = null
  try {
    expected = await deriveInviteKeyCommitment(params)
    return constantTimeEquals(provided, expected)
  } catch {
    return false
  } finally {
    zeroBytes(provided)
    zeroBytes(expected)
  }
}

export async function createInvitePreviewAuthenticator(params: {
  message: InvitePreviewAuthMessage
  inviterAuth: InvitePreviewAuthenticatorInput
  recipientPublicKey: Uint8Array
  version?: IssuableInvitePreviewAuthenticatorVersion
}): Promise<InvitePreviewAuthenticator> {
  const version = params.version ?? ISSUED_INVITE_PREVIEW_AUTH_VERSION
  const inviterUserId = packageBodyInviterUserId(params.message)
  if (!inviterUserId) {
    throw new Error('Invite preview authentication requires an inviter user id.')
  }
  if (
    version === INVITE_PREVIEW_AUTH_VERSION
    && !isBase64OfLength(params.message.packageBody.key_commitment, KEY_COMMITMENT_BYTES)
  ) {
    throw new Error('Invite preview authentication requires a project-key commitment.')
  }
  if (
    !Number.isSafeInteger(params.inviterAuth.generation)
    || params.inviterAuth.generation < 0
  ) {
    throw new Error('Invite preview authentication requires a valid inviter key generation.')
  }
  const [inviterKeyFingerprint, recipientKeyFingerprint] = await Promise.all([
    computeKeyFingerprint(params.inviterAuth.publicKey),
    computeKeyFingerprint(params.recipientPublicKey),
  ])
  const inviterKeyFingerprintB64 = encodeBase64(inviterKeyFingerprint)
  const recipientKeyFingerprintB64 = encodeBase64(recipientKeyFingerprint)
  const mac = await computeInvitePreviewMac({
    message: params.message,
    privateKey: params.inviterAuth.privateKey,
    peerPublicKey: params.recipientPublicKey,
    inviterUserId,
    inviterKeyGeneration: params.inviterAuth.generation,
    inviterKeyFingerprintB64,
    recipientKeyFingerprintB64,
  }, version)

  return {
    kind: INVITE_PREVIEW_AUTH_KIND,
    version,
    body: {
      scheme: INVITE_PREVIEW_AUTH_SCHEME,
      inviter_user_id: inviterUserId,
      inviter_key_generation: params.inviterAuth.generation,
      inviter_key_fingerprint: inviterKeyFingerprintB64,
      recipient_key_fingerprint: recipientKeyFingerprintB64,
      mac: encodeBase64(mac),
    },
  }
}

/**
 * Checks only the authenticator's MAC for its declared version. `true` does not
 * mean the invitation is authenticated: versions one and two never commit to
 * the delivered project key, and for version three it means only that the
 * signed body carries a well-formed `key_commitment`, not that it matches the
 * key. Accept nothing on this result alone. Use `decryptPendingInvitationPreview`
 * or `verifyInviteForAcceptance`, or else also require
 * `authenticator.version === INVITE_PREVIEW_AUTH_VERSION` and a passing
 * `verifyInviteKeyCommitment` against the HPKE-delivered project key.
 */
export async function verifyInvitePreviewAuthenticator(params: {
  message: InvitePreviewAuthMessage
  authenticator: InvitePreviewAuthenticator
  recipientPrivateKey: Uint8Array
  recipientPublicKey: Uint8Array
  inviterPublicKey: Uint8Array
}): Promise<boolean> {
  try {
    const { authenticator, message } = params
    const { body } = authenticator
    if (
      authenticator.kind !== INVITE_PREVIEW_AUTH_KIND
      || !isSupportedInvitePreviewAuthVersion(authenticator.version)
      || body.scheme !== INVITE_PREVIEW_AUTH_SCHEME
    ) {
      return false
    }
    if (
      authenticator.version === INVITE_PREVIEW_AUTH_VERSION
      && !isBase64OfLength(message.packageBody.key_commitment, KEY_COMMITMENT_BYTES)
    ) {
      return false
    }
    const inviterUserId = packageBodyInviterUserId(message)
    if (!inviterUserId || body.inviter_user_id !== inviterUserId) {
      return false
    }
    if (!Number.isSafeInteger(body.inviter_key_generation) || body.inviter_key_generation < 0) {
      return false
    }

    const [inviterKeyFingerprint, recipientKeyFingerprint] = await Promise.all([
      computeKeyFingerprint(params.inviterPublicKey),
      computeKeyFingerprint(params.recipientPublicKey),
    ])
    if (body.inviter_key_fingerprint !== encodeBase64(inviterKeyFingerprint)) {
      return false
    }
    if (body.recipient_key_fingerprint !== encodeBase64(recipientKeyFingerprint)) {
      return false
    }

    const providedMac = decodeBase64(body.mac)
    try {
      const expectedMac = await computeInvitePreviewMac(
        {
          message,
          privateKey: params.recipientPrivateKey,
          peerPublicKey: params.inviterPublicKey,
          inviterUserId: body.inviter_user_id,
          inviterKeyGeneration: body.inviter_key_generation,
          inviterKeyFingerprintB64: body.inviter_key_fingerprint,
          recipientKeyFingerprintB64: body.recipient_key_fingerprint,
        },
        authenticator.version,
      )
      try {
        return constantTimeEquals(providedMac, expectedMac)
      } finally {
        zeroBytes(expectedMac)
      }
    } finally {
      zeroBytes(providedMac)
    }
  } catch {
    return false
  }
}

/**
 * Encodes the structured MAC transcript used by authenticator versions two and
 * three. Version three differs only by its version label, the MAC-key context,
 * and the requirement that the signed package body carries `key_commitment`.
 */
export function encodeInvitePreviewMacMessage(
  params: InvitePreviewMacParams,
  authenticatorVersion:
    | typeof KEY_UNBOUND_INVITE_PREVIEW_AUTH_VERSION
    | typeof INVITE_PREVIEW_AUTH_VERSION,
): Uint8Array {
  const protocolBody = buildInvitePreviewAuthProtocolBody(params)
  return toUint8Array(cborEncode({
    kind: AUTH_MESSAGE_KIND,
    version: authenticatorVersion,
    body: {
      package: params.message.packageBody,
      protocol: protocolBody,
    },
  }))
}

async function computeInvitePreviewMac(
  params: InvitePreviewMacParams,
  authenticatorVersion: InvitePreviewAuthenticatorVersion,
): Promise<Uint8Array> {
  const sharedSecret = await deriveSharedSecret({
    privateKey: params.privateKey,
    peerPublicKey: params.peerPublicKey,
  })
  if (sharedSecret.every((byte) => byte === 0)) {
    zeroBytes(sharedSecret)
    throw new Error('Invite preview authentication shared secret is invalid.')
  }

  let macKey: Uint8Array | null = null
  try {
    macKey = await hkdfExpand({
      parent: sharedSecret,
      info: encodeMacKeyContext(params, authenticatorVersion),
    })
    return hmacSha256(
      macKey,
      authenticatorVersion === LEGACY_INVITE_PREVIEW_AUTH_VERSION
        ? encodeLegacyInvitePreviewMacMessage(params)
        : encodeInvitePreviewMacMessage(params, authenticatorVersion),
      'WebCrypto API is unavailable for invite preview authentication.',
    )
  } finally {
    zeroBytes(sharedSecret)
    zeroBytes(macKey)
  }
}

function encodeMacKeyContext(
  params: InvitePreviewMacParams,
  authenticatorVersion: InvitePreviewAuthenticatorVersion,
): Uint8Array {
  return toUint8Array(cborEncode({
    kind: AUTH_KEY_KIND,
    version: authenticatorVersion,
    body: {
      scheme: INVITE_PREVIEW_AUTH_SCHEME,
      work_list_id: params.message.packageBody.work_list_id,
      membership_id: params.message.packageBody.membership_id,
      inviter_user_id: params.inviterUserId,
      inviter_key_generation: params.inviterKeyGeneration,
      inviter_key_fingerprint: params.inviterKeyFingerprintB64,
      recipient_key_fingerprint: params.recipientKeyFingerprintB64,
    },
  }))
}

function encodeLegacyInvitePreviewMacMessage(params: InvitePreviewMacParams): Uint8Array {
  return toUint8Array(cborEncode({
    kind: AUTH_MESSAGE_KIND,
    version: LEGACY_INVITE_PREVIEW_AUTH_VERSION,
    body: {
      ...params.message.packageBody,
      ...buildInvitePreviewAuthProtocolBody(params),
    },
  }))
}

function buildInvitePreviewAuthProtocolBody(
  params: InvitePreviewMacParams,
): InvitePreviewAuthProtocol {
  return {
    ...(params.message.packageVersion === 2 ? { invite_protocol_version: 2 as const } : {}),
    role: params.message.role,
    inviter_user_id: params.inviterUserId,
    inviter_key_generation: params.inviterKeyGeneration,
    inviter_key_fingerprint: params.inviterKeyFingerprintB64,
    recipient_key_fingerprint: params.recipientKeyFingerprintB64,
  }
}

function packageBodyInviterUserId(message: InvitePreviewAuthMessage): string | null {
  const inviter = message.packageBody.inviter
  if (typeof inviter !== 'object' || inviter === null) {
    return null
  }
  return normalizeNonBlankString(Reflect.get(inviter, 'id'))
}

function normalizeNonBlankString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value : null
}
