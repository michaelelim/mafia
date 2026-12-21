import qrcode from './vendor/qrcode.mjs'
import { initAudio, unlockAudio, playCue, startMusic, stopMusic, configureMusicForRole, configureHostAudio, duckMusic, tickCountdown, playVoiceSequence, stopVoice } from './audio.js?v=4'
import {
  MAX_PLAYERS, MIN_PLAYERS, ROLE_LABELS, MAFIA_COLOURS, validateSettings, clampMafiaCount, maxMafiaFor, recommendedMafiaFor, assignRoles,
  livingIds, livingMafia, presidentDeciding, accusationVoters, effectiveAccusationRule,
  accusationPassed, motionMajorityReached, presidentLeader, startNightStep, resolveNight, outcomeAfterDeath,
  resolveHandshake, winMessage
} from './rules.js?v=4'
import { genCode, genId, openRoom, roomUrl, parseJoinPayload, clampBroker } from './net.js'

const app = document.getElementById('app')
const toastEl = document.getElementById('toast')

const SNAP_MS = 200
const HEARTBEAT_MS = 900
const DISCONNECT_MS = 15000
const STALE_MS = 60000
const NIGHT_RESOLVE_MS = 8000

const TIMER_OPTIONS = [
  { label: '1 min', ms: 60000 },
  { label: '2 min', ms: 120000 },
  { label: '3 min', ms: 180000 },
  { label: '5 min', ms: 300000 }
]

const ROLE_INFO = {
  mafia: {
    icon: '🕶️',
    kicker: 'Your secret role',
    title: 'Mafia',
    desc: 'Stay hidden, blend in by day, and help your team take out the town at night.',
    rule: 'Each night the mafia wake one at a time in colour order. Each picks a target blind; nobody sees the other picks. If every living mafia picks the same townsperson, that player dies. Your colour is how the narrator calls you.'
  },
  doctor: {
    icon: '🩺',
    kicker: 'Your secret role',
    title: 'Doctor',
    desc: 'You work for the town. Each night you may protect one player from the mafia.',
    rule: 'You may save yourself, but you cannot save the same player two nights in a row. You act first each night.'
  },
  detective: {
    icon: '🔎',
    kicker: 'Your secret role',
    title: 'Detective',
    desc: 'You work for the town. Each night you investigate one other player.',
    rule: 'You learn whether that player is mafia or not. You cannot investigate yourself. Use the information carefully by day.'
  },
  town: {
    icon: '🧑',
    kicker: 'Your secret role',
    title: 'Townsperson',
    desc: 'You have no night action. Your weapon is the daytime discussion and the vote.',
    rule: 'Talk, accuse and vote during the day. Help the town find every mafia before the mafia outnumber you.'
  }
}

/** Stable colour for a mafia player by their place in the game's mafia order. */
function mafiaColourFor(state, id) {
  if (!state || state.roles?.[id] !== 'mafia') return null
  const order = Array.isArray(state.mafiaOrder) ? state.mafiaOrder : []
  const idx = order.indexOf(id)
  if (idx < 0) return null
  const c = MAFIA_COLOURS[idx % MAFIA_COLOURS.length]
  return { ...c, index: idx }
}

function hashId(id) {
  let h = 0
  for (let i = 0; i < String(id).length; i++) h = (Math.imul(h, 31) + String(id).charCodeAt(i)) >>> 0
  return h
}

const TOWN_ART_VARIANTS = 6
const ART_AVAILABLE = new Set([
  'mafia-blue', 'mafia-red', 'mafia-gold', 'mafia-green', 'mafia-purple',
  'mafia-orange', 'mafia-pink', 'mafia-teal', 'mafia-white',
  'doctor', 'detective',
  'town-1', 'town-2', 'town-3', 'town-4', 'town-5', 'town-6'
])

function rolePortraitSrc(role, colour, viewerId) {
  let key
  if (role === 'mafia') key = `mafia-${colour?.key || 'blue'}`
  else if (role === 'doctor') key = 'doctor'
  else if (role === 'detective') key = 'detective'
  else key = `town-${1 + (hashId(viewerId || 'town') % TOWN_ART_VARIANTS)}`
  if (!ART_AVAILABLE.has(key)) return null
  return `./art/${key}.webp`
}

function rolePortraitHtml(role, colour, viewerId) {
  const info = ROLE_INFO[role] || ROLE_INFO.town
  const src = rolePortraitSrc(role, colour, viewerId)
  const style = colour ? ` style="--mafia-colour:${colour.hex};border-color:${colour.hex}"` : ''
  const img = src ? `<img src="${esc(src)}" alt="">` : ''
  return `<div class="role-portrait"${style}><span class="role-portrait-fallback" aria-hidden="true">${info.icon}</span>${img}</div>`
}

let session = null
let hostTimer = null
let toastTimer = null
let lastRenderKey = ''
let audioPhaseKey = ''
let audioVoteKey = ''
let audioRuleKey = ''
let holdRolePointer = null
let holdRoleKey = false

const ui = {
  accuseOpen: false,
  accusePick: null,
  presidentPick: null,
  doctorPick: null,
  mafiaPick: null,
  detectivePick: null,
  handshakePick: null,
  roleCardOpen: false
}

const scan = { active: false, stream: null, raf: 0, last: 0, onKey: null }

/* ------------------------------------------------------------------ */
/* small utilities                                                     */
/* ------------------------------------------------------------------ */

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function toast(message) {
  toastEl.textContent = message
  toastEl.hidden = false
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => { toastEl.hidden = true }, 2800)
}

function saveName(name) {
  try { localStorage.setItem('mafia-name', name) } catch (e) {}
}
function loadName() {
  try { return localStorage.getItem('mafia-name') || '' } catch (e) { return '' }
}
function playerKey(code) { return 'mafia-player-' + String(code).toUpperCase() }
function loadPlayerRecord(code) {
  try {
    const rec = JSON.parse(localStorage.getItem(playerKey(code)) || 'null')
    return rec && typeof rec.id === 'string' && rec.id ? rec : null
  } catch (e) { return null }
}
function savePlayerRecord(code, name, id) {
  try { localStorage.setItem(playerKey(code), JSON.stringify({ name, id, at: Date.now() })) } catch (e) {}
}
function initials(name) {
  const parts = String(name || '?').trim().split(/\s+/)
  return ((parts[0] || '?').charAt(0) + (parts[1] ? parts[1].charAt(0) : '')).toUpperCase()
}
function myId() { return session ? session.selfId : null }
function isHostDevice() { return session?.role === 'host' }
function currentYou() { return session?.you || null }
function currentSnap() { return session?.snap || null }
function nameOf(state, id) {
  if (!id) return ''
  return state.players[id]?.name || state.knownNames[id] || 'Player'
}
function fmtSecs(ms) {
  const secs = Math.max(0, Math.ceil((Number(ms) || 0) / 1000))
  return `${String(Math.floor(secs / 60)).padStart(2, '0')}:${String(secs % 60).padStart(2, '0')}`
}
function fmtElapsed(ms) {
  const secs = Math.max(0, Math.floor((Number(ms) || 0) / 1000))
  const h = Math.floor(secs / 3600)
  const m = Math.floor((secs % 3600) / 60)
  const s = secs % 60
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}
function clockNowMs(snap) {
  const base = Number(snap?.clockNow) || Date.now()
  if (!snap || snap.phase === 'gameover') return base
  const perf = session?.snapPerf || performance.now()
  return base + Math.max(0, performance.now() - perf)
}

function resetUiForPhase() {
  ui.accuseOpen = false
  ui.accusePick = null
  ui.presidentPick = null
  ui.doctorPick = null
  ui.mafiaPick = null
  ui.detectivePick = null
  ui.handshakePick = null
  ui.roleCardOpen = false
  holdRolePointer = null
  holdRoleKey = false
}

/* ------------------------------------------------------------------ */
/* home                                                                */
/* ------------------------------------------------------------------ */

function renderHome() {
  lastRenderKey = 'home'
  configureMusicForRole(true)
  configureHostAudio(false)
  stopMusic()
  audioPhaseKey = ''
  audioVoteKey = ''
  audioRuleKey = ''
  if (hostTimer) { clearInterval(hostTimer); hostTimer = null }
  document.body.classList.remove('phase-night')
  closeScanner()
  removeQrOverlay()
  const params = new URLSearchParams(location.search)
  const prefill = (params.get('room') || '').toUpperCase()
  app.innerHTML = `
    <div class="screen home">
      <div class="home-grid">
        <section class="home-hero">
          <div class="fedora" aria-hidden="true">
            <svg viewBox="0 0 64 64" fill="none" stroke="#f6efe2" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round">
              <path d="M18 31c1-10 5-16 14-16s13 6 14 16"/>
              <path d="M12 34c8-5 40-5 40 0 3 2 1 7-4 7H16c-5 0-7-5-4-7Z" fill="#f6efe2" fill-opacity=".16"/>
              <path d="M20 32c7 3 17 3 24 0"/>
            </svg>
          </div>
          <div class="eyebrow">Phone party game · ${MIN_PLAYERS} to ${MAX_PLAYERS} players</div>
          <h1>Mafi<span>a</span></h1>
          <p class="lede">The app is the moderator. Your phone is your secret role card. Accuse by day, act by night, and find the mafia before they find you.</p>
          <div class="steps">
            <div><b>1</b><span>Join the host's room by QR or code</span></div>
            <div><b>2</b><span>Get your secret role and get ready</span></div>
            <div><b>3</b><span>Talk, accuse and vote by day</span></div>
            <div><b>4</b><span>Doctor, mafia and detective act at night</span></div>
          </div>
          <div class="role-dots" aria-label="Included roles">
            <span>Mafia</span><span>Doctor</span><span>Detective</span><span>Townsperson</span><span>More roles later</span>
          </div>
        </section>
        <section class="panel home-panel">
          <div class="field">
            <label for="name">Your name</label>
            <input id="name" type="text" maxlength="24" autocomplete="nickname" placeholder="e.g. Alex" value="${esc(loadName())}">
          </div>
          <div class="divider">Join a room</div>
          <div class="field">
            <label for="code">Room code</label>
            <input id="code" class="code" type="text" maxlength="6" autocapitalize="characters" autocomplete="off" spellcheck="false" placeholder="ABC123" value="${esc(prefill)}">
          </div>
          <button class="btn primary big" data-action="join-room">Join room</button>
          <button class="btn scan-btn" data-action="scan-qr">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M4 8V6a2 2 0 0 1 2-2h2M16 4h2a2 2 0 0 1 2 2v2M20 16v2a2 2 0 0 1-2 2h-2M8 20H6a2 2 0 0 1-2-2v-2"/>
              <path d="M8 12h8"/>
            </svg>
            Scan QR code
          </button>
          <p class="hint scan-hint">No app needed. Point your camera at the host's screen.</p>
          <div class="host-cta">
            <div class="divider">Running the game?</div>
            <button class="btn dark big" data-action="create-room">Host a room</button>
            <p class="hint">The host keeps the game open and also plays a secret role. Closing or reloading the host tab ends the session.</p>
          </div>
        </section>
      </div>
    </div>`
}

function focusHomeInput() {
  const params = new URLSearchParams(location.search)
  const prefill = (params.get('room') || '').toUpperCase()
  requestAnimationFrame(() => {
    const target = document.getElementById(prefill ? 'code' : 'name')
    if (target) target.focus({ preventScroll: true })
  })
}

/* ------------------------------------------------------------------ */
/* QR scanner & display                                                */
/* ------------------------------------------------------------------ */

async function openScanner() {
  if (scan.active) return
  if (!window.jsQR) { toast('QR scanning is not available here. Type the room code instead.'); return }
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    toast('This browser cannot open the camera. Type the room code instead.'); return
  }
  scan.active = true
  const el = document.createElement('div')
  el.id = 'scanner'
  el.setAttribute('role', 'dialog')
  el.setAttribute('aria-label', 'Scan a room QR code')
  el.innerHTML = `
    <video id="scan-video" playsinline muted autoplay></video>
    <div class="scan-overlay">
      <div class="scan-copy"><strong>Scan the host's QR code</strong><span>Line the code up inside the frame</span></div>
      <div class="scan-frame" aria-hidden="true"></div>
      <button class="btn scan-cancel" data-scan-cancel>Cancel</button>
    </div>
    <canvas id="scan-canvas" hidden></canvas>`
  el.addEventListener('click', e => { if (e.target.closest('[data-scan-cancel]')) closeScanner() })
  document.body.appendChild(el)
  document.body.classList.add('scan-open')
  const onKey = e => { if (e.key === 'Escape') closeScanner() }
  document.addEventListener('keydown', onKey)
  scan.onKey = onKey
  try {
    scan.stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
      audio: false
    })
    if (!scan.active) { scan.stream.getTracks().forEach(t => t.stop()); return }
    const video = document.getElementById('scan-video')
    video.srcObject = scan.stream
    await video.play()
    scan.raf = requestAnimationFrame(scanTick)
  } catch (err) {
    closeScanner()
    toast('Camera not available. Type the room code instead.')
  }
}

function scanTick() {
  if (!scan.active) return
  const now = Date.now()
  if (now - scan.last < 120) { scan.raf = requestAnimationFrame(scanTick); return }
  scan.last = now
  const video = document.getElementById('scan-video')
  const canvas = document.getElementById('scan-canvas')
  if (video && canvas && video.readyState >= 2 && video.videoWidth) {
    const scale = Math.min(1, 640 / Math.max(video.videoWidth, video.videoHeight))
    canvas.width = Math.max(1, Math.round(video.videoWidth * scale))
    canvas.height = Math.max(1, Math.round(video.videoHeight * scale))
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    if (ctx) {
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height)
      const img = ctx.getImageData(0, 0, canvas.width, canvas.height)
      const found = window.jsQR(img.data, img.width, img.height, { inversionAttempts: 'dontInvert' })
      if (found) {
        const payload = parseJoinPayload(found.data)
        if (payload.code) {
          closeScanner()
          const input = document.getElementById('code')
          if (input) input.value = payload.code
          toast('Joining room ' + payload.code)
          joinRoomAsPlayer({ code: payload.code, broker: payload.broker, fixedBroker: payload.broker != null })
          return
        }
      }
    }
  }
  scan.raf = requestAnimationFrame(scanTick)
}

function closeScanner() {
  if (!scan.active && !document.getElementById('scanner')) return
  scan.active = false
  if (scan.raf) { cancelAnimationFrame(scan.raf); scan.raf = 0 }
  if (scan.stream) {
    try { scan.stream.getTracks().forEach(t => t.stop()) } catch (e) {}
    scan.stream = null
  }
  const el = document.getElementById('scanner')
  if (el) el.remove()
  document.body.classList.remove('scan-open')
  if (scan.onKey) { document.removeEventListener('keydown', scan.onKey); scan.onKey = null }
}

function makeQrSvg(url, cellSize = 4) {
  const qr = qrcode(0, 'M')
  qr.addData(url)
  qr.make()
  return qr.createSvgTag({ cellSize, margin: 2, scalable: true })
}

function drawInlineQr() {
  const box = document.getElementById('qr')
  if (!box || !session || session.role !== 'host') return
  if (!session.connected) {
    if (box.dataset.state !== 'waiting') {
      box.dataset.state = 'waiting'
      box.innerHTML = '<div class="qr-wait">Connecting...</div>'
    }
    return
  }
  const url = roomUrl(session.code, session.brokerIndex)
  if (box.dataset.url === url) return
  try {
    box.innerHTML = makeQrSvg(url, 4)
    box.dataset.url = url
    box.dataset.state = 'ready'
  } catch (e) {
    box.textContent = 'QR unavailable'
  }
}

function showQrFull() {
  if (!session?.code) return
  if (session.role === 'host' && !session.connected) { toast('Still connecting to the relay.'); return }
  const existing = document.getElementById('qr-full')
  if (existing) { existing.remove(); return }
  let svg = ''
  try {
    const url = roomUrl(session.code, session.role === 'host' ? session.brokerIndex : session.broker)
    svg = makeQrSvg(url, 12)
  } catch (e) {}
  const el = document.createElement('div')
  el.id = 'qr-full'
  el.setAttribute('role', 'dialog')
  el.setAttribute('aria-label', 'Room QR code')
  el.innerHTML = `
    <div class="qr-big">${svg}</div>
    <div class="qr-join-code">${esc(session.code)}</div>
    <div class="qr-close">Tap anywhere to close</div>`
  el.addEventListener('click', () => el.remove())
  document.body.appendChild(el)
  const onKey = e => {
    if (e.key === 'Escape') { el.remove(); document.removeEventListener('keydown', onKey) }
  }
  document.addEventListener('keydown', onKey)
}

