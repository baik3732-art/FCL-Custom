'use strict'

const fs = require('node:fs')
const net = require('node:net')
const crypto = require('node:crypto')
const { createMinecraftBotEngine } = require('./src/engine')

const args = process.argv.slice(2)
function argument (name) {
  const index = args.indexOf(name)
  return index >= 0 ? args[index + 1] : ''
}

const socketPath = argument('--socket')
const authToken = argument('--token')
if (!socketPath || !authToken || authToken.length < 32) {
  throw new Error('Missing private IPC socket configuration.')
}

const MAX_LINE = 64 * 1024
const pendingEvents = []
let activeSocket = null
let serverClosing = false

function writePacket (socket, packet) {
  if (!socket || socket.destroyed || !socket.writable) return false
  try {
    socket.write(JSON.stringify(packet) + '\n')
    return true
  } catch (_) {
    return false
  }
}

function publish (event) {
  const packet = { type: 'event', event }
  if (!writePacket(activeSocket, packet)) {
    pendingEvents.push(packet)
    if (pendingEvents.length > 64) pendingEvents.shift()
  }
}

function drainEvents () {
  while (pendingEvents.length > 0) {
    if (!writePacket(activeSocket, pendingEvents[0])) break
    pendingEvents.shift()
  }
}

const engine = createMinecraftBotEngine({ onEvent: publish })

async function handleRequest (request) {
  const payload = request.payload && typeof request.payload === 'object' ? request.payload : {}
  switch (request.type) {
    case 'connect':
      return engine.connect(payload)
    case 'mission':
      return engine.setMission(payload.mission)
    case 'home':
      return engine.setHome()
    case 'display_name':
      return engine.setDisplayName(payload.name)
    case 'pvp_policy':
      return engine.setPvpPolicy(payload.enabled === true, payload.allowedTargets)
    case 'attack_player':
      return engine.attackPlayer(payload.username)
    case 'chat':
      return engine.sendChat(payload.message)
    case 'status':
      return engine.status(payload.query || '')
    case 'planner_request_started':
      return engine.beginPlannerRequest(payload.requestId)
    case 'validate_planner_response':
      return engine.validatePlannerResponse(payload.raw)
    case 'planner_response':
      return engine.applyPlannerResponse(payload.raw, payload.requestId)
    case 'native_tools':
      return engine.getNativeTools(payload.group || null)
    case 'execute_native_tool':
      return engine.executeNativeTool(payload.name, payload.arguments, payload.requestId, payload.goal)
    case 'native_tool_run_finished':
      return engine.finishNativeToolRun(payload.requestId)
    case 'disconnect':
      await engine.disconnect('SYN Android service stopped the bot')
      serverClosing = true
      if (activeSocket) activeSocket.end()
      server.close(() => {
        try { fs.unlinkSync(socketPath) } catch (_) {}
      })
      return { stopped: true }
    default:
      throw new Error('Unsupported IPC request type.')
  }
}

try { fs.unlinkSync(socketPath) } catch (_) {}

const server = net.createServer(socket => {
  if (activeSocket && !activeSocket.destroyed) {
    socket.destroy()
    return
  }

  socket.setEncoding('utf8')
  socket.setNoDelay(true)
  let buffer = ''
  let authenticated = false
  activeSocket = socket

  socket.on('data', chunk => {
    buffer += chunk
    if (buffer.length > MAX_LINE && !buffer.includes('\n')) {
      socket.destroy(new Error('IPC request too large.'))
      return
    }

    let newline
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline)
      buffer = buffer.slice(newline + 1)
      if (!line) continue
      if (line.length > MAX_LINE) {
        socket.destroy(new Error('IPC request too large.'))
        return
      }

      let message
      try { message = JSON.parse(line) } catch (_) {
        socket.destroy(new Error('Invalid IPC JSON.'))
        return
      }

      if (!authenticated) {
        if (!message || message.type !== 'auth' || typeof message.token !== 'string') {
          socket.destroy()
          return
        }
        const supplied = Buffer.from(message.token)
        const expected = Buffer.from(authToken)
        if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) {
          socket.destroy()
          return
        }
        authenticated = true
        writePacket(socket, { type: 'ready', protocol: 1, minecraftVersion: '26.1' })
        drainEvents()
        continue
      }

      if (!message || !Number.isSafeInteger(message.id) ||
          typeof message.type !== 'string' || message.type.length > 40) {
        socket.destroy(new Error('Invalid IPC request envelope.'))
        return
      }

      Promise.resolve()
        .then(() => handleRequest(message))
        .then(result => writePacket(socket, { id: message.id, ok: true, result: result == null ? null : result }))
        .catch(error => writePacket(socket, {
          id: message.id,
          ok: false,
          error: String(error && error.message || error).slice(0, 300)
        }))
    }
  })

  socket.on('close', () => {
    if (activeSocket === socket) activeSocket = null
  })
  socket.on('error', error => publish({ type: 'ipc_error', message: String(error.message).slice(0, 200) }))
})

server.on('error', error => {
  publish({ type: 'fatal', message: String(error.message).slice(0, 200) })
  serverClosing = true
})
server.listen(socketPath, () => {
  try { fs.chmodSync(socketPath, 0o600) } catch (_) {}
  publish({ type: 'runtime_ready', protocol: 1, minecraftVersion: '26.1' })
})

process.on('unhandledRejection', reason => {
  publish({ type: 'runtime_error', message: String(reason && reason.message || reason).slice(0, 240) })
})

process.on('SIGTERM', () => {
  if (serverClosing) return
  serverClosing = true
  void engine.disconnect('Node runtime received SIGTERM').finally(() => {
    if (activeSocket) activeSocket.end()
    server.close(() => {
      try { fs.unlinkSync(socketPath) } catch (_) {}
    })
  })
})
