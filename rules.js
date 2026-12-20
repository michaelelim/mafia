// Pure Mafia game rules. No browser access, so the same code runs on the host and in tests.

export const MAX_PLAYERS = 20
export const MIN_PLAYERS = 4

export const ROLE_LABELS = {
  mafia: 'Mafia',
  doctor: 'Doctor',
  detective: 'Detective',
  town: 'Townsperson'
}

/** Distinct mafia colours in speaking order (up to 9 mafia, the most a 20-player room allows). */
export const MAFIA_COLOURS = [
  { key: 'blue', name: 'Blue', hex: '#5b9dff', soft: '#cfe2ff' },
  { key: 'red', name: 'Red', hex: '#e5484d', soft: '#ffb3b7' },
  { key: 'gold', name: 'Gold', hex: '#e0b341', soft: '#f6dc95' },
  { key: 'green', name: 'Green', hex: '#45c273', soft: '#a8edc0' },
  { key: 'purple', name: 'Purple', hex: '#a678ff', soft: '#d5c2ff' },
  { key: 'orange', name: 'Orange', hex: '#ff8a3d', soft: '#ffc7a3' },
  { key: 'pink', name: 'Pink', hex: '#ff6fb5', soft: '#ffbede' },
  { key: 'teal', name: 'Teal', hex: '#2fb7b0', soft: '#98e6e0' },
  { key: 'white', name: 'White', hex: '#ece7f2', soft: '#ffffff' }
]

export function shuffle(items, rng = Math.random) {
  const out = items.slice()
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1))
    ;[out[i], out[j]] = [out[j], out[i]]
  }
  return out
}

/** Largest mafia count that still leaves at least one ordinary townsperson. */
export function maxMafiaFor(playerCount, doctor = false, detective = false) {
  const n = Number(playerCount) || 0
  const specials = (doctor ? 1 : 0) + (detective ? 1 : 0)
  const byParity = Math.floor((n - 1) / 2)
  const byRoles = n - 1 - specials
  return Math.max(1, Math.min(byParity, byRoles))
}

/** House preset: 1 mafia for 4-5 players, 2 for 6-8, 3 for 9+. */
export function recommendedMafiaFor(playerCount) {
  const n = Number(playerCount) || 0
  if (n >= 9) return 3
  if (n >= 6) return 2
  return 1
}

export function clampMafiaCount(playerCount, count, doctor = false, detective = false) {
  const n = Math.max(1, Number(count) || 1)
  return Math.max(1, Math.min(n, maxMafiaFor(playerCount, doctor, detective)))
}

export function validateSettings(playerCount, settings) {
  const n = Number(playerCount) || 0
  if (n < MIN_PLAYERS) return { ok: false, error: `Mafia needs at least ${MIN_PLAYERS} players.` }
  if (n > MAX_PLAYERS) return { ok: false, error: `A room holds at most ${MAX_PLAYERS} players.` }
  const doctor = !!settings?.doctor
  const detective = !!settings?.detective
  const mafiaCount = Number(settings?.mafiaCount) || 0
  const maxMafia = maxMafiaFor(n, doctor, detective)
  if (!Number.isInteger(mafiaCount) || mafiaCount < 1) {
    return { ok: false, error: 'Pick at least one mafia.' }
  }
  if (mafiaCount > maxMafia) {
    return { ok: false, error: `With ${n} players and these roles, the most mafia allowed is ${maxMafia}.` }
  }
  if (mafiaCount + (doctor ? 1 : 0) + (detective ? 1 : 0) >= n) {
    return { ok: false, error: 'Leave at least one ordinary townsperson.' }
  }
  return { ok: true, mafiaCount, doctor, detective }
}

/** Randomly deal roles. Returns a map of playerId -> role. */
export function assignRoles(playerIds, settings, rng = Math.random) {
  const ids = shuffle(playerIds, rng)
  const roles = {}
  let i = 0
  for (let m = 0; m < settings.mafiaCount && i < ids.length; m++) roles[ids[i++]] = 'mafia'
  if (settings.doctor && i < ids.length) roles[ids[i++]] = 'doctor'
  if (settings.detective && i < ids.length) roles[ids[i++]] = 'detective'
  while (i < ids.length) roles[ids[i++]] = 'town'
  return roles
}

export function livingIds(state) {
  return Object.keys(state.alive || {}).filter(id => state.alive[id])
}

export function mafiaIds(state) {
  return Object.keys(state.roles || {}).filter(id => state.roles[id] === 'mafia')
}

export function civilianIds(state) {
  return Object.keys(state.roles || {}).filter(id => state.roles[id] !== 'mafia')
}

export function livingMafia(state) {
  return livingIds(state).filter(id => state.roles[id] === 'mafia')
}

export function livingCivilians(state) {
  return livingIds(state).filter(id => state.roles[id] !== 'mafia')
}

/** The living president decides accusations, unless the president is the accused. */
export function presidentDeciding(state, vote) {
  const p = state.presidentId
  return !!(p && state.alive?.[p] && vote && p !== vote.targetId)
}

/** Who may vote on this accusation (the accused defends, everyone else decides). */
export function accusationVoters(state, vote) {
  if (presidentDeciding(state, vote)) return [state.presidentId]
  return livingIds(state).filter(id => id !== vote.targetId)
}

