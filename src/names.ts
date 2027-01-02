// Made-up player names. Other players only ever see one of these, never the
// name, picture or account number from a player's sign-in. A name is picked at
// random, so nothing about the account can be worked out from it.

const FIRST = [
  'Bold', 'Brave', 'Breezy', 'Bright', 'Calm', 'Cheery', 'Clever', 'Curious', 'Daring', 'Dreamy',
  'Friendly', 'Gentle', 'Glowing', 'Golden', 'Happy', 'Jolly', 'Kind', 'Lively', 'Lucky', 'Merry',
  'Mighty', 'Misty', 'Nimble', 'Noble', 'Patient', 'Playful', 'Proud', 'Quick', 'Quiet', 'Rapid',
  'Royal', 'Shiny', 'Silver', 'Smiling', 'Snowy', 'Sparkly', 'Speedy', 'Starry', 'Steady', 'Sunny',
  'Swift', 'Wise', 'Witty', 'Zippy',
]

const SECOND = [
  'Alpaca', 'Badger', 'Bison', 'Camel', 'Deer', 'Dolphin', 'Eagle', 'Falcon', 'Finch', 'Fox',
  'Gecko', 'Giraffe', 'Hamster', 'Hedgehog', 'Heron', 'Horse', 'Kangaroo', 'Kingfisher', 'Kitten', 'Koala',
  'Lion', 'Llama', 'Lynx', 'Meerkat', 'Moose', 'Otter', 'Owl', 'Panda', 'Parrot', 'Penguin',
  'Pony', 'Puffin', 'Puppy', 'Quokka', 'Rabbit', 'Seal', 'Sparrow', 'Squirrel', 'Starling', 'Swan',
  'Tiger', 'Toucan', 'Turtle', 'Wombat', 'Zebra',
]

/** What other players may see of a player. */
export interface PublicPlayer {
  id: string
  name: string
}

export const GUEST_NAME = 'Guest'
/** Shown for a seat saved before made-up names, until that player returns. */
export const UNNAMED = 'Player'

function randomBelow(n: number): number {
  return crypto.getRandomValues(new Uint32Array(1))[0] % n
}

/** A random name that `taken` does not know yet. */
export function makeName(taken: (name: string) => boolean): string {
  for (let i = 0; ; i++) {
    const words = `${FIRST[randomBelow(FIRST.length)]} ${SECOND[randomBelow(SECOND.length)]}`
    const name = i < 8 ? words : `${words} ${2 + randomBelow(i < 40 ? 98 : 999_998)}`
    if (!taken(name)) return name
  }
}

/** A random public id, with nothing of the account in it. */
export function makePublicId(): string {
  return 'p-' + Array.from(crypto.getRandomValues(new Uint8Array(12)), b => b.toString(16).padStart(2, '0')).join('')
}

/** A guest's id, made fresh by the server for each visit. */
export const GUEST_ID = /^anon-[a-z0-9]{8}$/
