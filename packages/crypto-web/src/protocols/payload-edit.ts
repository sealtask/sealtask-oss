import { readStrictCborHeader } from './strict-cbor'

/**
 * Editing support for payloads written by other clients.
 *
 * Browser writers decode a payload with cbor-x, change a few fields and encode
 * the whole envelope again. Fields the user did not touch must keep their CBOR
 * value, so an edit may only start from bytes whose every item survives that
 * JavaScript representation, and from the unnormalized body rather than the
 * display projection produced by payload validation.
 */

const MAX_EDITABLE_CBOR_DEPTH = 64
// cbor-x 1.6.0 reads a negative integer with a 4-byte head as a signed 32-bit
// value, so arguments from 2^31 decode to the wrong number (0x3affffffff
// becomes 0). Eight-byte heads for the same values decode correctly.
const FOUR_BYTE_HEAD = 26
const FIRST_MISREAD_NEGATIVE_ARGUMENT = 0x80000000n
const LARGEST_EIGHT_BYTE_ARGUMENT = 0xffffffffffffffffn
/** Mirrors cbor-x 1.6.0 with useRecords off: it writes every object with a 16-bit map header. */
const LARGEST_WRITABLE_MAP_SIZE = 0xffffn
// ignoreBOM keeps a leading U+FEFF in the result so the scan can refuse it.
const STRICT_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

export class PayloadNotEditableError extends Error {
  constructor(reason: string) {
    super(
      `This item contains data this browser cannot edit without changing it (${reason}). Edit it in the app that created it.`,
    )
    this.name = 'PayloadNotEditableError'
    Object.setPrototypeOf(this, PayloadNotEditableError.prototype)
  }
}

/**
 * Rejects CBOR whose cbor-x decode and re-encode would change a value: floats
 * holding integers that cbor-x writes back as CBOR integers (the 32-bit
 * range; larger whole numbers, like millisecond timestamps, stay float64),
 * NaN, the integers cbor-x misreads or writes back as a bignum (a four-byte
 * negative head from -2^31 - 1, and -2^64), any tag (cbor-x either
 * interprets tags or, for tag 64 in a browser, drops them on re-encode),
 * simple values beyond false/true/null/undefined, maps of more than 65,535
 * entries (cbor-x writes every object with a 16-bit map header), non-text or
 * duplicate map keys, invalid UTF-8 and text over 64 bytes starting with U+FEFF (cbor-x decodes
 * such text with a default TextDecoder, which drops a leading BOM). Width
 * changes of non-integral floats and of integer heads keep the CBOR value and
 * are allowed.
 */
export function requireEditablePayloadCbor(bytes: Uint8Array): void {
  let offset: number
  try {
    offset = scanEditableItem(bytes, 0, 0)
  } catch (error) {
    if (error instanceof PayloadNotEditableError) throw error
    throw new PayloadNotEditableError(
      error instanceof Error ? error.message : 'invalid CBOR',
    )
  }
  if (offset !== bytes.byteLength) {
    throw new PayloadNotEditableError('trailing bytes')
  }
}

/**
 * Builds the body to encode for an edit. `normalized` is the validated display
 * body the caller edited, `next` the edited result and `raw` the same source
 * body before normalization. Every top-level field still equal to its
 * normalized value is written from `raw`. Items of `itemArrays` are matched by
 * their normalized `id`, and their unchanged fields are also written from
 * `raw`; this is sound only for arrays whose items normalize field by field.
 */
export function restoreUntouchedSourceFields(
  raw: Record<string, unknown>,
  normalized: Record<string, unknown>,
  next: Record<string, unknown>,
  itemArrays: readonly string[] = [],
): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(next)) {
    if (!hasOwn(raw, key) || !hasOwn(normalized, key)) {
      result[key] = value
    } else if (payloadValuesEqual(value, normalized[key])) {
      result[key] = raw[key]
    } else if (itemArrays.includes(key)) {
      result[key] = restoreUntouchedItems(raw[key], normalized[key], value)
    } else {
      result[key] = value
    }
  }
  return result
}