function removeQrOverlay() {
  const el = document.getElementById('qr-full')
  if (el) el.remove()
}

/* ------------------------------------------------------------------ */
/* host state                                                          */
/* ------------------------------------------------------------------ */

function createInitialState(code, hostId, hostName) {
  return {
    code,
    phase: 'lobby',
    version: 1,
    players: {
      [hostId]: { name: hostName, connected: true, isHost: true, lastSeen: Date.now() }
    },
    knownNames: { [hostId]: hostName },
    settings: { mafiaCount: recommendedMafiaFor(1), doctor: false, detective: false },
    mafiaAuto: true,
    dayRule: 'unanimous',
    roles: {},
    mafiaOrder: [],
    alive: {},
    ready: {},
    day: 0,
    nightCount: 0,
    gameStartedAt: null,
    roundStartedAt: null,
    gameEndedAt: null,
    vote: null,
    presidentVote: null,
    presidentId: null,
    timer: null,
    interlude: null,
    night: null,
    lastDoctorSaveId: null,
    investigations: {},
    handshake: null,
    handshakeMeta: null,
    winner: null,
    winReason: null
  }
}

function currentMafiaActor(state) {
  const n = state?.night
  if (!n || n.step !== 'mafia') return null
  const queue = Array.isArray(n.mafiaQueue) ? n.mafiaQueue : []
  const idx = n.mafiaIndex || 0
  return idx < queue.length ? queue[idx] : null
}

function nightVoiceText(state, n) {
  if (!n) return ''
  if (n.step === 'doctor') return 'Doctor, open your eyes and choose someone to protect.'
  if (n.step === 'mafia') {
    const actor = currentMafiaActor(state)
    const colour = actor ? mafiaColourFor(state, actor) : null
    return colour
      ? `${colour.name} Mafia, open your eyes and choose someone to kill.`
      : 'Mafia, open your eyes and choose someone to kill.'
  }
  if (n.step === 'detective') return 'Detective, open your eyes and choose someone to investigate.'
  return 'All night actions are in. Keep your eyes closed. Morning is coming.'
}

function colourOpenKey(colour) { return colour ? 'mafia_open_' + colour.key : null }
function colourCloseKey(colour) { return colour ? 'mafia_close_' + colour.key : null }

function nextNightOpenKeys(state) {
  const n = state.night
  if (!n) return []
  if (n.step === 'doctor') return ['doctor_open']
  if (n.step === 'mafia') {
    const actor = currentMafiaActor(state)
    const colour = actor ? mafiaColourFor(state, actor) : null
    return colour ? [colourOpenKey(colour)] : []
  }
  if (n.step === 'detective') return ['detective_open']
  return []
}

function nightStartVoiceKeys(state) {
  return ['night_close', ...nextNightOpenKeys(state)]
}

function snapshotFor(viewerId) {
  const state = session.state
  const now = Date.now()
  const inGame = state.phase !== 'lobby'

  const players = Object.entries(state.players).map(([id, p]) => ({
    id,
    name: p.name,
    connected: !!p.connected,
    isHost: !!p.isHost,
    alive: inGame ? !!state.alive[id] : true
  })).sort((a, b) =>
    Number(b.isHost) - Number(a.isHost) ||
    Number(b.connected) - Number(a.connected) ||
    a.name.localeCompare(b.name)
  )

  const living = inGame ? livingIds(state) : []
  const connectedLiving = living.filter(id => id === session.selfId || state.players[id]?.connected)

  let timer = null
  if (state.timer) {
    const rem = state.timer.running ? Math.max(0, state.timer.deadline - now) : Math.max(0, state.timer.remainingMs)
    timer = { running: !!state.timer.running, remainingMs: rem, totalMs: state.timer.totalMs, done: rem <= 0 }
  }

  let vote = null
  if (state.vote) {
    const v = state.vote
    const voters = accusationVoters(state, v)
    const rule = effectiveAccusationRule(state, v)
    const motionSupporters = rule === 'unanimous'
      ? voters.filter(id => v.motions?.[id] === 'majority')
      : []
    vote = {
      targetId: v.targetId,
      targetName: nameOf(state, v.targetId),
      accusedBy: v.accusedBy,
      accusedByName: nameOf(state, v.accusedBy),
      rule,
      voters,
      votes: Object.fromEntries(voters.filter(id => typeof v.votes[id] === 'boolean').map(id => [id, v.votes[id]])),
      votedCount: voters.filter(id => typeof v.votes[id] === 'boolean').length,
      guiltyCount: voters.filter(id => v.votes[id] === true).length,
      passed: accusationPassed(state, v),
      motionSupporters,
      motionNeeded: Math.floor(voters.length / 2) + 1,
      canMotion: rule === 'unanimous'
    }
  }

  let presidentVote = null
  if (state.presidentVote) {
    const pv = state.presidentVote
    const tally = {}
    for (const id of living) {
      const c = pv.votes?.[id]
      if (c && state.alive[c]) tally[c] = (tally[c] || 0) + 1
    }
    presidentVote = {
      suggestedBy: pv.suggestedBy,
      suggestedByName: nameOf(state, pv.suggestedBy),
      votes: { ...pv.votes },
      tally,
      leaderId: presidentLeader(state, pv),
      needed: Math.floor(living.length / 2) + 1,
      votedCount: living.filter(id => !!pv.votes?.[id]).length,
      total: living.length
    }
  }

  let night = null
  if (state.night) {
    const n = state.night
    const queue = Array.isArray(n.mafiaQueue) ? n.mafiaQueue : []
    night = {
      number: n.number,
      step: n.step,
      doctorDone: !!n.doctorSaveId,
      mafiaVoted: queue.filter(id => !!n.mafiaVotes[id]).length,
      mafiaTotal: queue.length,
      detectiveDone: !!n.detectivePick,
      resolveInMs: n.step === 'resolve' && n.resolveAt ? Math.max(0, n.resolveAt - now) : null,
      resolveSeconds: n.step === 'resolve' && n.resolveAt ? Math.max(0, Math.ceil((n.resolveAt - now) / 1000)) : null,
      voiceText: nightVoiceText(state, n)
    }
  }

  let roleReveal = null
  if (state.phase === 'gameover') {
    roleReveal = Object.keys(state.roles).map(id => ({
      id,
      name: nameOf(state, id),
      role: state.roles[id],
      colour: state.roles[id] === 'mafia' ? mafiaColourFor(state, id) : null,
      alive: !!state.alive[id]
    })).sort((a, b) => {
      const rank = r => r === 'mafia' ? 0 : r === 'doctor' ? 1 : r === 'detective' ? 2 : 3
      return rank(a.role) - rank(b.role) || a.name.localeCompare(b.name)
    })
  }

  return {
    kind: 'snap',
    code: state.code,
    phase: state.phase,
    version: state.version,
    maxPlayers: MAX_PLAYERS,
    minPlayers: MIN_PLAYERS,
    hostId: session.selfId,
    players,
    livingIds: living,
    livingCount: living.length,
    connectedLivingCount: connectedLiving.length,
    settings: {
      ...state.settings,
      mafiaAuto: !!state.mafiaAuto,
      recommendedMafia: recommendedMafiaFor(players.filter(p => p.connected).length),
      maxMafia: maxMafiaFor(players.filter(p => p.connected).length, state.settings.doctor, state.settings.detective)
    },
    dayRule: state.phase === 'day' ? (state.dayRule === 'majority' ? 'majority' : 'unanimous') : null,
    day: state.day,
    nightCount: state.nightCount,
    gameStartedAt: state.gameStartedAt || null,
    roundStartedAt: state.roundStartedAt || null,
    clockNow: state.phase === 'gameover' && state.gameEndedAt ? state.gameEndedAt : now,
    presidentId: state.presidentId && state.alive[state.presidentId] ? state.presidentId : null,
    presidentName: state.presidentId && state.alive[state.presidentId] ? nameOf(state, state.presidentId) : null,
    timer,
    vote,
    presidentVote,
    night,
    interlude: state.interlude ? { ...state.interlude, name: nameOf(state, state.interlude.playerId) } : null,
    handshake: state.phase === 'handshake' && state.handshake ? {
      living: living.map(id => ({ id, name: nameOf(state, id) })),
      submittedIds: Object.keys(state.handshake.picks),
      total: living.length,
      mafiaCount: living.filter(id => state.roles[id] === 'mafia').length,
      civilianCount: living.filter(id => state.roles[id] !== 'mafia').length
    } : null,
    readyCount: inGame ? connectedLiving.filter(id => state.ready[id]).length : 0,
    readyIds: inGame ? living.filter(id => state.ready[id]) : [],
    revealTotal: connectedLiving.length,
    winner: state.phase === 'gameover' ? state.winner : null,
    winReason: state.phase === 'gameover' ? state.winReason : null,
    roleReveal,
    handshakeReveal: state.phase === 'gameover' && state.handshakeMeta ? {
      picks: { ...state.handshakeMeta.picks },
      civilianId: state.handshakeMeta.civilianId || null,
      pickedId: state.handshakeMeta.pickedId || null
    } : null,
    you: viewerId ? viewerYou(state, viewerId, inGame, living) : null
  }
}

function viewerYou(state, viewerId, inGame, living) {
  const p = state.players[viewerId]
  const role = state.roles[viewerId] || null
  const alive = inGame ? !!state.alive[viewerId] : false
  const you = {
    id: viewerId,
    role,
    isAlive: alive,
    isHost: !!p?.isHost,
    mafiaColour: role === 'mafia' ? mafiaColourFor(state, viewerId) : null,
    connected: !!p?.connected,
    ready: !!state.ready[viewerId],
    mafiaTeam: null,
    investigations: null,
    canAccuse: state.phase === 'day' && alive && !state.vote && !state.presidentVote,
    canSuggestPresident: state.phase === 'day' && alive && !state.vote && !state.presidentVote && !(state.presidentId && state.alive[state.presidentId]),
    canShowRole: inGame && !!role,
    vote: null,
    presidentVote: null,
    night: null,
    handshake: null
  }
  if (inGame && role === 'mafia') {
    you.mafiaTeam = Object.keys(state.roles)
      .filter(id => state.roles[id] === 'mafia')
      .sort((a, b) => (state.mafiaOrder || []).indexOf(a) - (state.mafiaOrder || []).indexOf(b))
      .map(id => ({
        id,
        name: nameOf(state, id),
        colour: mafiaColourFor(state, id),
        alive: !!state.alive[id],
        connected: id === session.selfId || !!state.players[id]?.connected
      }))
  }
  if (inGame && role === 'detective') {
    you.investigations = (state.investigations[viewerId] || []).map(r => ({
      targetId: r.targetId,
      targetName: nameOf(state, r.targetId),
      isMafia: !!r.isMafia,
      night: r.night
    }))
  }
  if (state.phase === 'day' && alive) {
    if (state.vote && accusationVoters(state, state.vote).includes(viewerId)) {
      you.vote = {
        my: typeof state.vote.votes[viewerId] === 'boolean' ? state.vote.votes[viewerId] : null,
        motion: state.vote.motions?.[viewerId] === 'majority'
      }
    }
    if (state.presidentVote) {
      you.presidentVote = { my: state.presidentVote.votes?.[viewerId] || null }
    }
  }
  if (state.phase === 'night' && state.night && alive) {
    const n = state.night
    if (role === 'doctor') {
      you.night = {
        role,
        step: n.step,
        save: n.doctorSaveId ? { targetId: n.doctorSaveId, name: nameOf(state, n.doctorSaveId) } : null,
        targets: n.step === 'doctor' ? living.filter(id => id !== state.lastDoctorSaveId) : []
      }
    } else if (role === 'mafia') {
      const actorId = currentMafiaActor(state)
      const isTurn = n.step === 'mafia' && actorId === viewerId && !n.mafiaVotes[viewerId]
      you.night = {
        role,
        step: n.step,
        colour: mafiaColourFor(state, viewerId),
        isTurn,
        targets: isTurn ? living.filter(id => state.roles[id] !== 'mafia') : [],
        myVote: n.mafiaVotes[viewerId] || null,
        myVoteName: n.mafiaVotes[viewerId] ? nameOf(state, n.mafiaVotes[viewerId]) : null
      }
    } else if (role === 'detective') {
      const result = (state.investigations[viewerId] || []).find(r => r.night === n.number) || null
      you.night = {
        role,
        step: n.step,
        targets: n.step === 'detective' ? living.filter(id => id !== viewerId) : [],
        pick: n.detectivePick || null,
        result: result ? {
          targetId: result.targetId,
          targetName: nameOf(state, result.targetId),
          isMafia: !!result.isMafia
        } : null
      }
    } else {
      you.night = { role, step: n.step }
    }
  }
  if (state.phase === 'handshake' && alive && state.handshake) {
    you.handshake = {
      targets: living.filter(id => id !== viewerId).map(id => ({ id, name: nameOf(state, id) })),
      pick: state.handshake.picks[viewerId] || null
    }
  }
  return you
}

function sendPrivateToAll() {
  if (!session || session.role !== 'host' || !session.state) return
  for (const [id, p] of Object.entries(session.state.players)) {
    if (id === session.selfId || !p.connected) continue
    session.net.sendSnap(snapshotFor(id), id)
  }
}

function broadcast(force = false) {
  if (!session || session.role !== 'host' || !session.state) return
  const now = Date.now()
  if (!force && now - session.lastBroadcast < SNAP_MS) return
  session.lastBroadcast = now
  if (force) sendPrivateToAll()
  session.net.sendSnap(snapshotFor(null))
  const own = snapshotFor(session.selfId)
  session.snap = own
  session.snapPerf = performance.now()
  session.you = own.you
  render()
}

function bump() {
  if (!session || session.role !== 'host' || !session.state) return
  session.state.version += 1
  broadcast(true)
}

function createRoom() {
  const nameInput = document.getElementById('name')
  const name = (nameInput?.value || '').trim().slice(0, 24) || 'Host'
  saveName(name)
  const code = genCode()
  const net = openRoom({ code, id: genId(), broker: 0, fixedBroker: false })
  session = {
    role: 'host',
    code,
    name,
    net,
    selfId: net.myId,
    brokerIndex: 0,
    connected: false,
    snap: null,
    state: null,
    lastBroadcast: 0,
    lastHeartbeat: 0
  }
  session.state = createInitialState(code, session.selfId, name)
  configureHostAudio(true)
  resetUiForPhase()
  lastRenderKey = ''

  net.onIntent((msg, from) => hostIntent(from, msg))
  net.onSnap(() => {})
  net.onEvent(() => {})
  net.onOpen(broker => {
    if (!session || session.role !== 'host') return
    session.connected = true
    session.brokerIndex = clampBroker(broker)
    history.replaceState(null, '', '?room=' + code + '&b=' + session.brokerIndex)
    broadcast(true)
  })
  net.onClose(() => {
    if (!session || session.role !== 'host') return
    session.connected = false
    lastRenderKey = ''
    render()
  })

  if (hostTimer) clearInterval(hostTimer)
  hostTimer = setInterval(hostTick, 100)
  history.replaceState(null, '', '?room=' + code + '&b=0')
  session.snap = snapshotFor(session.selfId)
  session.snapPerf = performance.now()
  session.you = session.snap.you
  render()
  broadcast(true)
}

/* ------------------------------------------------------------------ */
/* host tick & presence                                                */
/* ------------------------------------------------------------------ */

