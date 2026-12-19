const MOTORS = [1, 2, 3, 4]
const HOLD_AFTER_MS = 280
const HOLD_PULSE_MS = 200

const RATE_FIELDS = {
  forward: { key: 'forwardCmPerSecAtFull', unit: 'cm/s', measure: 'cm', label: 'Distance (cm)' },
  back: { key: 'backCmPerSecAtFull', unit: 'cm/s', measure: 'cm', label: 'Distance (cm)' },
  cw: { key: 'rotateCwDegPerSecAtFull', unit: 'deg/s', measure: 'deg', label: 'Angle (degrees)' },
  ccw: { key: 'rotateCcwDegPerSecAtFull', unit: 'deg/s', measure: 'deg', label: 'Angle (degrees)' },
  frontLeft: { key: 'frontLeftCmPerSecAtFull', unit: 'cm/s', measure: 'cm', label: 'Distance (cm)' },
  frontRight: { key: 'frontRightCmPerSecAtFull', unit: 'cm/s', measure: 'cm', label: 'Distance (cm)' },
  backLeft: { key: 'backLeftCmPerSecAtFull', unit: 'cm/s', measure: 'cm', label: 'Distance (cm)' },
  backRight: { key: 'backRightCmPerSecAtFull', unit: 'cm/s', measure: 'cm', label: 'Distance (cm)' },
}

const MOVE_NAMES = {
  forward: 'Forward',
  back: 'Back',
  cw: 'Rotate clockwise',
  ccw: 'Rotate counterclockwise',
  frontLeft: 'Move front left',
  frontRight: 'Move front right',
  backLeft: 'Move back left',
  backRight: 'Move back right',
}

const portSelect = document.querySelector('#port')
const refreshBtn = document.querySelector('#refresh-ports')
const connectBtn = document.querySelector('#connect')
const disconnectBtn = document.querySelector('#disconnect')
const pingBtn = document.querySelector('#ping')
const serialState = document.querySelector('#serial-state')
const espState = document.querySelector('#esp-state')
const pingState = document.querySelector('#ping-state')
const banner = document.querySelector('#banner')
const stopBtn = document.querySelector('#stop-all')
const lastRunText = document.querySelector('#last-run')
const measureForm = document.querySelector('#measure-form')
const measureName = document.querySelector('#measure-name')
const measuredInput = document.querySelector('#measured')
const preview = document.querySelector('#preview')
const logList = document.querySelector('#log')

let socket = null
let reconnectTimer = null
let calibration = { samples: [] }
let lastRun = null
let pendingRun = null
let holdToken = 0

function clamp(value, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return min
  return Math.max(min, Math.min(max, Math.round(n)))
}

function log(text) {
  const item = document.createElement('li')
  item.textContent = text
  logList.prepend(item)
  while (logList.children.length > 12) logList.lastChild.remove()
}

function showBanner(text) {
  if (!text) {
    banner.hidden = true
    banner.textContent = ''
    return
  }
  banner.hidden = false
  banner.textContent = text
}

function send(message) {
  if (!socket || socket.readyState !== WebSocket.OPEN) {
    showBanner('The page is not connected to the Node server. Run npm start, then refresh.')
    return false
  }
  socket.send(JSON.stringify(message))
  return true
}

function invertFlags() {
  return MOTORS.map((id) => {
    const card = document.querySelector(`.motor[data-motor="${id}"]`)
    return card.querySelector('.motor-invert').checked
  })
}

function saveInverts() {
  localStorage.setItem('daq.invert', JSON.stringify(invertFlags()))
}

function loadInverts() {
  try {
    const saved = JSON.parse(localStorage.getItem('daq.invert') || '[]')
    if (!Array.isArray(saved)) return
    MOTORS.forEach((id, index) => {
      const card = document.querySelector(`.motor[data-motor="${id}"]`)
      card.querySelector('.motor-invert').checked = Boolean(saved[index])
    })
  } catch {
    /* ignore a bad local value */
  }
}

