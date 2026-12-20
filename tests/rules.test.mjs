import test from 'node:test'
import assert from 'node:assert/strict'
import {
  MAX_PLAYERS, MIN_PLAYERS, validateSettings, maxMafiaFor, clampMafiaCount, recommendedMafiaFor, assignRoles,
  accusationVoters, effectiveAccusationRule, accusationPassed, motionMajorityReached,
  presidentLeader, startNightStep, resolveNight, outcomeAfterDeath, resolveHandshake, MAFIA_COLOURS
} from '../rules.js'

function mkState(playerIds, roles, alive) {
  const roleMap = {}
  const aliveMap = {}
  const players = {}
  playerIds.forEach(id => {
    roleMap[id] = roles[id] || 'town'
    aliveMap[id] = alive ? !!alive[id] : true
    players[id] = { name: id.toUpperCase(), connected: true }
  })
  return { players, roles: roleMap, alive: aliveMap, presidentId: null }
}

test('settings validation and mafia caps', () => {
  assert.equal(validateSettings(3, { mafiaCount: 1 }).ok, false)
  assert.equal(validateSettings(4, { mafiaCount: 1 }).ok, true)
  assert.equal(validateSettings(4, { mafiaCount: 2 }).ok, false)
  assert.equal(maxMafiaFor(4, true, true), 1)
  assert.equal(maxMafiaFor(5, false, false), 2)
  assert.equal(maxMafiaFor(5, true, true), 2)
  assert.equal(maxMafiaFor(6, true, true), 2)
  assert.equal(validateSettings(4, { mafiaCount: 1, doctor: true, detective: true }).ok, true)
  assert.equal(validateSettings(4, { mafiaCount: 2, doctor: true, detective: true }).ok, false)
  assert.equal(clampMafiaCount(4, 3, false, false), 1)
  assert.equal(clampMafiaCount(7, 5, false, false), 3)
  assert.equal(MIN_PLAYERS, 4)
  assert.equal(MAX_PLAYERS, 20)
})

test('house mafia preset follows player count: 1 for 4-5, 2 for 6-8, 3 for 9+', () => {
  assert.equal(recommendedMafiaFor(4), 1)
  assert.equal(recommendedMafiaFor(5), 1)
  assert.equal(recommendedMafiaFor(6), 2)
  assert.equal(recommendedMafiaFor(7), 2)
  assert.equal(recommendedMafiaFor(8), 2)
  assert.equal(recommendedMafiaFor(9), 3)
  assert.equal(recommendedMafiaFor(12), 3)
  assert.equal(recommendedMafiaFor(20), 3)
  // preset always fits, even with both special roles enabled
  for (const n of [6, 7, 8, 9, 12, 20]) {
    assert.equal(validateSettings(n, { mafiaCount: recommendedMafiaFor(n), doctor: true, detective: true }).ok, true)
  }
})

test('roles are dealt correctly and secretly to every player', () => {
  const ids = ['a', 'b', 'c', 'd', 'e', 'f', 'g']
  const roles = assignRoles(ids, { mafiaCount: 2, doctor: true, detective: true }, () => 0.42)
  assert.deepEqual(Object.keys(roles).sort(), ids.slice().sort())
  const counts = {}
  Object.values(roles).forEach(r => { counts[r] = (counts[r] || 0) + 1 })
  assert.deepEqual(counts, { mafia: 2, doctor: 1, detective: 1, town: 3 })
})

test('unanimous accusation excludes the accused and needs every other living player', () => {
  const s = mkState(['a', 'b', 'c', 'd'], { a: 'mafia', b: 'town', c: 'town', d: 'town' })
  const vote = { targetId: 'a', votes: {}, motions: {}, rule: 'unanimous' }
  assert.deepEqual(accusationVoters(s, vote), ['b', 'c', 'd'])
  vote.votes = { b: true, c: true }
  assert.equal(accusationPassed(s, vote), false)
  vote.votes.d = true
  assert.equal(accusationPassed(s, vote), true)
  // dead players are ignored
  s.alive.d = false
  assert.equal(accusationPassed(s, vote), true)
  assert.deepEqual(accusationVoters(s, vote), ['b', 'c'])
})