function hostTick() {
  if (!session || session.role !== 'host') return
  const state = session.state
  const now = Date.now()
  let changed = false

  if (state.timer?.running && now >= state.timer.deadline) {
    state.timer.running = false
    state.timer.remainingMs = 0
    changed = true
  }

  const lobbyLike = state.phase === 'lobby' || state.phase === 'gameover'
  let revealCheck = false
  for (const [id, p] of Object.entries(state.players)) {
    if (id === session.selfId) { p.connected = true; p.lastSeen = now; continue }
    if (!p.connected) {
      if (lobbyLike && now - (p.lastSeen || 0) > STALE_MS) {
        state.knownNames[id] = p.name || state.knownNames[id] || 'Player'
        delete state.players[id]
        delete state.alive[id]
        if (state.phase === 'lobby') syncMafiaSetting(state)
        changed = true
      }
    } else if (now - (p.lastSeen || 0) > DISCONNECT_MS) {
      p.connected = false
      changed = true
      revealCheck = true
    }
  }

  const nightCountdown = state.phase === 'night' && state.night?.step === 'resolve' && !!state.night.resolveAt
  if (nightCountdown && now >= state.night.resolveAt) {
    hostResolveNight()
    return
  }

  if (changed) {
    state.version += 1
    broadcast(true)
  } else if (state.timer?.running || nightCountdown) {
    broadcast()
  }
  if (revealCheck && state.phase === 'reveal') maybeAdvanceReveal()

  if (now - session.lastHeartbeat > HEARTBEAT_MS) {
    session.lastHeartbeat = now
    broadcast(true)
  }
}

/* ------------------------------------------------------------------ */
/* host actions                                                        */
/* ------------------------------------------------------------------ */

function lobbyPlayerCount(state) {
  return Object.values(state.players).filter(p => p.id === session.selfId || p.connected).length
}

/** Keep the mafia count valid; while auto is on, follow the house preset by player count. */
function syncMafiaSetting(state) {
  const n = lobbyPlayerCount(state)
  const wanted = state.mafiaAuto ? recommendedMafiaFor(n) : state.settings.mafiaCount
  state.settings.mafiaCount = clampMafiaCount(n, wanted, state.settings.doctor, state.settings.detective)
}

function hostSetSetting(key, value) {
  if (!session || session.role !== 'host' || session.state.phase !== 'lobby') return
  const state = session.state
  if (key === 'mafiaAuto') state.mafiaAuto = true
  else if (key === 'doctor') state.settings.doctor = !!value
  else if (key === 'detective') state.settings.detective = !!value
  else if (key === 'mafiaCount') {
    state.mafiaAuto = false
    state.settings.mafiaCount = Number(value) || 1
  }
  syncMafiaSetting(state)
  bump()
}

function hostStartGame() {
  if (!session || session.role !== 'host' || session.state.phase !== 'lobby') return
  const state = session.state
  // Keep only connected players for the game.
  for (const [id, p] of Object.entries(state.players)) {
    if (id === session.selfId || p.connected) continue
    state.knownNames[id] = p.name || state.knownNames[id] || 'Player'
    delete state.players[id]
  }
  const ids = Object.keys(state.players)
  syncMafiaSetting(state)
  const settings = { ...state.settings }
  const check = validateSettings(ids.length, settings)
  if (!check.ok) { toast(check.error); return }
  state.settings = { mafiaCount: check.mafiaCount, doctor: check.doctor, detective: check.detective }
  state.roles = assignRoles(ids, state.settings)
  state.mafiaOrder = Object.keys(state.roles)
    .filter(id => state.roles[id] === 'mafia')
    .sort((a, b) => nameOf(state, a).localeCompare(nameOf(state, b)) || String(a).localeCompare(String(b)))
  state.alive = Object.fromEntries(ids.map(id => [id, true]))
  state.ready = {}
  state.dayRule = 'unanimous'
  state.investigations = {}
  state.lastDoctorSaveId = null
  state.vote = null
  state.presidentVote = null
  state.presidentId = null
  state.timer = null
  state.interlude = null
  state.night = null
  state.handshake = null
  state.handshakeMeta = null
  state.winner = null
  state.winReason = null
  state.day = 0
  state.nightCount = 0
  state.gameStartedAt = Date.now()
  state.roundStartedAt = state.gameStartedAt
  state.gameEndedAt = null
  state.phase = 'reveal'
  state.version += 1
  resetUiForPhase()
  broadcast(true)
}

function beginDay(num) {
  const state = session.state
  state.phase = 'day'
  state.day = num
  state.roundStartedAt = Date.now()
  state.dayRule = 'unanimous'
  state.vote = null
  state.presidentVote = null
  state.timer = null
  state.interlude = null
  state.night = null
  state.version += 1
  resetUiForPhase()
  broadcast(true)
}

function maybeAdvanceReveal() {
  const state = session.state
  if (state.phase !== 'reveal') return false
  const living = livingIds(state)
  const connected = living.filter(id => id === session.selfId || state.players[id]?.connected)
  if (connected.length > 0 && connected.every(id => state.ready[id])) {
    beginDay(1)
    return true
  }
  return false
}

function advanceNightStep(state, fromStep) {
  const living = livingIds(state)
  const hasDetective = living.some(id => state.roles[id] === 'detective')
  const hasMafia = livingMafia(state).length > 0
  if (fromStep === 'doctor') {
    if (hasMafia) return 'mafia'
    return hasDetective ? 'detective' : 'resolve'
  }
  if (fromStep === 'mafia') {
    return hasDetective ? 'detective' : 'resolve'
  }
  return 'resolve'
}

function markNightCountdown(state) {
  const n = state?.night
  if (!n) return
  if (n.step === 'resolve') {
    if (!n.resolveAt) n.resolveAt = Date.now() + NIGHT_RESOLVE_MS
  } else {
    n.resolveAt = null
  }
}

function startNight() {
  const state = session.state
  state.dayRule = 'unanimous'
  state.vote = null
  state.presidentVote = null
  state.timer = null
  state.interlude = null
  state.nightCount += 1
  state.roundStartedAt = Date.now()
  const mafiaQueue = (state.mafiaOrder || []).filter(id => state.alive[id] && state.roles[id] === 'mafia')
  for (const id of livingMafia(state)) if (!mafiaQueue.includes(id)) mafiaQueue.push(id)
  const startStep = startNightStep(state)
  state.night = {
    number: state.nightCount,
    step: startStep,
    doctorSaveId: null,
    mafiaQueue,
    mafiaIndex: 0,
    mafiaVotes: {},
    detectivePick: null,
    resolveAt: startStep === 'resolve' ? Date.now() + NIGHT_RESOLVE_MS : null
  }
  state.phase = 'night'
  state.version += 1
  resetUiForPhase()
  broadcast(true)
  playVoiceSequence(nightStartVoiceKeys(state), 700, 2600)
}

function enterHandshake() {
  const state = session.state
  state.phase = 'handshake'
  state.roundStartedAt = Date.now()
  state.handshake = { picks: {} }
  state.interlude = null
  state.night = null
  state.vote = null
  state.presidentVote = null
  state.timer = null
  state.version += 1
  resetUiForPhase()
  broadcast(true)
}

function hostStartNight() {
  const state = session.state
  if (state.phase !== 'day') return
  if (state.vote || state.presidentVote) { toast('Close the open vote first.'); return }
  if (outcomeAfterDeath(state).phase === 'handshake') { enterHandshake(); return }
  startNight()
}

function hostTimerStart(ms) {
  const state = session.state
  if (!session || session.role !== 'host' || state.phase !== 'day') return
  const duration = Math.max(10000, Number(ms) || 60000)
  state.timer = { running: true, totalMs: duration, remainingMs: duration, deadline: Date.now() + duration }
  bump()
}

function hostTimerPause() {
  const state = session.state
  if (state.phase !== 'day' || !state.timer) return
  const t = state.timer
  if (t.running) {
    t.remainingMs = Math.max(0, t.deadline - Date.now())
    t.running = false
    t.deadline = 0
  } else if (t.remainingMs > 0) {
    t.running = true
    t.deadline = Date.now() + t.remainingMs
  }
  bump()
}

function hostTimerClear() {
  const state = session.state
  if (state.phase !== 'day' || !state.timer) return
  state.timer = null
  bump()
}

function hostCompleteVote() {
  const state = session.state
  if (state.phase !== 'day' || !state.vote) return
  if (!accusationPassed(state, state.vote)) { toast('Not enough votes yet.'); return }
  const targetId = state.vote.targetId
  state.alive[targetId] = false
  if (state.presidentId === targetId) state.presidentId = null
  state.vote = null
  state.presidentVote = null
  state.timer = null
  state.interlude = { kind: 'day_result', playerId: targetId }
  state.phase = 'day_result'
  state.version += 1
  resetUiForPhase()
  broadcast(true)
}

function hostCancelVote() {
  const state = session.state
  if (state.phase !== 'day' || !state.vote) return
  state.vote = null
  bump()
}

function hostCompletePresidentVote() {
  const state = session.state
  if (state.phase !== 'day' || !state.presidentVote) return
  const leader = presidentLeader(state, state.presidentVote)
  if (!leader) { toast('No candidate has a majority yet.'); return }
  state.presidentId = leader
  state.presidentVote = null
  bump()
}

function hostCancelPresidentVote() {
  const state = session.state
  if (state.phase !== 'day' || !state.presidentVote) return
  state.presidentVote = null
  bump()
}

function hostAdvanceNightStep() {
  const state = session.state
  if (state.phase !== 'night' || !state.night) return
  const n = state.night
  if (n.step === 'resolve') return
  const prev = n.step
  let voice = []
  if (prev === 'doctor') {
    n.step = advanceNightStep(state, 'doctor')
    voice = ['doctor_close', ...nextNightOpenKeys(state)]
  } else if (prev === 'mafia') {
    const actorId = currentMafiaActor(state)
    const colour = actorId ? mafiaColourFor(state, actorId) : null
    n.mafiaIndex = (n.mafiaQueue || []).length
    n.step = advanceNightStep(state, 'mafia')
    voice = [colourCloseKey(colour), ...nextNightOpenKeys(state)]
  } else {
    n.step = advanceNightStep(state, 'detective')
    voice = ['detective_close']
  }
  markNightCountdown(state)
  state.version += 1
  resetUiForPhase()
  broadcast(true)
  playVoiceSequence(voice.filter(Boolean))
}

function hostResolveNight() {
  const state = session.state
  if (state.phase !== 'night' || !state.night || state.night.step !== 'resolve') return
  state.night.resolveAt = null
  const res = resolveNight(state, state.night)
  if (state.night.doctorSaveId) state.lastDoctorSaveId = state.night.doctorSaveId
  if (res.killedId) {
    state.alive[res.killedId] = false
    if (state.presidentId === res.killedId) state.presidentId = null
  }
  state.night = null
  state.interlude = { kind: 'night_result', playerId: res.killedId || null }
  state.phase = 'night_result'
  state.version += 1
  resetUiForPhase()
  broadcast(true)
  playVoiceSequence(['dawn_open'], 700, res.killedId ? 1950 : 1250)
}

function finalizeHandshake(result) {
  const state = session.state
  state.winner = result.winner
  state.winReason = result.reason
  state.handshakeMeta = {
    picks: { ...(state.handshake?.picks || {}) },
    civilianId: result.civilianId || null,
    pickedId: result.pickedId || null
  }
  state.phase = 'gameover'
  state.gameEndedAt = Date.now()
  state.version += 1
  resetUiForPhase()
  broadcast(true)
}

function hostResolveHandshakeNow() {
  const state = session.state
  if (state.phase !== 'handshake' || !state.handshake) return
  const result = resolveHandshake(state, state.handshake.picks) || { winner: 'mafia', reason: 'handshakeMafia' }
  finalizeHandshake(result)
}

function hostContinue() {
  const state = session.state
  if (!session || session.role !== 'host') return
  if (state.phase === 'reveal') { beginDay(1); return }
  if (state.phase !== 'day_result' && state.phase !== 'night_result') return
  const prevKind = state.interlude?.kind
  const outcome = outcomeAfterDeath(state)
  if (outcome.phase === 'gameover') {
    state.winner = outcome.winner
    state.winReason = outcome.reason
    state.phase = 'gameover'
    state.interlude = null
    state.night = null
    state.vote = null
    state.presidentVote = null
    state.timer = null
    state.gameEndedAt = Date.now()
    state.version += 1
    resetUiForPhase()
    broadcast(true)
  } else if (outcome.phase === 'handshake') {
    enterHandshake()
  } else if (prevKind === 'day_result') {
    startNight()
  } else {
    beginDay(state.day + 1)
  }
}

function hostPlayAgain() {
  const state = session.state
  if (state.phase !== 'gameover') return
  for (const [id, p] of Object.entries(state.players)) {
    if (id === session.selfId || p.connected) continue
    state.knownNames[id] = p.name || state.knownNames[id] || 'Player'
    delete state.players[id]
  }
  state.phase = 'lobby'
  state.roles = {}
  state.mafiaOrder = []
  state.alive = {}
  state.ready = {}
  state.day = 0
  state.nightCount = 0
  state.gameStartedAt = null
  state.roundStartedAt = null
  state.gameEndedAt = null
  state.vote = null
  state.presidentVote = null
  state.presidentId = null
  state.timer = null
  state.interlude = null
  state.night = null
  state.lastDoctorSaveId = null
  state.investigations = {}
  state.handshake = null
  state.handshakeMeta = null
  state.winner = null
  state.winReason = null
  state.dayRule = 'unanimous'
  syncMafiaSetting(state)
  state.version += 1
  resetUiForPhase()
  broadcast(true)
}

/* ------------------------------------------------------------------ */
/* intents (shared by host locals and player messages)                 */
/* ------------------------------------------------------------------ */

function hostIntent(rawPeerId, msg) {
  if (!session || session.role !== 'host' || !msg || typeof msg !== 'object') return
  const peerId = String(rawPeerId || '')
  if (!peerId) return
  const state = session.state
  const net = session.net

  if (msg.type === 'join') {
    const name = String(msg.name || 'Guest').slice(0, 24).trim() || 'Guest'
    let player = state.players[peerId]
    const inProgress = state.phase !== 'lobby' && state.phase !== 'gameover'
    if (!player) {
      if (inProgress) {
        net.sendEvent({ kind: 'notice', message: 'A game is in progress. Wait for it to finish, then join.' }, peerId)
        return
      }
      if (Object.keys(state.players).length >= MAX_PLAYERS) {
        net.sendEvent({ kind: 'room_full', max: MAX_PLAYERS }, peerId)
        return
      }
      player = state.players[peerId] = { name, connected: true, isHost: false, lastSeen: Date.now() }
    } else {
      player.name = name
      player.connected = true
    }
    player.lastSeen = Date.now()
    state.knownNames[peerId] = name
    if (state.phase === 'lobby') syncMafiaSetting(state)
    state.version += 1
    net.sendSnap(snapshotFor(peerId), peerId)
    lastRenderKey = ''
    broadcast(true)
    if (state.phase === 'reveal') maybeAdvanceReveal()
    return
  }

  const player = state.players[peerId]
  if (msg.type === 'ping') {
    if (!player) return
    player.lastSeen = Date.now()
    if (!player.connected) {
      player.connected = true
      if (state.phase === 'lobby') syncMafiaSetting(state)
      state.version += 1
      broadcast(true)
      if (state.phase === 'reveal') maybeAdvanceReveal()
    }
    return
  }
  if (msg.type === 'leave') {
    if (!player) return
    player.lastSeen = Date.now()
    if (state.phase === 'lobby' || state.phase === 'gameover') {
      state.knownNames[peerId] = player.name || state.knownNames[peerId] || 'Player'
      delete state.players[peerId]
      if (state.alive) delete state.alive[peerId]
      if (state.phase === 'lobby') syncMafiaSetting(state)
    } else {
      player.connected = false
    }
    state.version += 1
    lastRenderKey = ''
    broadcast(true)
    if (state.phase === 'reveal') maybeAdvanceReveal()
    return
  }
  if (!player) return
  player.lastSeen = Date.now()
  applyGameIntent(peerId, msg)
}