export function effectiveAccusationRule(state, vote) {
  if (presidentDeciding(state, vote)) return 'president'
  if (vote.rule === 'majority' || state.dayRule === 'majority') return 'majority'
  return 'unanimous'
}

export function accusationPassed(state, vote) {
  const voters = accusationVoters(state, vote)
  if (!voters.length) return false
  const rule = effectiveAccusationRule(state, vote)
  if (rule === 'president') return vote.votes[voters[0]] === true
  if (rule === 'majority') {
    const yes = voters.filter(id => vote.votes[id] === true).length
    return yes > voters.length / 2
  }
  return voters.every(id => vote.votes[id] === true)
}

export function motionMajorityReached(state, vote) {
  if (effectiveAccusationRule(state, vote) !== 'unanimous') return false
  const voters = accusationVoters(state, vote)
  const support = voters.filter(id => vote.motions?.[id] === 'majority').length
  return support > voters.length / 2
}

/** Majority winner of a president election, or null. */
export function presidentLeader(state, presidentVote) {
  const living = livingIds(state)
  if (!living.length) return null
  const counts = {}
  for (const voterId of living) {
    const c = presidentVote.votes?.[voterId]
    if (c && state.alive[c]) counts[c] = (counts[c] || 0) + 1
  }
  const leader = Object.entries(counts).sort((a, b) => b[1] - a[1])[0]
  if (!leader) return null
  return leader[1] > Math.floor(living.length / 2) ? leader[0] : null
}

export function startNightStep(state) {
  const ids = Object.keys(state.roles || {})
  const hasLivingDoctor = ids.some(id => state.roles[id] === 'doctor' && state.alive[id])
  const hasLivingMafia = ids.some(id => state.roles[id] === 'mafia' && state.alive[id])
  const hasLivingDetective = ids.some(id => state.roles[id] === 'detective' && state.alive[id])
  if (hasLivingDoctor) return 'doctor'
  if (hasLivingMafia) return 'mafia'
  if (hasLivingDetective) return 'detective'
  return 'resolve'
}

/**
 * Resolve a night.
 * The mafia kill succeeds only if every living mafia voted for the same living non-mafia target.
 * The doctor's save blocks that kill when it matches.
 */
export function resolveNight(state, night) {
  const mafia = livingMafia(state)
  const votes = night.mafiaVotes || {}
  let target = null
  if (mafia.length > 0) {
    const first = votes[mafia[0]]
    if (first && mafia.every(id => votes[id] === first)) target = first
  }
  if (target && (!state.alive[target] || state.roles[target] === 'mafia')) target = null
  const doctorSaveId = night.doctorSaveId || null
  const saved = !!(target && doctorSaveId === target)
  const killedId = target && !saved ? target : null
  return { killTarget: target, doctorSaveId, saved, killedId }
}

/**
 * What happens after a player dies (or at the end of a vote/night phase)?
 * Returns { phase: 'handshake' }, { phase: 'continue' }, or { winner, reason }.
 */
export function outcomeAfterDeath(state) {
  const alive = livingIds(state)
  const mafia = alive.filter(id => state.roles[id] === 'mafia').length
  const civilians = alive.length - mafia
  if (mafia === 0) return { phase: 'gameover', winner: 'town', reason: 'allMafiaDead' }
  // Two civilians left with one or two mafia goes straight to the final handshake.
  if (civilians === 2 && mafia >= 1 && mafia <= 2) return { phase: 'handshake' }
  if (mafia >= civilians) return { phase: 'gameover', winner: 'mafia', reason: 'parity' }
  return { phase: 'continue' }
}

/**
 * Final 2 civilians against 1 or 2 mafia.
 * The two civilians must pick each other. A civilian picking a mafia loses on the spot.
 * Returns { winner, reason } once decided, or null while the round is still open.
 */
export function resolveHandshake(state, picks) {
  const alive = livingIds(state)
  const civilians = alive.filter(id => state.roles[id] !== 'mafia')
  const mafia = alive.filter(id => state.roles[id] === 'mafia')
  if (civilians.length !== 2 || mafia.length < 1 || mafia.length > 2) return null
  for (const civ of civilians) {
    const picked = picks?.[civ]
    if (!picked) continue
    if (state.roles[picked] === 'mafia') {
      return { winner: 'mafia', reason: 'handshakeMafia', civilianId: civ, pickedId: picked }
    }
  }
  const [a, b] = civilians
  if (picks?.[a] === b && picks?.[b] === a) {
    return { winner: 'town', reason: 'handshakeTown' }
  }
  if (civilians.every(id => !!picks?.[id])) {
    return { winner: 'mafia', reason: 'handshakeMafia' }
  }
  return null
}

export function winMessage(reason) {
  switch (reason) {
    case 'allMafiaDead': return 'Every mafia has been eliminated.'
    case 'parity': return 'The mafia now equal or outnumber the town.'
    case 'handshakeTown': return 'The two civilians found each other and shook hands.'
    case 'handshakeMafia': return 'A civilian reached out to the mafia.'
    default: return ''
  }
}