/** Structural equality over decoded payload values (records, arrays, bytes, dates, scalars). */
export function payloadValuesEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true
  if (left instanceof Date || right instanceof Date) {
    return (
      left instanceof Date &&
      right instanceof Date &&
      Object.is(left.getTime(), right.getTime())
    )
  }
  if (left instanceof Uint8Array || right instanceof Uint8Array) {
    if (!(left instanceof Uint8Array && right instanceof Uint8Array)) return false
    if (left.byteLength !== right.byteLength) return false
    return left.every((byte, index) => byte === right[index])
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!(Array.isArray(left) && Array.isArray(right))) return false
    if (left.length !== right.length) return false
    return left.every((item, index) => payloadValuesEqual(item, right[index]))
  }
  if (isPlainRecord(left) && isPlainRecord(right)) {
    const leftKeys = Object.keys(left)
    const rightKeys = Object.keys(right)
    if (leftKeys.length !== rightKeys.length) return false
    return leftKeys.every(
      (key) => hasOwn(right, key) && payloadValuesEqual(left[key], right[key]),
    )
  }
  return false
}

function restoreUntouchedItems(
  raw: unknown,
  normalized: unknown,
  next: unknown,
): unknown {
  if (
    !Array.isArray(raw) ||
    !Array.isArray(normalized) ||
    !Array.isArray(next) ||
    raw.length !== normalized.length
  ) {
    return next
  }
  const indexById = new Map<string, number>()
  normalized.forEach((item, index) => {
    if (!isPlainRecord(item) || typeof item.id !== 'string') return
    // Two stored items with one identity (say, a byte-string UUID and its
    // text spelling) cannot be edited without guessing which one is meant.
    if (indexById.has(item.id)) {
      throw new PayloadNotEditableError('items share an id')
    }
    indexById.set(item.id, index)
  })
  return next.map((item) => {
    if (!isPlainRecord(item) || typeof item.id !== 'string') return item
    const index = indexById.get(item.id)
    if (index === undefined) return item
    const rawItem = raw[index]
    const normalizedItem = normalized[index]
    if (!isPlainRecord(rawItem) || !isPlainRecord(normalizedItem)) return item
    return restoreUntouchedSourceFields(rawItem, normalizedItem, item)
  })
}

function scanEditableItem(bytes: Uint8Array, offset: number, depth: number): number {
  if (depth > MAX_EDITABLE_CBOR_DEPTH) {
    throw new PayloadNotEditableError('nesting is too deep')
  }
  const header = readStrictCborHeader(bytes, offset)
  switch (header.majorType) {
    case 0:
      // Heads up to four bytes decode to exact numbers; eight-byte heads decode
      // to bigints, which cbor-x writes back with the same eight-byte head.
      return header.nextOffset
    case 1:
      if (header.argument === LARGEST_EIGHT_BYTE_ARGUMENT) {
        // -2^64 is beyond the eight-byte head cbor-x writes a bigint with.
        throw new PayloadNotEditableError('integer would be rewritten as a bignum')
      }
      if (
        (bytes[offset] & 0x1f) === FOUR_BYTE_HEAD &&
        header.argument >= FIRST_MISREAD_NEGATIVE_ARGUMENT
      ) {
        throw new PayloadNotEditableError('negative integer would be misread')
      }
      return header.nextOffset
    case 2:
      return skipString(bytes, header.nextOffset, header.argument)
    case 3: {
      const end = skipString(bytes, header.nextOffset, header.argument)
      requireEditableText(bytes.subarray(header.nextOffset, end))
      return end
    }
    case 4: {
      let next = header.nextOffset
      for (let index = 0n; index < header.argument; index += 1n) {
        next = scanEditableItem(bytes, next, depth + 1)
      }
      return next
    }
    case 5: {
      if (header.argument > LARGEST_WRITABLE_MAP_SIZE) {
        throw new PayloadNotEditableError('map has more entries than cbor-x can write')
      }
      let next = header.nextOffset
      const keys = new Set<string>()
      for (let index = 0n; index < header.argument; index += 1n) {
        const key = readStrictCborHeader(bytes, next)
        if (key.majorType !== 3) {
          throw new PayloadNotEditableError('map key is not text')
        }
        const keyEnd = skipString(bytes, key.nextOffset, key.argument)
        const name = requireEditableText(bytes.subarray(key.nextOffset, keyEnd))
        if (name === '__proto__' || keys.has(name)) {
          throw new PayloadNotEditableError('map key cannot be represented')
        }
        keys.add(name)
        next = scanEditableItem(bytes, keyEnd, depth + 1)
      }
      return next
    }
    case 6:
      throw new PayloadNotEditableError(`unsupported CBOR tag ${header.argument}`)
    case 7:
      return scanSimpleOrFloat(bytes, offset, header.nextOffset)
    default:
      throw new PayloadNotEditableError('unsupported CBOR major type')
  }
}

