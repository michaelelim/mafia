/* Mafia audio: Web Audio playback for dark-noir SFX, four music beds, ducking and mute. */

const MANIFEST_PATH = './audio/manifest.json?v=2'
const AUDIO_DIR = './audio/'
const MUSIC_LEVEL = 1
const DUCK_FACTOR = 0.34
const MUTE_KEY = 'mafia-muted'
const MUSIC_KEY = 'mafia-music-on'
const TRACKS = ['music', 'vote_music', 'night_music', 'final_music']
const HOST_ONLY_CUES = new Set([
  'tick', 'urgent', 'deal', 'dawn', 'eliminate', 'kill', 'nightfall',
  'safe', 'handshake', 'town_win', 'mafia_win', 'accuse', 'motion'
])

let AudioContextCtor = window.AudioContext || window.webkitAudioContext
let ctx = null
let masterGain = null
let sfxGain = null
let musicGain = null
let buffers = new Map()
let initialized = false
let unlocked = false
let musicSource = null
let wantMusic = false
let desiredTrack = 'music'
let currentTrack = 'music'
let duckTimer = null
let lastCue = null
let lastVoice = null
let voiceAllowed = false
let publicAudioAllowed = false
let voiceSources = []
let lastTick = { key: '', second: null }

function loadPref(key) {
  try {
    const raw = localStorage.getItem(key)
    if (raw === '1') return true
    if (raw === '0') return false
  } catch (e) {}
  return null
}

let muted = loadPref(MUTE_KEY) === true
let musicPref = loadPref(MUSIC_KEY)
let musicEnabled = musicPref === null ? true : musicPref

function saveBool(key, value) {
  try { localStorage.setItem(key, value ? '1' : '0') } catch (e) {}
}

function decodeBuffer(arrayBuffer) {
  return new Promise((resolve, reject) => {
    try {
      const p = ctx.decodeAudioData(arrayBuffer, resolve, reject)
      if (p && typeof p.then === 'function') p.then(resolve, reject)
    } catch (err) { reject(err) }
  })
}

async function loadLibrary() {
  if (!ctx) return
  try {
    const manifestRes = await fetch(new URL(MANIFEST_PATH, import.meta.url), { cache: 'no-cache' })
    if (!manifestRes.ok) throw new Error('manifest ' + manifestRes.status)
    const manifest = await manifestRes.json()
    await Promise.all(Object.entries(manifest).map(async ([key, file]) => {
      try {
        const res = await fetch(new URL(AUDIO_DIR + file, import.meta.url))
        if (!res.ok) throw new Error(file + ' ' + res.status)
        const data = await res.arrayBuffer()
        buffers.set(key, await decodeBuffer(data))
      } catch (err) {
        console.warn('Mafia audio file failed to load: ' + key, err)
      }
    }))
  } catch (err) {
    console.warn('Mafia audio failed to load', err)
  }
  maybeStartMusic()
}

export function initAudio() {
  if (initialized) return
  initialized = true
  bindControls()
  bindUnlock()
  updateControls()

  if (!AudioContextCtor) return
  try {
    ctx = new AudioContextCtor()
    masterGain = ctx.createGain()
    masterGain.gain.value = muted ? 0 : 1
    masterGain.connect(ctx.destination)

    sfxGain = ctx.createGain()
    sfxGain.gain.value = 1
    sfxGain.connect(masterGain)

    musicGain = ctx.createGain()
    musicGain.gain.value = MUSIC_LEVEL
    musicGain.connect(masterGain)

    loadLibrary()
  } catch (err) {
    console.warn('Mafia audio is unavailable', err)
    ctx = null
  }
}

function bindUnlock() {
  const onGesture = () => unlockAudio()
  document.addEventListener('pointerdown', onGesture, { capture: true, passive: true })
  document.addEventListener('keydown', onGesture, { capture: true })
}

