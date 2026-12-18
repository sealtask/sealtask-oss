import { Buffer } from 'node:buffer'

import { decode as cborDecode, encode as cborEncode, Encoder } from 'cbor-x'
import { describe, expect, it } from 'vitest'

import { encodeBase64 } from '../runtime/base64'
import type { StrongBoxBridge } from '../runtime/strong-box'
import {
  PayloadNotEditableError,
  payloadValuesEqual,
  requireEditablePayloadCbor,
} from './payload-edit'
import { parseSealedPayload, serializeSealedPayload } from './sealed-payload'
import {
  decryptTaskPayload,
  decryptTaskPayloadForEdit,
  encryptTaskPayload,
  updateTaskPayloadEnvelope,
} from './task'
import {
  decryptWorkListPayload,
  decryptWorkListPayloadForEdit,
  encryptWorkListPayload,
  rebuildDecryptedEnvelopeForWrite,
} from './work-list'

const identityBridge: StrongBoxBridge = {
  async encrypt({ plaintext }) {
    return plaintext.slice()
  },
  async decrypt({ ciphertext }) {
    return ciphertext.slice()
  },
}
const options = { listKey: new Uint8Array(32), strongBox: identityBridge }
// Mirrors the payload sealing encoder.
const sealingEncoder = new Encoder({ useRecords: false, tagUint8Array: false })
const CHECK_ID = '00000000-0000-4000-8000-000000000001'
const OTHER_ID = '00000000-0000-4000-8000-000000000002'
const ASSIGNEE_ID = '00000000-0000-4000-8000-0000000000aa'

function hex(value: string): Uint8Array {
  return Uint8Array.from(Buffer.from(value.replaceAll(' ', ''), 'hex'))
}

/** Raw UUID bytes as Node decodes them; Buffers encode as untagged byte strings. */
function uuidBytes(id: string): Buffer {
  return Buffer.from(id.replaceAll('-', ''), 'hex')
}

function seal(plaintext: Uint8Array): string {
  return encodeBase64(serializeSealedPayload({ version: 1, ciphertext: plaintext }))
}

function opened(sealed: { base64: string }): Record<string, unknown> {
  return cborDecode(parseSealedPayload(sealed.base64).ciphertext) as Record<string, unknown>
}

/**
 * Byte strings compared by content: Node's cbor-x decodes them as Buffer or
 * Uint8Array depending on its input. Tests that the written bytes stay
 * untagged scan them with requireEditablePayloadCbor, which refuses any tag.
 */
function wire(value: unknown): unknown {
  if (value instanceof Uint8Array) return { bytes: Buffer.from(value).toString('hex') }
  if (Array.isArray(value)) return value.map(wire)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, wire(item)]))
  }
  return value
}

/** A project payload with `value` under body.client_meta.x, spliced in as raw CBOR. */
function projectWithClientMetaValue(value: Uint8Array): Uint8Array {
  const prefix = cborEncode({
    kind: 'work_list',
    version: 1,
    body: { title: 'P', sections: [], client_meta: { x: 0 } },
  })
  return Uint8Array.from([...prefix.subarray(0, prefix.length - 1), ...value])
}

