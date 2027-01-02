import type { PublicPlayer } from './names.ts'

export { GameDO } from './game.ts'
export { LobbyDO } from './lobby.ts'

interface Env {
  ASSETS: Fetcher
  GAME: DurableObjectNamespace
  LOBBY: DurableObjectNamespace
  AUTH: Fetcher
}

// Only the account id is taken from the sign-in. The name and picture stay
// there, so no part of the game can pass them on.
async function getUserId(request: Request, env: Env): Promise<string | null> {
  try {
    const res = await env.AUTH.fetch('https://auth/me', { headers: { Cookie: request.headers.get('Cookie') ?? '' } })
    if (!res.ok) return null
    const user = await res.json() as { id?: string }
    return user.id || null
  } catch { return null }
}

const lobby = (env: Env) => env.LOBBY.get(env.LOBBY.idFromName('chess-lobby'))

/** The made-up name other players see. The lobby keeps one for each account. */
async function getPublicPlayer(userId: string, env: Env): Promise<PublicPlayer | null> {
  try {
    const res = await lobby(env).fetch('https://lobby/public-player', { headers: { 'X-User-Id': userId } })
    return res.ok ? await res.json() as PublicPlayer : null
  } catch { return null }
}

/** The request's headers without any identity the browser may have sent itself. */
function cleanHeaders(req: Request): Headers {
  const headers = new Headers(req.headers)
  for (const name of ['X-User-Id', 'X-User-Name', 'X-User-Avatar', 'X-Player-Id', 'X-Player-Name', 'Cookie']) headers.delete(name)
  return headers
}

const ID_RE = /^[a-z0-9]{6,12}$/

function randomId(): string {
  const alphabet = 'abcdefghijkmnpqrstuvwxyz23456789'
  let out = ''
  const bytes = new Uint8Array(8)
  crypto.getRandomValues(bytes)
  for (const b of bytes) out += alphabet[b % alphabet.length]
  return out
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url)

    if (url.pathname === '/api/rooms/new') {
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 })
      return Response.json({ roomId: randomId() })
    }

    const wsMatch = url.pathname.match(/^\/api\/rooms\/([a-z0-9]+)\/ws$/)
    if (wsMatch) {
      const id = wsMatch[1]
      if (!ID_RE.test(id)) return new Response('Invalid room id', { status: 400 })
      const userId = await getUserId(req, env)
      const headers = cleanHeaders(req)
      if (userId) {
        headers.set('X-User-Id', userId)
        const player = await getPublicPlayer(userId, env)
        if (player) {
          headers.set('X-Player-Id', player.id)
          headers.set('X-Player-Name', player.name)
        }
      }
      return env.GAME.get(env.GAME.idFromName(id)).fetch(new Request(req.url, { headers, method: req.method, body: req.body }))
    }

    if (url.pathname === '/api/lobby/ws') {
      const userId = await getUserId(req, env)
      if (!userId) return new Response('Unauthorized', { status: 401 })
      const headers = cleanHeaders(req)
      headers.set('X-User-Id', userId)
      return lobby(env).fetch(new Request(req.url, { headers, method: req.method, body: req.body }))
    }

    if (url.pathname.startsWith('/g/')) {
      url.pathname = '/'
      return env.ASSETS.fetch(new Request(url.toString(), req))
    }

    return env.ASSETS.fetch(req)
  },
}
