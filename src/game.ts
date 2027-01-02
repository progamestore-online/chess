import { Chess } from 'chess.js'
import { DurableObject } from 'cloudflare:workers'

import { GUEST_NAME, UNNAMED, type PublicPlayer } from './names.ts'

interface Player {
  ws: WebSocket
  color: 'w' | 'b'
  /** The account id. Private: it finds a returning player's seat and is never sent out. */
  userId: string
  /** What the other player and watchers see. */
  shown: PublicPlayer
}

interface PlayerRecord {
  id: string
  /** As saved. Games from before made-up names hold sign-in names here, so these are never sent out. */
  name: string
  avatar: string
  shown: PublicPlayer
}

interface TimeControl {
  initial: number
  increment: number
}

function randomId(): string {
  const alphabet = 'abcdefghijkmnpqrstuvwxyz23456789'
  let out = ''
  const bytes = new Uint8Array(8)
  crypto.getRandomValues(bytes)
  for (const b of bytes) out += alphabet[b % alphabet.length]
  return out
}

export class GameDO extends DurableObject {
  private chess: InstanceType<typeof Chess>
  private players: Player[]
  private spectators = new Set<WebSocket>()
  private gameOver: { reason: string; winner: 'w' | 'b' | null } | null
  private playerRecords: Record<string, PlayerRecord>
  private timeControl: TimeControl | null
  private clockW: number
  private clockB: number
  private lastMoveAt: number
  private timeoutAlarm: ReturnType<typeof setTimeout> | null
  private seats: Record<string, { hash: string; disconnectedAt: number | null }> = {}
  private joinQueue: Promise<void> = Promise.resolve()