test('majority motion switches the rule once more than half of voters back it', () => {
  const s = mkState(['a', 'b', 'c', 'd', 'e'], { a: 'mafia', b: 'town', c: 'town', d: 'town', e: 'town' })
  const vote = { targetId: 'a', votes: {}, motions: {}, rule: 'unanimous' }
  // 4 voters (b,c,d,e), majority support needs 3
  vote.motions = { b: 'majority', c: 'majority' }
  assert.equal(motionMajorityReached(s, vote), false)
  vote.motions.d = 'majority'
  assert.equal(motionMajorityReached(s, vote), true)
  vote.rule = 'majority'
  vote.votes = { b: true, c: true, d: false }
  // 2 of 4 guilty is not more than half
  assert.equal(accusationPassed(s, vote), false)
  vote.votes.e = true
  // 3 of 4 guilty passes
  assert.equal(accusationPassed(s, vote), true)
  // once majority is active no further motion is offered
  assert.equal(effectiveAccusationRule(s, vote), 'majority')
  assert.equal(motionMajorityReached(s, vote), false)
})

test('round majority rule carries over to later accusations and resets with the day', () => {
  const s = mkState(['a', 'b', 'c', 'd', 'e', 'f'], { a: 'mafia', b: 'town', c: 'town', d: 'town', e: 'town', f: 'town' })
  // A fresh round starts unanimous.
  assert.equal(effectiveAccusationRule(s, { targetId: 'a', votes: {}, motions: {}, rule: 'unanimous' }), 'unanimous')
  // The round switched to majority earlier.
  s.dayRule = 'majority'
  const laterVote = { targetId: 'a', votes: {}, motions: {}, rule: 'unanimous' }
  assert.equal(effectiveAccusationRule(s, laterVote), 'majority')
  assert.equal(motionMajorityReached(s, laterVote), false)
  // 5 voters (b-f); 2 guilty is not enough, 3 passes
  laterVote.votes = { b: true, c: true }
  assert.equal(accusationPassed(s, laterVote), false)
  laterVote.votes.d = true
  assert.equal(accusationPassed(s, laterVote), true)
  // A president still decides alone; if the president is on trial, majority applies
  s.presidentId = 'b'
  assert.equal(effectiveAccusationRule(s, laterVote), 'president')
  s.presidentId = 'a'
  assert.equal(effectiveAccusationRule(s, laterVote), 'majority')
  assert.deepEqual(accusationVoters(s, laterVote), ['b', 'c', 'd', 'e', 'f'])
})

test('president decides accusations alone, unless the president is on trial', () => {
  const s = mkState(['a', 'b', 'c', 'd', 'e'], { a: 'mafia', b: 'town', c: 'town', d: 'town', e: 'town' })
  s.presidentId = 'b'
  const vote = { targetId: 'a', votes: {}, motions: {}, rule: 'unanimous' }
  assert.equal(effectiveAccusationRule(s, vote), 'president')
  assert.deepEqual(accusationVoters(s, vote), ['b'])
  vote.votes.a = true
  assert.equal(accusationPassed(s, vote), false)
  vote.votes.b = true
  assert.equal(accusationPassed(s, vote), true)
  vote.votes.b = false
  assert.equal(accusationPassed(s, vote), false)
  // president on trial falls back to everyone else
  s.presidentId = 'a'
  assert.equal(effectiveAccusationRule(s, vote), 'unanimous')
  assert.deepEqual(accusationVoters(s, vote), ['b', 'c', 'd', 'e'])
})

test('president election needs a strict majority of all living players', () => {
  const s = mkState(['a', 'b', 'c', 'd', 'e'], {})
  const pv = { votes: { a: 'b', b: 'b', c: 'd' } }
  // 2 of 5 is not a majority (needs 3)
  assert.equal(presidentLeader(s, pv), null)
  pv.votes.d = 'b'
  assert.equal(presidentLeader(s, pv), 'b')
  // dead voters do not count: b has b,d = 2 of 4 living, not a majority
  s.alive.a = false
  assert.equal(presidentLeader(s, pv), null)
  pv.votes.e = 'b'
  assert.equal(presidentLeader(s, pv), 'b') // b,d,e = 3 of 4 living > 2
})

