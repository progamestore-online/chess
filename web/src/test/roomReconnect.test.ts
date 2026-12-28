import { act, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useRoomConnection } from '../hooks/useRoomConnection.ts'

class Socket extends EventTarget {
  static OPEN = 1
  static instances: Socket[] = []
  readyState = 0
  send = vi.fn()
  close = vi.fn()
  constructor(public url: string) { super(); Socket.instances.push(this) }
  open() { this.readyState = 1; this.dispatchEvent(new Event('open')) }
  drop() { this.readyState = 3; this.dispatchEvent(new Event('close')) }
  message(value: unknown) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(value) })) }
}

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); Socket.instances = [] })

describe('room reconnect', () => {
  it('retries a dropped room and stops retrying on unmount', () => {
    vi.useFakeTimers()
    vi.stubGlobal('WebSocket', Socket)
    const { result, unmount } = renderHook(() => useRoomConnection('abc123', () => {}))
    act(() => Socket.instances[0].open())
    expect(result.current.status).toBe('connected')
    act(() => Socket.instances[0].drop())
    expect(result.current.status).toBe('reconnecting')
    act(() => vi.advanceTimersByTime(1000))
    expect(Socket.instances).toHaveLength(2)
    act(() => Socket.instances[1].open())
    expect(result.current.status).toBe('connected')
    act(() => Socket.instances[1].drop())
    unmount()
    act(() => vi.advanceTimersByTime(30000))
    expect(Socket.instances).toHaveLength(2)
  })

  it('stops after replacement until the user takes the seat back', () => {
    vi.useFakeTimers()
    vi.stubGlobal('WebSocket', Socket)
    const { result } = renderHook(() => useRoomConnection('abc123', () => {}))
    act(() => Socket.instances[0].open())
    act(() => Socket.instances[0].dispatchEvent(new CloseEvent('close', { code: 4001 })))
    expect(result.current.status).toBe('replaced')
    act(() => vi.advanceTimersByTime(30000))
    expect(Socket.instances).toHaveLength(1)
    act(() => result.current.takeBack())
    expect(Socket.instances).toHaveLength(2)
  })

  it('sends the private room seat token on reconnect, without sharing it with other rooms', () => {
    vi.useFakeTimers()
    vi.stubGlobal('WebSocket', Socket)
    sessionStorage.clear()
    const { unmount } = renderHook(() => useRoomConnection('abc123', () => {}))
    act(() => Socket.instances[0].open())
    act(() => Socket.instances[0].message({ type: 'state', yourColor: 'w', seatToken: 'private-token' }))
    act(() => { Socket.instances[0].drop(); vi.advanceTimersByTime(1000); Socket.instances[1].open() })
    expect(Socket.instances[1].send).toHaveBeenCalledWith(JSON.stringify({ type: 'join', seatToken: 'private-token' }))
    unmount()
    renderHook(() => useRoomConnection('other-room', () => {}))
    act(() => Socket.instances[2].open())
    expect(Socket.instances[2].send).toHaveBeenCalledWith(JSON.stringify({ type: 'join' }))
  })
})