  constructor(state: DurableObjectState, env: unknown) {
    super(state, env)
    this.chess = new Chess()
    this.players = []
    this.gameOver = null
    this.playerRecords = {}
    this.timeControl = null
    this.clockW = 0
    this.clockB = 0
    this.lastMoveAt = 0
    this.timeoutAlarm = null

    this.ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS game_state (
          id TEXT PRIMARY KEY DEFAULT 'current',
          pgn TEXT NOT NULL DEFAULT '',
          game_over_reason TEXT, game_over_winner TEXT,
          white_id TEXT, white_name TEXT, white_avatar TEXT,
          black_id TEXT, black_name TEXT, black_avatar TEXT,
          tc_initial REAL, tc_increment REAL,
          clock_w REAL, clock_b REAL, last_move_at REAL
        )
      `)
      this.ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS seat_reservations (color TEXT PRIMARY KEY, token_hash TEXT NOT NULL, disconnected_at INTEGER)` )
      this.ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS shown_players (color TEXT PRIMARY KEY, public_id TEXT NOT NULL, name TEXT NOT NULL)`)
      const shown: Record<string, PublicPlayer> = {}
      for (const row of this.ctx.storage.sql.exec('SELECT * FROM shown_players').toArray()) {
        const r = row as Record<string, unknown>
        shown[r.color as string] = { id: r.public_id as string, name: r.name as string }
      }
      const saved = (color: 'w' | 'b', id: unknown, name: unknown, avatar: unknown): PlayerRecord => ({
        id: id as string, name: (name as string) ?? '', avatar: (avatar as string) ?? '',
        shown: shown[color] ?? { id: `saved-${color}`, name: UNNAMED },
      })
      for (const row of this.ctx.storage.sql.exec('SELECT * FROM seat_reservations').toArray()) {
        const seat = row as Record<string, unknown>
        const disconnectedAt = typeof seat.disconnected_at === 'number' ? seat.disconnected_at : Date.now()
        this.seats[seat.color as string] = { hash: seat.token_hash as string, disconnectedAt }
        this.ctx.storage.sql.exec('UPDATE seat_reservations SET disconnected_at = ? WHERE color = ?', disconnectedAt, seat.color as string)
      }
      const rows = this.ctx.storage.sql.exec(`SELECT * FROM game_state WHERE id = 'current'`).toArray()
      if (rows.length > 0) {
        const row = rows[0] as Record<string, unknown>
        const pgn = row.pgn as string
        if (pgn) { try { this.chess.loadPgn(pgn) } catch {} }
        if (row.game_over_reason) {
          const w = row.game_over_winner as string | null
          this.gameOver = { reason: row.game_over_reason as string, winner: w === 'w' || w === 'b' ? w : null }
        }
        if (row.white_id) this.playerRecords.w = saved('w', row.white_id, row.white_name, row.white_avatar)
        if (row.black_id) this.playerRecords.b = saved('b', row.black_id, row.black_name, row.black_avatar)
        if (typeof row.tc_initial === 'number' && row.tc_initial > 0) {
          this.timeControl = { initial: row.tc_initial as number, increment: (row.tc_increment as number) ?? 0 }
          this.clockW = (row.clock_w as number) ?? row.tc_initial as number
          this.clockB = (row.clock_b as number) ?? row.tc_initial as number
          this.lastMoveAt = (row.last_move_at as number) ?? 0
        }
      }
    })
  }

  private persist() {
    const info = this.playerRecords
    this.ctx.storage.sql.exec(
      `INSERT OR REPLACE INTO game_state (id, pgn, game_over_reason, game_over_winner, white_id, white_name, white_avatar, black_id, black_name, black_avatar, tc_initial, tc_increment, clock_w, clock_b, last_move_at)
       VALUES ('current', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      this.chess.pgn(),
      this.gameOver?.reason ?? null, this.gameOver?.winner ?? null,
      info.w?.id ?? null, info.w?.name ?? null, info.w?.avatar ?? null,
      info.b?.id ?? null, info.b?.name ?? null, info.b?.avatar ?? null,
      this.timeControl?.initial ?? null, this.timeControl?.increment ?? null,
      this.clockW, this.clockB, this.lastMoveAt,
    )
  }

  private seatPlayer(player: Player) {
    const { color, userId, shown } = player
    this.playerRecords[color] = { id: userId, name: shown.name, avatar: '', shown }
    this.ctx.storage.sql.exec('INSERT OR REPLACE INTO shown_players (color, public_id, name) VALUES (?, ?, ?)', color, shown.id, shown.name)
  }

  private getClocks() {
    if (!this.timeControl) return null
    const now = Date.now() / 1000
    const elapsed = this.lastMoveAt > 0 && !this.gameOver ? now - this.lastMoveAt : 0
    const turn = this.chess.turn()
    return {
      w: turn === 'w' ? Math.max(0, this.clockW - elapsed) : this.clockW,
      b: turn === 'b' ? Math.max(0, this.clockB - elapsed) : this.clockB,
      running: !this.gameOver && this.chess.history().length > 0,
    }
  }

  private scheduleTimeout() {
    if (this.timeoutAlarm) clearTimeout(this.timeoutAlarm)
    this.timeoutAlarm = null
    if (!this.timeControl || this.gameOver || this.chess.history().length === 0) return
    const turn = this.chess.turn()
    const remaining = turn === 'w' ? this.clockW : this.clockB
    const elapsed = this.lastMoveAt > 0 ? Date.now() / 1000 - this.lastMoveAt : 0
    const left = remaining - elapsed
    if (left <= 0) {
      this.flagTimeout(turn)
      return
    }
    this.timeoutAlarm = setTimeout(() => this.flagTimeout(turn), left * 1000 + 100)
  }

  private flagTimeout(loser: 'w' | 'b') {
    if (this.gameOver) return
    this.gameOver = { reason: 'timeout', winner: loser === 'w' ? 'b' : 'w' }
    if (loser === 'w') this.clockW = 0; else this.clockB = 0
    this.persist()
    this.broadcastAll({ type: 'move', uci: '', san: 'flag', fen: this.chess.fen(), history: this.chess.history(), gameOver: this.gameOver, players: this.getPlayersInfo(), clocks: this.getClocks() })
  }

  private deductTime() {
    if (!this.timeControl || this.chess.history().length <= 1) return
    const now = Date.now() / 1000
    if (this.lastMoveAt > 0) {
      const elapsed = now - this.lastMoveAt
      const prevTurn = this.chess.turn() === 'w' ? 'b' : 'w'
      if (prevTurn === 'w') this.clockW = Math.max(0, this.clockW - elapsed) + this.timeControl.increment
      else this.clockB = Math.max(0, this.clockB - elapsed) + this.timeControl.increment
    }
    this.lastMoveAt = now
  }

  async fetch(req: Request): Promise<Response> {
    if (req.headers.get('Upgrade') !== 'websocket') return new Response('Expected websocket', { status: 426 })
    const pair = new WebSocketPair()
    const [client, server] = Object.values(pair)
    server.accept()

    const authenticated = req.headers.has('X-User-Id')
    const guestId = 'anon-' + randomId()
    const userId = req.headers.get('X-User-Id') ?? guestId
    const shown: PublicPlayer = {
      id: req.headers.get('X-Player-Id') ?? guestId,
      name: req.headers.get('X-Player-Name') ?? (authenticated ? UNNAMED : GUEST_NAME),
    }

    let joined = false
    let closed = false
    const join = (token?: string) => {
      if (joined || closed) return
      joined = true
      clearTimeout(legacyTimer)
      this.joinQueue = this.joinQueue.then(async () => {
        if (closed) return
        await this.join(server, userId, shown, authenticated, token, () => closed)
      }).catch(() => { try { server.close(1011, 'Unable to join') } catch { /* already closed */ } })
    }
    // Older clients do not send a join message.
    const legacyTimer = setTimeout(() => join(), 500)
    server.addEventListener('message', (e) => {
      if (!joined) {
        try {
          const msg = JSON.parse(e.data as string)
          if (msg.type === 'join') { join(typeof msg.seatToken === 'string' ? msg.seatToken : undefined); return }
        } catch { /* Let the ordinary message handler reject invalid JSON. */ }
        join()
        this.joinQueue.then(() => this.onMessage(server, e.data as string))
        return
      }
      this.joinQueue.then(() => this.onMessage(server, e.data as string))
    })
    const close = () => { closed = true; clearTimeout(legacyTimer); this.onClose(server) }
    server.addEventListener('close', close)
    server.addEventListener('error', close)
    return new Response(null, { status: 101, webSocket: client })
  }

  private async join(ws: WebSocket, userId: string, shown: PublicPlayer, authenticated: boolean, token: string | undefined, isClosed: () => boolean) {
    const liveColors = new Set(this.players.map(p => p.color))
    const hash = token && /^[0-9a-f]{64}$/.test(token) ? await this.hashToken(token) : null
    if (isClosed()) return
    const returningColor = (['w', 'b'] as const).find(color =>
      ((hash && this.seats[color]?.hash === hash) || (authenticated && this.playerRecords[color]?.id === userId)))
    const available = (['w', 'b'] as const).find(color => !liveColors.has(color) &&
      (!this.seats[color] || (this.seats[color].disconnectedAt !== null && Date.now() - this.seats[color].disconnectedAt! >= 60000)))
    const assigned = returningColor ?? available ?? 'spectator'
    let seatToken: string | undefined
    if (assigned !== 'spectator') {
      // A signed-in returning player without a token receives a fresh one.
      if (returningColor && hash && this.seats[assigned]?.hash === hash) seatToken = token
      else {
        const bytes = crypto.getRandomValues(new Uint8Array(32))
        seatToken = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
      }
      const tokenHash = await this.hashToken(seatToken!)
      if (isClosed()) return
      const replaced = this.players.find(p => p.color === assigned)
      if (replaced) {
        this.players = this.players.filter(p => p.ws !== replaced.ws)
        try { replaced.ws.close(4001, 'replaced') } catch { /* Already closed. */ }
      }
      this.seats[assigned] = { hash: tokenHash, disconnectedAt: null }
      this.ctx.storage.sql.exec('INSERT OR REPLACE INTO seat_reservations (color, token_hash, disconnected_at) VALUES (?, ?, ?)', assigned, tokenHash, null)
      const player: Player = { ws, color: assigned, userId, shown }
      this.players.push(player)
      this.seatPlayer(player)
      this.persist()
      if (!replaced) this.broadcast({ type: 'opponent_joined', opponent: shown, players: this.getPlayersInfo() }, ws)
    } else this.spectators.add(ws)
    this.send(ws, { type: 'state', fen: this.chess.fen(), history: this.chess.history(), yourColor: assigned,
      opponentConnected: this.players.length === 2, gameOver: this.gameOver, players: this.getPlayersInfo(), clocks: this.getClocks(),
      ...(seatToken ? { seatToken } : {}) })
  }

  private async hashToken(token: string): Promise<string> {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))
    return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('')
  }

  private onMessage(ws: WebSocket, data: string) {
    let msg: { type: string; [key: string]: unknown }
    try { msg = JSON.parse(data) } catch { return this.send(ws, { type: 'error', message: 'Invalid JSON' }) }

    const player = this.players.find(p => p.ws === ws)
    if (!player) return this.send(ws, { type: 'error', message: 'Spectators cannot move' })

    const reject = (message: string) => { this.send(ws, { type: 'error', message }); this.sendState(ws, player.color) }

    if (msg.type === 'move') {
      if (this.gameOver) return reject('Game is over')
      if (this.chess.turn() !== player.color) return reject('Not your turn')
      if (typeof msg.uci !== 'string' || msg.uci.length < 4) return reject('Invalid move')
      const from = msg.uci.slice(0, 2), to = msg.uci.slice(2, 4), promotion = msg.uci.length > 4 ? msg.uci[4] : undefined
      let move
      try { move = this.chess.move({ from, to, promotion }) } catch { return reject('Illegal move') }
      if (!move) return reject('Illegal move')
      this.deductTime()
      this.computeGameOver()
      this.persist()
      this.scheduleTimeout()
      this.broadcastAll({ type: 'move', uci: msg.uci, san: move.san, fen: this.chess.fen(), history: this.chess.history(), gameOver: this.gameOver, players: this.getPlayersInfo(), clocks: this.getClocks() })
      return
    }

    if (msg.type === 'resign') {
      if (this.gameOver) return
      this.gameOver = { reason: 'resigned', winner: player.color === 'w' ? 'b' : 'w' }
      if (this.timeoutAlarm) { clearTimeout(this.timeoutAlarm); this.timeoutAlarm = null }
      this.persist()
      this.broadcastAll({ type: 'move', uci: '', san: 'resigns', fen: this.chess.fen(), history: this.chess.history(), gameOver: this.gameOver, players: this.getPlayersInfo(), clocks: this.getClocks() })
      return
    }

    if (msg.type === 'set_time_control') {
      if (this.chess.history().length > 0) return reject('Cannot change time control mid-game')
      const initial = typeof msg.initial === 'number' ? msg.initial : 0
      const increment = typeof msg.increment === 'number' ? msg.increment : 0
      if (initial <= 0) {
        this.timeControl = null; this.clockW = 0; this.clockB = 0
      } else {
        this.timeControl = { initial, increment }
        this.clockW = initial; this.clockB = initial
      }
      this.lastMoveAt = 0
      this.persist()
      this.broadcastAll({ type: 'time_control', timeControl: this.timeControl, clocks: this.getClocks() })
      return
    }

    if (msg.type === 'new_game') {
      this.chess = new Chess()
      this.gameOver = null
      this.playerRecords = {}
      for (const p of this.players) this.seatPlayer(p)
      if (this.timeControl) { this.clockW = this.timeControl.initial; this.clockB = this.timeControl.initial }
      this.lastMoveAt = 0
      if (this.timeoutAlarm) { clearTimeout(this.timeoutAlarm); this.timeoutAlarm = null }
      this.persist()
      this.broadcastAll({ type: 'new_game' })
      for (const p of this.players) {
        this.send(p.ws, { type: 'state', fen: this.chess.fen(), history: [], yourColor: p.color, opponentConnected: this.players.length === 2, gameOver: null, players: this.getPlayersInfo(), clocks: this.getClocks() })
      }
    }
  }

  private onClose(ws: WebSocket) {
    if (this.spectators.delete(ws)) return
    const player = this.players.find(p => p.ws === ws)
    if (!player) return
    const seat = this.seats[player.color]
    if (seat) {
      seat.disconnectedAt = Date.now()
      this.ctx.storage.sql.exec('UPDATE seat_reservations SET disconnected_at = ? WHERE color = ?', seat.disconnectedAt, player.color)
    }
    this.players = this.players.filter(p => p.ws !== ws)
    this.broadcastAll({ type: 'opponent_left' })
  }

  private computeGameOver() {
    if (this.chess.isCheckmate()) this.gameOver = { reason: 'checkmate', winner: this.chess.turn() === 'w' ? 'b' : 'w' }
    else if (this.chess.isStalemate()) this.gameOver = { reason: 'stalemate', winner: null }
    else if (this.chess.isDraw()) this.gameOver = { reason: 'draw', winner: null }
  }

  /** The players as others may see them: a made-up name and a made-up id. */
  private getPlayersInfo() {
    const info: Record<string, PublicPlayer> = {}
    for (const [color, record] of Object.entries(this.playerRecords)) info[color] = record.shown
    return info
  }

  private send(ws: WebSocket, msg: unknown) { try { ws.send(JSON.stringify(msg)) } catch {} }

  private sendState(ws: WebSocket, yourColor: string) {
    this.send(ws, { type: 'state', fen: this.chess.fen(), history: this.chess.history(), yourColor, opponentConnected: this.players.length === 2, gameOver: this.gameOver, players: this.getPlayersInfo(), clocks: this.getClocks() })
  }

  private broadcast(msg: unknown, except?: WebSocket) { for (const p of this.players) { if (p.ws !== except) this.send(p.ws, msg) } }
  private broadcastAll(msg: unknown) {
    for (const p of this.players) this.send(p.ws, msg)
    for (const ws of this.spectators) this.send(ws, msg)
  }
}
