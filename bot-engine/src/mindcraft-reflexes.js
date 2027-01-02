'use strict'

// Mindcraft-inspired always-on reflex layer for SYN 2IR.
// CommonJS adaptation for the embedded Node runtime; no desktop viewer or code sandbox.

const HOLLOW_BLOCKS = new Set(['composter', 'cauldron', 'water_cauldron', 'lava_cauldron', 'powder_snow_cauldron', 'hopper'])
const BAD_BLOCKS = new Set(['lava', 'fire', 'soul_fire', 'magma_block'])
const SIDES = [[1, 0], [-1, 0], [0, 1], [0, -1]]
const HOSTILE_TYPES = new Set(['mob', 'hostile'])
const SHIELD_REFLEX_COOLDOWN_MS = 650
const SHIELD_REFLEX_HOLD_MS = 550


const HOSTILE_NAMES = new Set([
  'blaze', 'breeze', 'cave_spider', 'creeper', 'drowned', 'elder_guardian',
  'enderman', 'endermite', 'evoker', 'ghast', 'guardian', 'hoglin', 'husk',
  'magma_cube', 'phantom', 'piglin_brute', 'pillager', 'ravager', 'shulker',
  'silverfish', 'skeleton', 'slime', 'spider', 'stray', 'vex', 'vindicator',
  'warden', 'witch', 'wither_skeleton', 'zoglin', 'zombie',
  'zombie_villager', 'zombified_piglin'
])

function resolveHostileAttacker (bot, damage) {
  const direct = damage && damage.sourceEntity
  if (direct && (direct.username || String(direct.type || '').toLowerCase() === 'player')) return direct
  if (direct && (HOSTILE_TYPES.has(String(direct.type || '').toLowerCase()) ||
      String(direct.kind || '') === 'Hostile mobs')) return direct
  const sourceName = String(damage && damage.sourceName || '').toLowerCase().replace(/^minecraft:/, '').trim()
  const sourceId = damage && (damage.sourceCauseEntityId == null ? damage.sourceEntityId : damage.sourceCauseEntityId)
  const entities = Object.values(bot.entities || {}).filter(entity =>
    entity && !entity.username &&
    String(entity.type || '').toLowerCase() !== 'player' &&
    (HOSTILE_TYPES.has(String(entity.type || '').toLowerCase()) || String(entity.kind || '') === 'Hostile mobs') &&
    entity.position
  )
  let attacker = sourceId == null ? null : entities.find(entity => entity.id === sourceId)
  if (!attacker && sourceName) attacker = entities.find(entity => String(entity.name || '').toLowerCase() === sourceName)
  if (!attacker && damage && damage.sourcePosition && [damage.sourcePosition.x, damage.sourcePosition.y, damage.sourcePosition.z].every(Number.isFinite)) {
    const position = damage.sourcePosition
    attacker = entities.slice().sort((a, b) =>
      a.position.distanceTo(position) - b.position.distanceTo(position)
    )[0] || null
  }
  if (!attacker && HOSTILE_NAMES.has(sourceName)) {
    attacker = entities.slice().sort((a, b) =>
      a.position.distanceTo(bot.entity.position) - b.position.distanceTo(bot.entity.position)
    )[0] || null
  }
  if (attacker) {
    emitFallbackEvent(bot, damage, attacker)
    return attacker
  }
  if (HOSTILE_NAMES.has(sourceName)) {
    const position = damage && damage.sourcePosition
    return {
      id: sourceId == null ? null : sourceId,
      name: sourceName,
      type: 'hostile',
      position: position && [position.x, position.y, position.z].every(Number.isFinite)
        ? new bot.entity.position.constructor(position.x, position.y, position.z)
        : null
    }
  }
  return null
}

function emitFallbackEvent (bot, damage, attacker) {
  // Event callback is attached below after installMindcraftReflexes creates emit().
  if (typeof bot.__synReflexEmit === 'function') {
    bot.__synReflexEmit('reflex_damage_source_fallback', {
      sourceName: String(damage && damage.sourceName || 'unknown'),
      attacker: String(attacker.name || attacker.type || 'hostile'),
      attackerId: attacker.id == null ? null : attacker.id
    })
  }
}