function applyGameIntent(peerId, msg) {
  if (!session || session.role !== 'host' || !msg || typeof msg !== 'object') return
  const state = session.state
  if (!state.players[peerId]) return

  if (msg.type === 'ready') {
    if (state.phase !== 'reveal' || !state.alive[peerId] || state.ready[peerId]) return
    state.ready[peerId] = true
    state.version += 1
    if (!maybeAdvanceReveal()) broadcast(true)
    return
  }

  if (msg.type === 'accuse') {
    if (state.phase !== 'day' || !state.alive[peerId] || state.vote || state.presidentVote) return
    const targetId = String(msg.targetId || '')
    if (!targetId || targetId === peerId || !state.alive[targetId]) return
    state.vote = {
      targetId,
      accusedBy: peerId,
      createdAt: Date.now(),
      votes: {},
      motions: {},
      rule: state.dayRule === 'majority' ? 'majority' : 'unanimous'
    }
    bump()
    return
  }

  if (msg.type === 'vote') {
    if (state.phase !== 'day' || !state.vote || !state.alive[peerId]) return
    if (!accusationVoters(state, state.vote).includes(peerId)) return
    if (typeof msg.guilty !== 'boolean') return
    state.vote.votes[peerId] = msg.guilty
    // A unanimous vote carries as soon as every voter has voted Guilty.
    if (effectiveAccusationRule(state, state.vote) === 'unanimous' && accusationPassed(state, state.vote)) {
      hostCompleteVote()
      return
    }
    bump()
    return
  }

  if (msg.type === 'motion') {
    if (state.phase !== 'day' || !state.vote || !state.alive[peerId]) return
    if (effectiveAccusationRule(state, state.vote) !== 'unanimous') return
    const voters = accusationVoters(state, state.vote)
    if (!voters.includes(peerId)) return
    state.vote.motions = state.vote.motions || {}
    if (msg.support) state.vote.motions[peerId] = 'majority'
    else delete state.vote.motions[peerId]
    if (motionMajorityReached(state, state.vote)) {
      state.vote.rule = 'majority'
      state.dayRule = 'majority'
    }
    bump()
    return
  }

  if (msg.type === 'suggestPresident') {
    if (state.phase !== 'day' || !state.alive[peerId] || state.vote || state.presidentVote) return
    if (state.presidentId && state.alive[state.presidentId]) return
    state.presidentVote = { suggestedBy: peerId, votes: {} }
    bump()
    return
  }

  if (msg.type === 'presidentBallot') {
    if (state.phase !== 'day' || !state.presidentVote || !state.alive[peerId]) return
    const cand = String(msg.candidateId || '')
    if (!cand || !state.alive[cand]) return
    state.presidentVote.votes[peerId] = cand
    bump()
    return
  }

  if (msg.type === 'doctorSave') {
    if (state.phase !== 'night' || !state.night || state.night.step !== 'doctor') return
    if (!state.alive[peerId] || state.roles[peerId] !== 'doctor' || state.night.doctorSaveId) return
    const targetId = String(msg.targetId || '')
    if (!targetId || !state.alive[targetId] || targetId === state.lastDoctorSaveId) return
    state.night.doctorSaveId = targetId
    state.night.step = advanceNightStep(state, 'doctor')
    markNightCountdown(state)
    state.version += 1
    resetUiForPhase()
    broadcast(true)
    playVoiceSequence(['doctor_close', ...nextNightOpenKeys(state)].filter(Boolean))
    return
  }

  if (msg.type === 'mafiaKill') {
    if (state.phase !== 'night' || !state.night || state.night.step !== 'mafia') return
    if (!state.alive[peerId] || state.roles[peerId] !== 'mafia') return
    if (currentMafiaActor(state) !== peerId) return
    if (state.night.mafiaVotes[peerId]) return
    const targetId = String(msg.targetId || '')
    if (!targetId || !state.alive[targetId] || state.roles[targetId] === 'mafia') return
    const colour = mafiaColourFor(state, peerId)
    state.night.mafiaVotes[peerId] = targetId
    state.night.mafiaIndex = (state.night.mafiaIndex || 0) + 1
    const voice = [colourCloseKey(colour)]
    const nextActor = currentMafiaActor(state)
    if (nextActor) {
      voice.push(colourOpenKey(mafiaColourFor(state, nextActor)))
    } else {
      state.night.step = advanceNightStep(state, 'mafia')
      voice.push(...nextNightOpenKeys(state))
    }
    markNightCountdown(state)
    state.version += 1
    resetUiForPhase()
    broadcast(true)
    playVoiceSequence(voice.filter(Boolean))
    return
  }

  if (msg.type === 'detectiveCheck') {
    if (state.phase !== 'night' || !state.night || state.night.step !== 'detective') return
    if (!state.alive[peerId] || state.roles[peerId] !== 'detective' || state.night.detectivePick) return
    const targetId = String(msg.targetId || '')
    if (!targetId || targetId === peerId || !state.alive[targetId]) return
    state.night.detectivePick = targetId
    if (!state.investigations[peerId]) state.investigations[peerId] = []
    state.investigations[peerId].push({
      targetId,
      isMafia: state.roles[targetId] === 'mafia',
      night: state.night.number
    })
    state.night.step = advanceNightStep(state, 'detective')
    markNightCountdown(state)
    state.version += 1
    resetUiForPhase()
    broadcast(true)
    playVoiceSequence(['detective_close'])
    return
  }

  if (msg.type === 'handshake') {
    if (state.phase !== 'handshake' || !state.handshake || !state.alive[peerId]) return
    if (state.handshake.picks[peerId]) return
    const targetId = String(msg.targetId || '')
    if (!targetId || targetId === peerId || !state.alive[targetId]) return
    state.handshake.picks[peerId] = targetId
    const result = resolveHandshake(state, state.handshake.picks)
    if (result) finalizeHandshake(result)
    else bump()
  }
}

function playerAction(msg) {
  if (!session) return
  if (session.role === 'host') applyGameIntent(session.selfId, msg)
  else session.net.sendIntent(msg, session.snap?.hostId || null)
}

/* ------------------------------------------------------------------ */
/* player networking                                                   */
/* ------------------------------------------------------------------ */

function joinRoomAsPlayer(prefill = {}) {
  const nameEl = document.getElementById('name')
  const codeEl = document.getElementById('code')
  const name = (prefill.name || nameEl?.value || '').trim().slice(0, 24) || 'Guest'
  const code = String(prefill.code || codeEl?.value || '').trim().toUpperCase()
  if (code.length < 4) { toast('Enter the room code'); return }
  saveName(name)
  const rec = loadPlayerRecord(code)
  const myPlayerId = prefill.id || rec?.id || genId()
  const params = new URLSearchParams(location.search)
  const broker = prefill.broker != null
    ? clampBroker(prefill.broker)
    : (params.get('b') != null ? clampBroker(params.get('b')) : 0)
  const fixedBroker = prefill.fixedBroker != null ? !!prefill.fixedBroker : params.get('b') != null
  const net = openRoom({ code, id: myPlayerId, broker, fixedBroker })

  configureHostAudio(false)
  session = {
    role: 'player',
    code,
    name,
    net,
    selfId: net.myId,
    broker,
    snap: null,
    you: null,
    snapAt: 0,
    joined: false,
    hostGone: false,
    full: false,
    joinSlow: false,
    joinBlocked: null,
    startedAt: Date.now(),
    lastSnapTime: 0,
    lastNudge: 0,
    netConnected: false,
    retry: null,
    ping: null,
    watch: null
  }
  savePlayerRecord(code, name, myPlayerId)
  resetUiForPhase()
  lastRenderKey = ''
  closeScanner()
  history.replaceState(null, '', '?room=' + code + (broker ? '&b=' + broker : ''))

  net.onSnap(snap => applySnapshot(snap))
  net.onEvent(evt => {
    if (!session || session.role !== 'player' || !evt) return
    if (evt.kind === 'session_ended') {
      session.hostGone = true
      render()
    } else if (evt.kind === 'room_full') {
      session.full = true
      if (session.retry) { clearInterval(session.retry); session.retry = null }
      render()
    } else if (evt.kind === 'notice') {
      if (/in progress/i.test(evt.message || '')) {
        session.joinBlocked = evt.message
        if (session.retry) { clearInterval(session.retry); session.retry = null }
        render()
      } else {
        toast(evt.message || 'That did not work.')
      }
    }
  })
  net.onIntent(() => {})
  net.onOpen(() => {
    if (!session || session.role !== 'player') return
    session.netConnected = true
    playerSayHello()
    render()
  })
  net.onClose(() => {
    if (!session || session.role !== 'player') return
    session.netConnected = false
  })

  setTimeout(playerSayHello, 400)
  session.retry = setInterval(() => {
    if (!session || session.role !== 'player' || session.hostGone || session.full) return
    if (!session.joined) playerSayHello()
  }, 2500)
  session.ping = setInterval(() => {
    if (!session || session.role !== 'player' || session.hostGone || session.full) return
    session.net.sendIntent({ type: 'ping' }, session.snap?.hostId)
  }, 4000)
  session.watch = setInterval(checkHostAlive, 1000)
  render()
}

function playerSayHello() {
  if (!session || session.role !== 'player' || session.hostGone || session.full) return
  const msg = { type: 'join', name: session.name }
  if (session.snap?.hostId) session.net.sendIntent(msg, session.snap.hostId)
  else session.net.sendIntent(msg)
}

function applySnapshot(snap) {
  if (!session || session.role !== 'player' || session.full || !snap || typeof snap !== 'object') return
  if (session.hostGone) session.hostGone = false
  const prev = session.snap
  const changedContext = !prev ||
    prev.phase !== snap.phase ||
    prev.day !== snap.day ||
    (prev.night?.number || 0) !== (snap.night?.number || 0) ||
    (prev.night?.step || null) !== (snap.night?.step || null) ||
    (prev.vote?.targetId || null) !== (snap.vote?.targetId || null) ||
    !!prev.presidentVote !== !!snap.presidentVote ||
    (prev.interlude?.playerId || null) !== (snap.interlude?.playerId || null) ||
    (prev.winner || null) !== (snap.winner || null)
  if (changedContext) resetUiForPhase()
  if (snap.you) session.you = snap.you
  const wasJoined = session.joined
  session.snap = snap
  session.snapPerf = performance.now()
  session.snapAt = performance.now()
  session.lastSnapTime = Date.now()
  session.joinSlow = false
  session.joined = Array.isArray(snap.players) && snap.players.some(p => p.id === session.selfId)
  if (wasJoined && !session.joined) playerSayHello()
  render()
}

function checkHostAlive() {
  if (!session || session.role !== 'player' || session.hostGone || session.full || session.joinBlocked) return
  if (!session.joined) {
    if (!session.joinSlow && Date.now() - session.startedAt > 12000) {
      session.joinSlow = true
      render()
    }
    return
  }
  if (document.hidden || !session.lastSnapTime) return
  const stale = Date.now() - session.lastSnapTime
  if (stale < 8000) return
  if (Date.now() - (session.lastNudge || 0) > 2500) {
    session.lastNudge = Date.now()
    playerSayHello()
  }
  if (stale > 30000) {
    session.hostGone = true
    render()
  }
}

function resumePlayer() {
  if (!session || session.role !== 'player' || session.hostGone || session.full || session.joinBlocked) return
  session.lastSnapTime = Date.now()
  session.lastNudge = Date.now()
  playerSayHello()
}

/* ------------------------------------------------------------------ */
/* leaving                                                             */
/* ------------------------------------------------------------------ */

function leaveRoom() {
  if (!session) { renderHome(); return }
  const old = session
  try {
    if (old.net) {
      if (old.role === 'host') old.net.sendEvent({ kind: 'session_ended', reason: 'host_left' })
      else old.net.sendIntent({ type: 'leave' }, old.snap?.hostId)
      const net = old.net
      setTimeout(() => { try { net.close() } catch (e) {} }, 250)
    }
  } catch (e) {}
  if (hostTimer) { clearInterval(hostTimer); hostTimer = null }
  if (old.retry) clearInterval(old.retry)
  if (old.watch) clearInterval(old.watch)
  if (old.ping) clearInterval(old.ping)
  try { if (old.role === 'player') localStorage.removeItem(playerKey(old.code)) } catch (e) {}
  session = null
  resetUiForPhase()
  lastRenderKey = ''
  history.replaceState(null, '', location.pathname)
  renderHome()
}

/* ------------------------------------------------------------------ */
/* render helpers                                                      */
/* ------------------------------------------------------------------ */

function topbarHtml(snap, label = '') {
  const inGame = snap.phase !== 'lobby'
  const chips = []
  if (label) chips.push(`<span class="chip">${esc(label)}</span>`)
  if (inGame) chips.push(`<button class="chip join-chip" type="button" data-action="show-qr" aria-label="Show room code and QR code">Room ${esc(snap.code)} · QR</button>`)
  if (inGame) chips.push(`<span class="chip soft">${snap.livingCount} alive</span>`)
  if (inGame && currentYou()?.canShowRole) {
    chips.push(`<button class="btn ghost tiny hold-role-btn" type="button" data-hold-role>🕶 Hold for role</button>`)
  }
  const showClocks = inGame && snap.gameStartedAt
  const clockNow = showClocks ? clockNowMs(snap) : 0
  const clockBar = showClocks ? `
      <div class="clock-bar" data-clock-bar aria-label="Game and round time">
        <div class="clock-item">
          <span class="clock-kicker">Game time</span>
          <span class="clock-value" data-game-clock>${fmtElapsed(clockNow - snap.gameStartedAt)}</span>
        </div>
        <div class="clock-item round">
          <span class="clock-kicker">This round</span>
          <span class="clock-value" data-round-clock>${fmtElapsed(clockNow - (snap.roundStartedAt || snap.gameStartedAt))}</span>
        </div>
      </div>` : ''
  return `
    <header class="topbar">
      <div class="brand-small"><span class="brand-mark">M</span><span class="brand-word">Mafia</span></div>
      <div class="topbar-chips">${chips.join('')}</div>
      <button class="btn ghost tiny" data-action="leave">Leave</button>
    </header>${clockBar}`
}

function roleHeroHtml(role, you, { modal = false } = {}) {
  const info = ROLE_INFO[role] || ROLE_INFO.town
  const colour = role === 'mafia' ? you?.mafiaColour : null
  const title = colour ? `${colour.name} Mafia` : info.title
  const titleClass = title.length > 9 ? ' long' : ''
  const desc = colour
    ? `You are the ${colour.name} Mafia. Stay hidden by day, and when the narrator calls "${colour.name} Mafia", open your eyes and pick someone to kill.`
    : info.desc
  const heroStyle = colour
    ? ` style="--mafia-colour:${colour.hex};--mafia-soft:${colour.soft};--mafia-bg:${colour.hex}30;border-color:${colour.hex}"`
    : ''
  let extra = ''
  if (role === 'mafia' && you?.mafiaTeam?.length) {
    extra += `
      <div class="team-list" aria-label="Your mafia team">
        ${you.mafiaTeam.map(m => {
          const c = m.colour
          const chipStyle = c ? ` style="--chip-colour:${c.hex};--chip-soft:${c.soft}"` : ''
          const cName = c ? `${c.name} Mafia` : 'Mafia'
          return `<span class="team-chip mafia-chip ${m.alive ? '' : 'dead'}"${chipStyle}><i class="colour-dot"></i>${esc(cName)} · ${esc(m.name)}${m.id === you.id ? ' (you)' : ''}${m.alive ? '' : ' · out'}</span>`
        }).join('')}
      </div>
      <p class="hint" style="color:var(--muted-light)">Mafia picks are blind: each of you chooses alone when the narrator calls your colour.</p>`
  }
  if (role === 'detective' && you?.investigations?.length) {
    extra += `
      <ul class="inv-list">
        ${you.investigations.map(r => `<li><span>Night ${r.night} · ${esc(r.targetName)}</span><span class="${r.isMafia ? 'mafia' : 'clean'}">${r.isMafia ? 'Mafia' : 'Not mafia'}</span></li>`).join('')}
      </ul>`
  }
  return `
    <div class="role-hero role-${role}${colour ? ' role-mafia-' + colour.key : ''}"${heroStyle}>
      ${rolePortraitHtml(role, colour, you?.id || '')}
      <div class="role-kicker">${info.kicker}</div>
      <div class="role-name${titleClass}">${esc(title)}</div>
      <p class="role-desc">${esc(desc)}</p>
      ${extra}
      <div class="role-rule" style="margin-top:16px;text-align:left">
        <h4>How it works</h4>
        <p>${esc(info.rule)}</p>
      </div>
      ${modal ? '<p class="hint" style="color:var(--muted-light)">Keep holding to show your role. Release to hide it.</p>' : ''}
    </div>`
}

function roleModalHtml(you) {
  return `
    <div class="role-modal" role="dialog" aria-label="Your secret role card">
      <div class="role-modal-card">
        ${roleHeroHtml(you.role, you, { modal: true })}
      </div>
    </div>`
}

