'use strict'

const { goals } = require('mineflayer-pathfinder')

function sleep (ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(new Error('Action cancelled.'))
    const timer = setTimeout(done, ms)
    function done () {
      if (signal) signal.removeEventListener('abort', cancel)
      resolve()
    }
    function cancel () {
      clearTimeout(timer)
      signal.removeEventListener('abort', cancel)
      reject(new Error('Action cancelled.'))
    }
    if (signal) signal.addEventListener('abort', cancel, { once: true })
  })
}

function distance (a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z)
}

function clearMovement (bot) {
  try { bot.pathfinder.setGoal(null) } catch (_) {}
  try { bot.clearControlStates() } catch (_) {}
}

/**
 * Adapted from XnUnknown/Minecraft-Agent's walkToward:
 * long trips scale their deadline by distance; failure is primarily based on
 * sustained lack of progress, not one fixed 45/90-second timeout.
 */
async function walkToward (bot, getPosition, range = 2, options = {}) {
  if (!bot || !bot.entity || !bot.entity.position || !bot.pathfinder) {
    throw new Error('The bot is not ready to navigate.')
  }
  const {
    signal,
    timeoutMs = 45000,
    longTravelBlocks = 48,
    noProgressMs = 20000,
    maxTravelMs = 600000,
    pollMs = 300,
    onProgress = null
  } = options
  const initialTarget = typeof getPosition === 'function' ? getPosition() : getPosition
  if (!initialTarget || ![initialTarget.x, initialTarget.y, initialTarget.z].every(Number.isFinite)) {
    throw new Error('Navigation target is unavailable or invalid.')
  }
  const startDistance = distance(bot.entity.position, initialTarget)
  const deadlineMs = startDistance > longTravelBlocks
    ? Math.min(maxTravelMs, Math.max(timeoutMs, startDistance * 1000))
    : timeoutMs
  const startedAt = Date.now()
  let bestDistance = startDistance
  let lastProgressAt = startedAt
  let lastIssuedTarget = null
  let lastIssuedAt = 0
  let stalledReplans = 0
  let lastReportAt = 0

  const issueGoal = target => {
    bot.pathfinder.setGoal(new goals.GoalNear(target.x, target.y, target.z, range))
    lastIssuedTarget = { x: target.x, y: target.y, z: target.z }
    lastIssuedAt = Date.now()
  }

  try {
    issueGoal(initialTarget)
    while (Date.now() - startedAt < deadlineMs) {
      if (signal && signal.aborted) throw new Error('Action cancelled.')
      const target = typeof getPosition === 'function' ? getPosition() : getPosition
      if (!target || ![target.x, target.y, target.z].every(Number.isFinite)) {
        throw new Error('Navigation target disappeared or became invalid.')
      }
      const now = Date.now()
      const current = bot.entity.position
      const remaining = distance(current, target)
      if (remaining <= range + 0.5) {
        clearMovement(bot)
        return { arrived: true, distance: Number(remaining.toFixed(1)), elapsedMs: now - startedAt }
      }

      if (remaining < bestDistance - 1) {
        bestDistance = remaining
        lastProgressAt = now
        stalledReplans = 0
        if (onProgress && now - lastReportAt >= 1000) {
          lastReportAt = now
          try { onProgress({ remaining: Number(remaining.toFixed(1)), elapsedMs: now - startedAt }) } catch (_) {}
        }
      }

      const targetMoved = !lastIssuedTarget || distance(lastIssuedTarget, target) > 1.5
      const isMoving = typeof bot.pathfinder.isMoving === 'function'
        ? bot.pathfinder.isMoving()
        : Boolean(bot.pathfinder.goal)
      const pathQuiet = !isMoving && now - lastIssuedAt >= 8000
      if (targetMoved || pathQuiet) issueGoal(target)

      if (now - lastProgressAt >= noProgressMs) {
        if (stalledReplans >= 1) {
          throw new Error('Navigation stalled: no meaningful distance progress after a route refresh.')
        }
        issueGoal(target)
        stalledReplans++
        lastProgressAt = now
      }
      await sleep(pollMs, signal)
    }
    throw new Error('Navigation exceeded its distance-scaled travel deadline.')
  } catch (error) {
    clearMovement(bot)
    throw error
  }
}

/**
 * Bounded outward chunk search adapted from XnUnknown/Minecraft-Agent.
 * Mineflayer only sees chunks streamed around the bot, so a wider search needs
 * real movement and a fresh query after each leg.
 */