function tableSpeed() {
  return clamp(document.querySelector('#table-speed').value, 0, 100)
}

function tableMs() {
  return clamp(document.querySelector('#table-ms').value, 0, 15000)
}

function driveMessage(direction, ms) {
  const speed = tableSpeed()
  if (speed === 0) return null
  return { type: 'drive', mode: direction, speed, ms, invert: invertFlags() }
}

function releaseHolds() {
  holdToken += 1
  document.querySelectorAll('.move.is-active').forEach((button) => button.classList.remove('is-active'))
}

function stopAll() {
  releaseHolds()
  if (send({ type: 'stop' })) log('sent stop')
}

function fullScalePerSecond(measured, ms, speed) {
  if (!(measured >= 0) || ms <= 0 || speed <= 0) return null
  return (measured / (ms / 1000)) * (100 / speed)
}

function formatRate(value, unit) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 'not measured'
  return `${value.toFixed(1)} ${unit} at full speed`
}

function renderRates() {
  document.querySelector('#rate-forward').textContent = formatRate(calibration.forwardCmPerSecAtFull, 'cm/s')
  document.querySelector('#rate-back').textContent = formatRate(calibration.backCmPerSecAtFull, 'cm/s')
  document.querySelector('#rate-cw').textContent = formatRate(calibration.rotateCwDegPerSecAtFull, 'deg/s')
  document.querySelector('#rate-ccw').textContent = formatRate(calibration.rotateCcwDegPerSecAtFull, 'deg/s')
  document.querySelector('#rate-frontLeft').textContent = formatRate(calibration.frontLeftCmPerSecAtFull, 'cm/s')
  document.querySelector('#rate-frontRight').textContent = formatRate(calibration.frontRightCmPerSecAtFull, 'cm/s')
  document.querySelector('#rate-backLeft').textContent = formatRate(calibration.backLeftCmPerSecAtFull, 'cm/s')
  document.querySelector('#rate-backRight').textContent = formatRate(calibration.backRightCmPerSecAtFull, 'cm/s')
}

function renderLastRun() {
  if (!lastRun) {
    lastRunText.textContent = 'Run a timed table move, measure it, then save the number here.'
    measureName.textContent = 'Distance (cm)'
    preview.textContent = ''
    return
  }
  const spec = RATE_FIELDS[lastRun.kind]
  lastRunText.textContent = `${MOVE_NAMES[lastRun.kind]} at speed ${lastRun.speed} for ${lastRun.ms} ms. Type the ${spec.measure === 'cm' ? 'distance' : 'angle'} you measured.`
  measureName.textContent = spec.label
  renderPreview()
}

function renderPreview() {
  if (!lastRun) {
    preview.textContent = ''
    return
  }
  const measured = Number(measuredInput.value)
  const spec = RATE_FIELDS[lastRun.kind]
  const full = fullScalePerSecond(measured, lastRun.ms, lastRun.speed)
  if (full == null || measuredInput.value === '') {
    preview.textContent = ''
    return
  }
  preview.textContent = `${full.toFixed(1)} ${spec.unit} at full speed`
}

function applyStatus(message) {
  const open = Boolean(message.serial)
  serialState.textContent = open ? `Cable open${message.port ? ` · ${message.port}` : ''}` : 'Cable closed'
  serialState.classList.toggle('is-open', open)
  if (open && message.esp) {
    espState.textContent = 'ESP answered'
    espState.className = 'is-ok'
  } else if (open) {
    espState.textContent = 'Waiting for ESP'
    espState.className = 'is-wait'
  } else {
    espState.textContent = 'ESP silent'
    espState.className = ''
  }
  showBanner(message.error || '')
  connectBtn.disabled = false
  connectBtn.textContent = 'Connect'
}

