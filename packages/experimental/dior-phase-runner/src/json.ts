/** Small JSON boundary helpers used by the leader and workflow result seams. */

import { createHash } from 'node:crypto'

/**
 * Return UTF-8 bytes for one bounded text value.
 * @param value - text to measure.
 * @returns encoded UTF-8 byte length.
 */
export function utf8Size(value: string): number {
  return Buffer.byteLength(value, 'utf8')
}

/**
 * Hash one UTF-8 value without retaining it in a durable event.
 * @param value - text to hash.
 * @returns stable digest and byte size.
 */
export function digestText(value: string): { readonly digest: string; readonly size: number } {
  return {
    digest: `sha256:${createHash('sha256').update(value, 'utf8').digest('hex')}`,
    size: utf8Size(value),
  }
}

/**
 * Hash a JSON serialization with stable host-realm bytes.
 * @param value - JSON value to serialize and hash.
 * @returns stable digest and byte size.
 */
export function digestJson(value: unknown): { readonly digest: string; readonly size: number } {
  return digestText(JSON.stringify(value))
}

/**
 * Validate and detach an acyclic, plain JSON value under byte and item limits.
 * @param value - unknown value to validate.
 * @param maxBytes - maximum serialized UTF-8 byte size.
 * @param maxItems - maximum object or array node count.
 * @param label - diagnostic label for limit failures.
 * @returns detached plain JSON value.
 */
export function boundedJsonSnapshot(value: unknown, maxBytes: number, maxItems: number, label: string): unknown {
  const active = new Set<object>()
  let items = 0

  const visit = (candidate: unknown): unknown => {
    if (candidate === null || typeof candidate === 'string' || typeof candidate === 'boolean') return candidate
    if (typeof candidate === 'number') {
      if (!Number.isFinite(candidate)) throw new TypeError(`${label} contains a non-finite number`)
      return candidate
    }
    if (candidate === undefined) throw new TypeError(`${label} contains undefined`)
    if (typeof candidate !== 'object') throw new TypeError(`${label} contains a non-JSON value`)
    if (active.has(candidate)) throw new TypeError(`${label} contains a cycle`)
    active.add(candidate)
    try {
      items += 1
      if (items > maxItems) throw new TypeError(`${label} exceeds ${maxItems} items`)
      if (Array.isArray(candidate)) return candidate.map(item => visit(item))
      if (Object.getPrototypeOf(candidate) !== Object.prototype && Object.getPrototypeOf(candidate) !== null) {
        throw new TypeError(`${label} must contain only plain objects`)
      }
      if (Reflect.ownKeys(candidate).some(key => typeof key !== 'string')) {
        throw new TypeError(`${label} contains a symbol key`)
      }
      const result: Record<string, unknown> = {}
      for (const key of Object.keys(candidate)) result[key] = visit((candidate as Record<string, unknown>)[key])
      return result
    } finally {
      active.delete(candidate)
    }
  }

  const normalized = visit(value)
  const serialized = JSON.stringify(normalized)
  if (utf8Size(serialized) > maxBytes) throw new TypeError(`${label} exceeds ${maxBytes} bytes`)
  return JSON.parse(serialized) as unknown
}
