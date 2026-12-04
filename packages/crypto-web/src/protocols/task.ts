import type { StrongBoxBridge } from '../runtime/strong-box'
import type { AttachmentRef } from './attachment'
import { restoreUntouchedSourceFields } from './payload-edit'
import {
  openPayloadEnvelope,
  openPayloadEnvelopeForEdit,
  sealPayloadEnvelope,
} from './payload-sealing'
import type { PayloadValidationDependencies } from './payload-validation'
import type {
  PayloadRichText,
  RichTextBlock,
  TextMark,
  TextMarkType,
  TextSpan,
} from './rich-text'
import type { SealedBlobPayload } from './types'

export type {
  RichTextBlock,
  TextMark,
  TextMarkType,
  TextSpan,
}
export type TaskPayloadRichText = PayloadRichText

export type ChecklistItemPayload = {
  id: string
  title: string
  is_done: boolean
  completed_at?: number | null
  assignee_user_ids?: string[]
}

export type TaskPayloadBody = {
  title: string
  rich_text?: TaskPayloadRichText | null
  checklist?: ChecklistItemPayload[]
  attachments?: AttachmentRef[]
  references?: unknown[]
  mentions?: string[]
  client_meta?: Record<string, unknown>
  recurrence_state?: Record<string, unknown> | null
}

export type TaskPayloadEnvelope = {
  kind: 'task'
  version: number
  body: TaskPayloadBody
} & Record<string, unknown>

/**
 * A task envelope as written: a body rebuilt from a stored payload keeps the
 * stored wire values, such as a checklist id another client wrote as a UUID
 * byte string, so it is not a normalized TaskPayloadBody.
 */
export type TaskPayloadWireEnvelope = {
  kind: 'task'
  version: number
  body: Record<string, unknown>
} & Record<string, unknown>

/** A decrypted task opened as the base of an edit; see EditablePayloadSource. */
export type TaskPayloadEditSource = {
  envelope: TaskPayloadEnvelope
  rawBody: Record<string, unknown>
  /** Independent copy of the decrypted normalized body; see EditablePayloadSource. */
  baselineBody?: Record<string, unknown>
}

/** Task arrays whose items normalize field by field and carry a stable `id`. */
const TASK_ITEM_ARRAYS = ['checklist', 'attachments'] as const

const TASK_PAYLOAD_DOMAIN = {
  kind: 'task',
  context: new TextEncoder().encode('worklist.task.v1'),
} as const

export function buildTaskPayloadEnvelope(
  body: TaskPayloadBody,
  version = 1,
): TaskPayloadEnvelope {
  return { kind: 'task', version, body }
}

/**
 * Builds the envelope for an edit of `source`. `body` is the edited normalized
 * body; every field it leaves equal to the source keeps its decoded source
 * value, and the envelope keeps the source's extra top-level fields.
 */
export function updateTaskPayloadEnvelope(
  source: TaskPayloadEditSource,
  body: TaskPayloadBody,
): TaskPayloadWireEnvelope {
  const original = source.envelope
  if (original.kind !== 'task' || original.version !== 1) {
    throw new Error('Unsupported task payload envelope')
  }
  return {
    ...original,
    body: restoreUntouchedSourceFields(
      source.rawBody,
      source.baselineBody ?? original.body,
      body,
      TASK_ITEM_ARRAYS,
    ),
  }
}

export async function encryptTaskPayload(params: {
  envelope: TaskPayloadEnvelope | TaskPayloadWireEnvelope
  listKey: Uint8Array
  strongBox?: StrongBoxBridge
  validation?: PayloadValidationDependencies
}): Promise<SealedBlobPayload> {
  return sealPayloadEnvelope(
    params.envelope,
    params.listKey,
    TASK_PAYLOAD_DOMAIN,
    params.strongBox,
    params.validation,
  )
}

export async function decryptTaskPayload(params: {
  ciphertext: string
  listKey: Uint8Array
  strongBox?: StrongBoxBridge
  validation?: PayloadValidationDependencies
}): Promise<TaskPayloadEnvelope> {
  const envelope = await openPayloadEnvelope(
    params.ciphertext,
    params.listKey,
    TASK_PAYLOAD_DOMAIN,
    params.strongBox,
    params.validation,
  )
  return {
    ...envelope,
    body: envelope.body as TaskPayloadBody,
  }
}

/**
 * Decrypts a task as the base of an edit. Throws PayloadNotEditableError when
 * the payload holds a value this runtime cannot write back unchanged.
 */
export async function decryptTaskPayloadForEdit(params: {
  ciphertext: string
  listKey: Uint8Array
  strongBox?: StrongBoxBridge
  validation?: PayloadValidationDependencies
}): Promise<TaskPayloadEditSource> {
  const source = await openPayloadEnvelopeForEdit(
    params.ciphertext,
    params.listKey,
    TASK_PAYLOAD_DOMAIN,
    params.strongBox,
    params.validation,
  )
  return {
    envelope: {
      ...source.envelope,
      body: source.envelope.body as TaskPayloadBody,
    },
    rawBody: source.rawBody,
    baselineBody: source.baselineBody,
  }
}
