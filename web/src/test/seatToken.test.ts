import { afterEach, describe, expect, it, vi } from 'vitest'

import { GameDO } from '../../../src/game.ts'

class Socket extends EventTarget {
  messages: Array<Record<string, unknown>> = []
  peer!: Socket
  accept() {}
  send(data: string) { this.peer.messages.push(JSON.parse(data)) }
  message(data: unknown) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(data) })) }
  close = vi.fn()
  disconnect() { this.dispatchEvent(new Event('close')) }
}

class Pair {
  0 = new Socket()
  1 = new Socket()
  constructor() { this[0].peer = this[1]; this[1].peer = this[0]; pairs.push(this) }
}
const pairs: Pair[] = []

function makeGame(savedSeats: Array<Record<string, unknown>> = []) {
  const sql = { exec: vi.fn((...args: unknown[]) => ({ toArray: () => args[0] === 'SELECT * FROM seat_reservations' ? savedSeats : [] })) }
  const ctx = { storage: { sql }, blockConcurrencyWhile: (fn: () => Promise<void>) => fn() }
  return { game: new GameDO(ctx as never, {}), sql }
}

async function connect(game: GameDO, token?: string, userId?: string) {
  await game.fetch(new Request('https://example.com/', { headers: { Upgrade: 'websocket', ...(userId ? { 'X-User-Id': userId } : {}) } }))
  const pair = pairs.at(-1)!
  pair[1].message({ type: 'join', ...(token ? { seatToken: token } : {}) })
  await vi.waitFor(() => expect(pair[0].messages.some(m => m.type === 'state')).toBe(true))
  return { client: pair[0], server: pair[1], state: pair[0].messages.find(m => m.type === 'state')! }
}

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); pairs.length = 0 })

describe('GameDO guest seat reservation', () => {
  it('reserves a dropped seat and returns it only to its token holder', async () => {
    vi.stubGlobal('WebSocketPair', Pair)
    const NativeResponse = globalThis.Response
    vi.stubGlobal('Response', class extends NativeResponse {
      constructor(body: BodyInit | null, init: ResponseInit) { super(body, { ...init, status: 200 }) }
    })
    const { game, sql } = makeGame()
    const white = await connect(game)
    const black = await connect(game)
    expect(white.state.yourColor).toBe('w')
    expect(black.state.yourColor).toBe('b')
    expect(white.state.seatToken).toEqual(expect.any(String))
    expect(black.client.messages.some(m => m.seatToken === white.state.seatToken)).toBe(false)
    white.server.disconnect()
    const visitor = await connect(game)
    expect(visitor.state.yourColor).toBe('spectator')
    expect(visitor.state.seatToken).toBeUndefined()
    const returned = await connect(game, white.state.seatToken as string)
    expect(returned.state.yourColor).toBe('w')
    expect(returned.state.seatToken).toBe(white.state.seatToken)
    expect(JSON.stringify(sql.exec.mock.calls)).not.toContain(white.state.seatToken)
    expect(black.client.messages.filter(m => m.type !== 'state').some(m => 'seatToken' in m)).toBe(false)
  })

  it('hands a live seat to its token holder and ignores the old socket close', async () => {
    vi.stubGlobal('WebSocketPair', Pair)
    const NativeResponse = globalThis.Response
    vi.stubGlobal('Response', class extends NativeResponse {
      constructor(body: BodyInit | null, init: ResponseInit) { super(body, { ...init, status: 200 }) }
    })
    const { game, sql } = makeGame()
    const white = await connect(game)
    const black = await connect(game)
    expect((await connect(game)).state.yourColor).toBe('spectator')
    const before = black.client.messages.length
    const replacement = await connect(game, white.state.seatToken as string)
    expect(replacement.state.yourColor).toBe('w')
    expect(white.server.close).toHaveBeenCalledWith(4001, 'replaced')
    white.server.disconnect()
    expect(black.client.messages.slice(before).some(m => m.type === 'opponent_left' || m.type === 'opponent_joined')).toBe(false)
    expect(sql.exec.mock.calls.some(call => String(call[0]).startsWith('UPDATE seat_reservations SET disconnected_at'))).toBe(false)
    replacement.server.message({ type: 'move', uci: 'e2e4' })
    await vi.waitFor(() => expect(black.client.messages).toContainEqual(expect.objectContaining({ type: 'move', uci: 'e2e4' })))
  })

  it('hands a live seat to the same signed-in user', async () => {
    vi.stubGlobal('WebSocketPair', Pair)
    const NativeResponse = globalThis.Response
    vi.stubGlobal('Response', class extends NativeResponse {
      constructor(body: BodyInit | null, init: ResponseInit) { super(body, { ...init, status: 200 }) }
    })
    const { game } = makeGame()
    const white = await connect(game, undefined, 'user-1')
    await connect(game)
    expect((await connect(game, undefined, 'user-1')).state.yourColor).toBe('w')
    expect(white.server.close).toHaveBeenCalledWith(4001, 'replaced')
  })

  it('reassigns a seat after 60 seconds with a new token and rejects the old one', async () => {
    vi.stubGlobal('WebSocketPair', Pair)
    const NativeResponse = globalThis.Response
    vi.stubGlobal('Response', class extends NativeResponse {
      constructor(body: BodyInit | null, init: ResponseInit) { super(body, { ...init, status: 200 }) }
    })
    const now = vi.spyOn(Date, 'now').mockReturnValue(100000)
    const { game } = makeGame()
    const white = await connect(game)
    await connect(game)
    white.server.disconnect()
    now.mockReturnValue(159999)
    expect((await connect(game)).state.yourColor).toBe('spectator')
    now.mockReturnValue(160000)
    const replacement = await connect(game)
    expect(replacement.state.yourColor).toBe('w')
    expect(replacement.state.seatToken).not.toBe(white.state.seatToken)
    replacement.server.disconnect()
    expect((await connect(game, white.state.seatToken as string)).state.yourColor).toBe('spectator')
    now.mockRestore()
  })

  it('lets a signed-in player reclaim their seat by user id', async () => {
    vi.stubGlobal('WebSocketPair', Pair)
    const NativeResponse = globalThis.Response
    vi.stubGlobal('Response', class extends NativeResponse {
      constructor(body: BodyInit | null, init: ResponseInit) { super(body, { ...init, status: 200 }) }
    })
    const { game } = makeGame()
    const white = await connect(game, undefined, 'user-1')
    await connect(game)
    white.server.disconnect()
    expect((await connect(game, undefined, 'user-1')).state.yourColor).toBe('w')
  })

  it('restores the hashed reservation after the durable object restarts', async () => {
    vi.stubGlobal('WebSocketPair', Pair)
    const NativeResponse = globalThis.Response
    vi.stubGlobal('Response', class extends NativeResponse {
      constructor(body: BodyInit | null, init: ResponseInit) { super(body, { ...init, status: 200 }) }
    })
    const first = makeGame()
    const white = await connect(first.game)
    const insert = first.sql.exec.mock.calls.find(call => String(call[0]).startsWith('INSERT OR REPLACE INTO seat_reservations'))!
    const restored = makeGame([{ color: 'w', token_hash: insert[2], disconnected_at: Date.now() }])
    expect((await connect(restored.game, white.state.seatToken as string)).state.yourColor).toBe('w')
  })
})

