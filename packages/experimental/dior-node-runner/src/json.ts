/** Small digest helpers used by the leader and node-run result seams. */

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
