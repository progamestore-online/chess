export type GameStatus = 'playing' | 'checkmate' | 'stalemate' | 'draw' | 'resigned' | 'timeout'

// --- Lobby & Multi-game types ---

// A player's id and name here are made up by the server. Sign-in names,
// pictures and account ids never reach the browser of another player.

export interface OnlineUser {
  id: string
  name: string
  connectedAt: string
}

export interface MatchRecord {
  id: string
  opponent: PlayerInfo
  yourColor: 'w' | 'b'
  winner: 'w' | 'b' | null
  reason: string
  moveCount: number
  finishedAt: string
}

export interface Challenge {
  id: string
  from: OnlineUser
  createdAt: number
}

export interface GameSlot {
  roomId: string
  fen: string
  yourColor: 'w' | 'b'
  opponentName: string
  isYourTurn: boolean
  gameOver: boolean
}

export interface PlayerInfo {
  id: string
  name: string
}
