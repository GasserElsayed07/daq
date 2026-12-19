const fsp = require('fs/promises')
const http = require('http')
const path = require('path')

const express = require('express')
const { SerialPort } = require('serialport')
const { ReadlineParser } = require('@serialport/parser-readline')
const { WebSocketServer } = require('ws')

const PORT = 3000
const HOST = '127.0.0.1'
const BAUD = 115200
const BOOT_WAIT_MS = 2000
const PING_TIMEOUT_MS = 3000

const rootDir = path.join(__dirname, '..')
const publicDir = path.join(rootDir, 'public')
const dataDir = path.join(rootDir, 'data')
const calibrationPath = path.join(dataDir, 'calibration.json')

const app = express()
app.use(express.json({ limit: '32kb' }))

app.get('/api/ports', async (_req, res) => {
  try {
    const listed = await SerialPort.list()
    const ports = listed.map((port) => ({
      path: port.path,
      label: [port.path, port.friendlyName || port.manufacturer].filter(Boolean).join(' — '),
    }))
    res.json({ ports })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

app.get('/api/calibration', async (_req, res) => {
  try {
    const raw = await fsp.readFile(calibrationPath, 'utf8')
    res.type('json').send(raw)
  } catch (err) {
    if (err.code === 'ENOENT') {
      res.json({ samples: [] })
      return
    }
    res.status(500).json({ error: err.message })
  }
})

app.post('/api/calibration', async (req, res) => {
  const body = req.body
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    res.status(400).json({ error: 'Expected a JSON object' })
    return
  }
  try {
    await fsp.mkdir(dataDir, { recursive: true })
    await fsp.writeFile(calibrationPath, JSON.stringify(body, null, 2) + '\n')
    res.json({ ok: true })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

app.get('/', (_req, res) => {
  res.sendFile(path.join(publicDir, 'dashboard.html'))
})

app.use(express.static(publicDir))

const server = http.createServer(app)
const wss = new WebSocketServer({ server })

let serial = null
let parser = null
let currentPath = null
let connectGen = 0
let espReady = false
let espPong = false
let lastError = null
let pingSentAt = null
let pingTimer = null
let shuttingDown = false
let opChain = Promise.resolve()

function statusPayload() {
  return {
    type: 'status',
    serial: Boolean(serial && serial.isOpen),
    esp: espReady || espPong,
    port: currentPath,
    error: lastError,
  }
}

function broadcast(message) {
  const data = JSON.stringify(message)
  for (const client of wss.clients) {
    if (client.readyState === 1) client.send(data)
  }
}

function sendTo(ws, message) {
  if (ws.readyState === 1) ws.send(JSON.stringify(message))
}

function clearPingTimer() {
  if (pingTimer) {
    clearTimeout(pingTimer)
    pingTimer = null
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function clampSpeed(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return 0
  return Math.max(-100, Math.min(100, Math.round(n)))
}

function clampMs(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return 0
  return Math.max(0, Math.min(15000, Math.round(n)))
}

function isAllowedPort(portPath) {
  return typeof portPath === 'string' && (/^COM\d+$/i.test(portPath) || /^\/dev\/(tty|cu\.).+$/.test(portPath))
}

function friendlySerialError(err) {
  const text = err && err.message ? err.message : String(err)
  if (/access denied|busy|permission/i.test(text)) {
    return 'That COM port is in use. Close the Arduino Serial Monitor, then connect again.'
  }
  return text
}

async function closeSerial() {
  clearPingTimer()
  pingSentAt = null
  espReady = false
  espPong = false
  const closing = serial
  const closingParser = parser
  serial = null
  parser = null
  currentPath = null
  if (closingParser) closingParser.removeAllListeners()
  if (!closing) return
  closing.removeAllListeners()
  if (closing.isOpen) {
    await new Promise((resolve) => closing.close(() => resolve()))
  }
}

function onSerialLine(line) {
  if (!line.startsWith('{')) return
  let message
  try {
    message = JSON.parse(line)
  } catch {
    broadcast({ type: 'log', line })
    return
  }
  if (message.cmd === 'ready') espReady = true
  if (message.cmd === 'pong') {
    espPong = true
    lastError = null
    if (pingSentAt != null) {
      const ms = Date.now() - pingSentAt
      pingSentAt = null
      clearPingTimer()
      broadcast({ type: 'pong', ms })
    }
  }
  if (message.cmd === 'ready' || message.cmd === 'pong') {
    broadcast(statusPayload())
  }
  broadcast({ type: 'esp', message })
}

function sendLine(obj) {
  return new Promise((resolve, reject) => {
    if (!serial || !serial.isOpen) {
      reject(new Error('Serial port is not open'))
      return
    }
    serial.write(JSON.stringify(obj) + '\n', (err) => (err ? reject(err) : resolve()))
  })
}

function armPingTimeout() {
  clearPingTimer()
  pingTimer = setTimeout(() => {
    pingSentAt = null
    if (!espPong) {
      lastError = espReady
        ? 'The board reset when the port opened, but it did not answer ping. Press Ping again.'
        : 'ESP32 did not answer. Confirm the calibration sketch is flashed and the Serial Monitor is closed.'
      broadcast(statusPayload())
    }
  }, PING_TIMEOUT_MS)
}

async function pingEsp() {
  pingSentAt = Date.now()
  await sendLine({ cmd: 'ping' })
  armPingTimeout()
}

async function connectPort(portPath) {
  if (!isAllowedPort(portPath)) {
    throw new Error('Pick a COM port from the list.')
  }
  const gen = ++connectGen
  lastError = null
  await closeSerial()
  if (gen !== connectGen) return

  const opened = new SerialPort({ path: portPath, baudRate: BAUD, autoOpen: false })
  serial = opened
  currentPath = portPath

  opened.on('close', () => {
    if (serial !== opened) return
    serial = null
    parser = null
    currentPath = null
    espReady = false
    espPong = false
    lastError = 'USB cable closed.'
    broadcast(statusPayload())
  })
  opened.on('error', (err) => {
    if (serial !== opened) return
    lastError = friendlySerialError(err)
    broadcast(statusPayload())
  })

  try {
    await opened.open()
  } catch (err) {
    serial = null
    currentPath = null
    throw new Error(friendlySerialError(err))
  }
  if (gen !== connectGen) return

  parser = opened.pipe(new ReadlineParser({ delimiter: '\n' }))
  parser.on('data', (line) => onSerialLine(String(line).trim()))
  parser.on('error', (err) => {
    lastError = err.message
    broadcast(statusPayload())
  })

  broadcast(statusPayload())
  console.log(`Serial open ${portPath} at ${BAUD}. Waiting for the ESP32 to reset.`)

  await sleep(BOOT_WAIT_MS)
  if (gen !== connectGen || !serial || !serial.isOpen) return
  try {
    await pingEsp()
  } catch (err) {
    lastError = err.message
    broadcast(statusPayload())
  }
}

async function disconnectPort() {
  connectGen += 1
  lastError = null
  await closeSerial()
  broadcast(statusPayload())
}

function invertList(value) {
  const source = Array.isArray(value) ? value : []
  return [0, 1, 2, 3].map((index) => Boolean(source[index]))
}

async function handleClient(ws, raw) {
  let msg
  try {
    msg = JSON.parse(raw.toString())
  } catch {
    sendTo(ws, { type: 'error', message: 'The page sent a message the server could not read.' })
    return
  }

  if (msg.type === 'connect') {
    try {
      await connectPort(msg.path)
    } catch (err) {
      lastError = err.message
      broadcast(statusPayload())
    }
    return
  }

  if (msg.type === 'disconnect') {
    await disconnectPort()
    return
  }

  if (msg.type === 'ping') {
    await pingEsp()
    return
  }

  if (msg.type === 'motor') {
    const id = Number(msg.id)
    if (!Number.isInteger(id) || id < 1 || id > 4) {
      throw new Error('Motor id must be 1, 2, 3, or 4.')
    }
    await sendLine({
      cmd: 'motor',
      id,
      speed: clampSpeed(msg.speed),
      ms: clampMs(msg.ms),
      invert: Boolean(msg.invert),
    })
    return
  }

  if (msg.type === 'drive') {
    const drive = {
      cmd: 'drive',
      ms: clampMs(msg.ms),
      invert: invertList(msg.invert),
    }
    if (typeof msg.mode === 'string' && msg.mode) {
      drive.mode = msg.mode
      drive.speed = clampSpeed(msg.speed)
    } else {
      drive.forward = clampSpeed(msg.forward)
      drive.rotate = clampSpeed(msg.rotate)
    }
    await sendLine(drive)
    return
  }

  if (msg.type === 'stop') {
    await sendLine({ cmd: 'stop' })
    return
  }

  sendTo(ws, { type: 'error', message: 'Unknown command.' })
}

wss.on('connection', (ws) => {
  sendTo(ws, statusPayload())
  ws.on('message', (raw) => {
    opChain = opChain
      .catch(() => {})
      .then(() => handleClient(ws, raw))
      .catch((err) => {
        sendTo(ws, { type: 'error', message: err.message })
      })
  })
})

function shutdown() {
  if (shuttingDown) return
  shuttingDown = true
  connectGen += 1
  const closing = serial
  if (!closing || !closing.isOpen) {
    process.exit(0)
    return
  }
  closing.write('{"cmd":"stop"}\n', () => {
    closing.close(() => process.exit(0))
  })
  setTimeout(() => process.exit(0), 500)
}

process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error('Port 3000 is already in use. Stop the other copy of this server and run npm start again.')
  } else {
    console.error(err.message)
  }
  process.exit(1)
})

server.listen(PORT, HOST, () => {
  console.log(`Table calibration server on http://${HOST}:${PORT}`)
})
