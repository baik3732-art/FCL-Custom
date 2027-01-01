'use strict'

// Mindcraft-inspired always-on reflex layer for SYN 2IR.
// CommonJS adaptation for the embedded Node runtime; no desktop viewer or code sandbox.

const HOLLOW_BLOCKS = new Set(['composter', 'cauldron', 'water_cauldron', 'lava_cauldron', 'powder_snow_cauldron', 'hopper'])
const BAD_BLOCKS = new Set(['lava', 'fire', 'soul_fire', 'magma_block'])
const SIDES = [[1, 0], [-1, 0], [0, 1], [0, -1]]

function installMindcraftReflexes (bot, { onEvent = () => {} } = {}) {
  if (!bot || typeof bot.on !== 'function') throw new Error('A Mineflayer bot is required.')
  let tick = 0
  let wayOut = null
  let lastPhantomHit = 0
  let lastHazardEscape = 0
  let ended = false

  function emit (type, detail = {}) {
    try { onEvent({ type, at: Date.now(), ...detail }) } catch (_) {}
  }
  function blockAt (x, y, z) {
    try {
      const origin = bot.entity && bot.entity.position
      return origin ? bot.blockAt(new origin.constructor(x, y, z), false) : null
    } catch (_) { return null }
  }
  function isFree (x, y, z) {
    const block = blockAt(x, y, z)
    return !block || block.boundingBox !== 'block'
  }
  function isBad (x, y, z) {
    const block = blockAt(x, y, z)
    return Boolean(block && BAD_BLOCKS.has(block.name))
  }
  function clearEscapeControls () {
    for (const key of ['jump', 'forward', 'sprint']) {
      try { bot.setControlState(key, false) } catch (_) {}
    }
  }
  function tickHollow () {
    const entity = bot.entity
    if (!entity || !entity.position || !bot.registry || !bot.world) return
    const pos = entity.position
    const x = Math.floor(pos.x), y = Math.floor(pos.y), z = Math.floor(pos.z)
    const block = blockAt(x, y, z)
    if (!block || !HOLLOW_BLOCKS.has(block.name)) {
      if (wayOut) { wayOut = null; clearEscapeControls() }
      return
    }
    if (bot.game && ['creative', 'spectator'].includes(bot.game.gameMode)) return
    if (!wayOut) {
      const side = SIDES.find(([dx, dz]) =>
        isFree(x + dx, y + 1, z + dz) && isFree(x + dx, y + 2, z + dz) &&
        isFree(x, y + 2, z) && !isBad(x + dx, y, z + dz) && !isBad(x + dx, y - 1, z + dz))
      if (!side) return
      wayOut = { x: x + side[0] + 0.5, z: z + side[1] + 0.5 }
    }
    try { bot.look(Math.atan2(pos.x - wayOut.x, pos.z - wayOut.z), 0, true) } catch (_) {}
    try { bot.setControlState('sneak', false); bot.setControlState('sprint', false); bot.setControlState('back', false) } catch (_) {}
    try { bot.setControlState('jump', true); bot.setControlState('forward', true) } catch (_) {}
    emit('reflex_hollow_escape', { block: block.name, destination: wayOut })
  }
  function tickPhantoms () {
    const entity = bot.entity
    if (!entity || !entity.position || !Number.isFinite(bot.health) || bot.health <= 0) return
    const now = Date.now()
    if (now - lastPhantomHit < 250) return
    const eye = entity.position.offset(0, 1.62, 0)
    let nearest = null, nearestDistance = 3.4
    for (const candidate of Object.values(bot.entities || {})) {
      if (!candidate || candidate.name !== 'phantom' || candidate.isValid === false || !candidate.position) continue
      const distance = candidate.position.offset(0, 0.25, 0).distanceTo(eye)
      if (distance < nearestDistance) { nearest = candidate; nearestDistance = distance }
    }
    if (!nearest || (nearestDistance > 2.2 && now - Math.max(lastPhantomHit, bot._last_swing || 0) < 650)) return
    try {
      bot.attack(nearest)
      lastPhantomHit = now
      bot._last_swing = now
      emit('reflex_phantom_strike', { distance: Number(nearestDistance.toFixed(2)) })
    } catch (_) {}
  }
  function tickHazard () {
    const entity = bot.entity
    if (!entity || !entity.position) return
    const now = Date.now()
    const feet = blockAt(Math.floor(entity.position.x), Math.floor(entity.position.y), Math.floor(entity.position.z))
    const dangerous = entity.isInLava || entity.isOnFire || Boolean(feet && BAD_BLOCKS.has(feet.name))
    if (!dangerous || now - lastHazardEscape < 1500) return
    lastHazardEscape = now
    const x = Math.floor(entity.position.x), y = Math.floor(entity.position.y), z = Math.floor(entity.position.z)
    const candidates = SIDES.map(([dx, dz]) => ({ x: x + dx, y, z: z + dz }))
      .filter(p => isFree(p.x, p.y, p.z) && isFree(p.x, p.y + 1, p.z) &&
        !isBad(p.x, p.y - 1, p.z) && !isBad(p.x, p.y, p.z))
    candidates.sort((a, b) =>
      Math.hypot(a.x + 0.5 - entity.position.x, a.z + 0.5 - entity.position.z) -
      Math.hypot(b.x + 0.5 - entity.position.x, b.z + 0.5 - entity.position.z))
    if (candidates.length) {
      try {
        const { GoalNear } = require('mineflayer-pathfinder').goals
        bot.pathfinder.setGoal(new GoalNear(candidates[0].x, candidates[0].y, candidates[0].z, 0))
      } catch (_) { try { bot.setControlState('jump', true); bot.setControlState('sprint', true) } catch (_) {} }
    } else {
      try { bot.setControlState('jump', true); bot.setControlState('sprint', true) } catch (_) {}
    }
    emit('reflex_hazard_escape', { hazard: entity.isInLava ? 'lava' : 'fire', destination: candidates[0] || null })
  }

  const onPhysicsTick = () => {
    if (ended || !bot.entity) return
    tick++
    tickHollow()
    if (tick % 5 === 0) tickPhantoms()
    if (tick % 2 === 0) tickHazard()
  }
  const onEnd = () => {
    ended = true
    clearEscapeControls()
    bot.removeListener('physicsTick', onPhysicsTick)
  }
  bot.on('physicsTick', onPhysicsTick)
  bot.once('end', onEnd)
  return { stop: onEnd }
}

module.exports = { HOLLOW_BLOCKS, installMindcraftReflexes }
