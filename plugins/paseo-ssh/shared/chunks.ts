/**
 * Binary chunk framing for client-to-daemon uploads.
 *
 * Paseo transports a top-level `Uint8Array` as raw bytes, but a nested one
 * fails validation. A chunk therefore carries its transfer id and offset in a
 * fixed header: 16 ASCII id bytes, a 4-byte big-endian offset, then payload.
 */

export const CHUNK_SIZE = 4 * 1024 * 1024
export const CHUNK_HEADER_BYTES = 20

export interface ChunkFrame {
  transferId: string
  offset: number
  data: Uint8Array
}

/** Encode one upload chunk. Offsets above 4 GiB are rejected. */
export function encodeChunkFrame(transferId: string, offset: number, data: Uint8Array): Uint8Array {
  if (!Number.isInteger(offset) || offset < 0 || offset > 0xffffffff) {
    throw new Error('chunk offset must be an integer in 0..4294967295')
  }
  const frame = new Uint8Array(CHUNK_HEADER_BYTES + data.byteLength)
  for (let index = 0; index < 16; index += 1) {
    frame[index] = transferId.charCodeAt(index) || 0
  }
  new DataView(frame.buffer, frame.byteOffset, frame.byteLength).setUint32(16, offset, false)
  frame.set(data, CHUNK_HEADER_BYTES)
  return frame
}

/** Decode one upload chunk frame. */
export function decodeChunkFrame(frame: Uint8Array): ChunkFrame {
  if (frame.byteLength < CHUNK_HEADER_BYTES) throw new Error('chunk frame is too short')
  let transferId = ''
  for (let index = 0; index < 16; index += 1) {
    const code = frame[index] ?? 0
    if (code !== 0) transferId += String.fromCharCode(code)
  }
  const offset = new DataView(frame.buffer, frame.byteOffset, frame.byteLength).getUint32(16, false)
  return { transferId, offset, data: frame.subarray(CHUNK_HEADER_BYTES) }
}
