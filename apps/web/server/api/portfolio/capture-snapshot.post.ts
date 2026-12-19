import { createError, defineEventHandler, readBody } from 'h3'
import { captureSnapshot, type CombinedCaptureResult } from '../../lib/portfolio-capture'

export type { CombinedCaptureResult } from '../../lib/portfolio-capture'

export default defineEventHandler(async (event): Promise<CombinedCaptureResult> => {
  const body = await readBody<{ source?: string } | undefined>(event).catch(() => undefined)
  try {
    return await captureSnapshot(body?.source === 'auto' ? 'auto' : 'manual')
  } catch (err) {
    throw createError({
      statusCode: 503,
      statusMessage: err instanceof Error ? err.message : 'portfolio snapshot capture failed',
    })
  }
})