async function searchOutward (bot, isPresent, options = {}) {
  const {
    signal,
    legs = [[1, 0], [-1, 0], [0, 1], [0, -1]],
    legDistance = 28,
    legTimeoutMs = 12000,
    onLeg = null
  } = options
  const origin = {
    x: bot.entity.position.x,
    y: bot.entity.position.y,
    z: bot.entity.position.z
  }
  for (let index = 0; index < legs.length; index++) {
    if (signal && signal.aborted) throw new Error('Action cancelled.')
    if (isPresent()) return true
    const [dx, dz] = legs[index]
    // Calculate every spoke from the same origin; using the current position
    // here would make opposite legs retrace the previous route.
    const target = {
      x: Math.floor(origin.x + dx * legDistance),
      y: Math.floor(origin.y),
      z: Math.floor(origin.z + dz * legDistance)
    }
    try {
      await walkToward(bot, target, 3, {
        signal,
        timeoutMs: legTimeoutMs,
        longTravelBlocks: 48,
        noProgressMs: Math.min(legTimeoutMs, 8000),
        maxTravelMs: legTimeoutMs,
        pollMs: 250
      })
    } catch (error) {
      if (signal && signal.aborted) throw error
    }
    if (onLeg) {
      try { onLeg({ index, target, found: Boolean(isPresent()) }) } catch (_) {}
    }
    if (isPresent()) return true
  }
  return Boolean(isPresent())
}

/**
 * Adapted from XnUnknown/Minecraft-Agent's StuckMonitor.
 * It never presses forward against Pathfinder. It tries a brief jump, then
 * reissues the current A* goal while preserving dynamic entity goals.
 */
function createStuckMonitor (bot, options = {}) {
  const checkMs = options.checkMs || 700
  const minProgress = options.minProgress || 0.5
  let timer = null
  let jumpTimer = null
  let lastPosition = null
  let stalls = 0

  function reset () {
    stalls = 0
    lastPosition = null
  }

  function jumpPulse () {
    const entity = bot.entity
    if (!entity || entity.onGround === false || entity.isInWater || entity.isInLava) return
    try { bot.setControlState('jump', true) } catch (_) { return }
    if (jumpTimer) clearTimeout(jumpTimer)
    jumpTimer = setTimeout(() => {
      jumpTimer = null
      try { bot.setControlState('jump', false) } catch (_) {}
    }, 350)
    if (options.onRecovery) options.onRecovery({ action: 'jump' })
  }

  function repath () {
    const pathfinder = bot.pathfinder
    const goal = pathfinder && pathfinder.goal
    if (!goal || typeof pathfinder.setGoal !== 'function') return
    try {
      pathfinder.setGoal(goal, Boolean(goal.entity))
      if (options.onRecovery) options.onRecovery({ action: 'repath' })
    } catch (_) {}
  }

  function tick () {
    if (!bot.entity || !bot.entity.position || !bot.pathfinder) return reset()
    const pathfinder = bot.pathfinder
    const moving = typeof pathfinder.isMoving === 'function'
      ? pathfinder.isMoving()
      : Boolean(pathfinder.goal)
    const mining = typeof pathfinder.isMining === 'function' && pathfinder.isMining()
    const building = typeof pathfinder.isBuilding === 'function' && pathfinder.isBuilding()
    if (!moving || mining || building || bot.targetDigBlock) {
      return reset()
    }
    const p = bot.entity.position
    if (lastPosition) {
      const moved = Math.hypot(p.x - lastPosition.x, p.z - lastPosition.z) + Math.abs(p.y - lastPosition.y)
      if (moved < minProgress) {
        stalls++
        if (stalls === 2) jumpPulse()
        else if (stalls >= 4) {
          repath()
          stalls = 0
        }
      } else {
        stalls = 0
      }
    }
    lastPosition = { x: p.x, y: p.y, z: p.z }
  }

  return {
    start () {
      if (timer) return
      timer = setInterval(() => {
        try { tick() } catch (_) {}
      }, checkMs)
      if (typeof timer.unref === 'function') timer.unref()
    },
    stop () {
      if (timer) clearInterval(timer)
      timer = null
      if (jumpTimer) clearTimeout(jumpTimer)
      jumpTimer = null
      try { bot.setControlState('jump', false) } catch (_) {}
      reset()
    },
    tick
  }
}

module.exports = { walkToward, searchOutward, createStuckMonitor }