describe('GameDO spectators', () => {
  it('sends a player move to a connected spectator', async () => {
    vi.stubGlobal('WebSocketPair', Pair)
    const NativeResponse = globalThis.Response
    vi.stubGlobal('Response', class extends NativeResponse {
      constructor(body: BodyInit | null, init: ResponseInit) { super(body, { ...init, status: 200 }) }
    })
    const { game } = makeGame()
    const white = await connect(game)
    await connect(game)
    const spectator = await connect(game)
    expect(spectator.state.yourColor).toBe('spectator')
    white.server.message({ type: 'move', uci: 'e2e4' })
    await vi.waitFor(() => expect(spectator.client.messages).toContainEqual(expect.objectContaining({ type: 'move', uci: 'e2e4' })))
  })

  it('rejects spectator moves, sends results and new games, and removes disconnected spectators', async () => {
    vi.stubGlobal('WebSocketPair', Pair)
    const NativeResponse = globalThis.Response
    vi.stubGlobal('Response', class extends NativeResponse {
      constructor(body: BodyInit | null, init: ResponseInit) { super(body, { ...init, status: 200 }) }
    })
    const { game } = makeGame()
    const white = await connect(game)
    const black = await connect(game)
    const spectator = await connect(game)
    spectator.server.message({ type: 'move', uci: 'e2e4' })
    await vi.waitFor(() => expect(spectator.client.messages).toContainEqual(expect.objectContaining({ type: 'error', message: 'Spectators cannot move' })))
    white.server.message({ type: 'resign' })
    await vi.waitFor(() => expect(spectator.client.messages).toContainEqual(expect.objectContaining({ type: 'move', gameOver: { reason: 'resigned', winner: 'b' } })))
    white.server.message({ type: 'new_game' })
    await vi.waitFor(() => expect(spectator.client.messages).toContainEqual({ type: 'new_game' }))
    const playerMessages = black.client.messages.length
    spectator.server.disconnect()
    expect(black.client.messages).toHaveLength(playerMessages)
    const spectatorMessages = spectator.client.messages.length
    white.server.message({ type: 'move', uci: 'e2e4' })
    await vi.waitFor(() => expect(black.client.messages).toContainEqual(expect.objectContaining({ type: 'move', uci: 'e2e4' })))
    expect(spectator.client.messages).toHaveLength(spectatorMessages)
  })
})