function onSocketMessage(event) {
  let message
  try {
    message = JSON.parse(event.data)
  } catch {
    return
  }
  if (message.type === 'status') applyStatus(message)
  if (message.type === 'pong') {
    pingState.textContent = `Ping ${message.ms} ms`
    log(`pong ${message.ms} ms`)
  }
  if (message.type === 'esp') {
    log(`esp ${JSON.stringify(message.message)}`)
    const body = message.message || {}
    if (body.cmd === 'ack' && (body.op === 'stop' || body.op === 'watchdog')) {
      pendingRun = null
    }
    if (body.cmd === 'ack' && body.op === 'done' && pendingRun) {
      lastRun = pendingRun
      pendingRun = null
      measuredInput.value = ''
      renderLastRun()
    }
  }
  if (message.type === 'error') {
    pendingRun = null
    showBanner(message.message)
  }
  if (message.type === 'log') log(message.line)
}

function connectSocket() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer)
    reconnectTimer = null
  }
  socket = new WebSocket(`ws://${location.host}`)
  socket.addEventListener('open', () => log('page connected to server'))
  socket.addEventListener('message', onSocketMessage)
  socket.addEventListener('close', () => {
    showBanner('Server connection closed. Retrying…')
    reconnectTimer = setTimeout(connectSocket, 1000)
  })
}

async function loadPorts() {
  const previous = portSelect.value || localStorage.getItem('daq.port') || ''
  const response = await fetch('/api/ports')
  const body = await response.json()
  if (!response.ok) throw new Error(body.error || 'Could not list COM ports')
  portSelect.replaceChildren()
  const ports = body.ports || []
  if (ports.length === 0) {
    const option = document.createElement('option')
    option.value = ''
    option.textContent = 'No COM ports found'
    portSelect.append(option)
    return
  }
  for (const port of ports) {
    const option = document.createElement('option')
    option.value = port.path
    option.textContent = port.label || port.path
    portSelect.append(option)
  }
  const match = [...portSelect.options].some((option) => option.value === previous)
  if (match) portSelect.value = previous
}

async function loadCalibration() {
  const response = await fetch('/api/calibration')
  const body = await response.json()
  calibration = body && typeof body === 'object' ? body : {}
  if (!Array.isArray(calibration.samples)) calibration.samples = []
  renderRates()
}

function bindMotors() {
  document.querySelectorAll('.motor').forEach((card) => {
    card.querySelector('.motor-invert').addEventListener('change', saveInverts)
    card.querySelector('.run-motor').addEventListener('click', () => {
      releaseHolds()
      const speed = clamp(card.querySelector('.motor-speed').value, -100, 100)
      const ms = clamp(card.querySelector('.motor-ms').value, 100, 15000)
      card.querySelector('.motor-speed').value = String(speed)
      card.querySelector('.motor-ms').value = String(ms)
      if (speed === 0) {
        showBanner('Set a speed other than 0 before running a motor.')
        return
      }
      const id = Number(card.dataset.motor)
      const invert = card.querySelector('.motor-invert').checked
      if (send({ type: 'motor', id, speed, ms, invert })) {
        pendingRun = null
        log(`sent motor ${id} speed ${speed} for ${ms} ms`)
      }
    })
  })
}

