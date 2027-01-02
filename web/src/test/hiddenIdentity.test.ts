// @vitest-environment node
import { createRequire } from 'node:module'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { GameDO } from '../../../src/game.ts'
import { LobbyDO } from '../../../src/lobby.ts'
import worker from '../../../src/worker.ts'

// The bundler does not know this newer built-in yet, so it is loaded by Node itself.
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite')

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- messages of every shape
type Msg = Record<string, any>

class Socket extends EventTarget {
  messages: Msg[] = []
  peer!: Socket
  accept() {}
  send(data: string) { this.peer.messages.push(JSON.parse(data)) }
  close = vi.fn()
  /** What the browser at this end does. */
  say(data: unknown) { this.peer.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(data) })) }
  leave() { this.peer.dispatchEvent(new Event('close')) }
  last(type: string) { return this.messages.filter(m => m.type === type).at(-1) }
}

let opened: Socket[] = []
class Pair {
  0 = new Socket()
  1 = new Socket()
  constructor() { this[0].peer = this[1]; this[1].peer = this[0]; opened.push(this[0]) }
}

/** SQLite storage as a Durable Object has it. */
function storage(db = new DatabaseSync(':memory:')) {
  const exec = (query: string, ...args: never[]) => {
    const statement = db.prepare(query)
    const rows = /^\s*select/i.test(query) ? statement.all(...args) : (statement.run(...args), [])
    return { toArray: () => rows }
  }
  return { db, ctx: { storage: { sql: { exec } }, blockConcurrencyWhile: (fn: () => Promise<void>) => fn() } as never }
}

// Two people as the sign-in service describes them.
const PEOPLE: Record<string, { id: string; name: string; avatar: string }> = {
  jane: { id: 'google:111222333', name: 'Jane Realname', avatar: 'https://pics.example/jane.png' },
  omar: { id: 'google:444555666', name: 'Omar Truename', avatar: 'https://pics.example/omar.png' },
}
const REAL = /google:|111222333|444555666|Jane|Realname|Omar|Truename|pics\.example|avatar/

function makeSite(lobbyStore = storage()) {
  const lobby = new LobbyDO(lobbyStore.ctx, {})
  const games = new Map<string, GameDO>()
  const env = {
    AUTH: { fetch: async (_: string, init: { headers: { Cookie: string } }) => {
      const person = PEOPLE[init.headers.Cookie]
      return person ? Response.json(person) : Response.json({}, { status: 401 })
    } },
    LOBBY: { idFromName: (n: string) => n, get: () => ({ fetch: (r: Request | string, i?: RequestInit) => lobby.fetch(new Request(r, i)) }) },
    GAME: { idFromName: (n: string) => n, get: (n: string) => {
      if (!games.has(n)) games.set(n, new GameDO(storage().ctx, {}))
      return games.get(n)!
    } },
  }
  const open = async (path: string, who = '', headers: Record<string, string> = {}) => {
    const before = opened.length
    const res = await worker.fetch(new Request(`https://chess.test${path}`, { headers: { Upgrade: 'websocket', Cookie: who, ...headers } }), env as never)
    return { res, socket: opened[before] }
  }
  const room = async (id: string, who = '', headers: Record<string, string> = {}) => {
    const { socket } = await open(`/api/rooms/${id}/ws`, who, headers)
    socket.say({ type: 'join' })
    await vi.waitFor(() => expect(socket.last('state')).toBeTruthy())
    return socket
  }
  const enter = async (who: string) => (await open('/api/lobby/ws', who)).socket
  return { env, games, open, room, enter, lobbyStore }
}

beforeEach(() => {
  opened = []
  vi.stubGlobal('WebSocketPair', Pair)
  const NativeResponse = globalThis.Response
  vi.stubGlobal('Response', class extends NativeResponse {
    constructor(body?: BodyInit | null, init?: ResponseInit) { super(body, init?.status === 101 ? { ...init, status: 200 } : init) }
  })
})
afterEach(() => {
  // Nothing sent to any browser in any of these tests may hold a real identity.
  expect(JSON.stringify(opened.map(s => s.messages))).not.toMatch(REAL)
  vi.unstubAllGlobals()
})

