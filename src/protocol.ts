/** Bounded parsing of the gateway's versioned machine error, never prose. */
export interface RepairImage { sha256: string; mime_type: string; width: number; height: number }
export interface RepairPayload {
  version: 1
  reason: 'image_dimensions_exceeded'
  max_dimension_px: number
  images: RepairImage[]
  identity_scope: 'gateway_input_bytes'
}
const marker = 'CGW_IMAGE_REPAIR_V1:'
const positive = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0
const record = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** Parse only Pi's exact SSE error or a bounded SDK JSON error envelope. */
export function parseRepair(message: string): RepairPayload | undefined {
  if (message.length > 65_536) return
  let encoded: string
  const prefix = 'image_repair_required: ' + marker
  if (message.startsWith(prefix)) encoded = message.slice(prefix.length)
  else {
    const raw = message.startsWith('422 ') ? message.slice(4) : message
    let envelope: unknown
    try { envelope = JSON.parse(raw) } catch { return }
    if (!record(envelope) || !record(envelope.error)) return
    const error = envelope.error
    if (error.type !== 'invalid_request_error' || error.code !== 'image_repair_required'
      || typeof error.message !== 'string' || !error.message.startsWith(marker)) return
    encoded = error.message.slice(marker.length)
  }
  let value: unknown
  try { value = JSON.parse(encoded) } catch { return }
  if (!record(value) || value.version !== 1 || value.reason !== 'image_dimensions_exceeded'
    || value.identity_scope !== 'gateway_input_bytes' || !positive(value.max_dimension_px)
    || !Array.isArray(value.images) || value.images.length === 0 || value.images.length > 256) return
  const images: RepairImage[] = []
  for (const image of value.images) {
    if (!record(image) || typeof image.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(image.sha256)
      || typeof image.mime_type !== 'string' || !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(image.mime_type)
      || !positive(image.width) || !positive(image.height)
      || Math.max(image.width, image.height) <= value.max_dimension_px) return
    images.push({ sha256: image.sha256, mime_type: image.mime_type, width: image.width, height: image.height })
  }
  return { version: 1, reason: 'image_dimensions_exceeded', identity_scope: 'gateway_input_bytes', max_dimension_px: value.max_dimension_px, images }
}