function timerBannerHtml(snap) {
  const t = snap.timer
  if (!t) return ''
  const rem = Math.max(0, t.remainingMs || 0)
  const label = t.running ? 'Time left' : rem <= 0 ? 'Time is up' : 'Timer paused'
  const pct = t.totalMs ? Math.max(0, Math.min(100, (rem / t.totalMs) * 100)) : 0
  return `
    <div class="timer-banner ${t.running && rem > 0 && rem <= 10000 ? 'urgent' : ''} ${rem <= 0 ? 'done' : ''}" data-timer-banner>
      <div class="grow">
        <span class="timer-label" data-timer-label>${label}</span>
        <div class="timer-digits" data-timer-digits>${fmtSecs(rem)}</div>
        <div class="timer-track"><div class="timer-fill" data-timer-fill style="width:${pct.toFixed(1)}%"></div></div>
      </div>
      <span class="chip gold">Shared timer</span>
    </div>`
}

function playerRowsHtml(snap, { showAlive = false } = {}) {
  return snap.players.map(p => {
    const isMe = p.id === myId()
    const dead = showAlive && !p.alive
    const tags = []
    if (isMe) tags.push('<em>You</em>')
    if (p.isHost) tags.push('<em>Host</em>')
    let tagHtml = ''
    if (showAlive && dead) tagHtml += '<span class="tag dead">Out</span>'
    if (showAlive && !dead && snap.presidentId === p.id) tagHtml += '<span class="tag ready">President</span>'
    if (!p.connected) tagHtml += '<span class="tag offline">Offline</span>'
    if (snap.phase === 'reveal' && snap.readyIds.includes(p.id)) tagHtml += '<span class="tag ready">Ready</span>'
    return `
      <li class="player-row ${p.connected ? '' : 'is-offline'} ${isMe ? 'is-me' : ''} ${dead ? 'is-dead' : ''}">
        <span class="avatar ${dead ? 'dead' : ''}">${esc(initials(p.name))}</span>
        <span class="player-name">${esc(p.name)} ${tags.join(' ')}</span>
        <span class="player-tags">${tagHtml}</span>
      </li>`
  }).join('')
}

function hostBarHtml(content) {
  return `<div class="host-bar"><div class="host-label">Host controls</div>${content}</div>`
}

/* ------------------------------------------------------------------ */
/* screens: connecting / full / host gone                              */
/* ------------------------------------------------------------------ */

function renderConnecting() {
  const key = `connecting|${session.netConnected ? 'on' : 'off'}|${session.joinSlow ? 'slow' : 'fast'}|${session.joinBlocked ? 'blocked' : ''}|${session.code}`
  if (lastRenderKey === key) return
  lastRenderKey = key
  app.innerHTML = `
    <div class="screen center-screen">
      <div class="panel message-card">
        ${session.joinBlocked ? '' : '<div class="spinner" aria-hidden="true"></div>'}
        <div class="eyebrow">Room ${esc(session.code)}</div>
        <h2>${session.joinBlocked ? 'Game in progress' : (session.netConnected ? 'Finding the host...' : 'Connecting to the relay...')}</h2>
        <p>${session.joinBlocked
          ? esc(session.joinBlocked)
          : (session.joinSlow
            ? 'Still looking for this room. Check the code, or ask the host to show the QR again.'
            : 'Your phone is joining the room. This usually takes a moment.')}</p>
        <button class="btn ghost on-paper" data-action="leave" style="border-color:var(--line);color:var(--ink)">${session.joinBlocked ? 'Back to home' : 'Cancel'}</button>
      </div>
    </div>`
}

function renderFull() {
  const key = 'full'
  if (lastRenderKey === key) return
  lastRenderKey = key
  app.innerHTML = `
    <div class="screen center-screen">
      <div class="panel message-card">
        <div class="eyebrow">Room full</div>
        <h2>This room is full</h2>
        <p>The game holds up to ${session.snap?.maxPlayers || MAX_PLAYERS} players. Ask the host before trying again.</p>
        <button class="btn ghost on-paper" data-action="leave" style="border-color:var(--line);color:var(--ink)">Back to home</button>
      </div>
    </div>`
}

function renderHostGone() {
  const key = 'hostgone'
  if (lastRenderKey === key) return
  lastRenderKey = key
  app.innerHTML = `
    <div class="screen center-screen">
      <div class="panel message-card">
        <div class="eyebrow">Session ended</div>
        <h2>The host left</h2>
        <p>The host closed the room, so this game has ended. Start or join a new room when everyone is ready.</p>
        <button class="btn primary" data-action="leave">Back to home</button>
      </div>
    </div>`
}

/* ------------------------------------------------------------------ */
/* screens: lobby                                                      */
/* ------------------------------------------------------------------ */

function renderLobby(snap, you) {
  const host = isHostDevice()
  const connectedCount = snap.players.filter(p => p.connected).length
  const rawSettings = snap.settings
  const maxMafia = Math.max(1, maxMafiaFor(connectedCount, rawSettings.doctor, rawSettings.detective))
  const shownMafia = Math.min(rawSettings.mafiaCount, maxMafia)
  const recommendedMafia = Math.min(recommendedMafiaFor(connectedCount), maxMafia)
  const settings = { ...rawSettings, mafiaCount: shownMafia }
  const check = validateSettings(connectedCount, settings)
  const canMinus = settings.mafiaCount > 1
  const canPlus = settings.mafiaCount < maxMafia

  const settingsHtml = host ? `
    <div class="setting-row">
      <div class="setting-label">Number of mafia<small>${settings.mafiaAuto ? `Auto: ${connectedCount} ${connectedCount === 1 ? 'player' : 'players'} → ${settings.mafiaCount} mafia (1 for 4–5, 2 for 6–8, 3 for 9+)` : `Custom. Recommended now: ${recommendedMafia}`}</small></div>
      <div class="stepper">
        <button data-action="set-mafia" data-value="-1" ${canMinus ? '' : 'disabled'} aria-label="Fewer mafia">−</button>
        <b>${settings.mafiaCount}</b>
        <button data-action="set-mafia" data-value="1" ${canPlus ? '' : 'disabled'} aria-label="More mafia">+</button>
      </div>
    </div>
    ${!settings.mafiaAuto ? `<div class="row" style="justify-content:flex-end;margin-top:-4px"><button class="btn tiny ghost on-paper" data-action="auto-mafia" style="border-color:var(--line);color:var(--ink)">Use automatic count (${recommendedMafia})</button></div>` : ''}
    <div class="setting-row">
      <div class="setting-label">Doctor<small>Saves one player each night</small></div>
      <button class="toggle" type="button" data-action="toggle-doctor" aria-pressed="${settings.doctor ? 'true' : 'false'}" aria-label="Doctor role"></button>
    </div>
    <div class="setting-row">
      <div class="setting-label">Detective<small>Investigates one player each night</small></div>
      <button class="toggle" type="button" data-action="toggle-detective" aria-pressed="${settings.detective ? 'true' : 'false'}" aria-label="Detective role"></button>
    </div>
    <div style="margin-top:16px">
      <button class="btn primary big" data-action="start-game" ${check.ok ? '' : 'disabled'}>Deal roles & start</button>
      <p class="hint">${check.ok
        ? `${connectedCount} players: ${settings.mafiaCount} mafia${settings.doctor ? ', 1 doctor' : ''}${settings.detective ? ', 1 detective' : ''}, ${connectedCount - settings.mafiaCount - (settings.doctor ? 1 : 0) - (settings.detective ? 1 : 0)} townsfolk.`
        : esc(check.error || `Need at least ${MIN_PLAYERS} connected players.`)}</p>
    </div>` : `
    <div class="setting-row">
      <div class="setting-label">Mafia<small>2 for 6–8 players, 3 for 9+</small></div><span class="chip on-paper">${settings.mafiaCount}</span>
    </div>
    <div class="setting-row">
      <div class="setting-label">Doctor</div><span class="chip ${settings.doctor ? 'on-paper' : 'soft'}" style="${settings.doctor ? '' : 'color:var(--muted);border-color:var(--line)'}">${settings.doctor ? 'In play' : 'Not in play'}</span>
    </div>
    <div class="setting-row">
      <div class="setting-label">Detective</div><span class="chip ${settings.detective ? 'on-paper' : 'soft'}" style="${settings.detective ? '' : 'color:var(--muted);border-color:var(--line)'}">${settings.detective ? 'In play' : 'Not in play'}</span>
    </div>
    <div class="waiting-box">
      <span class="big-emoji" aria-hidden="true">🕶️</span>
      <b>Waiting for the host to deal roles…</b>
      <p class="hint center">The host sets the number of mafia and optional roles.</p>
    </div>`

  return `
    <div class="screen">
      <div class="phase">
        ${topbarHtml(snap, 'Lobby')}
        <div class="headline">
          <div class="eyebrow">Room ${esc(snap.code)}</div>
          <h2>Everyone in?</h2>
          <p>Phones scan the QR code or type the room code. The host starts once everyone has joined.</p>
        </div>
        <div class="lobby-grid">
          <div class="panel room-code-card">
            <div class="eyebrow">Room code</div>
            <div class="room-code">${esc(snap.code)}</div>
            ${host
              ? `<button class="qr-box" data-action="show-qr" aria-label="Show the full-size room QR code"><div id="qr" class="qr-code"></div></button>
                 <p class="lobby-note">Tap the QR code to show it full screen. Scan it with a phone camera to join.</p>`
              : `<p class="lobby-note">Share this code with anyone joining from another room.<br>You're in. Keep this screen open.</p>`}
          </div>
          <div class="panel">
            <div class="row between" style="margin-bottom:10px">
              <h3 style="margin:0">Players</h3>
              <span class="chip on-paper">${connectedCount} / ${snap.maxPlayers}</span>
            </div>
            <ul class="player-list">${playerRowsHtml(snap)}</ul>
            ${connectedCount < MIN_PLAYERS ? `<p class="hint">Mafia needs at least ${MIN_PLAYERS} players (${MIN_PLAYERS - connectedCount} more to go).</p>` : ''}
          </div>
        </div>
        <div class="panel" style="margin-top:16px">
          <div class="eyebrow" style="color:var(--muted)">Game setup</div>
          <h3 style="margin:4px 0 8px">Roles</h3>
          ${settingsHtml}
          <p class="hint">Mafia count follows the group size: 1 for 4–5 players, 2 for 6–8, 3 for 9+. The host can override it with the stepper. By default an accusation needs a unanimous vote; players can vote to switch to majority for the rest of the round, or elect a president to decide.</p>
        </div>
      </div>
    </div>`
}

/* ------------------------------------------------------------------ */
/* screens: reveal                                                     */
/* ------------------------------------------------------------------ */

function renderReveal(snap, you) {
  const host = isHostDevice()
  const allConnectedReady = snap.connectedLivingCount > 0 && snap.readyCount >= snap.connectedLivingCount
  const hero = you?.role
    ? (you.ready
      ? ''
      : roleHeroHtml(you.role, you))
    : `<div class="card-dark"><p class="hint">Waiting for your role…</p></div>`

  return `
    <div class="screen">
      <div class="phase">
        ${topbarHtml(snap, 'Secret roles')}
        <div class="headline">
          <div class="eyebrow">Keep it to yourself</div>
          <h2>Look at your role. Then get ready.</h2>
          <p>Each phone shows only its owner's role. When everyone is ready, the first day begins automatically.</p>
        </div>
        ${hero}
        ${you?.role ? (you.ready
          ? `<div class="submitted-box">✓ You're ready. Your role is hidden.<div style="margin-top:12px"><button class="btn ghost tiny hold-role-btn" type="button" data-hold-role>🕶 Hold to view role</button></div></div>`
          : `<button class="btn primary big" data-action="ready">I've seen my role · Ready</button>`) : ''}
        <p class="ready-line">${snap.readyCount} of ${snap.revealTotal} connected players ready${snap.readyCount < snap.livingCount ? ` · ${snap.livingCount - snap.readyCount} not ready yet` : ''}</p>
        ${host ? hostBarHtml(`
          <div class="row between" style="margin-bottom:10px">
            <span class="hint" style="margin:0">Day starts automatically when every connected player is ready.</span>
          </div>
          <div class="host-actions">
            <button class="btn gold" data-action="host-start-day">Start daytime ${allConnectedReady ? 'now' : 'anyway'}</button>
          </div>`) : ''}
      </div>
    </div>`
}

/* ------------------------------------------------------------------ */
/* screens: day                                                        */
/* ------------------------------------------------------------------ */

function renderDeadBanner(you, title = "You're out of the game", text = 'You can still watch the game. Show your role card if the group asks.') {
  return `
    <div class="dead-banner">
      <div class="eyebrow">Spectator</div>
      <h2>${esc(title)}</h2>
      <p>${esc(text)}</p>
      <button class="btn gold big hold-role-btn" type="button" data-hold-role>Hold to show my role card</button>
    </div>`
}

function renderVoteCard(snap, you) {
  const v = snap.vote
  const eligible = you.isAlive && v.voters.includes(you.id)
  const myVote = you.vote?.my
  const isAccused = you.id === v.targetId
  let ruleText = ''
  if (v.rule === 'unanimous') ruleText = 'Unanimous vote: every voter must choose Guilty. The accused does not vote. It carries automatically once every voter has voted Guilty.'
  else if (v.rule === 'majority') ruleText = 'Majority vote: more than half of the voters must choose Guilty. This rule stays for the rest of this round.'
  else {
    const pres = snap.presidentName || 'The president'
    ruleText = `${pres} is the president and decides this accusation alone.`
  }
  const needGuilty = v.rule === 'majority' ? Math.floor(v.voters.length / 2) + 1 : v.voters.length

  const voterRows = v.voters.map(id => {
    const p = snap.players.find(x => x.id === id)
    const name = p?.name || 'Player'
    const val = v.votes[id]
    const stateHtml = typeof val === 'boolean'
      ? `<span class="vote-state ${val ? 'yes' : 'no'}">${val ? 'Guilty' : 'Innocent'}</span>`
      : '<span class="vote-state wait">Not voted yet</span>'
    return `
      <li class="voter-row">
        <span class="avatar" style="width:26px;height:26px;font-size:.64rem">${esc(initials(name))}</span>
        <span>${esc(name)}${id === you.id ? ' <em style="font-style:normal;color:var(--gold-soft);font-size:.7rem">You</em>' : ''}${snap.presidentId === id ? ' · President' : ''}</span>
        ${stateHtml}
      </li>`
  }).join('')

  let controls = ''
  if (eligible && v.rule !== 'president' || (v.rule === 'president' && eligible)) {
    const canVote = eligible
    controls = `
      <div class="my-vote-btns">
        <button class="btn vote-yes ${myVote === true ? 'chosen' : ''}" data-action="cast-vote" data-value="1">${canVote ? 'Guilty' : 'Guilty'}</button>
        <button class="btn vote-no ${myVote === false ? 'chosen' : ''}" data-action="cast-vote" data-value="0">Innocent</button>
      </div>
      <p class="hint" style="margin-top:-2px">${myVote == null
        ? (v.rule === 'unanimous' ? 'Tap to cast your vote. A unanimous vote carries automatically once everyone votes Guilty.' : 'Tap to cast your vote. You can change it until the host completes the vote.')
        : 'Tap the other option to change your vote.'}</p>`
  } else if (isAccused) {
    controls = `<div class="result-flash">You're the one on trial. Make your case — everyone else is voting.</div>`
  } else if (v.rule === 'president' && !you.isAlive && eligible === false) {
    controls = ''
  } else if (!you.isAlive) {
    controls = `<p class="hint" style="color:var(--muted-light)">Spectators can watch the vote but cannot cast one.</p>`
  }

  let motionHtml = ''
  if (v.rule === 'unanimous') {
    const backed = !!you.vote?.motion && eligible
    const supNames = v.motionSupporters.map(id => snap.players.find(p => p.id === id)?.name || 'Player')
    motionHtml = `
      <div class="motion-box">
        <p>A unanimous vote needs everyone to agree. Players can vote to switch this round to a majority vote instead. The change then lasts until the round ends.</p>
        <div class="motion-row">
          ${eligible
            ? `<button class="motion-btn ${backed ? 'active' : ''}" data-action="toggle-motion">${backed ? '✓ You back a majority vote' : 'Vote to switch to majority'}</button>`
            : ''}
          <span class="hint" style="margin:0">${supNames.length ? `${v.motionSupporters.length} of ${v.voters.length} back it · need ${v.motionNeeded}` : `Needs ${v.motionNeeded} of ${v.voters.length} voters`}</span>
        </div>
      </div>`
  }

  const passedHtml = v.passed ? `<div class="result-flash clean-result" style="margin-bottom:12px">${v.rule === 'unanimous' ? '✓ Everyone voted Guilty. The accusation carries.' : '✓ Enough votes. The host can now complete the vote.'}</div>` : ''

  return `
    <div class="vote-card accusation">
      <div class="eyebrow" style="color:var(--muted-light)">Accusation vote</div>
      <div class="vote-title"><span class="accused">${esc(v.targetName)}</span> is accused of being mafia</div>
      <div class="vote-sub">Accused by ${esc(v.accusedByName)}. ${esc(ruleText)}</div>
      <div class="vote-progress">
        <span class="chip outline">${v.votedCount} / ${v.voters.length} voted</span>
        <span class="chip ${v.passed ? 'gold' : 'outline'}">${v.guiltyCount} guilty${v.rule === 'president' ? '' : ` · need ${needGuilty}`}</span>
        ${v.rule === 'president' ? `<span class="chip outline">President decides</span>` : ''}
      </div>
      ${passedHtml}
      ${controls}
      <ul class="voter-list">${voterRows}</ul>
      ${motionHtml}
    </div>`
}