describe('requireEditablePayloadCbor', () => {
  it('accepts values cbor-x writes back unchanged', () => {
    for (const value of [
      '00', '1b001fffffffffffff', '3b001ffffffffffffe', '1900ff', // ints, incl. non-minimal heads
      'f4', 'f5', 'f6', 'f7', // false, true, null, undefined
      'f93e00', 'fa3dcccccd', 'fb3ff8000000000000', // non-integral half, single, double
      // Whole numbers beyond the 32-bit range stay float64 (Date.now() writes these).
      'fb41f0000000000000', 'fbc1e0000000200000', 'fb42799c82cc000000',
      '3a7fffffff', '3b00000000ffffffff', // the largest 4-byte negative head, and 8-byte heads beyond it
      '43010203', '6161', // bytes, text
      '82f6f7', 'a2617801617902', // array, text-keyed map
      // Eight-byte heads decode to bigints that cbor-x writes back unchanged.
      '1b0020000000000000', '1bffffffffffffffff', '3b0020000000000000', '3bfffffffffffffffe',
      'fb7ff0000000000000', 'fbfff0000000000000', 'f97c00', // infinities stay floats
      // cbor-x decodes text of at most 64 bytes in JS, which keeps a leading BOM.
      '64efbbbf61', `7840efbbbf${'61'.repeat(61)}`, 'a164efbbbf6101',
    ]) {
      expect(() => requireEditablePayloadCbor(hex(value)), value).not.toThrow()
    }
  })

  it.each([
    ['float64 holding an integer', 'fb4045000000000000'],
    ['half float holding an integer', 'f93c00'],
    ['float64 holding the largest uint32', 'fb41efffffffe00000'],
    ['float64 holding the smallest int32', 'fbc1e0000000000000'],
    ['float32 holding 2^31', 'fa4f000000'],
    ['negative zero', 'f98000'],
    ['NaN', 'f97e00'],
    ['unknown tag', 'd903e701'],
    ['bignum', 'c24101'],
    ['tag-64 byte string', 'd84043010203'],
    ['4-byte negative integer cbor-x misreads', '3a80000000'],
    ['4-byte negative integer cbor-x reads as zero', '3affffffff'],
    ['date tag', 'c11a5f5e1000'],
    ['-2^64, which cbor-x writes back as a bignum', '3bffffffffffffffff'],
    ['other simple value', 'f0'],
    ['one-byte simple value', 'f820'],
    ['integer map key', 'a10102'],
    ['duplicate map key', 'a2617801617802'],
    ['__proto__ map key', 'a1695f5f70726f746f5f5f01'],
    ['invalid UTF-8', '62c328'],
    // cbor-x decodes text over 64 bytes with a TextDecoder, which drops the BOM.
    ['65-byte text with a leading byte order mark', `7841efbbbf${'61'.repeat(62)}`],
    ['65-byte map key with a leading byte order mark', `a17841efbbbf${'61'.repeat(62)}01`],
    ['indefinite-length array', '9f01ff'],
    ['trailing bytes', '0000'],
    ['truncated input', '430102'],
  ])('rejects %s', (_name, value) => {
    expect(() => requireEditablePayloadCbor(hex(value))).toThrow(PayloadNotEditableError)
  })
})

describe('map size', () => {
  /** A map of `size` entries `k<n>: 0` under a minimal header. */
  function mapOf(size: number): Uint8Array {
    const header = size <= 0xffff ? [0xb9, size >> 8, size & 0xff] : [0xba, ...Array.from({ length: 4 }, (_, i) => (size >>> (8 * (3 - i))) & 0xff)]
    const entries = Array.from({ length: size }, (_, index) => [...cborEncode(`k${index}`), 0x00]).flat()
    return Uint8Array.from([...header, ...entries])
  }

  it('accepts the largest map cbor-x writes back unchanged', () => {
    const bytes = mapOf(0xffff)
    expect(() => requireEditablePayloadCbor(bytes)).not.toThrow()
    expect(Buffer.from(sealingEncoder.encode(cborDecode(bytes))).equals(Buffer.from(bytes))).toBe(true)
  })

  it('refuses a map larger than the 16-bit header cbor-x writes', () => {
    expect(() => requireEditablePayloadCbor(mapOf(0x10000))).toThrow('map has more entries than cbor-x can write')
  })
})

describe('cbor-x agreement', () => {
  // The guard is only as good as the codec it protects: every integer it
  // accepts must decode to the exact value its bytes encode.
  it('accepts no integer head that cbor-x decodes to a different value', () => {
    const heads = [[0x18, 1], [0x19, 2], [0x1a, 4], [0x1b, 8], [0x38, 1], [0x39, 2], [0x3a, 4], [0x3b, 8]] as const
    for (const [head, width] of heads) {
      const maximum = (1n << BigInt(8 * width)) - 1n
      const samples = [0n, 1n, 0x7fn, 0x80n, 0xffn, 0x7fffn, 0x8000n, 0xffffn, 0x7fffffffn, 0x80000000n,
        0xffffffffn, (1n << 53n) - 2n, (1n << 53n) - 1n, maximum]
      for (const argument of samples.filter((value) => value <= maximum)) {
        const bytes = Uint8Array.of(head, ...Array.from({ length: width }, (_, index) =>
          Number((argument >> BigInt(8 * (width - 1 - index))) & 0xffn)))
        let accepted = true
        try {
          requireEditablePayloadCbor(bytes)
        } catch {
          accepted = false
        }
        if (!accepted) continue
        const decoded = cborDecode(bytes) as number | bigint
        const expected = head < 0x38 ? argument : -1n - argument
        expect(BigInt(decoded), Buffer.from(bytes).toString('hex')).toBe(expected)
        expect(BigInt(cborDecode(cborEncode(decoded)) as number | bigint)).toBe(expected)
        if (width === 8) {
          expect(Buffer.from(sealingEncoder.encode(decoded)).toString('hex')).toBe(Buffer.from(bytes).toString('hex'))
        }
      }
    }
  })
})