function bindControls() {
  const muteBtn = document.getElementById('mute-toggle')
  const musicBtn = document.getElementById('music-toggle')
  if (muteBtn) muteBtn.addEventListener('click', toggleMute)
  if (musicBtn) musicBtn.addEventListener('click', toggleMusic)
}

function updateControls() {
  const muteBtn = document.getElementById('mute-toggle')
  const musicBtn = document.getElementById('music-toggle')
  if (muteBtn) {
    muteBtn.classList.toggle('is-off', muted)
    muteBtn.setAttribute('aria-label', muted ? 'Unmute sound' : 'Mute sound')
    muteBtn.setAttribute('aria-pressed', String(muted))
    muteBtn.title = muted ? 'Unmute sound' : 'Mute sound'
  }
  if (musicBtn) {
    musicBtn.classList.toggle('is-off', !musicEnabled)
    musicBtn.setAttribute('aria-label', musicEnabled ? 'Turn music off' : 'Turn music on')
    musicBtn.setAttribute('aria-pressed', String(!musicEnabled))
    musicBtn.title = musicEnabled ? 'Turn music off' : 'Turn music on'
  }
}

export function unlockAudio() {
  if (!ctx) return
  if (ctx.state === 'suspended') {
    try { ctx.resume().catch(() => {}) } catch (e) {}
  }
  if (!unlocked) {
    unlocked = true
    maybeStartMusic()
  }
}

export function playCue(key) {
  if (!ctx || muted || !key) return
  if (HOST_ONLY_CUES.has(key) && !publicAudioAllowed) return
  const buffer = buffers.get(key)
  if (!buffer) return
  try {
    const src = ctx.createBufferSource()
    src.buffer = buffer
    src.connect(sfxGain)
    src.start(0)
    lastCue = key
  } catch (e) {}
}

/** Stop any queued narrator voice lines (used when leaving a room or muting). */
export function stopVoice() {
  for (const src of voiceSources) {
    try { src.stop() } catch (e) {}
  }
  voiceSources = []
}

/** Narrator voice and public sound cues are allowed only on the host device. */
export function configureHostAudio(isHost) {
  const next = !!isHost
  voiceAllowed = next
  publicAudioAllowed = next
  if (!next) stopVoice()
}

/**
 * Play narrator voice lines back to back with a short gap, on the host device only.
 * Keys are manifest keys such as 'night_close', 'doctor_open' or 'mafia_open_blue'.
 * delayMs lets a public sound cue lead in before the narrator starts.
 */
export function playVoiceSequence(keys, gapMs = 700, delayMs = 0) {
  if (!voiceAllowed || !ctx || muted) return
  const list = (Array.isArray(keys) ? keys : [keys]).filter(Boolean)
  if (!list.length) return
  const playable = list.filter(key => buffers.has(key))
  if (!playable.length) return
  if (ctx.state === 'suspended') {
    try { ctx.resume().catch(() => {}) } catch (e) {}
  }
  stopVoice()
  let start = ctx.currentTime + 0.18 + Math.max(0, delayMs) / 1000
  for (const key of playable) {
    const buffer = buffers.get(key)
    if (!buffer) continue
    try {
      const src = ctx.createBufferSource()
      src.buffer = buffer
      src.connect(sfxGain)
      src.start(start)
      src.onended = () => { voiceSources = voiceSources.filter(s => s !== src) }
      voiceSources.push(src)
      lastVoice = key
      start += buffer.duration + gapMs / 1000
    } catch (e) {}
  }
  const totalMs = Math.max(1200, (start - ctx.currentTime) * 1000 + 400)
  duckMusic(totalMs)
}

function stopSource() {
  clearTimeout(duckTimer)
  duckTimer = null
  if (musicSource) {
    try { musicSource.stop() } catch (e) {}
    musicSource = null
  }
}

