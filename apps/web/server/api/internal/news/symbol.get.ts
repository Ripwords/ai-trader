import { createError, defineEventHandler, getQuery } from 'h3'
import { stockNews } from '../../../lib/yahoo-news'
import { requireInternalBearer } from '../_guard'

export default defineEventHandler(async (event) => {
  requireInternalBearer(event)
  const { symbol, company, max_results } = getQuery(event)
  if (typeof symbol !== 'string' || !symbol) {
    throw createError({ statusCode: 400, statusMessage: 'symbol required' })
  }
  const limit = Math.min(parseInt((max_results as string) ?? '10', 10) || 10, 25)
  try {
    const { results, failed } = await stockNews(symbol, limit, typeof company === 'string' ? company : undefined)
    return { symbol, results, ...(failed ? { error: 'Stock news lookup failed' } : {}) }
  } catch (e: unknown) {
    return { symbol, results: [], error: (e as Error)?.message ?? 'search failed' }
  }
})