function renderPresidentVoteCard(snap, you) {
  const pv = snap.presidentVote
  const living = snap.livingIds
  const myVote = you.presidentVote?.my || null
  const candidates = living.map(id => {
    const p = snap.players.find(x => x.id === id)
    return { id, name: p?.name || 'Player', count: pv.tally[id] || 0 }
  }).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))

  const rows = candidates.map(c => {
    const pct = living.length ? Math.round((c.count / living.length) * 100) : 0
    const isLeader = pv.leaderId === c.id
    return `
      <div class="candidate-row">
        <span style="min-width:96px">${esc(c.name)}${c.id === you.id ? ' <em style="font-style:normal;color:var(--gold-soft);font-size:.7rem">You</em>' : ''}${isLeader ? ' 👑' : ''}</span>
        <span class="bar"><i style="width:${pct}%"></i></span>
        <span class="count">${c.count}</span>
      </div>`
  }).join('')

  const choose = you.isAlive ? `
    <div class="ballot-grid">
      ${living.map(id => {
        const p = snap.players.find(x => x.id === id)
        const name = p?.name || 'Player'
        return `<button class="target-btn ${myVote === id ? 'selected' : ''}" data-action="president-vote" data-value="${esc(id)}">${esc(name)}${id === you.id ? '<small>Yourself</small>' : ''}</button>`
      }).join('')}
    </div>
    <p class="hint" style="margin-top:-2px">Tap your choice. You can change it until the host completes the election.</p>` : `<p class="hint" style="color:var(--muted-light)">Spectators can watch the election but cannot vote.</p>`

  return `
    <div class="vote-card">
      <div class="eyebrow" style="color:var(--muted-light)">President election</div>
      <div class="vote-title">Vote for a president</div>
      <div class="vote-sub">Suggested by ${esc(pv.suggestedByName)}. The elected president decides accusations on their own. One player needs ${pv.needed} of ${pv.total} votes to win.</div>
      <div class="vote-progress">
        <span class="chip outline">${pv.votedCount} / ${pv.total} voted</span>
        <span class="chip ${pv.leaderId ? 'gold' : 'outline'}">${pv.leaderId ? `${esc(snap.players.find(p => p.id === pv.leaderId)?.name || 'A player')} leads` : `Need ${pv.needed} for one player`}</span>
      </div>
      ${choose}
      <div class="candidate-list">${rows}</div>
    </div>`
}

function renderDay(snap, you) {
  const host = isHostDevice()
  const alive = you.isAlive

  let timerHost = ''
  if (host) {
    const t = snap.timer
    timerHost = `
      <div class="card-dark host-timer">
        <div class="host-label">Host · shared timer</div>
        <div class="host-timer-chips">
          ${TIMER_OPTIONS.map(o => `<button class="btn tiny ${t && t.totalMs === o.ms ? 'gold' : 'dark'}" data-action="host-timer-start" data-value="${o.ms}">${o.label}</button>`).join('')}
        </div>
        <div class="host-actions">
          ${t ? `<button class="btn tiny ghost" data-action="host-timer-pause">${t.running ? 'Pause timer' : (t.remainingMs > 0 ? 'Resume timer' : 'Time is up')}</button>
                 <button class="btn tiny ghost" data-action="host-timer-clear">Clear timer</button>` : '<span class="hint" style="margin:0">Pick a length to start a countdown everyone can see.</span>'}
        </div>
      </div>`
  }

  let openCard = ''
  if (snap.vote) openCard = renderVoteCard(snap, you)
  else if (snap.presidentVote) openCard = renderPresidentVoteCard(snap, you)

  let dayActions = ''
  if (alive && !snap.vote && !snap.presidentVote) {
    dayActions = `
      <div class="card-dark">
        <h3>Your move</h3>
        <div class="btn-stack">
          <button class="btn primary big" data-action="open-accuse">Accuse someone of being mafia</button>
          ${you.canSuggestPresident ? `<button class="btn ghost big" data-action="suggest-president">Suggest a vote for president</button>` : ''}
        </div>
        <p class="hint">${you.canSuggestPresident
          ? (snap.dayRule === 'majority'
            ? 'This round uses majority voting. An accusation opens a vote; or suggest electing a president to decide accusations alone.'
            : 'An accusation opens a vote. A unanimous vote is the default; players can vote to switch this round to majority. Or suggest electing a president to decide accusations alone.')
          : 'An accusation opens a vote. The current president will decide accusations alone.'}</p>
      </div>`
  }

  const accuseModal = ui.accuseOpen && alive ? (() => {
    const targets = snap.livingIds.filter(id => id !== you.id).map(id => {
      const p = snap.players.find(x => x.id === id)
      return { id, name: p?.name || 'Player' }
    })
    return `
      <div class="accuse-modal" data-action="cancel-accuse" role="dialog" aria-label="Accuse someone">
        <div class="accuse-card">
          <div class="eyebrow" style="text-align:left">Accusation</div>
          <h2 style="font-family:var(--serif);margin:4px 0 4px;font-size:clamp(1.6rem,6vw,2rem);line-height:1.15">Who do you accuse?</h2>
          <p class="hint" style="color:var(--muted-light);margin-bottom:12px">Pick the player you think is mafia. Everyone except the accused will then vote.</p>
          <div class="ballot-grid">
            ${targets.map(t => `<button class="target-btn danger ${ui.accusePick === t.id ? 'selected' : ''}" data-action="pick-accuse" data-value="${esc(t.id)}">${esc(t.name)}</button>`).join('')}
          </div>
          <div class="row" style="justify-content:flex-end">
            <button class="btn ghost" data-action="cancel-accuse">Cancel</button>
            <button class="btn primary" data-action="confirm-accuse" ${ui.accusePick ? '' : 'disabled'}>Accuse ${ui.accusePick ? esc(targets.find(t => t.id === ui.accusePick)?.name || 'them') : 'someone'}</button>
          </div>
        </div>
      </div>`
  })() : ''

  let hostDay = ''
  if (host) {
    let voteBtns = ''
    if (snap.vote) {
      const autoUnanimous = snap.vote.rule === 'unanimous'
      voteBtns = `
        <div class="host-actions">
          ${autoUnanimous ? '' : `<button class="btn gold" data-action="host-complete-vote" ${snap.vote.passed ? '' : 'disabled'}>Complete voting & eliminate</button>`}
          <button class="btn ghost" data-action="host-cancel-vote">Close vote without elimination</button>
        </div>
        <p class="hint">${autoUnanimous
          ? `${snap.vote.votedCount} of ${snap.vote.voters.length} voted. Unanimous votes go through automatically once every voter votes Guilty.`
          : (snap.vote.passed ? `${esc(snap.vote.targetName)} will be eliminated. Their phone will then let them show their role card.` : 'The button unlocks once there are enough votes for the current rule.')}</p>`
    } else if (snap.presidentVote) {
      voteBtns = `
        <div class="host-actions">
          <button class="btn gold" data-action="host-complete-president" ${snap.presidentVote.leaderId ? '' : 'disabled'}>Complete election</button>
          <button class="btn ghost" data-action="host-cancel-president">Cancel election</button>
        </div>
        <p class="hint">${snap.presidentVote.leaderId ? `${esc(snap.players.find(p => p.id === snap.presidentVote.leaderId)?.name || 'A player')} has a majority and becomes president.` : 'Unlocks when one player has more than half of all living players.'}</p>`
    } else {
      voteBtns = `<p class="hint">Start the night when the discussion is done. You can also run the shared timer above.</p>`
    }
    hostDay = hostBarHtml(`
      ${voteBtns}
      <div class="host-actions" style="margin-top:10px">
        <button class="btn dark" data-action="host-start-night" ${snap.vote || snap.presidentVote ? 'disabled' : ''}>End day → Start night</button>
      </div>`)
  }

  return `
    <div class="screen">
      <div class="phase">
        ${topbarHtml(snap, `Day ${snap.day}`)}
        <div class="headline">
          <div class="eyebrow">Daytime</div>
          <h2>${alive ? 'Talk, accuse, decide.' : 'The town carries on without you.'}</h2>
          <p>${alive ? 'Discuss out loud. When someone is accused, the vote opens on every phone.' : 'You are out, but you can watch the debate and the votes.'}</p>
        </div>
        ${!alive ? renderDeadBanner(you, "You're out of the game", 'You can still watch the day unfold. Show your role card if the group asks.') : ''}
        ${timerBannerHtml(snap)}
        ${snap.presidentName ? `<div class="president-banner">👑 <span>President: <b>${esc(snap.presidentName)}</b>${snap.presidentId === you.id ? ' (you)' : ''}${snap.vote && snap.vote.targetId === snap.presidentId ? ' is on trial — everyone else votes on this accusation.' : ' decides accusations alone.'}</span></div>` : ''}
        ${timerHost}
        ${openCard}
        ${dayActions}
        ${!openCard ? `<div class="card-dark" style="padding:12px 16px"><div class="row between"><span class="hint" style="margin:0">${snap.livingCount} players still alive · ${snap.dayRule === 'majority' ? 'Majority voting this round' : 'Unanimous voting this round'}</span><button class="btn ghost tiny hold-role-btn" type="button" data-hold-role>🕶 Hold to check role</button></div></div>` : ''}
        ${hostDay}
        ${accuseModal}
      </div>
    </div>`
}

/* ------------------------------------------------------------------ */
/* screens: day result                                                 */
/* ------------------------------------------------------------------ */

function renderDayResult(snap, you) {
  const host = isHostDevice()
  const inter = snap.interlude || {}
  const isEliminated = inter.playerId && you.id === inter.playerId
  return `
    <div class="screen">
      <div class="phase">
        ${topbarHtml(snap, 'Day result')}
        <div class="result-card voted-out">
          <div class="result-icon" aria-hidden="true">🗳️</div>
          <div class="eyebrow">The vote is complete</div>
          <h2><span>${esc(inter.name || 'A player')}</span> was voted out.</h2>
          <p>Ask them to show their role card on their phone so everyone can see what they were.</p>
        </div>
        ${isEliminated ? `
          <div class="dead-banner">
            <div class="eyebrow">You were eliminated</div>
            <h2>Show your role card</h2>
            <p>Press and hold below, then flip your phone around so the group can see your role. Release to hide it.</p>
            <button class="btn gold big hold-role-btn" type="button" data-hold-role>Hold to show my role card</button>
          </div>` : ''}
        ${host ? hostBarHtml(`
          <div class="host-actions">
            <button class="btn gold" data-action="host-continue">Continue</button>
          </div>
          <p class="hint">Continue once ${esc(inter.name || 'the eliminated player')} has shown their role. The game then checks for a winner or moves into the night.</p>`) : `<p class="hint center">Waiting for the host to continue…</p>`}
      </div>
    </div>`
}

/* ------------------------------------------------------------------ */
/* screens: night                                                      */
/* ------------------------------------------------------------------ */

function targetGridHtml(targets, selected, action, { danger = false } = {}) {
  if (!targets.length) return '<p class="hint">No valid targets right now.</p>'
  return `
    <div class="ballot-grid">
      ${targets.map(t => `<button class="target-btn ${danger ? 'danger' : ''} ${selected === t.id ? 'selected' : ''}" data-action="${action}" data-value="${esc(t.id)}">${esc(t.name)}${t.id === myId() ? '<small>Yourself</small>' : ''}</button>`).join('')}
    </div>`
}