function installMindcraftReflexes (bot, { onEvent = () => {}, shouldDeferShield = () => undefined } = {}) {
  if (!bot || typeof bot.on !== 'function') throw new Error('A Mineflayer bot is required.')
  let tick = 0
  let wayOut = null
  let lastPhantomHit = 0
  let lastHazardEscape = 0
  let lastShieldBlockAt = 0
  let lastRetaliationAt = 0
  let lastShieldDiagnosticAt = 0
  let shieldBlockActive = false
  let shieldBlockTimer = null
  let shieldBlockResolve = null
  let activeShieldTarget = null
  let activeEvasiveControl = null
  let ended = false

  function emit (type, detail = {}) {
    try { onEvent({ type, at: Date.now(), ...detail }) } catch (_) {}
  }
  bot.__synReflexEmit = emit

  function attemptRetaliation (attacker) {
    const now = Date.now()
    if (now - lastRetaliationAt < 700 || !attacker || !attacker.position ||
        !bot.entity || !bot.entity.position || typeof bot.attack !== 'function' ||
        (bot.pvp && bot.pvp.target)) return false
    const weapon = bot.heldItem
    if (!weapon || !/(sword|axe)$/.test(String(weapon.name || ''))) return false
    const distance = attacker.position.distanceTo(bot.entity.position)
    if (!Number.isFinite(distance) || distance > 3.4) return false
    try {
      bot.attack(attacker)
      lastRetaliationAt = now
      emit('reflex_retaliation', {
        attacker: String(attacker.name || attacker.type || 'hostile'),
        attackerId: attacker.id == null ? null : attacker.id,
        weapon: weapon.name,
        distance: Number(distance.toFixed(2))
      })
      return true
    } catch (error) {
      emit('reflex_retaliation_failed', {
        attacker: String(attacker.name || attacker.type || 'hostile'),
        message: String(error && error.message || error).slice(0, 120)
      })
      return false
    }
  }

  async function onDamage (damage) {
    const attacker = resolveHostileAttacker(bot, damage)
    const sourceName = String(damage && damage.sourceName || 'unknown')
    if (!attacker || attacker.username || String(attacker.type || '').toLowerCase() === 'player') {
      emit('reflex_damage_ignored', {
        sourceName,
        sourceResolved: Boolean(damage && damage.sourceResolved),
        sourceType: attacker ? String(attacker.type || 'unknown') : 'unresolved'
      })
      return false
    }
    if (!HOSTILE_TYPES.has(String(attacker.type || '').toLowerCase()) &&
        String(attacker.kind || '') !== 'Hostile mobs') {
      emit('reflex_damage_ignored', { sourceName, sourceType: String(attacker.type || 'unknown') })
      return false
    }
    emit('reflex_damage_received', {
      sourceName,
      sourceType: String(attacker.type || 'unknown'),
      sourceResolved: Boolean(damage && damage.sourceResolved),
      attackerId: attacker.id == null ? null : attacker.id
    })
    if (ended) return false
    if (shieldBlockActive) {
      await retargetActiveShield(attacker)
      return false
    }
    let combatOwnsControls = false
    let pauseCombatForShield = false
    try {
      const shieldMode = shouldDeferShield(attacker)
      combatOwnsControls = shieldMode === true ||
        (shieldMode == null && Boolean(bot.pvp && bot.pvp.target))
      pauseCombatForShield = shieldMode === 'pause'
    } catch (_) {
      combatOwnsControls = Boolean(bot.pvp && bot.pvp.target)
    }
    if (combatOwnsControls) {
      // The PVP plugin already times shield release/re-raise around its own
      // attacks. During combat or retreat, a second shield loop would race
      // its item state and direct movement controls.
      emit('reflex_shield_deferred_to_combat_owner', {
        attacker: String(attacker.name || attacker.type || 'hostile'),
        attackerId: attacker.id == null ? null : attacker.id,
        pvpTarget: bot.pvp && bot.pvp.target
          ? String(bot.pvp.target.name || bot.pvp.target.type || 'unknown')
          : null
      })
      return false
    }
    if (Date.now() - lastShieldBlockAt < SHIELD_REFLEX_COOLDOWN_MS) {
      if (!pauseCombatForShield) attemptRetaliation(attacker)
      return false
    }
    if (!bot.inventory || typeof bot.inventory.items !== 'function' ||
        typeof bot.getEquipmentDestSlot !== 'function' ||
        typeof bot.equip !== 'function' ||
        typeof bot.activateItem !== 'function' ||
        typeof bot.deactivateItem !== 'function') {
      emit('reflex_shield_unavailable', { reason: 'offhand_api_missing', sourceName })
      attemptRetaliation(attacker)
      return false
    }

    let offhandIndex
    try { offhandIndex = bot.getEquipmentDestSlot('off-hand') } catch (_) {
      emit('reflex_shield_unavailable', { reason: 'offhand_slot_lookup_failed', sourceName })
      attemptRetaliation(attacker)
      return false
    }
    const slots = bot.inventory.slots || []
    // Mineflayer entity equipment arrays vary by protocol generation and may
    // include the off-hand at a different index. The authoritative inventory
    // destination slot is checked first; then scan all observed equipment.
    const offhandItem = Number.isInteger(offhandIndex) && offhandIndex >= 0 && offhandIndex < slots.length
      ? slots[offhandIndex]
      : null
    const observedShield = bot.entity && Array.isArray(bot.entity.equipment)
      ? bot.entity.equipment.find(item => item && String(item.name || '').includes('shield'))
      : null
    let shield = offhandItem && String(offhandItem.name || '').includes('shield')
      ? offhandItem
      : (observedShield || null)
    const alreadyEquipped = Boolean(
      (offhandItem && String(offhandItem.name || '').includes('shield')) || observedShield
    )
    if (!shield || !String(shield.name || '').includes('shield')) {
      shield = bot.inventory.items().find(item => String(item.name || '').includes('shield'))
    }
    if (!shield) {
      const now = Date.now()
      if (now - lastShieldDiagnosticAt > 1000) {
        lastShieldDiagnosticAt = now
        emit('reflex_shield_unavailable', { reason: 'no_shield_found', offhandIndex, sourceName })
      }
      attemptRetaliation(attacker)
      return false
    }

    lastShieldBlockAt = Date.now()
    shieldBlockActive = true
    activeShieldTarget = attacker
    activeEvasiveControl = null
    let activated = false
    let blocked = false
    let sprintLockTimer = null
    let previousSprint = false
    let previousForward = false
    let previousBack = false
    let previousLeft = false
    let previousRight = false
    try {
      if (!alreadyEquipped) await bot.equip(shield, 'off-hand')
      if (typeof bot.getControlState === 'function') {
        previousSprint = Boolean(bot.getControlState('sprint'))
        previousForward = Boolean(bot.getControlState('forward'))
        previousBack = Boolean(bot.getControlState('back'))
        previousLeft = Boolean(bot.getControlState('left'))
        previousRight = Boolean(bot.getControlState('right'))
      }
      if (typeof bot.setControlState === 'function') {
        bot.setControlState('sprint', false)
        bot.setControlState('forward', false)
        sprintLockTimer = setInterval(() => {
          try {
            if (!ended) {
              bot.setControlState('sprint', false)
              applyEvasiveControl()
            }
          } catch (_) {}
        }, 50)
      }
      if (ended) return false
      bot.activateItem(true)
      activated = true
      emit('reflex_shield_block_started', {
        attacker: String(attacker.name || attacker.type || 'hostile'),
        attackerId: attacker.id == null ? null : attacker.id,
        durationMs: SHIELD_REFLEX_HOLD_MS
      })
      await lookAtThreat(attacker)
      activeEvasiveControl = chooseEvasiveControl(attacker)
      applyEvasiveControl()
      if (activeEvasiveControl) {
        emit('reflex_evasive_step_started', { direction: activeEvasiveControl, distance: 0.8, durationMs: SHIELD_REFLEX_HOLD_MS })
      }
      await new Promise(resolve => {
        shieldBlockResolve = resolve
        shieldBlockTimer = setTimeout(resolve, SHIELD_REFLEX_HOLD_MS)
      })
      blocked = true
    } catch (error) {
      emit('reflex_shield_block_failed', {
        attacker: String(attacker.name || attacker.type || 'hostile'),
        message: String(error && error.message || error).slice(0, 140)
      })
    } finally {
      if (shieldBlockTimer) clearTimeout(shieldBlockTimer)
      shieldBlockTimer = null
      shieldBlockResolve = null
      if (sprintLockTimer) clearInterval(sprintLockTimer)
      if (activated) {
        try { bot.deactivateItem() } catch (_) {}
        emit('reflex_shield_block_released', {
          attacker: String(attacker.name || attacker.type || 'hostile')
        })
      }
      if (typeof bot.setControlState === 'function') {
        try {
          bot.setControlState('sprint', previousSprint)
          bot.setControlState('forward', previousForward)
          bot.setControlState('back', previousBack)
          bot.setControlState('left', previousLeft)
          bot.setControlState('right', previousRight)
        } catch (_) {}
      }
      if (activeEvasiveControl) emit('reflex_evasive_step_released', { direction: activeEvasiveControl })
      const counterTarget = activeShieldTarget || attacker
      activeShieldTarget = null
      activeEvasiveControl = null
      shieldBlockActive = false
      if (pauseCombatForShield) {
        emit('reflex_retaliation_deferred_to_combat_resume', {
          attacker: String(counterTarget && (counterTarget.name || counterTarget.type) || 'hostile')
        })
      } else {
        attemptRetaliation(counterTarget)
      }
    }
    return blocked
  }
  async function lookAtThreat (attacker) {
    if (!attacker || !attacker.position || typeof bot.lookAt !== 'function') return
    try {
      const height = Number.isFinite(attacker.height) ? attacker.height * 0.7 : 1.2
      const looking = Promise.resolve(bot.lookAt(attacker.position.offset(0, height, 0), true)).catch(() => {})
      await Promise.race([looking, new Promise(resolve => setTimeout(resolve, 150))])
    } catch (_) {}
  }

  function refreshShieldHold () {
    if (!shieldBlockResolve) return
    if (shieldBlockTimer) clearTimeout(shieldBlockTimer)
    shieldBlockTimer = setTimeout(() => {
      if (shieldBlockResolve) shieldBlockResolve()
    }, SHIELD_REFLEX_HOLD_MS)
  }

  async function retargetActiveShield (attacker) {
    activeShieldTarget = attacker || activeShieldTarget
    await lookAtThreat(attacker)
    activeEvasiveControl = chooseEvasiveControl(attacker)
    applyEvasiveControl()
    refreshShieldHold()
    emit('reflex_shield_retargeted', {
      attacker: String(attacker.name || attacker.type || 'hostile'),
      attackerId: attacker.id == null ? null : attacker.id,
      evasiveControl: activeEvasiveControl
    })
  }

  function chooseEvasiveControl (attacker) {
    const position = bot.entity && bot.entity.position
    if (!position || typeof position.offset !== 'function') return null
    const yaw = Number.isFinite(bot.entity.yaw) ? bot.entity.yaw : 0
    const directions = [
      { control: 'back', dx: -Math.sin(yaw), dz: Math.cos(yaw) },
      { control: 'left', dx: -Math.cos(yaw), dz: -Math.sin(yaw) },
      { control: 'right', dx: Math.cos(yaw), dz: Math.sin(yaw) }
    ]
    const hostiles = Object.values(bot.entities || {}).filter(entity =>
      entity && entity.position && !entity.username &&
      (HOSTILE_TYPES.has(String(entity.type || '').toLowerCase()) || String(entity.kind || '') === 'Hostile mobs')
    )
    if (attacker && attacker.position && !hostiles.some(entity => entity.id === attacker.id)) hostiles.push(attacker)
    const candidates = directions.map(direction => {
      const candidate = position.offset(direction.dx * 0.8, 0, direction.dz * 0.8)
      if (!safeStandAt(candidate)) return null
      const distances = hostiles.map(entity => candidate.distanceTo(entity.position)).filter(Number.isFinite)
      const minimumDistance = distances.length ? Math.min(...distances) : 0
      return { control: direction.control, score: minimumDistance }
    }).filter(Boolean)
    candidates.sort((a, b) => b.score - a.score)
    return candidates.length ? candidates[0].control : null
  }

  function applyEvasiveControl () {
    if (typeof bot.setControlState !== 'function') return
    for (const control of ['back', 'left', 'right']) {
      bot.setControlState(control, control === activeEvasiveControl)
    }
    bot.setControlState('forward', false)
    bot.setControlState('sprint', false)
  }

  function blockAt (x, y, z) {
    try {
      const origin = bot.entity && bot.entity.position
      return origin ? bot.blockAt(new origin.constructor(x, y, z), false) : null
    } catch (_) { return null }
  }
  function safeStandAt (position) {
    if (!position) return false
    const x = Math.floor(position.x)
    const y = Math.floor(position.y)
    const z = Math.floor(position.z)
    const feet = blockAt(x, y, z)
    const head = blockAt(x, y + 1, z)
    const floor = blockAt(x, y - 1, z)
    return Boolean(feet && head && floor &&
      feet.boundingBox !== 'block' &&
      head.boundingBox !== 'block' &&
      floor.boundingBox === 'block' &&
      !BAD_BLOCKS.has(String(floor.name || '')))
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
    if (shieldBlockTimer) clearTimeout(shieldBlockTimer)
    shieldBlockTimer = null
    if (shieldBlockResolve) shieldBlockResolve()
    shieldBlockResolve = null
    try { bot.deactivateItem() } catch (_) {}
    if (bot.__synReflexEmit === emit) delete bot.__synReflexEmit
    bot.removeListener('physicsTick', onPhysicsTick)
  }
  bot.on('physicsTick', onPhysicsTick)
  bot.once('end', onEnd)
  return { stop: onEnd, onDamage, isMovementLocked: () => shieldBlockActive }
}

module.exports = { HOLLOW_BLOCKS, installMindcraftReflexes }
