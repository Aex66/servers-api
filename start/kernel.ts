/*
|--------------------------------------------------------------------------
| HTTP kernel file
|--------------------------------------------------------------------------
|
| The HTTP kernel file is used to register the middleware with the server
| or the router.
|
*/

import router from '@adonisjs/core/services/router'
import server from '@adonisjs/core/services/server'
import app from '@adonisjs/core/services/app'

const EGRESS_LOG_MS = 5000
const IPIFY = 'https://api.ipify.org?format=json'

async function logEgressPublicIp() {
  const ac = new AbortController()
  const t = setTimeout(() => ac.abort(), 4500)
  try {
    const res = await fetch(IPIFY, { signal: ac.signal })
    if (!res.ok) {
      console.warn(`[egress-ip] ipify status=${res.status}`)
      return
    }
    const body = (await res.json()) as { ip?: string }
    const ip = body?.ip ?? '(no ip field)'
    console.log(`[egress-ip] ${new Date().toISOString()} public_ip=${ip}`)
  } catch (err: any) {
    console.warn(`[egress-ip] fetch failed: ${err?.message ?? err}`)
  } finally {
    clearTimeout(t)
  }
}

if (process.env.SCRAPER_LOG_EGRESS_IP !== '0') {
  app.ready(() => {
    if ((globalThis as any).__egressIpLoggerStarted) return
    ;(globalThis as any).__egressIpLoggerStarted = true
    void logEgressPublicIp()
    setInterval(() => void logEgressPublicIp(), EGRESS_LOG_MS)
  })
}

/**
 * The error handler is used to convert an exception
 * to an HTTP response.
 */
server.errorHandler(() => import('#exceptions/handler'))
router.use([() => import('@adonisjs/core/bodyparser_middleware')])
/**
 * The server middleware stack runs middleware on all the HTTP
 * requests, even if there is no route registered for
 * the request URL.
 */
server.use([
  () => import('#middleware/container_bindings_middleware'),
  () => import('#middleware/force_json_response_middleware'),
  () => import('@adonisjs/cors/cors_middleware'),
])