function renderNightActionHtml(snap, you) {
  if (!you.isAlive || !you.night) return ''
  const n = you.night
  const role = n.role
  const step = snap.night.step

  if (role === 'doctor') {
    if (step === 'doctor' && !n.save) {
      const selected = ui.doctorPick
      const names = n.targets.map(id => ({ id, name: snap.players.find(p => p.id === id)?.name || 'Player' }))
      return `
        <div class="card-dark">
          <div class="eyebrow" style="color:var(--teal)">Doctor · your move</div>
          <h3 style="font-family:var(--serif);font-size:1.5rem;margin:6px 0 6px">Who do you protect tonight?</h3>
          <p class="hint" style="margin:0 0 12px">You can save yourself, but not the same player two nights in a row.</p>
          ${targetGridHtml(names, selected, 'doctor-pick')}
          <div class="row" style="justify-content:flex-end">
            <button class="btn gold" data-action="confirm-doctor" ${selected ? '' : 'disabled'}>Protect ${selected ? esc(names.find(x => x.id === selected)?.name || 'them') : 'someone'}</button>
          </div>
        </div>`
    }
    if (n.save) {
      return `<div class="result-flash clean-result">🩺 You protected <b>${esc(n.save.name)}</b> tonight.${step === 'resolve' ? ' Wait for the night to resolve.' : ''}</div>`
    }
    return `<div class="night-wait"><strong>Night has fallen.</strong><span>Wait for your turn.</span></div>`
  }

  if (role === 'mafia') {
    const colour = n.colour || { key: 'blue', name: 'Blue', hex: '#5b9dff', soft: '#cfe2ff' }
    const cardStyle = `--mafia-colour:${colour.hex};--mafia-soft:${colour.soft};--mafia-bg:${colour.hex}20`
    const teamLine = (you.mafiaTeam || []).map(m => {
      const c = m.colour
      const chipStyle = c ? ` style="--chip-colour:${c.hex};--chip-soft:${c.soft}"` : ''
      const cName = c ? `${c.name} Mafia` : 'Mafia'
      return `<span class="team-chip mafia-chip ${m.alive ? '' : 'dead'}"${chipStyle}><i class="colour-dot"></i>${esc(cName)} · ${esc(m.name)}${m.id === you.id ? ' (you)' : ''}${m.alive ? '' : ' · out'}</span>`
    }).join('')
    if (step === 'mafia' && n.isTurn) {
      const names = n.targets.map(id => ({ id, name: snap.players.find(p => p.id === id)?.name || 'Player' }))
      const selected = ui.mafiaPick || null
      return `
        <div class="card-dark mafia-action-card" style="${cardStyle}">
          <div class="eyebrow" style="color:${colour.soft}">${esc(colour.name)} Mafia · your turn</div>
          <h3 style="font-family:var(--serif);font-size:1.5rem;margin:6px 0 6px">Open your eyes. Who do you want to kill?</h3>
          <p class="hint" style="margin:0 0 10px">Pick one living townsperson. Your choice is blind: you will not see the other mafia's picks, and they will not see yours.</p>
          <div class="team-list" style="justify-content:flex-start;margin:0 0 10px">${teamLine}</div>
          ${targetGridHtml(names, selected, 'mafia-pick', { danger: true })}
          <div class="row" style="justify-content:flex-end;margin-bottom:4px">
            <button class="btn primary" data-action="confirm-mafia" ${selected ? '' : 'disabled'}>${selected ? `Kill ${esc(names.find(x => x.id === selected)?.name || 'them')}` : 'Select a target'}</button>
          </div>
          <p class="hint" style="margin:8px 0 0">When you confirm, your hand is locked and you close your eyes.</p>
        </div>`
    }
    if (n.myVote) {
      return `
        <div class="card-dark mafia-action-card" style="${cardStyle}">
          <div class="eyebrow" style="color:${colour.soft}">${esc(colour.name)} Mafia</div>
          <h3 style="font-family:var(--serif);font-size:1.4rem;margin:6px 0 8px">${step === 'resolve' ? 'Waiting for the night to resolve…' : 'Choice locked. Close your eyes.'}</h3>
          <p class="hint" style="margin:0 0 10px">You chose <b style="color:var(--mafia-soft)">${esc(n.myVoteName || 'a target')}</b>.${step === 'mafia' ? ' Keep your eyes closed while the other mafia are called.' : ''}</p>
          <div class="team-list" style="justify-content:flex-start;margin:0">${teamLine}</div>
        </div>`
    }
    if (step === 'mafia' || step === 'doctor') {
      return `
        <div class="card-dark mafia-action-card" style="${cardStyle}">
          <div class="eyebrow" style="color:${colour.soft}">${esc(colour.name)} Mafia</div>
          <h3 style="font-family:var(--serif);font-size:1.4rem;margin:6px 0 8px">Keep your eyes closed.</h3>
          <p class="hint" style="margin:0 0 10px">${step === 'doctor' ? 'Night has fallen. ' : ''}Wait until the narrator calls <b style="color:var(--mafia-soft)">${esc(colour.name)} Mafia</b>.</p>
          <div class="team-list" style="justify-content:flex-start;margin:0">${teamLine}</div>
        </div>`
    }
    return `
      <div class="card-dark mafia-action-card" style="${cardStyle}">
        <div class="eyebrow" style="color:${colour.soft}">${esc(colour.name)} Mafia</div>
        <h3 style="font-family:var(--serif);font-size:1.4rem;margin:6px 0 8px">${step === 'resolve' ? 'Waiting for the night to resolve…' : 'The night moves on without you.'}</h3>
        <p class="hint" style="margin:0 0 10px">You did not pick a target this night.</p>
        <div class="team-list" style="justify-content:flex-start;margin:0">${teamLine}</div>
      </div>`
  }

  if (role === 'detective') {
    const history = (you.investigations || []).length ? `
      <div class="eyebrow" style="color:var(--muted-light);margin:16px 0 6px">Your investigation notes</div>
      <ul class="inv-list" style="margin:0">
        ${you.investigations.map(r => `<li><span>Night ${r.night} · ${esc(r.targetName)}</span><span class="${r.isMafia ? 'mafia' : 'clean'}">${r.isMafia ? 'Mafia' : 'Not mafia'}</span></li>`).join('')}
      </ul>` : ''
    if (n.result) {
      return `
        <div class="result-flash ${n.result.isMafia ? 'mafia-result' : 'clean-result'}">
          <span>🔎 Investigation result for ${esc(n.result.targetName)}</span>
          <span class="big">${n.result.isMafia ? 'MAFIA' : 'Not mafia'}</span>
        </div>
        ${history}`
    }
    if (step === 'detective') {
      const names = n.targets.map(id => ({ id, name: snap.players.find(p => p.id === id)?.name || 'Player' }))
      const selected = ui.detectivePick
      return `
        <div class="card-dark" style="border-color:rgba(220,169,75,.45)">
          <div class="eyebrow" style="color:var(--gold-soft)">Detective · your move</div>
          <h3 style="font-family:var(--serif);font-size:1.5rem;margin:6px 0 6px">Who do you investigate?</h3>
          <p class="hint" style="margin:0 0 12px">Pick any other living player. You'll learn privately whether they are mafia.</p>
          ${targetGridHtml(names, selected, 'detective-pick')}
          <div class="row" style="justify-content:flex-end">
            <button class="btn gold" data-action="confirm-detective" ${selected ? '' : 'disabled'}>Investigate ${selected ? esc(names.find(x => x.id === selected)?.name || 'them') : 'someone'}</button>
          </div>
        </div>`
    }
    return `<div class="night-wait"><strong>Night has fallen.</strong><span>Wait for your turn, detective.</span>${history}</div>`
  }

  return `<div class="night-wait"><strong>Close your eyes.</strong><span>The night unfolds on the other phones. Stay quiet and wait for morning.</span><div class="eyes-note">You are a townsperson — no night action.</div></div>`
}

function renderNight(snap, you) {
  const host = isHostDevice()
  const n = snap.night
  const stepTitles = {
    doctor: 'The doctor wakes.',
    mafia: 'The mafia wakes.',
    detective: 'The detective wakes.',
    resolve: 'The night is nearly over.'
  }
  const progress = []
  if (snap.settings.doctor) progress.push(`<span class="chip ${n.doctorDone ? 'gold' : 'outline'}">Doctor ${n.doctorDone ? '✓' : '…'}</span>`)
  progress.push(`<span class="chip ${n.mafiaTotal > 0 && n.mafiaVoted >= n.mafiaTotal ? 'gold' : 'outline'}">Mafia picks ${n.mafiaVoted} / ${n.mafiaTotal}</span>`)
  if (snap.settings.detective) progress.push(`<span class="chip ${n.detectiveDone ? 'gold' : 'outline'}">Detective ${n.detectiveDone ? '✓' : '…'}</span>`)

  let hostNight = ''
  if (host) {
    let actionBtn = ''
    if (n.step === 'resolve') {
      actionBtn = `<button class="btn gold" data-action="host-resolve-night">Resolve now</button>`
    } else if (n.step === 'mafia') {
      actionBtn = `<button class="btn dark" data-action="host-next-step">${n.mafiaVoted > 0 ? 'Skip remaining mafia' : 'Skip mafia'}</button>`
    } else if (n.step === 'doctor') {
      actionBtn = `<button class="btn dark" data-action="host-next-step">Skip doctor</button>`
    } else if (n.step === 'detective') {
      actionBtn = `<button class="btn dark" data-action="host-next-step">Skip detective</button>`
    }
    hostNight = hostBarHtml(`
      <div class="host-actions">${actionBtn}</div>
      <p class="hint">Night choices stay private on each player's phone — even the host does not see who saved or killed whom. The narrator speaks from this device, so keep it unmuted and nearby. Only skip when the active role is offline or cannot act. ${n.step === 'resolve' ? 'Morning starts automatically when the countdown ends, so nobody needs to touch the host phone with their eyes closed.' : ''}</p>`)
  }

  let deadOrAction = ''
  if (!you.isAlive) {
    deadOrAction = renderDeadBanner(you, 'The town sleeps without you', 'You were eliminated. Stay quiet and wait for the morning news.')
  } else {
    deadOrAction = renderNightActionHtml(snap, you)
  }

  return `
    <div class="screen">
      <div class="phase">
        ${topbarHtml(snap, `Night ${snap.nightCount}`)}
        <div style="text-align:center;margin:6px 0 16px">
          <div class="moon-dial" aria-hidden="true"></div>
          <div class="headline" style="margin:0">
            <div class="eyebrow">Nighttime · day ${snap.day}</div>
            <h2>${esc(stepTitles[n.step] || 'Night falls.')}</h2>
            <p>${n.step === 'resolve' ? 'All night actions are in. Keep your eyes closed until the narrator calls morning.' : 'Actions are private. Watch your own phone and stay quiet.'}</p>
          </div>
        </div>
        <div class="narrator-banner" aria-live="polite">
          <span class="narrator-mark" aria-hidden="true">🔊</span>
          <div><div class="eyebrow">Narrator</div><div class="narrator-line">${esc(n.voiceText || 'Close your eyes.')}</div></div>
        </div>
        ${n.step === 'resolve' ? `
          <div class="night-countdown" data-night-countdown aria-live="polite">
            <div class="eyebrow">Night ending</div>
            <div class="night-countdown-digits" data-night-countdown-digits>Morning in ${n.resolveSeconds ?? 0}s</div>
            <p>Keep your eyes closed. Everyone opens their eyes when the narrator calls dawn.</p>
          </div>` : ''}
        <div class="vote-progress" style="justify-content:center;margin-bottom:14px">${progress.join('')}</div>
        ${deadOrAction}
        ${hostNight}
      </div>
    </div>`
}

/* ------------------------------------------------------------------ */
/* screens: night result                                               */
/* ------------------------------------------------------------------ */

function renderNightResult(snap, you) {
  const host = isHostDevice()
  const inter = snap.interlude || {}
  const killedId = inter.playerId || null
  const isKilled = killedId && you.id === killedId
  return `
    <div class="screen">
      <div class="phase">
        ${topbarHtml(snap, 'Morning')}
        ${killedId ? `
          <div class="result-card killed">
            <div class="result-icon" aria-hidden="true">🕯️</div>
            <div class="eyebrow">Morning comes</div>
            <h2><span>${esc(inter.name || 'A player')}</span> was killed last night.</h2>
            <p>Ask them to show their role card on their phone so everyone can see what they were.</p>
          </div>` : `
          <div class="result-card quiet">
            <div class="result-icon" aria-hidden="true">🌤️</div>
            <div class="eyebrow">Morning comes</div>
            <h2>No one died last night.</h2>
            <p>The doctor may have saved the target, or the mafia could not agree on a kill.</p>
          </div>`}
        ${isKilled ? `
          <div class="dead-banner">
            <div class="eyebrow">You were killed</div>
            <h2>Show your role card</h2>
            <p>Press and hold below, then flip your phone around so the group can see your role. Release to hide it.</p>
            <button class="btn gold big hold-role-btn" type="button" data-hold-role>Hold to show my role card</button>
          </div>` : ''}
        ${host ? hostBarHtml(`
          <div class="host-actions">
            <button class="btn gold" data-action="host-continue">Continue</button>
          </div>
          <p class="hint">Continue once ${killedId ? esc(inter.name || 'the killed player') + ' has shown their role' : 'everyone is ready'}. The game then checks the win conditions or starts the next day.</p>`) : `<p class="hint center">Waiting for the host to continue…</p>`}
      </div>
    </div>`
}

/* ------------------------------------------------------------------ */
/* screens: final handshake                                            */
/* ------------------------------------------------------------------ */

function renderHandshake(snap, you) {
  const host = isHostDevice()
  const hs = snap.handshake || { living: [], submittedIds: [], total: 4, mafiaCount: 2, civilianCount: 2 }
  const civiliansCount = hs.civilianCount ?? 2
  const mafiaCount = hs.mafiaCount ?? 2
  const alive = you.isAlive && !!you.handshake
  const submittedIds = hs.submittedIds || []

  const handChips = hs.living.map(p => {
    const done = submittedIds.includes(p.id)
    return `<span class="hand-chip ${done ? 'done' : ''}">${esc(p.name)}${p.id === you.id ? ' (you)' : ''}${done ? ' ✓' : ' …'}</span>`
  }).join('')

  let body = ''
  if (alive) {
    if (you.handshake.pick) {
      const pickedName = hs.living.find(p => p.id === you.handshake.pick)?.name || 'someone'
      body = `
        <div class="submitted-box" style="margin-bottom:12px">🤝 You reached for <b>${esc(pickedName)}</b>. Hands are sealed.</div>
        <p class="hint center">Waiting for the others. The round ends as soon as it is decided.</p>`
    } else {
      const targets = you.handshake.targets
      const selected = ui.handshakePick
      body = `
        <div class="handshake-grid">
          ${targets.map(t => `<button class="handshake-pick ${selected === t.id ? 'selected' : ''}" data-action="handshake-pick" data-value="${esc(t.id)}">🤝 ${esc(t.name)}</button>`).join('')}
        </div>
        <button class="btn primary big" data-action="submit-handshake" ${selected ? '' : 'disabled'}>${selected ? `Shake hands with ${esc(targets.find(t => t.id === selected)?.name || 'them')} & submit` : 'Pick someone to shake hands with'}</button>
        <p class="hint center">Choose carefully. Once you submit, you cannot change your hand.</p>`
    }
  } else {
    body = `<div class="night-wait"><strong>The final ${hs.total} are deciding.</strong><span>Each living player is choosing someone to shake hands with. Watch the status below.</span></div>`
  }

  return `
    <div class="screen">
      <div class="phase">
        ${topbarHtml(snap, 'Final round')}
        <div class="handshake-card">
          <div class="eyebrow" style="color:var(--gold-soft)">${civiliansCount} civilians · ${mafiaCount} mafia</div>
          <h2>Find a civilian. Shake their hand.</h2>
          <p>The two civilians must both choose each other and submit. If both do, the civilians win on the spot. If a civilian reaches for a mafia, the mafia win immediately.</p>
          <div class="waiting-hands">${handChips}</div>
        </div>
        ${body}
        ${host ? hostBarHtml(`
          <div class="host-actions">
            <button class="btn ghost" data-action="host-resolve-handshake">Resolve now</button>
          </div>
          <p class="hint">The round resolves automatically when both civilians have chosen. Only use Resolve now if a living player is offline and cannot submit — missing hands count against the civilians.</p>`) : ''}
      </div>
    </div>`
}

/* ------------------------------------------------------------------ */
/* screens: game over                                                  */
/* ------------------------------------------------------------------ */

function renderGameover(snap, you) {
  const host = isHostDevice()
  const townWin = snap.winner === 'town'
  const reveal = snap.roleReveal || []
  const hs = snap.handshakeReveal
  const aliveIds = snap.livingIds || []
  let hsHtml = ''
  if (hs && hs.picks && Object.keys(hs.picks).length) {
    const rows = aliveIds.map(id => {
      const p = snap.players.find(x => x.id === id)
      const name = p?.name || 'Player'
      const pick = hs.picks[id]
      const pickName = pick ? (snap.players.find(x => x.id === pick)?.name || 'Player') : null
      const pickedRow = pick ? reveal.find(r => r.id === pick) : null
      const pickRole = pickedRow?.role || ''
      const pickLabel = pickRole === 'mafia' && pickedRow?.colour ? `${pickedRow.colour.name} Mafia` : (ROLE_LABELS[pickRole] || pickRole)
      return `<div><b>${esc(name)}</b> reached for ${pickName ? `${esc(pickName)} <span style="opacity:.7">(${esc(pickLabel)})</span>` : 'nobody'}</div>`
    }).join('')
    hsHtml = `
      <div class="card-dark">
        <div class="eyebrow" style="color:var(--muted-light)">The handshake</div>
        <div class="handshake-reveal">${rows}</div>
      </div>`
  }

  const roleRows = reveal.map(r => {
    const colour = r.colour || null
    const label = r.role === 'mafia' && colour ? `${colour.name} Mafia` : (ROLE_LABELS[r.role] || r.role)
    const badgeStyle = colour ? ` style="--badge-colour:${colour.hex};--badge-soft:${colour.soft}"` : ''
    return `
      <li class="role-reveal-row ${r.alive ? '' : 'is-dead'}">
        <span class="avatar ${r.alive ? '' : 'dead'}" style="width:28px;height:28px;font-size:.66rem">${esc(initials(r.name))}</span>
        <span>${esc(r.name)}${r.id === you.id ? ' <em style="font-style:normal;color:var(--gold-soft);font-size:.7rem">You</em>' : ''}</span>
        <span style="font-size:.72rem;color:var(--muted-light)">${r.alive ? 'Alive' : 'Out'}</span>
        <span class="role-badge ${r.role}${colour ? ' colour-badge' : ''}"${badgeStyle}>${esc(label)}</span>
      </li>`
  }).join('')

  return `
    <div class="screen">
      <div class="phase">
        ${topbarHtml(snap, 'Game over')}
        <div class="gameover-hero ${townWin ? 'town' : 'mafia'}">
          <div class="result-icon" aria-hidden="true">${townWin ? '🕊️' : '🕶️'}</div>
          <div class="eyebrow">${townWin ? 'The town survives' : 'The mafia takes over'}</div>
          <h2>${townWin ? 'Town wins' : 'Mafia wins'}</h2>
          <p>${esc(winMessage(snap.winReason))}${snap.winReason === 'handshakeTown' ? ' The civilians win immediately!' : snap.winReason === 'handshakeMafia' ? ' The mafia win immediately.' : ''}</p>
        </div>
        ${hsHtml}
        <div class="card-dark">
          <div class="eyebrow" style="color:var(--muted-light);margin-bottom:10px">All roles revealed</div>
          <ul class="roles-reveal">${roleRows}</ul>
        </div>
        ${host ? hostBarHtml(`
          <div class="host-actions">
            <button class="btn gold" data-action="host-play-again">Play again with this group</button>
          </div>
          <p class="hint">Everyone returns to the lobby, keeping their saved identity. You can change the roles and start a new game.</p>`) : `<p class="hint center">Waiting for the host to start a new game…</p>`}
      </div>
    </div>`
}

