import { useCallback, useEffect, useRef, useState } from 'react'

type Status = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'replaced'

export function useRoomConnection<TServer, TClient>(roomId: string | null, onMessage: (message: TServer) => void) {
  const [status, setStatus] = useState<Status>('idle')
  const socket = useRef<WebSocket | null>(null)
  const takeBackRef = useRef<() => void>(() => {})
  const onMessageRef = useRef(onMessage)
  useEffect(() => { onMessageRef.current = onMessage }, [onMessage])

  useEffect(() => {
    if (!roomId) { setStatus('idle'); return }
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let delay = 1000
    let connectedOnce = false
    const storageKey = `chess-seat:${roomId}`
    let seatToken: string | null = null
    try { seatToken = sessionStorage.getItem(storageKey) } catch { /* Storage can be unavailable. */ }
    const connect = () => {
      if (stopped) return
      setStatus(connectedOnce ? 'reconnecting' : 'connecting')
      const ws = new WebSocket(`${window.location.origin.replace(/^http/, 'ws')}/api/rooms/${encodeURIComponent(roomId)}/ws`)
      socket.current = ws
      ws.addEventListener('open', () => {
        if (stopped) return
        connectedOnce = true
        delay = 1000
        setStatus('connected')
        ws.send(JSON.stringify({ type: 'join', ...(seatToken ? { seatToken } : {}) }))
      })
      ws.addEventListener('message', event => {
        if (stopped) return
        try {
          const message = JSON.parse(event.data) as TServer & { type?: string; seatToken?: string; yourColor?: string }
          if (message.type === 'state' && typeof message.seatToken === 'string' && (message.yourColor === 'w' || message.yourColor === 'b')) {
            seatToken = message.seatToken
            try { sessionStorage.setItem(storageKey, seatToken) } catch { /* Keep it in memory. */ }
          }
          onMessageRef.current(message)
        } catch { /* Ignore invalid messages. */ }
      })
      ws.addEventListener('close', event => {
        if (stopped) return
        socket.current = null
        if (event.code === 4001) { setStatus('replaced'); return }
        setStatus('reconnecting')
        timer = setTimeout(connect, delay)
        delay = Math.min(delay * 2, 30000)
      })
    }
    takeBackRef.current = connect
    connect()
    return () => {
      takeBackRef.current = () => {}
      stopped = true
      clearTimeout(timer)
      socket.current?.close(1000)
      socket.current = null
    }
  }, [roomId])

  const send = useCallback((message: TClient) => {
    if (socket.current?.readyState === WebSocket.OPEN) socket.current.send(JSON.stringify(message))
  }, [])
  const takeBack = useCallback(() => { if (!socket.current) takeBackRef.current() }, [])
  return { status, send, takeBack }
}
