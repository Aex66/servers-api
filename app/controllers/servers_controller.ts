import type { HttpContext } from '@adonisjs/core/http'
import axios, { AxiosResponse } from 'axios'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function clampInt(n: number, min: number, max: number) {
  if (!Number.isFinite(n)) return min
  return Math.min(max, Math.max(min, Math.trunc(n)))
}

function normalizeSortOrder(raw: string | undefined): 'Asc' | 'Desc' {
  const s = String(raw ?? 'Asc').toLowerCase()
  return s === 'desc' ? 'Desc' : 'Asc'
}

/** Salida hacia games.roblox.com (rotating residential, etc.). `ROBLOX_HTTP_PROXY` gana sobre `HTTP_PROXY`. */
type OutboundProxy = { host: string; port: number; auth?: { username: string; password: string } }

function parseOutboundProxy(): OutboundProxy | undefined {
  const raw =
    process.env.ROBLOX_HTTP_PROXY?.trim() || process.env.HTTP_PROXY?.trim()
  if (!raw) return undefined
  try {
    const u = new URL(raw.includes('://') ? raw : `http://${raw}`)
    const port = u.port ? parseInt(u.port, 10) : 80
    return {
      host: u.hostname,
      port: port || 80,
      ...(u.username || u.password
        ? {
            auth: {
              username: decodeURIComponent(u.username),
              password: decodeURIComponent(u.password),
            },
          }
        : {}),
    }
  } catch {
    return undefined
  }
}

/**
 * Cada deploy en Railway puede diferenciarse sin tocar código:
 * - SCRAPER_SHARD_INDEX=0..N-1 + SCRAPER_SHARD_STRIDE=3 → salta N páginas antes de recolectar (otra ventana de cursores).
 * - SCRAPER_SORT_ORDER=Asc|Desc (o impar/par del shard si SCRAPER_SHARD_ALT_ORDER=1).
 * - SCRAPER_SKIP_PAGES y SCRAPER_SORT_ORDER sobreescriben lo anterior si están definidos.
 */
function shardConfigFromEnv(): {
  skipPages: number
  sortOrder: 'Asc' | 'Desc'
} {
  const explicitSkip = process.env.SCRAPER_SKIP_PAGES
  const explicitOrder = process.env.SCRAPER_SORT_ORDER

  const stride = clampInt(Number(process.env.SCRAPER_SHARD_STRIDE ?? 3), 0, 50)
  const shardIdx = clampInt(Number(process.env.SCRAPER_SHARD_INDEX ?? 0), 0, 999)
  const autoSkip = shardIdx * stride

  let skipPages = autoSkip
  if (explicitSkip !== undefined && explicitSkip !== '') {
    skipPages = clampInt(Number(explicitSkip), 0, 200)
  }

  let sortOrder: 'Asc' | 'Desc' = normalizeSortOrder(explicitOrder)
  if (!explicitOrder && process.env.SCRAPER_SHARD_ALT_ORDER === '1') {
    sortOrder = shardIdx % 2 === 0 ? 'Asc' : 'Desc'
  }

  return { skipPages, sortOrder }
}