function bindMoves() {
  document.querySelectorAll('.move').forEach((button) => {
    const direction = button.dataset.move
    let timer = null
    let pulse = null
    let holding = false
    let myToken = 0

    function clearTimers() {
      if (timer) clearTimeout(timer)
      timer = null
      if (pulse) clearInterval(pulse)
      pulse = null
    }

    button.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return
      event.preventDefault()
      button.setPointerCapture(event.pointerId)
      holding = false
      clearTimers()
      myToken = ++holdToken
      timer = setTimeout(() => {
        if (myToken !== holdToken) return
        const message = driveMessage(direction, 0)
        if (!message) {
          showBanner('Set a table speed above 0.')
          return
        }
        holding = true
        button.classList.add('is-active')
        const beat = () => {
          if (myToken !== holdToken) return
          const next = driveMessage(direction, 0)
          if (!next) {
            stopAll()
            return
          }
          send(next)
        }
        beat()
        pulse = setInterval(beat, HOLD_PULSE_MS)
        log(`holding ${MOVE_NAMES[direction]}`)
      }, HOLD_AFTER_MS)
    })

    function finish(event, allowTimed) {
      if (button.hasPointerCapture(event.pointerId)) {
        try { button.releasePointerCapture(event.pointerId) } catch { /* already released */ }
      }
      const cancelled = holdToken !== myToken
      const wasHolding = holding
      holding = false
      holdToken += 1
      clearTimers()
      button.classList.remove('is-active')
      if (wasHolding) {
        if (send({ type: 'stop' })) log('sent stop')
        return
      }
      if (!allowTimed || cancelled) return
      const ms = tableMs()
      if (ms < 100) {
        showBanner('Use at least 100 ms for a timed run, or hold the button to run until you let go.')
        return
      }
      const message = driveMessage(direction, ms)
      if (!message) {
        showBanner('Set a table speed above 0.')
        return
      }
      if (!send(message)) return
      pendingRun = { kind: direction, speed: tableSpeed(), ms }
      log(`sent ${MOVE_NAMES[direction]} speed ${pendingRun.speed} for ${ms} ms`)
    }

    button.addEventListener('pointerup', (event) => finish(event, true))
    button.addEventListener('pointercancel', (event) => finish(event, false))
  })
}

measureForm.addEventListener('submit', async (event) => {
  event.preventDefault()
  if (!lastRun) {
    showBanner('Run a timed table move before saving a measurement.')
    return
  }
  const measured = Number(measuredInput.value)
  const spec = RATE_FIELDS[lastRun.kind]
  const full = fullScalePerSecond(measured, lastRun.ms, lastRun.speed)
  if (full == null) {
    showBanner('Enter the distance or angle you measured.')
    return
  }
  const updatedAt = new Date().toISOString()
  const next = {
    ...calibration,
    [spec.key]: full,
    updatedAt,
    samples: calibration.samples.concat([{
      kind: lastRun.kind,
      speed: lastRun.speed,
      ms: lastRun.ms,
      measured,
      unit: spec.measure,
      fullScale: full,
      at: updatedAt,
    }]),
  }
  const response = await fetch('/api/calibration', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(next),
  })
  const body = await response.json().catch(() => ({}))
  if (!response.ok) {
    showBanner(body.error || 'Could not save the calibration.')
    return
  }
  calibration = next
  renderRates()
  showBanner('')
  log(`saved ${MOVE_NAMES[lastRun.kind]} ${full.toFixed(1)} ${spec.unit} at full speed`)
})

measuredInput.addEventListener('input', renderPreview)

refreshBtn.addEventListener('click', () => {
  loadPorts().catch((err) => showBanner(err.message))
})

connectBtn.addEventListener('click', () => {
  const path = portSelect.value
  if (!path) {
    showBanner('Plug in the ESP32, press Refresh, and pick its COM port.')
    return
  }
  localStorage.setItem('daq.port', path)
  connectBtn.disabled = true
  connectBtn.textContent = 'Opening…'
  pingState.textContent = 'Ping —'
  if (!send({ type: 'connect', path })) {
    connectBtn.disabled = false
    connectBtn.textContent = 'Connect'
  }
  log(`opening ${path}`)
})

disconnectBtn.addEventListener('click', () => {
  releaseHolds()
  if (send({ type: 'disconnect' })) log('closing cable')
})

pingBtn.addEventListener('click', () => {
  if (send({ type: 'ping' })) log('sent ping')
})

stopBtn.addEventListener('click', stopAll)

document.addEventListener('keydown', (event) => {
  if (event.target.closest('input, textarea, select')) return
  if (event.code === 'Space' || event.code === 'Escape') {
    event.preventDefault()
    stopAll()
  }
})

loadInverts()
bindMotors()
bindMoves()
renderLastRun()
connectSocket()
loadPorts().catch((err) => showBanner(err.message))
loadCalibration().catch((err) => showBanner(err.message))