describe('cbor-x float agreement', () => {
  // Accepted floats must come back as floats of the same value.
  it.each([
    'fb3ff8000000000000', 'fb41f0000000000000', 'fbc1e0000000200000', 'fb42799c82cc000000',
    'fb41efffffffe00000', 'fbc1e0000000000000', 'fa4f000000',
    'fb7ff0000000000000', 'fbfff0000000000000', 'f97c00', 'fa7f800000',
  ])('accepts %s only if cbor-x writes it back as a float', (value) => {
    const bytes = hex(value)
    let accepted = true
    try {
      requireEditablePayloadCbor(bytes)
    } catch {
      accepted = false
    }
    const reencoded = Buffer.from(sealingEncoder.encode(cborDecode(bytes)))
    const writtenAsFloat = [0xf9, 0xfa, 0xfb].includes(reencoded[0]!)
    expect(accepted).toBe(writtenAsFloat)
    if (accepted) expect(cborDecode(reencoded)).toBe(cborDecode(bytes))
  })
})

describe('payloadValuesEqual', () => {
  it('compares bytes, dates, arrays and records structurally', () => {
    expect(payloadValuesEqual({ a: [Uint8Array.of(1)], b: null }, { a: [Buffer.from([1])], b: null })).toBe(true)
    expect(payloadValuesEqual({ d: new Date(0) }, { d: new Date(0) })).toBe(true)
    expect(payloadValuesEqual(new Date(Number.NaN), new Date(Number.NaN))).toBe(true)
    expect(payloadValuesEqual(new Date(0), new Date(1))).toBe(false)
    expect(payloadValuesEqual(new Date(0), 0)).toBe(false)
    expect(payloadValuesEqual(new Date(0), {})).toBe(false)
    expect(payloadValuesEqual({ a: 1 }, { a: 1, b: undefined })).toBe(false)
    expect(payloadValuesEqual([1, 2], [2, 1])).toBe(false)
    expect(payloadValuesEqual(Uint8Array.of(1), [1])).toBe(false)
  })
})

describe('project edits', () => {
  it('refuses a source whose untouched values would change type, and still reads it', async () => {
    for (const value of ['fb4045000000000000', 'f93c00', 'd903e701', 'c24101']) {
      const ciphertext = seal(projectWithClientMetaValue(hex(value)))
      await expect(decryptWorkListPayloadForEdit({ ciphertext, ...options }), value)
        .rejects.toThrow(PayloadNotEditableError)
      await expect(decryptWorkListPayload({ ciphertext, ...options }), value).resolves.toBeTruthy()
    }
  })

  it('refuses CBOR cbor-x cannot decode as not editable, not as corrupt', async () => {
    // Simple value 16 is well-formed CBOR that cbor-x fails to decode.
    const ciphertext = seal(projectWithClientMetaValue(hex('f0')))
    await expect(decryptWorkListPayloadForEdit({ ciphertext, ...options }))
      .rejects.toThrow(PayloadNotEditableError)
  })

  it('keeps non-integral floats as floats through a rename', async () => {
    const ciphertext = seal(projectWithClientMetaValue(hex('fb3ff8000000000000')))
    const source = await decryptWorkListPayloadForEdit({ ciphertext, ...options })
    const sealed = await encryptWorkListPayload({
      envelope: rebuildDecryptedEnvelopeForWrite(source, { ...source.envelope.body, title: 'Renamed' }),
      ...options,
    })
    const bytes = parseSealedPayload(sealed.base64).ciphertext
    expect(Buffer.from(bytes).toString('hex').endsWith('6178fb3ff8000000000000')).toBe(true)
  })

  it('keeps raw section ids for sections the edit did not change', async () => {
    const plaintext = cborEncode({
      kind: 'work_list',
      version: 1,
      body: {
        title: 'P',
        sections: [
          { id: uuidBytes(CHECK_ID), name: 'Queue', future: 1 },
          { id: uuidBytes(OTHER_ID), name: 'Done' },
        ],
      },
    })
    const source = await decryptWorkListPayloadForEdit({ ciphertext: seal(plaintext), ...options })
    const body = structuredClone(source.envelope.body) as { sections: { name: string }[] }
    body.sections[1].name = 'Shipped'
    const sealed = await encryptWorkListPayload({
      envelope: rebuildDecryptedEnvelopeForWrite(source, body),
      ...options,
    })
    const sections = (opened(sealed).body as { sections: Record<string, unknown>[] }).sections
    expect(wire(sections[0])).toEqual(wire({ id: uuidBytes(CHECK_ID), name: 'Queue', future: 1 }))
    expect(wire(sections[1])).toEqual(wire({ id: uuidBytes(OTHER_ID), name: 'Shipped' }))
  })
})