function scanSimpleOrFloat(bytes: Uint8Array, offset: number, nextOffset: number): number {
  const additional = bytes[offset] & 0x1f
  if (additional >= 20 && additional <= 23) return nextOffset
  if (additional < 25 || additional > 27) {
    throw new PayloadNotEditableError('unsupported CBOR simple value')
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset + offset + 1, nextOffset - offset - 1)
  const value =
    additional === 25
      ? decodeHalfFloat(view.getUint16(0))
      : additional === 26
        ? view.getFloat32(0)
        : view.getFloat64(0)
  if (Number.isNaN(value)) {
    // cbor-x writes every NaN with one bit pattern, losing any NaN payload.
    throw new PayloadNotEditableError('NaN would be rewritten')
  }
  if (encodesAsInteger(value)) {
    throw new PayloadNotEditableError('float would be rewritten as an integer')
  }
  return nextOffset
}

/** Mirrors cbor-x 1.6.0: a number in the uint32 or int32 range encodes as an integer. */
function encodesAsInteger(value: number): boolean {
  return value >>> 0 === value || value >> 0 === value
}

function decodeHalfFloat(bits: number): number {
  const sign = bits & 0x8000 ? -1 : 1
  const exponent = (bits >> 10) & 0x1f
  const fraction = bits & 0x3ff
  if (exponent === 0) return sign * 2 ** -14 * (fraction / 1024)
  if (exponent === 0x1f) return fraction ? Number.NaN : sign * Number.POSITIVE_INFINITY
  return sign * 2 ** (exponent - 15) * (1 + fraction / 1024)
}

function skipString(bytes: Uint8Array, offset: number, length: bigint): number {
  if (length > BigInt(bytes.byteLength - offset)) {
    throw new PayloadNotEditableError('truncated CBOR string')
  }
  return offset + Number(length)
}

/**
 * Mirrors cbor-x 1.6.0 in a browser: text longer than this many UTF-8 bytes is
 * decoded with a default TextDecoder, which drops a leading BOM; shorter text
 * is decoded in JS and keeps it.
 */
const CBOR_X_TEXT_DECODER_THRESHOLD = 64

function requireEditableText(utf8: Uint8Array): string {
  const text = decodeStrictUtf8(utf8)
  if (utf8.byteLength > CBOR_X_TEXT_DECODER_THRESHOLD && text.startsWith('\uFEFF')) {
    throw new PayloadNotEditableError('text starts with a byte order mark')
  }
  return text
}

function decodeStrictUtf8(bytes: Uint8Array): string {
  try {
    return STRICT_UTF8_DECODER.decode(bytes)
  } catch {
    throw new PayloadNotEditableError('text is not valid UTF-8')
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key)
}
