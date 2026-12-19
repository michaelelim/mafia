// MQTT transport over secure WebSockets, reusing the Christmas Karaoke pattern.

export const MQTT_BROKERS = [
  'wss://broker.emqx.io:8084/mqtt',
  'wss://test.mosquitto.org:8081/mqtt',
  'wss://broker.hivemq.com:8884/mqtt'
]

export const TOPIC_PREFIX = 'openbot-mafia-v1/'
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'

export function genCode() {
  let out = ''
  for (let i = 0; i < 6; i++) out += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)]
  return out
}

export function genId() {
  return 'p' + Math.random().toString(36).slice(2, 8) + Date.now().toString(36).slice(-4)
}

export function clampBroker(value) {
  const n = Number(value)
  if (!Number.isInteger(n) || n < 0 || n >= MQTT_BROKERS.length) return 0
  return n
}

export function roomUrl(code, broker = 0) {
  return location.origin + location.pathname + '?room=' + encodeURIComponent(String(code).toUpperCase()) + '&b=' + clampBroker(broker)
}

/**
 * Read a room code and optional broker from a QR payload, pasted link, or plain code.
 * broker is null when the text did not specify one.
 */
export function parseJoinPayload(text) {
  const raw = String(text || '').trim()
  if (!raw) return { code: '', broker: null }
  try {
    const u = new URL(raw, location.href)
    const room = u.searchParams.get('room')
    if (room) {
      const b = u.searchParams.get('b')
      return {
        code: room.toUpperCase(),
        broker: b != null && /^\d+$/.test(b) ? clampBroker(b) : null
      }
    }
  } catch (e) {}
  const roomMatch = raw.match(/[?&]room=([A-Za-z0-9]+)/)
  if (roomMatch) {
    const bMatch = raw.match(/[?&]b=(\d+)/)
    return {
      code: roomMatch[1].toUpperCase(),
      broker: bMatch ? clampBroker(bMatch[1]) : null
    }
  }
  const plain = raw.toUpperCase().replace(/[^A-Z0-9]/g, '')
  return {
    code: plain.length >= 4 && plain.length <= 8 ? plain : '',
    broker: null
  }
}

/**
 * Open one room topic.
 * opts.broker chooses the starting broker.
 * opts.fixedBroker stops failover, so a scanned room stays on the host's relay.
 */
export function openRoom({ code, id, broker = 0, fixedBroker = false }) {
  const roomCode = String(code || '').toUpperCase()
  const topic = TOPIC_PREFIX + roomCode
  const myId = id || genId()
  const handlers = { snap: null, evt: null, int: null, open: null, close: null }
  let client = null
  let closed = false
  let connected = false
  let brokerIndex = clampBroker(broker)

  function publish(kind, data, to) {
    if (!client || !connected) return
    try {
      client.publish(topic, JSON.stringify({ k: kind, d: data, to: to || null, from: myId }), { qos: 0 })
    } catch (e) {}
  }

  function connectBroker() {
    if (closed) return
    const url = MQTT_BROKERS[brokerIndex % MQTT_BROKERS.length]
    client = mqtt.connect(url, {
      clientId: 'maf-' + myId,
      clean: true,
      keepalive: 30,
      reconnectPeriod: 2000,
      connectTimeout: 7000
    })
    let settled = false
    let failover = null
    if (!fixedBroker) {
      failover = setTimeout(() => {
        if (settled || closed) return
        brokerIndex = (brokerIndex + 1) % MQTT_BROKERS.length
        try { client.end(true) } catch (e) {}
        connectBroker()
      }, 9000)
    }
    client.on('connect', () => {
      settled = true
      if (failover) clearTimeout(failover)
      connected = true
      client.subscribe(topic, { qos: 0 })
      if (handlers.open) handlers.open(brokerIndex)
    })
    client.on('close', () => {
      const wasConnected = connected
      connected = false
      if (wasConnected && handlers.close) handlers.close()
    })
    client.on('error', () => {})
    client.on('message', (t, payload) => {
      if (t !== topic) return
      let msg
      try { msg = JSON.parse(payload.toString()) } catch (e) { return }
      if (!msg || msg.from === myId) return
      if (msg.to && msg.to !== myId) return
      const h = handlers[msg.k]
      if (h) h(msg.d, msg.from)
    })
  }

  connectBroker()

  return {
    myId,
    topic,
    sendSnap: (d, to) => publish('snap', d, to),
    onSnap: fn => { handlers.snap = fn },
    sendEvent: (d, to) => publish('evt', d, to),
    onEvent: fn => { handlers.evt = fn },
    sendIntent: (d, to) => publish('int', d, to),
    onIntent: fn => { handlers.int = fn },
    onOpen: fn => { handlers.open = fn },
    onClose: fn => { handlers.close = fn },
    getBroker: () => brokerIndex,
    isConnected: () => connected,
    close: () => {
      closed = true
      try { client.end(true) } catch (e) {}
    }
  }
}
