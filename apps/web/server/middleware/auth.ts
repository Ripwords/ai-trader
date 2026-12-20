import { verifySession } from '../utils/session'

const PUBLIC_PATHS = new Set(['/login', '/api/login', '/api/logout'])

export default defineEventHandler((event) => {
  const url = event.node.req.url ?? ''
  const path = url.split('?')[0] ?? ''
  if (PUBLIC_PATHS.has(path)) return
  // ``/api/internal/*`` is the api-side service surface — the
  // TradingAgents toolkit on the python container calls back here for
  // Yahoo/news data over docker DNS. Each route is gated by its own
  // INTERNAL_BEARER check, NOT by session cookies (the api container
  // has no cookie). Skip the session check so the bearer guard runs;
  // an unauthorised caller still gets 401 from the route itself.
  if (path.startsWith('/api/internal/')) return
  // Build assets and devtools live under /_ (Nitro serves /_nuxt/* before
  // this middleware anyway); everything else, every page route included,
  // needs a session. The old allow-clause let any page except "/" render the
  // authed shell to an anonymous visitor.
  if (path.startsWith('/_')) return
  const token = getCookie(event, 'session')
  const sess = token && verifySession(token, useRuntimeConfig().sessionSecret)
  if (!sess) {
    if (path.startsWith('/api')) {
      throw createError({ statusCode: 401, statusMessage: token ? 'invalid session' : 'unauthenticated' })
    }
    return sendRedirect(event, `/login?redirect=${encodeURIComponent(url)}`)
  }
  event.context.session = sess
})
