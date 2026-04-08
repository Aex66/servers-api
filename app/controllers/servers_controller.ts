import type { HttpContext } from '@adonisjs/core/http'
import axios, { AxiosResponse } from 'axios'
import { HttpsProxyAgent } from 'https-proxy-agent'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function clampInt(n: number, min: number, max: number) {
  if (!Number.isFinite(n)) return min
  return Math.min(max, Math.max(min, Math.trunc(n)))
}

function normalizeSortOrder(raw: string | undefined): 'Asc' | 'Desc' {
  const s = String(raw ?? 'Asc').toLowerCase()
  return s === 'desc' ? 'Desc' : 'Asc'
}

/** Cursor from query: `cursor`, `nextPageCursor`, or `pageCursor`. */
function parsePageCursor(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const t = raw.trim()
  return t.length > 0 ? t : null
}

/**
 * Axios en Node suele fallar con `proxy: { host, port }` hacia URLs https (CONNECT + auth).
 * HttpsProxyAgent maneja bien el túnel hacia games.roblox.com.
 * URL completa: `http://user:pass@host:port` → env `ROBLOX_HTTP_PROXY` (gana sobre `HTTP_PROXY`).
 */
function robloxOutboundHttpsAgent(): HttpsProxyAgent<string> | undefined {
  const raw =
    process.env.ROBLOX_HTTP_PROXY?.trim() || process.env.HTTP_PROXY?.trim()
  if (!raw) return undefined
  try {
    const proxyUrl = raw.includes('://') ? raw : `http://${raw}`
    new URL(proxyUrl)
    return new HttpsProxyAgent(proxyUrl)
  } catch {
    return undefined
  }
}

export default class ServersController {
  public async servers({ request, response }: HttpContext) {
    const orderParam = request.input('order') ?? request.input('sortOrder')
    const order =
      orderParam != null && orderParam !== ''
        ? normalizeSortOrder(String(orderParam))
        : 'Asc'

    const placeId = Number(request.input('placeId', 109983668079237)) || 109983668079237
    const limit = clampInt(Number(request.input('limit', 50)), 10, 100) // Roblox: 10|25|50|100
    const pagesToFetch = clampInt(Number(request.input('pages', 3)), 1, 20)
    const excludeFullGames = !!request.input('excludeFullGames', true)

    const cursorRaw =
      request.input('cursor') ??
      request.input('nextPageCursor') ??
      request.input('pageCursor')
    let cursor: string | null = parsePageCursor(cursorRaw)

    const allServers: any[] = []
    const outboundAgent = robloxOutboundHttpsAgent()
    /**
     * Railway (y otros) suelen cortar el HTTP del cliente ~30s → 502 Bad Gateway si el handler tarda más.
     * Con proxy residencial, cada página a Roblox es lenta: acotamos timeout por hop y total de hops.
     */
    const requestTimeoutMs = outboundAgent
      ? clampInt(Number(process.env.ROBLOX_PROXY_TIMEOUT_MS ?? 6_000), 4_000, 20_000)
      : 8000
    const maxChainPages = outboundAgent
      ? clampInt(Number(process.env.ROBLOX_MAX_CHAIN_PAGES ?? 4), 2, 10)
      : 1_000

    let chainPages = pagesToFetch
    let chainTrimmed = false
    if (outboundAgent && chainPages > maxChainPages) {
      chainTrimmed = true
      chainPages = maxChainPages
    }

    const stepSleepMs = () =>
      outboundAgent ? 200 + Math.random() * 200 : 500 + Math.random() * 450

    const fetchPage = async (pageIdx: number): Promise<AxiosResponse> => {
      const maxRetries = 3
      let attempt = 0

      const mkParams = () => {
        const p: any = { sortOrder: order, excludeFullGames, limit }
        if (cursor) p.cursor = cursor
        return p
      }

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
            validateStatus: () => true,
            timeout: requestTimeoutMs,
            ...(outboundAgent
              ? { httpsAgent: outboundAgent, proxy: false }
              : {}),
          }
        )

        if (resp.status >= 200 && resp.status < 300) return resp

        if (resp.status === 429 && attempt < maxRetries) {
          const ra = Number(resp.headers?.['retry-after'] ?? 0)
          const waitMs = (Number.isFinite(ra) && ra > 0 ? ra * 1000 : 800) + Math.random() * 400
          await sleep(waitMs)
          continue
        }

        if (resp.status >= 500 && resp.status < 600 && attempt < maxRetries) {
          const waitMs = Math.min(2000 * attempt, 4000) + Math.random() * 300
          await sleep(waitMs)
          continue
        }

        return resp
      }
    }

    try {
      const runPage = async (
        i: number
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
        allServers.push(...arr)
        cursor = data?.nextPageCursor ?? null
        return { ok: true }
      }

      for (let i = 0; i < chainPages; i++) {
        const r = await runPage(i)
        if (!r.ok) {
          return response.status(r.status).json(r.payload)
        }
        if (!cursor) break
        await sleep(stepSleepMs())
      }

      return response.json({
        ok: true,
        meta: {
          sortOrder: order,
          pagesFetched: chainPages,
          placeId,
          ...(outboundAgent && {
            proxyChainLimit: maxChainPages,
            chainTrimmed,
            requestTimeoutMs,
          }),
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