function maybeStartMusic() {
  if (!wantMusic || !ctx || !musicGain || muted || !musicEnabled || musicSource) return
  const track = buffers.has(desiredTrack) ? desiredTrack : 'music'
  const buffer = buffers.get(track)
  if (!buffer) return
  if (ctx.state === 'suspended') return
  try {
    const src = ctx.createBufferSource()
    src.buffer = buffer
    src.loop = true
    src.connect(musicGain)
    musicGain.gain.cancelScheduledValues(ctx.currentTime)
    musicGain.gain.setValueAtTime(MUSIC_LEVEL, ctx.currentTime)
    src.start(0)
    musicSource = src
    currentTrack = track
  } catch (e) {}
}

export function startMusic(track = 'music') {
  wantMusic = true
  const next = TRACKS.includes(track) ? track : 'music'
  if (desiredTrack !== next) {
    desiredTrack = next
    if (musicSource && currentTrack !== next) stopSource()
  }
  maybeStartMusic()
}

export function stopMusic() {
  wantMusic = false
  stopSource()
}

export function duckMusic(ms = 4200) {
  if (!ctx || !musicGain || !musicSource) return
  const now = ctx.currentTime
  const gain = musicGain.gain
  gain.cancelScheduledValues(now)
  gain.setValueAtTime(gain.value, now)
  gain.linearRampToValueAtTime(MUSIC_LEVEL * DUCK_FACTOR, now + 0.12)
  clearTimeout(duckTimer)
  duckTimer = setTimeout(() => {
    duckTimer = null
    if (!ctx || !musicGain || !musicSource) return
    const t = ctx.currentTime
    const g = musicGain.gain
    g.cancelScheduledValues(t)
    g.setValueAtTime(g.value, t)
    g.linearRampToValueAtTime(MUSIC_LEVEL, t + 0.4)
  }, ms)
}

export function toggleMute() {
  muted = !muted
  saveBool(MUTE_KEY, muted)
  updateControls()
  if (masterGain && ctx) {
    const now = ctx.currentTime
    const gain = masterGain.gain
    gain.cancelScheduledValues(now)
    gain.setValueAtTime(gain.value, now)
    gain.linearRampToValueAtTime(muted ? 0 : 1, now + 0.06)
  }
  if (muted) {
    stopSource()
    stopVoice()
  } else {
    unlockAudio()
    maybeStartMusic()
  }
}

export function configureMusicForRole(isHost) {
  if (musicPref !== null) return
  const next = !!isHost
  if (musicEnabled === next) return
  musicEnabled = next
  updateControls()
  if (!next) stopSource()
  else if (wantMusic) maybeStartMusic()
}

export function toggleMusic() {
  musicEnabled = !musicEnabled
  musicPref = musicEnabled
  saveBool(MUSIC_KEY, musicEnabled)
  updateControls()
  if (musicEnabled) {
    unlockAudio()
    maybeStartMusic()
  } else {
    stopSource()
  }
}

export function tickCountdown(key, remainingMs) {
  if (!key) return
  const second = Math.max(0, Math.ceil(remainingMs / 1000))
  if (second > 10 || second <= 0) {
    lastTick.key = key
    lastTick.second = null
    return
  }
  if (lastTick.key !== key) {
    lastTick.key = key
    lastTick.second = null
  }
  if (lastTick.second === second) return
  lastTick.second = second
  playCue(second <= 3 ? 'urgent' : 'tick')
}

export function getAudioStatus() {
  return {
    supported: !!ctx,
    contextState: ctx ? ctx.state : 'none',
    unlocked,
    muted,
    musicEnabled,
    musicPref,
    wantMusic,
    musicPlaying: !!musicSource,
    desiredTrack,
    currentTrack,
    lastCue,
    lastVoice,
    voiceAllowed,
    publicAudioAllowed,
    voiceQueued: voiceSources.length,
    loaded: Array.from(buffers.keys()).sort(),
    tick: { ...lastTick }
  }
}