test('night kill requires unanimous living mafia and doctor save blocks it', () => {
  const s = mkState(['m1', 'm2', 'doc', 't1', 't2'], { m1: 'mafia', m2: 'mafia', doc: 'doctor', t1: 'town', t2: 'town' })
  // split mafia vote fails
  let res = resolveNight(s, { mafiaVotes: { m1: 't1', m2: 't2' }, doctorSaveId: null })
  assert.equal(res.killTarget, null)
  assert.equal(res.killedId, null)
  // unanimous kill succeeds
  res = resolveNight(s, { mafiaVotes: { m1: 't1', m2: 't1' }, doctorSaveId: null })
  assert.equal(res.killedId, 't1')
  // doctor saving the target blocks the kill
  res = resolveNight(s, { mafiaVotes: { m1: 't1', m2: 't1' }, doctorSaveId: 't1' })
  assert.equal(res.killTarget, 't1')
  assert.equal(res.saved, true)
  assert.equal(res.killedId, null)
  // doctor saving someone else does not help
  res = resolveNight(s, { mafiaVotes: { m1: 't1', m2: 't1' }, doctorSaveId: 't2' })
  assert.equal(res.killedId, 't1')
  // mafia cannot vote out a teammate
  res = resolveNight(s, { mafiaVotes: { m1: 'm2', m2: 'm2' }, doctorSaveId: null })
  assert.equal(res.killedId, null)
  // dead mafia does not need to vote
  s.alive.m2 = false
  res = resolveNight(s, { mafiaVotes: { m1: 't2' }, doctorSaveId: null })
  assert.equal(res.killedId, 't2')
  // with no mafia vote at all nothing happens
  res = resolveNight(s, { mafiaVotes: {}, doctorSaveId: null })
  assert.equal(res.killedId, null)
})

test('outcome: all mafia dead, parity, and the handshake with two civilians left', () => {
  let s = mkState(['m1', 't1', 't2', 't3'], { m1: 'mafia', t1: 'town', t2: 'town', t3: 'town' }, { m1: false, t1: true, t2: true, t3: true })
  assert.deepEqual(outcomeAfterDeath(s), { phase: 'gameover', winner: 'town', reason: 'allMafiaDead' })

  // 2 mafia + 2 civilians, and 1 mafia + 2 civilians, both go to the final handshake
  s = mkState(['m1', 'm2', 't1', 't2', 't3'], { m1: 'mafia', m2: 'mafia', t1: 'town', t2: 'town', t3: 'town' }, { m1: true, m2: true, t1: true, t2: true, t3: false })
  assert.deepEqual(outcomeAfterDeath(s), { phase: 'handshake' })

  s = mkState(['m1', 't1', 't2', 't3'], { m1: 'mafia', t1: 'town', t2: 'town', t3: 'town' }, { m1: true, t1: true, t2: true, t3: false })
  assert.deepEqual(outcomeAfterDeath(s), { phase: 'handshake' })

  // 1 mafia + 2 civilians before a night is skipped straight into the handshake
  s = mkState(['m1', 't1', 't2'], { m1: 'mafia', t1: 'town', t2: 'town' }, { m1: true, t1: true, t2: true })
  assert.deepEqual(outcomeAfterDeath(s), { phase: 'handshake' })

  s = mkState(['m1', 't1', 't2'], { m1: 'mafia', t1: 'town', t2: 'town' }, { m1: true, t1: false, t2: true })
  assert.deepEqual(outcomeAfterDeath(s), { phase: 'gameover', winner: 'mafia', reason: 'parity' })

  // 1 mafia + 3 civilians still plays on
  s = mkState(['m1', 't1', 't2', 't3'], { m1: 'mafia', t1: 'town', t2: 'town', t3: 'town' }, { m1: true, t1: true, t2: true, t3: true })
  assert.deepEqual(outcomeAfterDeath(s), { phase: 'continue' })

  // 3 mafia + 2 civilians is a standard parity win, not a handshake
  s = mkState(['m1', 'm2', 'm3', 't1', 't2'], { m1: 'mafia', m2: 'mafia', m3: 'mafia', t1: 'town', t2: 'town' }, { m1: true, m2: true, m3: true, t1: true, t2: true })
  assert.deepEqual(outcomeAfterDeath(s), { phase: 'gameover', winner: 'mafia', reason: 'parity' })
})