describe('players stay hidden from each other', () => {
  it('shows made-up names in the lobby, challenges, a game and the history', async () => {
    const site = makeSite()
    const jane = await site.enter('jane')
    const omar = await site.enter('omar')
    const janeSeen = omar.last('presence')!.users[0]
    const omarSeen = jane.last('user_joined')!.user
    expect(janeSeen.name).toMatch(/^[A-Z][a-z]+ [A-Z][a-z]+$/)
    expect(janeSeen.name).not.toBe(omarSeen.name)
    expect(jane.last('presence')!.you).toEqual({ id: janeSeen.id, name: janeSeen.name })

    jane.say({ type: 'challenge', targetUserId: omarSeen.id })
    expect(omar.last('challenge_incoming')!.from.name).toBe(janeSeen.name)
    omar.say({ type: 'challenge_accept', challengeId: omar.last('challenge_incoming')!.challengeId })
    const { roomId, opponent } = jane.last('challenge_accepted')!
    expect(opponent.name).toBe(omarSeen.name)

    const white = await site.room(roomId, 'jane')
    const black = await site.room(roomId, 'omar')
    expect(white.last('opponent_joined')!.players.b.name).toBe(omarSeen.name)
    expect(black.last('state')!.players.w).toEqual({ id: janeSeen.id, name: janeSeen.name })
    for (const [s, uci] of [[white, 'f2f3'], [black, 'e7e5'], [white, 'g2g4'], [black, 'd8h4']] as const) {
      s.say({ type: 'move', uci })
      await vi.waitFor(() => expect(white.last('move')!.uci).toBe(uci))
    }
    const end = white.last('move')!
    expect(end.gameOver.winner).toBe('b')

    jane.say({ type: 'report_result', roomId, white: end.players.w, black: end.players.b, winner: 'b', reason: 'checkmate', moveCount: 4 })
    omar.say({ type: 'get_history' })
    expect(omar.last('history')!.matches).toMatchObject([{ opponent: { id: janeSeen.id, name: janeSeen.name }, yourColor: 'b', winner: 'b' }])
    const saved = site.lobbyStore.db.prepare('SELECT white_name, white_avatar, black_name, black_avatar FROM matches').get()
    expect(JSON.stringify(saved)).not.toMatch(/Realname|Truename|pics/)

    omar.leave()
    expect(jane.last('user_left')!.userId).toBe(omarSeen.id)
  })

  it('keeps one made-up name for each player', async () => {
    const store = storage()
    const first = (await makeSite(store).enter('jane')).last('presence')!.you
    const site = makeSite(store)
    expect((await site.enter('jane')).last('presence')!.you).toEqual(first)
    expect((await site.room('abcdef22', 'jane')).last('state')!.players.w).toEqual(first)
  })

  it('hides the real names in games saved before', async () => {
    const store = storage()
    new LobbyDO(store.ctx, {})
    store.db.prepare("INSERT INTO matches VALUES ('old1', ?, ?, ?, ?, ?, ?, 'w', 'checkmate', 30, '2026-12-01')").run(
      PEOPLE.jane.id, PEOPLE.jane.name, PEOPLE.jane.avatar, PEOPLE.omar.id, PEOPLE.omar.name, PEOPLE.omar.avatar)
    const jane = await makeSite(store).enter('jane')
    jane.say({ type: 'get_history' })
    const [match] = jane.last('history')!.matches
    expect(match).toMatchObject({ id: 'old1', winner: 'w', moveCount: 30 })
    expect(match.opponent.name).toMatch(/^[A-Z][a-z]+ [A-Z][a-z]+$/)
    // Hidden, not deleted.
    expect(store.db.prepare('SELECT black_name FROM matches').get()).toMatchObject({ black_name: 'Omar Truename' })
  })

  it('hides the real names in an unfinished game saved before, and lets its player back in', async () => {
    const site = makeSite()
    const store = storage()
    new GameDO(store.ctx, {})
    store.db.prepare("INSERT INTO game_state (id, pgn, white_id, white_name, white_avatar, black_id, black_name, black_avatar) VALUES ('current', '1. e4', ?, ?, ?, ?, ?, ?)").run(
      PEOPLE.jane.id, PEOPLE.jane.name, PEOPLE.jane.avatar, PEOPLE.omar.id, PEOPLE.omar.name, PEOPLE.omar.avatar)
    site.games.set('oldgame2', new GameDO(store.ctx, {}))
    const omar = await site.room('oldgame2', 'omar')
    expect(omar.last('state')).toMatchObject({ yourColor: 'b', history: ['e4'], players: { w: { name: 'Player' } } })
    const jane = await site.room('oldgame2', 'jane')
    expect(jane.last('state')!.yourColor).toBe('w')
    expect(omar.last('opponent_joined')!.players.w.name).toMatch(/^[A-Z][a-z]+ [A-Z][a-z]+$/)
  })

  it('calls people who are not signed in Guest, and ignores identities a browser sends itself', async () => {
    const site = makeSite()
    const guest = await site.room('guest222', '', { 'X-User-Id': 'google:999', 'X-Player-Name': 'Rude Name', 'X-User-Name': 'Rude Name' })
    const { w } = guest.last('state')!.players
    expect(w.name).toBe('Guest')
    expect(w.id).toMatch(/^anon-/)
    expect((await site.open('/api/lobby/ws', '', { 'X-User-Id': 'google:999' })).res.status).toBe(401)
  })

  it('saves no typed names, and no result for other people', async () => {
    const site = makeSite()
    const jane = await site.enter('jane')
    const omar = await site.enter('omar')
    const janeId = jane.last('presence')!.you.id
    const omarId = omar.last('presence')!.you.id
    const report = (who: Socket, white: unknown, black: unknown, roomId: string) => who.say({ type: 'report_result', roomId, white, black, winner: 'w', reason: 'resigned', moveCount: 3 })
    report(jane, { id: janeId, name: 'Typed name' }, { id: 'google:444555666', name: 'Typed name' }, 'r1') // an account id is no way in
    report(jane, { id: omarId }, { id: omarId }, 'r2')
    expect(site.lobbyStore.db.prepare('SELECT * FROM matches').all()).toHaveLength(0)
    report(jane, { id: janeId, name: 'Typed name' }, { id: omarId, name: 'Typed name' }, 'r3')
    report(jane, { id: 'anon-abcdefgh', name: 'Typed name' }, { id: janeId }, 'r4')
    jane.say({ type: 'get_history' })
    const names = jane.last('history')!.matches.map((m: Msg) => m.opponent.name).sort()
    expect(names).toContain('Guest')
    expect(names).toContain(omar.last('presence')!.you.name)
    expect(JSON.stringify(site.lobbyStore.db.prepare('SELECT * FROM matches').all())).not.toContain('Typed')
  })
})
