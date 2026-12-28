import { act, renderHook } from '@testing-library/react'
import { Chess } from 'chess.js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useGameRoom } from '../hooks/useGameRoom.ts'

vi.mock('@progamestore/games', () => ({
  useSound: () => ({ muted: true }),
  useAuth: () => ({ user: null }),
  useRooms: () => ({ create: vi.fn() }),
}))

class Socket extends EventTarget {
  static OPEN = 1
  static instances: Socket[] = []
  readyState = 0
  send = vi.fn()
  close = vi.fn()
  constructor() { super(); Socket.instances.push(this) }
  open() { this.readyState = 1; this.dispatchEvent(new Event('open')) }
  drop() { this.readyState = 3; this.dispatchEvent(new Event('close')) }
  message(value: unknown) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(value) })) }
}

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); Socket.instances = [] })

describe('game room state on reconnect', () => {
  it('restores the move history and last move received after a disconnect', () => {
    vi.useFakeTimers()
    vi.stubGlobal('WebSocket', Socket)
    const { result } = renderHook(() => useGameRoom('room', vi.fn()))
    const game = new Chess()
    game.move('e4'); game.move('e5')
    act(() => { Socket.instances[0].open(); Socket.instances[0].drop(); vi.advanceTimersByTime(1000) })
    act(() => { Socket.instances[1].open(); Socket.instances[1].message({ type: 'state', fen: game.fen(), history: game.history(), yourColor: 'w' }) })
    expect(result.current.chess.history()).toEqual(['e4', 'e5'])
    expect(result.current.fen).toBe(game.fen())
    expect(result.current.lastMove).toEqual({ from: 'e7', to: 'e5' })
    act(() => result.current.jumpToMove(0))
    const afterFirst = new Chess(); afterFirst.move('e4')
    expect(result.current.reviewFen).toBe(afterFirst.fen())
  })

  it.each([['invalid move'], ['d4']])('falls back to the supplied position for inconsistent history %s', (move) => {
    vi.stubGlobal('WebSocket', Socket)
    const { result } = renderHook(() => useGameRoom('room', vi.fn()))
    const game = new Chess(); game.move('e4')
    act(() => { Socket.instances[0].open(); Socket.instances[0].message({ type: 'state', fen: game.fen(), history: [move] }) })
    expect(result.current.fen).toBe(game.fen())
    expect(result.current.chess.history()).toEqual([])
    expect(result.current.lastMove).toBeNull()
  })
})
