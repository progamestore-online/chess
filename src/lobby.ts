import { DurableObject } from 'cloudflare:workers'

import { GUEST_ID, GUEST_NAME, makeName, makePublicId, type PublicPlayer } from './names.ts'

interface ConnectedUser {
  /** What other players see. The account id is only the key in `users` and is never sent out. */
  shown: PublicPlayer
  ws: WebSocket
  connectedAt: string
  missedPings: number
}

interface Challenge {
  id: string
  /** Account ids, kept on the server. */
  from: string
  to: string
  createdAt: number
}

export class LobbyDO extends DurableObject {
  private users: Map<string, ConnectedUser> = new Map()
  private challenges: Map<string, Challenge> = new Map()
  private heartbeatInterval: ReturnType<typeof setInterval> | null = null

  constructor(state: DurableObjectState, env: unknown) {
    super(state, env)
    this.ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS matches (
          id TEXT PRIMARY KEY,
          white_id TEXT NOT NULL,
          white_name TEXT NOT NULL,
          white_avatar TEXT DEFAULT '',
          black_id TEXT NOT NULL,
          black_name TEXT NOT NULL,
          black_avatar TEXT DEFAULT '',
          winner TEXT,
          reason TEXT NOT NULL,
          move_count INTEGER NOT NULL DEFAULT 0,
          finished_at TEXT NOT NULL DEFAULT (datetime('now'))
        )
      `)
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS public_players (
          user_id TEXT PRIMARY KEY,
          public_id TEXT NOT NULL UNIQUE,
          name TEXT NOT NULL UNIQUE
        )
      `)
      this.ctx.storage.sql.exec(`CREATE INDEX IF NOT EXISTS idx_matches_white ON matches(white_id)`)
      this.ctx.storage.sql.exec(`CREATE INDEX IF NOT EXISTS idx_matches_black ON matches(black_id)`)
    })
  }

  private startHeartbeat() {
    if (this.heartbeatInterval) return
    this.heartbeatInterval = setInterval(() => {
      const evicted: string[] = []
      for (const [userId, user] of this.users) {
        if (user.missedPings >= 2) {
          evicted.push(userId)
          try { user.ws.close(1000, 'heartbeat timeout') } catch {}
        } else {
          user.missedPings++
          this.send(user.ws, { type: 'ping' })
        }
      }
      for (const id of evicted) {
        const gone = this.users.get(id)
        this.users.delete(id)
        if (gone) this.broadcast({ type: 'user_left', userId: gone.shown.id })
      }
      if (this.users.size === 0) this.stopHeartbeat()
    }, 30_000)
  }

  private stopHeartbeat() {
    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval)
      this.heartbeatInterval = null
    }
  }

  /** The made-up name and id for an account, made on first use and kept. */
  private publicPlayer(userId: string): PublicPlayer {
    const known = this.ctx.storage.sql.exec('SELECT public_id, name FROM public_players WHERE user_id = ?', userId).toArray()[0]
    if (known) return { id: known.public_id as string, name: known.name as string }
    const shown = {
      id: makePublicId(),
      name: makeName(name => this.ctx.storage.sql.exec('SELECT 1 FROM public_players WHERE name = ?', name).toArray().length > 0),
    }
    this.ctx.storage.sql.exec('INSERT INTO public_players (user_id, public_id, name) VALUES (?, ?, ?)', userId, shown.id, shown.name)
    return shown
  }

  /** The account behind a made-up id, or null. */
  private accountOf(publicId: unknown): string | null {
    if (typeof publicId !== 'string') return null
    const row = this.ctx.storage.sql.exec('SELECT user_id FROM public_players WHERE public_id = ?', publicId).toArray()[0]
    return row ? row.user_id as string : null
  }

  async fetch(req: Request): Promise<Response> {
    // Asked by this game's own Worker only. Browsers can reach nothing here but the lobby socket.
    if (new URL(req.url).pathname === '/public-player') {
      const id = req.headers.get('X-User-Id')
      return id ? Response.json(this.publicPlayer(id)) : new Response('Unauthorized', { status: 401 })
    }

    if (req.headers.get('Upgrade') !== 'websocket') {
      return new Response('Expected websocket', { status: 426 })
    }

    const userId = req.headers.get('X-User-Id')

    if (!userId) {
      return new Response('Unauthorized', { status: 401 })
    }

    const pair = new WebSocketPair()
    const [client, server] = Object.values(pair)
    server.accept()

    const existing = this.users.get(userId)
    if (existing) {
      try { existing.ws.close(1000, 'replaced') } catch {}
    }

    const shown = this.publicPlayer(userId)
    const connectedUser: ConnectedUser = {
      shown,
      ws: server,
      connectedAt: new Date().toISOString(),
      missedPings: 0,
    }
    this.users.set(userId, connectedUser)
    this.startHeartbeat()

    this.send(server, {
      type: 'presence',
      you: shown,
      users: this.getOnlineList(userId),
    })

    this.broadcast({ type: 'user_joined', user: { ...shown, connectedAt: connectedUser.connectedAt } }, userId)

    server.addEventListener('message', (e) => this.onMessage(userId, e.data as string))
    server.addEventListener('close', () => this.onClose(userId))
    server.addEventListener('error', () => this.onClose(userId))

    return new Response(null, { status: 101, webSocket: client })
  }

  private onMessage(userId: string, data: string) {
    const user = this.users.get(userId)
    if (!user) return

    let msg: { type: string; [key: string]: unknown }
    try { msg = JSON.parse(data) } catch { return }

    user.missedPings = 0

    switch (msg.type) {
      case 'pong':
        break

      case 'challenge':
        this.handleChallenge(userId, this.accountOf(msg.targetUserId))
        break

      case 'challenge_accept':
        this.handleChallengeAccept(userId, msg.challengeId as string)
        break

      case 'challenge_decline':
        this.handleChallengeDecline(userId, msg.challengeId as string)
        break

      case 'get_history':
        this.handleGetHistory(userId, (msg.limit as number) ?? 20)
        break

      case 'report_result':
        this.handleReportResult(userId, msg)
        break

      default:
        this.send(user.ws, { type: 'error', message: `Unknown message type: ${msg.type}` })
    }
  }

  private onClose(userId: string) {
    const gone = this.users.get(userId)
    this.users.delete(userId)
    if (gone) this.broadcast({ type: 'user_left', userId: gone.shown.id })
    if (this.users.size === 0) this.stopHeartbeat()

    const stale = [...this.challenges.entries()]
      .filter(([, c]) => c.from === userId || c.to === userId)
      .map(([id]) => id)
    for (const id of stale) this.challenges.delete(id)
  }

  private handleChallenge(fromId: string, targetUserId: string | null) {
    const from = this.users.get(fromId)
    const target = targetUserId ? this.users.get(targetUserId) : undefined
    if (!from || !target || !targetUserId) {
      if (from) this.send(from.ws, { type: 'error', message: 'Player is not online' })
      return
    }

    const challengeId = crypto.randomUUID().slice(0, 8)
    const challenge: Challenge = {
      id: challengeId,
      from: fromId,
      to: targetUserId,
      createdAt: Date.now(),
    }
    this.challenges.set(challengeId, challenge)

    setTimeout(() => { this.challenges.delete(challengeId) }, 60_000)

    this.send(target.ws, {
      type: 'challenge_incoming',
      challengeId,
      from: from.shown,
    })
    this.send(from.ws, {
      type: 'challenge_sent',
      challengeId,
      to: target.shown,
    })
  }

  private handleChallengeAccept(userId: string, challengeId: string) {
    const challenge = this.challenges.get(challengeId)
    if (!challenge || challenge.to !== userId) return
    this.challenges.delete(challengeId)

    const fromUser = this.users.get(challenge.from)
    const toUser = this.users.get(userId)
    if (!fromUser || !toUser) return

    const roomId = this.generateRoomId()

    this.send(fromUser.ws, {
      type: 'challenge_accepted',
      challengeId,
      roomId,
      opponent: toUser.shown,
    })
    this.send(toUser.ws, {
      type: 'challenge_accepted',
      challengeId,
      roomId,
      opponent: fromUser.shown,
    })
  }

  private handleChallengeDecline(userId: string, challengeId: string) {
    const challenge = this.challenges.get(challengeId)
    if (!challenge || challenge.to !== userId) return
    this.challenges.delete(challengeId)

    const fromUser = this.users.get(challenge.from)
    if (fromUser) {
      this.send(fromUser.ws, { type: 'challenge_declined', challengeId })
    }
  }

  private handleGetHistory(userId: string, limit: number) {
    const user = this.users.get(userId)
    if (!user) return

    const clamped = Math.max(1, Math.min(typeof limit === 'number' ? limit : 20, 50))
    const rows = this.ctx.storage.sql.exec(
      `SELECT id, white_id, black_id, winner, reason, move_count, finished_at FROM matches WHERE white_id = ? OR black_id = ? ORDER BY finished_at DESC LIMIT ?`,
      userId, userId, clamped,
    ).toArray()

    const matches = rows.map((row: Record<string, unknown>) => {
      const isWhite = row.white_id === userId
      const opponentId = (isWhite ? row.black_id : row.white_id) as string
      return {
        id: row.id as string,
        // Looked up afresh: games saved before made-up names still hold sign-in names.
        opponent: GUEST_ID.test(opponentId) ? { id: opponentId, name: GUEST_NAME } : this.publicPlayer(opponentId),
        yourColor: isWhite ? 'w' : 'b',
        winner: row.winner as string | null,
        reason: row.reason as string,
        moveCount: row.move_count as number,
        finishedAt: row.finished_at as string,
      }
    })

    this.send(user.ws, { type: 'history', matches })
  }

  private handleReportResult(userId: string, msg: Record<string, unknown>) {
    const roomId = msg.roomId as string
    if (!roomId) return

    // The browser names players by their made-up ids. Names it sends are ignored.
    const side = (value: unknown) => {
      const id = (value as { id?: unknown } | undefined)?.id
      if (typeof id !== 'string') return null
      if (GUEST_ID.test(id)) return { account: id, name: GUEST_NAME }
      const account = this.accountOf(id)
      return account ? { account, name: this.publicPlayer(account).name } : null
    }
    const white = side(msg.white)
    const black = side(msg.black)
    if (!white || !black || (white.account !== userId && black.account !== userId)) return

    const rawWinner = msg.winner as string | null | undefined
    const winner = rawWinner === 'w' || rawWinner === 'b' ? rawWinner : null
    const reason = typeof msg.reason === 'string' ? msg.reason : 'unknown'
    const moveCount = typeof msg.moveCount === 'number' && msg.moveCount >= 0 ? msg.moveCount : 0

    try {
      this.ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO matches (id, white_id, white_name, white_avatar, black_id, black_name, black_avatar, winner, reason, move_count)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        roomId,
        white.account, white.name, '',
        black.account, black.name, '',
        winner, reason, moveCount,
      )
    } catch {
      // Duplicate insert is fine (idempotent)
    }
  }

  private getOnlineList(excludeId?: string) {
    const list: Array<PublicPlayer & { connectedAt: string }> = []
    for (const [id, user] of this.users) {
      if (id === excludeId) continue
      list.push({ ...user.shown, connectedAt: user.connectedAt })
    }
    return list
  }

  private generateRoomId(): string {
    const alphabet = 'abcdefghijkmnpqrstuvwxyz23456789'
    let out = ''
    const bytes = new Uint8Array(8)
    crypto.getRandomValues(bytes)
    for (const b of bytes) out += alphabet[b % alphabet.length]
    return out
  }

  private send(ws: WebSocket, msg: unknown) {
    try { ws.send(JSON.stringify(msg)) } catch {}
  }

  private broadcast(msg: unknown, excludeId?: string) {
    for (const [id, user] of this.users) {
      if (id === excludeId) continue
      this.send(user.ws, msg)
    }
  }
}