/* ------------------------------------------------------------------ */
/* audio                                                               */
/* ------------------------------------------------------------------ */

function resetAudioKeys() {
  audioPhaseKey = ''
  audioVoteKey = ''
  audioRuleKey = ''
  stopVoice()
  stopMusic()
}

function updateAudioForSnapshot(snap) {
  const role = session?.role === 'host' ? 'host' : 'player'
  configureMusicForRole(role === 'host')
  configureHostAudio(role === 'host')
  const phase = snap.phase
  if (phase === 'lobby') {
    resetAudioKeys()
    return
  }

  let track = 'music'
  if (phase === 'night') track = 'night_music'
  else if (phase === 'handshake') track = 'final_music'
  else if (phase === 'day' && (snap.vote || snap.presidentVote)) track = 'vote_music'
  startMusic(track)

  const host = role === 'host'
  const phaseKey = [snap.day, snap.nightCount, phase, snap.winner || '', snap.winReason || ''].join(':')
  if (phaseKey !== audioPhaseKey) {
    const prev = audioPhaseKey
    audioPhaseKey = phaseKey
    if (host) {
      if (phase === 'reveal') {
        playCue('deal')
      } else if (phase === 'day') {
        if (prev) playCue('dawn')
      } else if (phase === 'day_result') {
        playCue('eliminate')
      } else if (phase === 'night') {
        playCue('nightfall')
      } else if (phase === 'night_result') {
        playCue(snap.interlude?.playerId ? 'kill' : 'safe')
      } else if (phase === 'handshake') {
        playCue('handshake')
      } else if (phase === 'gameover') {
        playCue(snap.winner === 'town' ? 'town_win' : 'mafia_win')
        duckMusic(4600)
      }
    }
  }

  // Public vote cues play on the host device only.
  const voteKey = phase === 'day'
    ? (snap.vote ? 'accuse:' + snap.vote.targetId + ':' + snap.vote.accusedBy : snap.presidentVote ? 'pres:' + snap.presidentVote.suggestedBy : '')
    : ''
  if (voteKey !== audioVoteKey) {
    audioVoteKey = voteKey
    if (host) {
      if (voteKey.startsWith('accuse:')) playCue('accuse')
      else if (voteKey.startsWith('pres:')) playCue('motion')
    }
  }

  // A successful majority motion is announced by the host device only.
  const ruleKey = phase === 'day' && snap.vote ? snap.vote.targetId + ':' + snap.vote.rule : ''
  if (ruleKey !== audioRuleKey) {
    const prevRule = audioRuleKey
    audioRuleKey = ruleKey
    if (host && snap.vote && snap.vote.rule === 'majority' && prevRule.startsWith(snap.vote.targetId + ':')) playCue('motion')
  }
}

/* ------------------------------------------------------------------ */
/* master render                                                       */
/* ------------------------------------------------------------------ */

function render() {
  if (!session) { renderHome(); return }
  if (session.role === 'player') {
    if (session.full) { resetAudioKeys(); renderFull(); return }
    if (session.hostGone) { resetAudioKeys(); renderHostGone(); return }
    if (!session.snap) { resetAudioKeys(); renderConnecting(); return }
  }
  const snap = session.snap
  if (!snap) { resetAudioKeys(); renderConnecting(); return }
  document.body.classList.toggle('phase-night', snap.phase === 'night')
  const you = currentYou()
  updateAudioForSnapshot(snap)

  const key = [
    session.role,
    snap.version,
    snap.phase,
    snap.day,
    snap.nightCount,
    snap.winner || '',
    snap.connectedLivingCount,
    you?.role || '',
    you?.isAlive ? 'alive' : 'out',
    you?.ready ? 'ready' : '',
    you?.vote?.my ?? '',
    you?.vote?.motion ? 'm' : '',
    you?.presidentVote?.my || '',
    you?.night?.myVote || '',
    you?.night?.save?.targetId || '',
    you?.night?.pick || '',
    you?.night?.result?.targetId || '',
    you?.handshake?.pick || '',
    ui.accuseOpen ? 'accuse' : '',
    ui.accusePick || '',
    ui.doctorPick || '',
    ui.mafiaPick || '',
    ui.detectivePick || '',
    ui.handshakePick || '',
    ui.roleCardOpen ? 'roleopen' : '',
    session.role === 'host' ? (session.connected ? 'live' : 'wait') : '',
    session.role === 'player' ? (session.joinSlow ? 'slow' : 'ok') : ''
  ].join('|')
  if (key === lastRenderKey) return
  lastRenderKey = key

  let html = ''
  if (snap.phase === 'lobby') html = renderLobby(snap, you)
  else if (snap.phase === 'reveal') html = renderReveal(snap, you)
  else if (snap.phase === 'day') html = renderDay(snap, you)
  else if (snap.phase === 'day_result') html = renderDayResult(snap, you)
  else if (snap.phase === 'night') html = renderNight(snap, you)
  else if (snap.phase === 'night_result') html = renderNightResult(snap, you)
  else if (snap.phase === 'handshake') html = renderHandshake(snap, you)
  else if (snap.phase === 'gameover') html = renderGameover(snap, you)
  else html = renderConnecting()

  if (ui.roleCardOpen && you?.role && snap.phase !== 'lobby') html += roleModalHtml(you)

  app.innerHTML = html
  requestAnimationFrame(afterRender)
  updateDynamic()
}

function afterRender() {
  if (!session) { focusHomeInput(); return }
  const snap = session.snap
  if (!snap) return
  if (session.role === 'host' && snap.phase === 'lobby') drawInlineQr()
}

function updateClocks(snap) {
  const bar = document.querySelector('[data-clock-bar]')
  if (!bar || !snap.gameStartedAt) return
  const now = clockNowMs(snap)
  const gameEl = bar.querySelector('[data-game-clock]')
  if (gameEl) {
    const text = fmtElapsed(now - snap.gameStartedAt)
    if (gameEl.textContent !== text) gameEl.textContent = text
  }
  const roundEl = bar.querySelector('[data-round-clock]')
  if (roundEl) {
    const text = fmtElapsed(now - (snap.roundStartedAt || snap.gameStartedAt))
    if (roundEl.textContent !== text) roundEl.textContent = text
  }
}

function updateDynamic() {
  if (!session) return
  const snap = currentSnap()
  if (!snap) return
  updateClocks(snap)
  const timerEl = document.querySelector('[data-timer-banner]')
  if (timerEl && snap.timer) {
    const t = snap.timer
    const rem = Math.max(0, t.remainingMs || 0)
    const digits = timerEl.querySelector('[data-timer-digits]')
    if (digits) {
      const text = fmtSecs(rem)
      if (digits.textContent !== text) digits.textContent = text
    }
    const fill = timerEl.querySelector('[data-timer-fill]')
    if (fill) fill.style.width = (t.totalMs ? Math.max(0, Math.min(100, (rem / t.totalMs) * 100)) : 0).toFixed(1) + '%'
    timerEl.classList.toggle('urgent', !!t.running && rem > 0 && rem <= 10000)
    timerEl.classList.toggle('done', rem <= 0)
    const label = timerEl.querySelector('[data-timer-label]')
    if (label) {
      const labelText = t.running ? 'Time left' : rem <= 0 ? 'Time is up' : 'Timer paused'
      if (label.textContent !== labelText) label.textContent = labelText
    }
    if (session.role === 'host' && t.running && rem > 0) tickCountdown(`timer:${snap.day}:${t.totalMs}:run`, rem)
  }
  const countdownEl = document.querySelector('[data-night-countdown]')
  if (countdownEl && snap.night?.step === 'resolve') {
    const digits = countdownEl.querySelector('[data-night-countdown-digits]')
    if (digits) {
      const secs = Math.max(0, Math.ceil((snap.night.resolveInMs ?? 0) / 1000))
      const text = `Morning in ${secs}s`
      if (digits.textContent !== text) digits.textContent = text
    }
  }
}

/* ------------------------------------------------------------------ */
/* hold-to-show role card                                              */
/* ------------------------------------------------------------------ */

function openRoleHold() {
  if (!currentYou()?.role) { toast('No role yet.'); return }
  if (ui.roleCardOpen) return
  ui.roleCardOpen = true
  render()
}

function closeRoleHold() {
  holdRolePointer = null
  holdRoleKey = false
  if (!ui.roleCardOpen) return
  ui.roleCardOpen = false
  render()
}

function isHoldRolePointer(e) {
  if (holdRolePointer === null) return false
  return holdRolePointer === 'any' || e.pointerId === holdRolePointer
}

app.addEventListener('pointerdown', e => {
  const btn = e.target.closest?.('[data-hold-role]')
  if (!btn || btn.disabled) return
  if (e.pointerType === 'mouse' && e.button !== 0) return
  e.preventDefault()
  holdRolePointer = e.pointerId ?? 'any'
  openRoleHold()
})
window.addEventListener('pointerup', e => {
  if (isHoldRolePointer(e)) closeRoleHold()
})
window.addEventListener('pointercancel', e => {
  if (isHoldRolePointer(e)) closeRoleHold()
})
window.addEventListener('blur', () => {
  if (holdRolePointer !== null || holdRoleKey) closeRoleHold()
})
document.addEventListener('keyup', e => {
  if (holdRoleKey && (e.key === ' ' || e.key === 'Enter')) closeRoleHold()
})
document.addEventListener('contextmenu', e => {
  if (e.target.closest?.('[data-hold-role]')) e.preventDefault()
})

/* ------------------------------------------------------------------ */
/* actions                                                             */
/* ------------------------------------------------------------------ */

function handleAction(action, value) {
  if (!action) return
  const host = isHostDevice()
  switch (action) {
    case 'create-room': createRoom(); return
    case 'join-room': joinRoomAsPlayer(); return
    case 'scan-qr': openScanner(); return
    case 'leave': leaveRoom(); return
    case 'show-qr': showQrFull(); return

    // lobby (host)
    case 'set-mafia': {
      if (!host) return
      const cur = session.state.settings.mafiaCount
      hostSetSetting('mafiaCount', cur + Number(value || 0))
      return
    }
    case 'auto-mafia':
      if (!host) return
      hostSetSetting('mafiaAuto', true)
      return
    case 'toggle-doctor':
      if (!host) return
      hostSetSetting('doctor', !session.state.settings.doctor)
      return
    case 'toggle-detective':
      if (!host) return
      hostSetSetting('detective', !session.state.settings.detective)
      return
    case 'start-game':
      if (!host) return
      hostStartGame()
      return

    // reveal
    case 'ready':
      unlockAudio()
      playCue('ready')
      playerAction({ type: 'ready' })
      return
    case 'host-start-day':
      if (!host) return
      beginDay(1)
      return

    // day
    case 'open-accuse':
      ui.accuseOpen = true
      ui.accusePick = null
      render()
      return
    case 'cancel-accuse':
      ui.accuseOpen = false
      ui.accusePick = null
      render()
      return
    case 'pick-accuse':
      ui.accusePick = ui.accusePick === value ? null : value
      render()
      return
    case 'confirm-accuse': {
      if (!ui.accusePick) return
      const targetId = ui.accusePick
      ui.accuseOpen = false
      ui.accusePick = null
      playerAction({ type: 'accuse', targetId })
      render()
      return
    }
    case 'cast-vote':
      playCue('vote')
      playerAction({ type: 'vote', guilty: value === '1' })
      return
    case 'toggle-motion':
      playerAction({ type: 'motion', support: !(currentYou()?.vote?.motion) })
      return
    case 'suggest-president':
      playerAction({ type: 'suggestPresident' })
      return
    case 'president-vote':
      if (!value) return
      playCue('vote')
      playerAction({ type: 'presidentBallot', candidateId: value })
      return

    // host day controls
    case 'host-timer-start':
      if (host) hostTimerStart(value)
      return
    case 'host-timer-pause':
      if (host) hostTimerPause()
      return
    case 'host-timer-clear':
      if (host) hostTimerClear()
      return
    case 'host-complete-vote':
      if (host) hostCompleteVote()
      return
    case 'host-cancel-vote':
      if (host) hostCancelVote()
      return
    case 'host-complete-president':
      if (host) hostCompletePresidentVote()
      return
    case 'host-cancel-president':
      if (host) hostCancelPresidentVote()
      return
    case 'host-start-night':
      if (host) hostStartNight()
      return
    case 'host-next-step':
      if (host) hostAdvanceNightStep()
      return
    case 'host-resolve-night':
      if (host) hostResolveNight()
      return
    case 'host-continue':
      if (host) hostContinue()
      return
    case 'host-resolve-handshake':
      if (host) hostResolveHandshakeNow()
      return
    case 'host-play-again':
      if (host) hostPlayAgain()
      return

    // night player actions
    case 'doctor-pick':
      ui.doctorPick = ui.doctorPick === value ? null : value
      render()
      return
    case 'confirm-doctor': {
      const t = ui.doctorPick
      if (!t) return
      ui.doctorPick = null
      playCue('protect')
      playerAction({ type: 'doctorSave', targetId: t })
      render()
      return
    }
    case 'mafia-pick':
      ui.mafiaPick = ui.mafiaPick === value ? null : value
      render()
      return
    case 'confirm-mafia': {
      const t = ui.mafiaPick
      if (!t) return
      ui.mafiaPick = null
      playCue('strike')
      playerAction({ type: 'mafiaKill', targetId: t })
      return
    }
    case 'detective-pick':
      ui.detectivePick = ui.detectivePick === value ? null : value
      render()
      return
    case 'confirm-detective': {
      const t = ui.detectivePick
      if (!t) return
      ui.detectivePick = null
      playCue('investigate')
      playerAction({ type: 'detectiveCheck', targetId: t })
      render()
      return
    }

    // handshake
    case 'handshake-pick':
      ui.handshakePick = ui.handshakePick === value ? null : value
      render()
      return
    case 'submit-handshake': {
      const t = ui.handshakePick
      if (!t) return
      ui.handshakePick = null
      playCue('vote')
      playerAction({ type: 'handshake', targetId: t })
      return
    }
  }
}

app.addEventListener('click', e => {
  // The role modal backdrop closes on click; its inner card also closes (tap anywhere to hide).
  const target = e.target.closest('[data-action]')
  if (!target || !app.contains(target)) return
  if (target.disabled) return
  // Inside the accuse dialog card, plain clicks should not close the dialog.
  if (target.classList.contains('accuse-modal') && target.dataset.action === 'cancel-accuse' && e.target.closest('.accuse-card')) return
  handleAction(target.dataset.action, target.dataset.value)
})

app.addEventListener('keydown', e => {
  if (e.key === 'Escape' && ui.roleCardOpen) {
    closeRoleHold()
    return
  }
  const holdBtn = e.target.closest?.('[data-hold-role]')
  if (holdBtn && (e.key === ' ' || e.key === 'Enter')) {
    e.preventDefault()
    if (!holdRoleKey) {
      holdRoleKey = true
      openRoleHold()
    }
    return
  }
  if (e.target?.id === 'name' && e.key === 'Enter') {
    e.preventDefault()
    document.getElementById('code')?.focus()
  } else if (e.target?.id === 'code' && e.key === 'Enter') {
    e.preventDefault()
    handleAction('join-room')
  }
})

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) resumePlayer()
})
window.addEventListener('focus', resumePlayer)

/* ------------------------------------------------------------------ */
/* boot                                                                */
/* ------------------------------------------------------------------ */

renderHome()
initAudio()

setInterval(() => { updateDynamic() }, 250)

try {
  const params = new URLSearchParams(location.search)
  const bootCode = (params.get('room') || '').toUpperCase()
  if (bootCode) {
    const rec = loadPlayerRecord(bootCode)
    if (rec) {
      const nameEl = document.getElementById('name')
      if (nameEl && rec.name) nameEl.value = rec.name
      joinRoomAsPlayer({
        name: rec.name || loadName() || 'Guest',
        code: bootCode,
        id: rec.id,
        broker: params.get('b') != null ? clampBroker(params.get('b')) : 0,
        fixedBroker: params.get('b') != null
      })
    }
  }
} catch (e) {}