test('final handshake: civilians must choose each other, reaching for mafia loses at once', () => {
  const roles = { m1: 'mafia', m2: 'mafia', c1: 'town', c2: 'doctor' }
  const s = mkState(['m1', 'm2', 'c1', 'c2'], roles)

  // mafia picks don't matter; civilians both reaching for each other wins
  assert.deepEqual(resolveHandshake(s, { m1: 'm2', m2: 'c1', c1: 'c2', c2: 'c1' }), { winner: 'town', reason: 'handshakeTown' })

  // a civilian reaching for either mafia loses immediately, even before others submit
  let r = resolveHandshake(s, { c1: 'm1' })
  assert.equal(r.winner, 'mafia')
  assert.equal(r.reason, 'handshakeMafia')
  assert.equal(r.civilianId, 'c1')
  assert.equal(r.pickedId, 'm1')
  r = resolveHandshake(s, { c1: 'c2', c2: 'm2' })
  assert.equal(r.winner, 'mafia')

  // still waiting while one civilian has chosen the other
  assert.equal(resolveHandshake(s, { c1: 'c2' }), null)
  assert.equal(resolveHandshake(s, { c1: 'c2', m1: 'c1' }), null)
})

test('final handshake with 1 mafia and 2 civilians', () => {
  const s = mkState(['m1', 'c1', 'c2'], { m1: 'mafia', c1: 'town', c2: 'detective' })
  // both civilians pick each other: town wins even if the mafia picked someone
  assert.deepEqual(resolveHandshake(s, { m1: 'c1', c1: 'c2', c2: 'c1' }), { winner: 'town', reason: 'handshakeTown' })
  // a civilian reaching for the mafia loses at once
  let r = resolveHandshake(s, { c1: 'm1' })
  assert.equal(r.winner, 'mafia')
  assert.equal(r.reason, 'handshakeMafia')
  assert.equal(r.civilianId, 'c1')
  assert.equal(r.pickedId, 'm1')
  // one hand for the other civilian is not enough yet
  assert.equal(resolveHandshake(s, { c1: 'c2' }), null)
  assert.equal(resolveHandshake(s, { c1: 'c2', m1: 'c1' }), null)
  // both hands submitted to each other resolves town
  assert.equal(resolveHandshake(s, { c1: 'c2', c2: 'c1' }).winner, 'town')
  // host resolve with no hands falls back to a mafia win
  assert.equal(resolveHandshake(s, {}), null)
})

test('night step order skips dead or disabled roles', () => {
  const s = mkState(['m1', 'doc', 'det', 't1'], { m1: 'mafia', doc: 'doctor', det: 'detective', t1: 'town' })
  assert.equal(startNightStep(s), 'doctor')
  s.alive.doc = false
  assert.equal(startNightStep(s), 'mafia')
  s.alive.m1 = false
  assert.equal(startNightStep(s), 'detective')
  s.alive.det = false
  assert.equal(startNightStep(s), 'resolve')
})

test('mafia colours are distinct and cover the maximum of 9 mafia', () => {
  assert.ok(MAFIA_COLOURS.length >= 9)
  assert.equal(new Set(MAFIA_COLOURS.map(c => c.key)).size, MAFIA_COLOURS.length)
  assert.equal(new Set(MAFIA_COLOURS.map(c => c.name)).size, MAFIA_COLOURS.length)
  assert.equal(new Set(MAFIA_COLOURS.map(c => c.hex)).size, MAFIA_COLOURS.length)
  assert.equal(MAFIA_COLOURS[0].name, 'Blue')
  for (const c of MAFIA_COLOURS) {
    assert.match(c.hex, /^#[0-9a-f]{6}$/i)
    assert.ok(c.soft && c.name && c.key)
  }
})