export default class ServersController {
  public async servers({ request, response }: HttpContext) {
    const envDefaults = shardConfigFromEnv()

    const orderParam = request.input('order') ?? request.input('sortOrder')
    const order = orderParam != null && orderParam !== '' ? normalizeSortOrder(String(orderParam)) : envDefaults.sortOrder

    const placeId = Number(request.input('placeId', 109983668079237)) || 109983668079237
    const limit = clampInt(Number(request.input('limit', 50)), 10, 100) // Roblox: 10|25|50|100
    const pagesToFetch = clampInt(Number(request.input('pages', 3)), 1, 20)
    const excludeFullGames = !!request.input('excludeFullGames', true)

    const skipPagesParam = request.input('skipPages')
    const maxSkipFromQuery = clampInt(Number(process.env.ROBLOX_MAX_SKIP_PAGES ?? 8), 0, 30)
    const skipPages =
      skipPagesParam != null && skipPagesParam !== ''
        ? clampInt(Number(skipPagesParam), 0, maxSkipFromQuery)
        : envDefaults.skipPages

    const cursorIn = request.input('cursor')
    let cursor: string | null =
      typeof cursorIn === 'string' && cursorIn.length > 0 ? cursorIn : null
    // Continuación de paginación: no re-saltar páginas desde un cursor intermedio
    const effectiveSkipPages = cursor ? 0 : skipPages
    const allServers: any[] = []
    const robloxProxy = parseOutboundProxy()

    // === helper: fetch con anti-ratelimit y propagando error real ===
    const fetchPage = async (pageIdx: number): Promise<AxiosResponse> => {
      const maxRetries = 3
      let attempt = 0

      // Nota: no incluimos 'cursor' si es null
      const mkParams = () => {
        const p: any = { sortOrder: order, excludeFullGames, limit }
        if (cursor) p.cursor = cursor
        return p
      }

      // user-agent “normal”
      const headers = {
        'Accept': 'application/json',
        'Accept-Language': 'en-US,en;q=0.9,es;q=0.8',
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36',
        'X-Page-Idx': String(pageIdx),
      }

      while (true) {
        attempt++
        const resp = await axios.get(
          `https://games.roblox.com/v1/games/${placeId}/servers/Public`,
          {
            params: mkParams(),
            headers,
            // No lances por status != 2xx; queremos el cuerpo real
            validateStatus: () => true,
            timeout: 8000,
            ...(robloxProxy && {
              proxy: {
                host: robloxProxy.host,
                port: robloxProxy.port,
                protocol: 'http',
                ...(robloxProxy.auth && { auth: robloxProxy.auth }),
              },
            }),
          }
        )

        // 2xx → devolver
        if (resp.status >= 200 && resp.status < 300) return resp

        // 429 → respetar Retry-After y reintentar (hasta maxRetries)
        if (resp.status === 429 && attempt < maxRetries) {
          const ra = Number(resp.headers?.['retry-after'] ?? 0)
          const waitMs = (Number.isFinite(ra) && ra > 0 ? ra * 1000 : 800) + Math.random() * 400
          await sleep(waitMs)
          continue
        }

        // 5xx → backoff exponencial con jitter (hasta maxRetries)
        if (resp.status >= 500 && resp.status < 600 && attempt < maxRetries) {
          const waitMs = Math.min(2000 * attempt, 4000) + Math.random() * 300
          await sleep(waitMs)
          continue
        }

        // Si llegamos aquí, devolvemos tal cual (error real del upstream)
        return resp
      }
    }

    try {
      const runPage = async (
        i: number,
        collect: boolean
      ): Promise<{ ok: true } | { ok: false; status: number; payload: any }> => {
        const resp = await fetchPage(i)

        if (resp.status < 200 || resp.status >= 300) {
          return {
            ok: false,
            status: resp.status,
            payload: {
              ok: false,
              page: i + 1,
              upstream: {
                url: resp.config?.url,
                status: resp.status,
                statusText: resp.statusText,
                headers: {
                  'retry-after': resp.headers?.['retry-after'] ?? null,
                  'x-rblx-challenge-id': resp.headers?.['x-rblx-challenge-id'] ?? null,
                  'x-rate-limit-remaining': resp.headers?.['x-rate-limit-remaining'] ?? null,
                },
                body: resp.data,
              },
            },
          }
        }

        const data = resp.data
        const arr = Array.isArray(data?.data) ? data.data : []
        if (collect) {
          allServers.push(...arr)
        }
        cursor = data?.nextPageCursor ?? null
        return { ok: true }
      }

      // Desplazar la ventana de cursores: menos solape entre deploys (misma API, distinta ventana).
      let paginationExhaustedInSkip = false
      for (let s = 0; s < effectiveSkipPages; s++) {
        const r = await runPage(-(s + 1), false)
        if (!r.ok) {
          return response.status(r.status).json(r.payload)
        }
        if (!cursor) {
          paginationExhaustedInSkip = true
          break
        }
        await sleep(500 + Math.random() * 450)
      }

      if (paginationExhaustedInSkip) {
        return response.json({
          ok: true,
          meta: {
            sortOrder: order,
            skipPages: effectiveSkipPages,
            placeId,
            note: 'pagination_exhausted_during_skip',
          },
          nextPageCursor: null,
          servers: [],
        })
      }

      for (let i = 0; i < pagesToFetch; i++) {
        const r = await runPage(i, true)
        if (!r.ok) {
          return response.status(r.status).json(r.payload)
        }
        if (!cursor) break
        await sleep(500 + Math.random() * 450)
      }

      return response.json({
        ok: true,
        meta: {
          sortOrder: order,
          skipPages: effectiveSkipPages,
          pagesFetched: pagesToFetch,
          placeId,
        },
        nextPageCursor: cursor,
        servers: allServers.map((s) => ({
          id: s.id,
          playing: s.playing,
          maxPlayers: s.maxPlayers,
          ping: s.ping,
        })),
      })
    } catch (err: any) {
      // Error de red/axios → propagar detalle real también
      const axiosResp = err?.response
      if (axiosResp) {
        return response.status(axiosResp.status || 502).json({
          ok: false,
          upstream: {
            status: axiosResp.status,
            statusText: axiosResp.statusText,
            headers: axiosResp.headers || null,
            body: axiosResp.data || null,
          },
        })
      }
      return response.status(502).json({
        ok: false,
        error: err?.code || err?.message || 'proxy_error',
      })
    }
  }
}
