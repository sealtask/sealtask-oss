export function normalizeBase64(input: string): string {
  const sanitized = input.trim().replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/')
  if (sanitized.length === 0) {
    throw new Error('base64 input cannot be empty')
  }

  const remainder = sanitized.length % 4
  if (remainder === 0) {
    return sanitized
  }

  return sanitized.padEnd(sanitized.length + (4 - remainder), '=')
}

function decodeWithAtob(value: string): Uint8Array {
  const binary = atob(value)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes
}

function encodeWithBtoa(bytes: Uint8Array): string {
  let binary = ''
  bytes.forEach((byte) => {
    binary += String.fromCharCode(byte)
  })
  return btoa(binary)
}

export function decodeBase64(value: string): Uint8Array {
  const normalized = normalizeBase64(value)
  if (typeof atob !== 'function') {
    throw new Error('Base64 decoding requires atob support')
  }
  return decodeWithAtob(normalized)
}

export function encodeBase64(bytes: Uint8Array): string {
  if (typeof btoa !== 'function') {
    throw new Error('Base64 encoding requires btoa support')
  }
  return encodeWithBtoa(bytes).replace(/=+$/, '')
}

/**
 * Decodes `value` only when it is base64 for exactly `length` bytes. Wrong-length
 * decodes are zeroed before `null` is returned.
 */
export function decodeBase64OfLength(value: unknown, length: number): Uint8Array | null {
  if (typeof value !== 'string') {
    return null
  }
  let decoded: Uint8Array
  try {
    decoded = decodeBase64(value)
  } catch {
    return null
  }
  if (decoded.length !== length) {
    decoded.fill(0)
    return null
  }
  return decoded
}

/**
 * Reports whether `value` is base64 for exactly `length` bytes. The decoded
 * bytes are zeroed before returning.
 */
export function isBase64OfLength(value: unknown, length: number): boolean {
  const decoded = decodeBase64OfLength(value, length)
  decoded?.fill(0)
  return decoded !== null
}