describe('task edits', () => {
  // Every block below is valid but changed by display normalization.
  const richText = {
    format: 'prosemirror',
    version: 1,
    blocks: [
      { type: 'paragraph', text: 'hi', content: [{ text: 'hi' }, { text: '', future: 7 }] },
      { type: 'list_item', text: 'li', marks: [{ type: 'bold' }], content: [{ text: 'li' }] },
      {
        type: 'paragraph',
        text: 'l',
        content: [{ text: 'l', marks: [{ type: 'link', attrs: { href: 'javascript:x' } }] }],
      },
    ],
  }
  const plaintext = cborEncode({
    kind: 'task',
    version: 1,
    future: true,
    body: {
      title: 'Task',
      rich_text: richText,
      checklist: [
        { id: uuidBytes(CHECK_ID), title: 'One', is_done: false, assignee_user_ids: [uuidBytes(ASSIGNEE_ID)], future: 1 },
        { id: uuidBytes(OTHER_ID), title: 'Two', is_done: true },
      ],
      attachments: [],
      mentions: [uuidBytes(ASSIGNEE_ID)],
      client_meta: { ratio: 0.5 },
    },
  })

  it('writes untouched fields exactly as decoded on a title-only edit', async () => {
    const source = await decryptTaskPayloadForEdit({ ciphertext: seal(plaintext), ...options })
    expect(source.envelope.body.rich_text).not.toEqual(richText)
    const sealed = await encryptTaskPayload({
      envelope: updateTaskPayloadEnvelope(source, { ...source.envelope.body, title: 'Renamed' }),
      ...options,
    })
    const expected = cborDecode(plaintext) as { body: Record<string, unknown> }
    expect(wire(opened(sealed))).toEqual(wire({ ...expected, body: { ...expected.body, title: 'Renamed' } }))
    // Untouched byte strings stay untagged byte strings on the wire.
    expect(() => requireEditablePayloadCbor(parseSealedPayload(sealed.base64).ciphertext)).not.toThrow()
  })

  it('detects edits made in place on the decrypted body', async () => {
    const source = await decryptTaskPayloadForEdit({ ciphertext: seal(plaintext), ...options })
    source.envelope.body.title = 'Edited in place'
    const sealed = await encryptTaskPayload({
      envelope: updateTaskPayloadEnvelope(source, source.envelope.body),
      ...options,
    })
    expect((opened(sealed).body as { title: string }).title).toBe('Edited in place')

    const project = cborEncode({ kind: 'work_list', version: 1, body: { title: 'P', sections: [] } })
    const projectSource = await decryptWorkListPayloadForEdit({ ciphertext: seal(project), ...options })
    projectSource.envelope.body.title = 'Renamed in place'
    const sealedProject = await encryptWorkListPayload({
      envelope: rebuildDecryptedEnvelopeForWrite(projectSource, projectSource.envelope.body),
      ...options,
    })
    expect((opened(sealedProject).body as { title: string }).title).toBe('Renamed in place')
  })

  it('keeps raw checklist fields that a checklist edit leaves unchanged', async () => {
    const source = await decryptTaskPayloadForEdit({ ciphertext: seal(plaintext), ...options })
    const checklist = source.envelope.body.checklist ?? []
    expect(checklist[0].id).toBe(CHECK_ID)
    const sealed = await encryptTaskPayload({
      envelope: updateTaskPayloadEnvelope(source, {
        ...source.envelope.body,
        checklist: [
          { ...checklist[1] },
          { ...checklist[0], title: 'One, renamed', is_done: true },
          { id: '00000000-0000-4000-8000-000000000003', title: 'New', is_done: false },
        ],
      }),
      ...options,
    })
    const written = (opened(sealed).body as { checklist: Record<string, unknown>[]; rich_text: unknown })
    expect(written.rich_text).toEqual(richText)
    expect(wire(written.checklist)).toEqual(wire([
      { id: uuidBytes(OTHER_ID), title: 'Two', is_done: true },
      {
        id: uuidBytes(CHECK_ID),
        title: 'One, renamed',
        is_done: true,
        assignee_user_ids: [uuidBytes(ASSIGNEE_ID)],
        future: 1,
      },
      { id: '00000000-0000-4000-8000-000000000003', title: 'New', is_done: false },
    ]))
  })

  it('writes a changed description in full', async () => {
    const source = await decryptTaskPayloadForEdit({ ciphertext: seal(plaintext), ...options })
    const replacement = { format: 'plaintext' as const, version: 1, blocks: [{ type: 'paragraph' as const, text: 'new' }] }
    const sealed = await encryptTaskPayload({
      envelope: updateTaskPayloadEnvelope(source, { ...source.envelope.body, rich_text: replacement, mentions: [] }),
      ...options,
    })
    expect(opened(sealed).body).toMatchObject({ rich_text: replacement, mentions: [] })
  })

  it('refuses to edit a checklist whose items share an identity', async () => {
    // A byte-string UUID and its text spelling normalize to the same id.
    const ambiguous = cborEncode({
      kind: 'task',
      version: 1,
      body: {
        title: 'Task',
        checklist: [
          { id: uuidBytes(CHECK_ID), title: 'Bytes', is_done: false },
          { id: CHECK_ID, title: 'Text', is_done: false },
        ],
      },
    })
    const source = await decryptTaskPayloadForEdit({ ciphertext: seal(ambiguous), ...options })
    const renamed = await encryptTaskPayload({
      envelope: updateTaskPayloadEnvelope(source, { ...source.envelope.body, title: 'Renamed' }),
      ...options,
    })
    expect(wire((opened(renamed).body as { checklist: unknown }).checklist))
      .toEqual(wire((cborDecode(ambiguous) as { body: { checklist: unknown } }).body.checklist))
    expect(() => updateTaskPayloadEnvelope(source, {
      ...source.envelope.body,
      checklist: [...(source.envelope.body.checklist ?? []), { id: OTHER_ID, title: 'New', is_done: false }],
    })).toThrow(PayloadNotEditableError)
  })

  it('reopens a task the browser wrote with a millisecond completion time', async () => {
    const sealed = await encryptTaskPayload({
      envelope: {
        kind: 'task',
        version: 1,
        body: {
          title: 'Task',
          checklist: [{ id: CHECK_ID, title: 'Done', is_done: true, completed_at: 1760000000000 }],
        },
      },
      ...options,
    })
    // cbor-x writes integers beyond 32 bits as float64.
    expect(Buffer.from(parseSealedPayload(sealed.base64).ciphertext).toString('hex')).toContain('fb42799c82cc000000')
    const source = await decryptTaskPayloadForEdit({ ciphertext: sealed.base64, ...options })
    expect(source.envelope.body.checklist?.[0]?.completed_at).toBe(1760000000000)
  })

  it('refuses a task holding an integral float but still reads it', async () => {
    const prefix = cborEncode({ kind: 'task', version: 1, body: { title: 'T', client_meta: { x: 0 } } })
    const ciphertext = seal(Uint8Array.from([...prefix.subarray(0, prefix.length - 1), ...hex('fb4045000000000000')]))
    await expect(decryptTaskPayloadForEdit({ ciphertext, ...options })).rejects.toThrow(PayloadNotEditableError)
    await expect(decryptTaskPayload({ ciphertext, ...options })).resolves.toMatchObject({ body: { title: 'T' } })
  })
})
