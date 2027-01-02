'use strict'

const { STATE } = require('./combat-permission')

const HP_ENTER = 6
const HP_EXIT = 16
const FIGHT_ENTER = 6
const FIGHT_EXIT = 32
const REFLEX_SCAN_INTERVAL_MS = 100
const SAFE_DISTANCE = 24
const NO_HIT_MS = 4000
const COMBAT_MODES = new Set(['auto', 'aggressive', 'defensive', 'circle', 'kite', 'backstep', 'left', 'right'])
const HOSTILE_ENTITY_NAMES = new Set([
  'blaze', 'breeze', 'cave_spider', 'creeper', 'drowned', 'elder_guardian',
  'enderman', 'endermite', 'evoker', 'ghast', 'guardian', 'hoglin', 'husk',
  'magma_cube', 'phantom', 'piglin_brute', 'pillager', 'ravager', 'shulker',
  'silverfish', 'skeleton', 'slime', 'spider', 'stray', 'vex', 'vindicator',
  'warden', 'witch', 'wither_skeleton', 'zoglin', 'zombie',
  'zombie_villager', 'zombified_piglin'
])

function hasOffhandShield (bot) {
  let index = -1
  try {
    if (typeof bot.getEquipmentDestSlot === 'function') index = bot.getEquipmentDestSlot('off-hand')
  } catch (_) {}
  const slot = bot.inventory && Array.isArray(bot.inventory.slots) && index >= 0
    ? bot.inventory.slots[index]
    : null
  if (slot && /shield/.test(String(slot.name || ''))) return true
  const equipment = bot.entity && Array.isArray(bot.entity.equipment) ? bot.entity.equipment : []
  return equipment.some(item => item && /shield/.test(String(item.name || '')))
}

function distanceTo (a, b) {
  if (!a || !b) return Infinity
  const value = typeof a.distanceTo === 'function'
    ? a.distanceTo(b)
    : Math.hypot(Number(a.x) - Number(b.x), Number(a.y) - Number(b.y), Number(a.z) - Number(b.z))
  return Number.isFinite(value) ? value : Infinity
}

function isHostile (entity) {
  if (!entity || entity.username || String(entity.type || '').toLowerCase() === 'player') return false
  const type = String(entity.type || '').toLowerCase()
  const kind = String(entity.kind || '')
  const name = String(entity.name || entity.mobType || '').toLowerCase().replace(/^minecraft:/, '')
  return type === 'hostile' || kind === 'Hostile mobs' || HOSTILE_ENTITY_NAMES.has(name)
}

class CombatController {
  constructor (bot, { runAttack, consumeFood, onEvent = () => {}, now = () => Date.now() } = {}) {
    if (!bot) throw new Error('A Mineflayer bot is required.')
    if (typeof runAttack !== 'function') throw new Error('A combat attack executor is required.')
    this.bot = bot
    this.runAttack = runAttack
    this.consumeFood = typeof consumeFood === 'function' ? consumeFood : null
    this.onEvent = onEvent
    this.now = now
    this.state = STATE.IDLE
    this.strategy = { mode: 'defensive', range: 2.6 }
    this.targetName = ''
    this.lastHitAt = 0
    this.escapeStartedAt = 0
    this.escapeDestination = null
    this._sequence = 0
    this._abortController = null
    this._runPromise = null
    this._eating = false
    this._eatPromise = null
    this._escapeShieldActive = false
    this._ownsNavigation = false
    this.navigationDestination = null
    this._ended = false
    this._nextAutoEngageAt = 0
    this._lastReflexScanAt = 0
    this._tickListener = () => this.tick()
    if (typeof bot.on === 'function') bot.on('physicsTick', this._tickListener)
  }

  emit (type, detail = {}) {
    try { this.onEvent({ type, at: this.now(), ...detail }) } catch (_) {}
  }

  setState (state, detail = {}) {
    if (this.state === state) return
    const previous = this.state
    this.state = state
    this.emit('combat_state_changed', { previous, state, ...detail })
  }

  ownsControls () {
    return this.state === STATE.FIGHT || this.state === STATE.LOW_HP_ESCAPE || this._ownsNavigation
  }

  snapshot () {
    return {
      state: this.state,
      active: Boolean(this._runPromise),
      target: this.targetName || null,
      strategy: { ...this.strategy },
      lastHitAt: this.lastHitAt || null,
      escapeDestination: this.escapeDestination
    }
  }

  async engage (targetName) {
    const name = String(targetName || '').trim().toLowerCase().replace(/^minecraft:/, '')
    if (!/^[a-z0-9_.-]{1,64}$/.test(name)) throw new Error('Combat target name is invalid.')
    if (this._ended) throw new Error('Combat controller has stopped.')
    if (this.state === STATE.LOW_HP_ESCAPE) {
      throw new Error('Attack request rejected while low-health escape is active.')
    }
    if (this._runPromise && this.targetName === name) {
      return { started: true, alreadyActive: true, target: name, strategy: { ...this.strategy }, executorOwned: true }
    }
    if (this._runPromise) this.stopAttack('retarget')

    this._ownsNavigation = false
    this.navigationDestination = null
    this.targetName = name
    this.setState(STATE.FIGHT, { target: name })
    const sequence = ++this._sequence
    const abortController = new AbortController()
    this._abortController = abortController
    const run = Promise.resolve().then(() =>
      this.runAttack(name, abortController.signal, () => ({ ...this.strategy }))
    )
    this._runPromise = run
    run.then(
      result => this.finishAttack(sequence, null, result),
      error => this.finishAttack(sequence, error, null)
    )
    this.emit('combat_attack_started', { target: name, strategy: { ...this.strategy } })
    return { started: true, target: name, strategy: { ...this.strategy }, executorOwned: true }
  }

  finishAttack (sequence, error, result) {
    if (sequence !== this._sequence) return
    this._runPromise = null
    this._abortController = null
    const target = this.targetName
    this.targetName = ''
    if (error) {
      this._nextAutoEngageAt = this.now() + 1500
      this.emit('combat_attack_failed', {
        target,
        message: String(error && error.message || error).slice(0, 240)
      })
    } else {
      this.emit('combat_attack_finished', { target, result })
    }
    if (this.state === STATE.FIGHT) this.setState(STATE.IDLE, { target })
  }

  applyStrategy ({ mode, range } = {}) {
    if (mode != null) {
      const normalized = String(mode).trim().toLowerCase()
      if (!COMBAT_MODES.has(normalized)) throw new Error('Unsupported combat mode.')
      this.strategy.mode = normalized
    }
    if (range != null) {
      const value = Number(range)
      if (!Number.isFinite(value) || value < 2 || value > 4.2) {
        throw new Error('Combat range must be between 2 and 4.2 blocks.')
      }
      this.strategy.range = value
    }
    if (this.bot.pvp) {
      const preferredRange = this.strategy.range
      const mode = this.strategy.mode
      this.bot.pvp.followRange = mode === 'aggressive'
        ? Math.max(1.2, preferredRange - 1.1)
        : mode === 'defensive' || mode === 'kite'
          ? Math.min(3.6, preferredRange - 0.2)
          : Math.max(1.6, preferredRange - 0.6)
      this.bot.pvp.attackRange = Math.min(4.2, Math.max(2.7, preferredRange + 0.2))
      const target = this.bot.pvp.target
      if (target && this.bot.pathfinder && typeof this.bot.pathfinder.setGoal === 'function') {
        try {
          const { goals } = require('mineflayer-pathfinder')
          this.bot.pathfinder.setGoal(new goals.GoalFollow(target, this.bot.pvp.followRange), true)
        } catch (_) {}
      }
    }
    this.emit('combat_strategy_changed', { strategy: { ...this.strategy } })
    return { strategy: { ...this.strategy }, active: Boolean(this._runPromise) }
  }

  reposition (mode = 'circle') {
    const normalized = String(mode || 'circle').trim().toLowerCase()
    if (!['circle', 'backstep', 'left', 'right', 'kite'].includes(normalized)) {
      throw new Error('Unsupported reposition mode.')
    }
    if (this.state === STATE.LOW_HP_ESCAPE) {
      const escape = this.startRetreat(12)
      return { reposition: normalized, state: this.state, escape }
    }
    this.applyStrategy({ mode: normalized })
    return { reposition: normalized, state: this.state }
  }

  onDamage (damage) {
    this.lastHitAt = this.now()
    const attacker = damage && damage.sourceEntity
    this.emit('combat_damage_observed', {
      source: String(damage && damage.sourceName || attacker && attacker.name || 'unknown'),
      sourceResolved: Boolean(damage && damage.sourceResolved)
    })
    if (Number.isFinite(this.bot.health) && this.bot.health < HP_ENTER &&
        this.state !== STATE.LOW_HP_ESCAPE) {
      this.enterLowHealthEscape('critical_health')
    }
  }

  tick () {
    if (this._ended || !this.bot.entity || !this.bot.entity.position) return
    const now = this.now()
    if (now - this._lastReflexScanAt < REFLEX_SCAN_INTERVAL_MS) return
    this._lastReflexScanAt = now
    const health = Number(this.bot.health)
    const nearestThreat = this.nearestHostile()
    if (this.state !== STATE.LOW_HP_ESCAPE && Number.isFinite(health) &&
        health < HP_ENTER &&
        (this.state === STATE.FIGHT || nearestThreat.distance <= SAFE_DISTANCE)) {
      this.enterLowHealthEscape('critical_health')
      return
    }
    if (this._ownsNavigation && this.navigationDestination) {
      const navigationDistance = distanceTo(this.bot.entity.position, this.navigationDestination)
      if (navigationDistance <= this.navigationDestination.radius + 0.5) {
        this._ownsNavigation = false
        this.navigationDestination = null
        this.emit('combat_goto_completed')
      }
    }
    const playerPvpActive = Boolean(this.bot.pvp && this.bot.pvp.target &&
      (this.bot.pvp.target.username || String(this.bot.pvp.target.type || '').toLowerCase() === 'player'))
    if (!playerPvpActive && this.state === STATE.IDLE && nearestThreat.entity &&
        nearestThreat.distance <= FIGHT_ENTER && Number.isFinite(health) && health > HP_ENTER &&
        this.now() >= this._nextAutoEngageAt) {
      const targetName = String(nearestThreat.entity.name || nearestThreat.entity.mobType || '')
        .replace(/^minecraft:/, '')
      if (targetName === 'creeper' && !hasOffhandShield(this.bot)) {
        this.emit('combat_auto_engage_deferred', {
          target: targetName,
          distance: nearestThreat.distance,
          reason: 'creeper_requires_offhand_shield'
        })
        return
      }
      if (targetName) {
        this.emit('combat_auto_engage_triggered', {
          target: targetName,
          distance: nearestThreat.distance
        })
        void this.engage(targetName).catch(error => this.emit('combat_auto_engage_failed', {
          target: targetName,
          message: String(error && error.message || error).slice(0, 180)
        }))
      }
      return
    }
    if (this.state === STATE.FIGHT && nearestThreat.distance > FIGHT_EXIT &&
        !this.targetName && !this._runPromise) {
      this.setState(STATE.IDLE, { reason: 'hostiles_out_of_range' })
    }
    if (this.state !== STATE.LOW_HP_ESCAPE) return

    const nearest = this.nearestHostile()
    this.maintainEscapeShield(nearest.entity)
    const noHit = this.now() - this.lastHitAt >= NO_HIT_MS
    const healed = Number.isFinite(health) && health >= HP_EXIT
    if (healed && noHit && nearest.distance > SAFE_DISTANCE) {
      this.clearEscapeGoal()
      this.escapeDestination = null
      this.releaseEscapeShield()
      this.setState(STATE.IDLE, { reason: 'safe_recovered', health, nearestDistance: nearest.distance })
      this.emit('combat_escape_completed', { health, nearestDistance: nearest.distance })
    }
  }

  nearestHostile () {
    const position = this.bot.entity && this.bot.entity.position
    let best = { entity: null, distance: Infinity }
    for (const entity of Object.values(this.bot.entities || {})) {
      if (!isHostile(entity) || !entity.position || entity.isValid === false) continue
      const distance = distanceTo(entity.position, position)
      if (distance < best.distance) best = { entity, distance }
    }
    return best
  }

  maintainEscapeShield (attacker) {
    const bot = this.bot
    if (this._escapeShieldActive) {
      // Once the escape owner has raised the shield, do not drop it because a
      // transient inventory/equipment snapshot misses the off-hand slot.
      if (bot.usingHeldItem === false && hasOffhandShield(bot) && typeof bot.activateItem === 'function') {
        try { bot.activateItem(true) } catch (_) {}
      }
    } else {
      if (!hasOffhandShield(bot) || typeof bot.activateItem !== 'function') return false
      try {
        const result = bot.activateItem(true)
        this._escapeShieldActive = true
        this.emit('combat_escape_shield_raised', { attacker: attacker && (attacker.name || attacker.username) || null })
        if (result && typeof result.catch === 'function') {
          result.catch(error => {
            this._escapeShieldActive = false
            this.emit('combat_escape_shield_failed', { message: String(error && error.message || error).slice(0, 140) })
          })
        }
      } catch (error) {
        this._escapeShieldActive = false
        this.emit('combat_escape_shield_failed', { message: String(error && error.message || error).slice(0, 140) })
      }
    }
    if (this._escapeShieldActive && attacker && attacker.position && typeof bot.lookAt === 'function') {
      try {
        const p = attacker.position
        const aim = typeof p.offset === 'function' ? p.offset(0, 0.8, 0) : { x: p.x, y: p.y + 0.8, z: p.z }
        const result = bot.lookAt(aim, true)
        if (result && typeof result.catch === 'function') result.catch(() => {})
      } catch (_) {}
    }
    return this._escapeShieldActive
  }

  releaseEscapeShield () {
    if (!this._escapeShieldActive) return
    try { if (typeof this.bot.deactivateItem === 'function') this.bot.deactivateItem() } catch (_) {}
    this._escapeShieldActive = false
    this.emit('combat_escape_shield_released')
  }

  enterLowHealthEscape (reason = 'critical_health') {
    if (this.state === STATE.LOW_HP_ESCAPE || this._ended) return
    this.setState(STATE.LOW_HP_ESCAPE, { reason })
    this.escapeStartedAt = this.now()
    this.lastHitAt = Math.max(this.lastHitAt, this.escapeStartedAt)
    this.stopAttack('low_health_escape', true)
    this.startRetreat(12)
    this.maintainEscapeShield(this.nearestHostile().entity)
    void this.consumeAvailableFood().catch(() => {})
    this.emit('combat_low_health_escape_started', { health: this.bot.health, reason })
  }

  async retreat (distance = 12) {
    if (this._ended) throw new Error('Combat controller has stopped.')
    const health = Number(this.bot.health)
    if (!Number.isFinite(health) || health >= HP_ENTER) {
      throw new Error('Emergency retreat is reserved for health below three hearts; use backstep, kite or reposition for tactical movement.')
    }
    this.setState(STATE.LOW_HP_ESCAPE, { reason: 'model_requested_retreat' })
    this.escapeStartedAt = this.now()
    this.lastHitAt = Math.max(this.lastHitAt, this.escapeStartedAt)
    this.stopAttack('model_requested_retreat', true)
    const result = this.startRetreat(distance)
    this.maintainEscapeShield(this.nearestHostile().entity)
    void this.consumeAvailableFood().catch(() => {})
    this.emit('combat_retreat_requested', result)
    return result
  }

  startRetreat (distance = 12) {
    const bot = this.bot
    const position = bot.entity && bot.entity.position
    if (!position || !bot.pathfinder || typeof bot.pathfinder.setGoal !== 'function') {
      return { started: false, reason: 'pathfinder_unavailable' }
    }
    const nearby = Object.values(bot.entities || {}).filter(entity =>
      isHostile(entity) && entity.position && entity.isValid !== false &&
      distanceTo(entity.position, position) <= 64
    )
    let awayX = 0, awayZ = 0
    if (nearby.length) {
      for (const entity of nearby) {
        const dx = position.x - entity.position.x
        const dz = position.z - entity.position.z
        const length = Math.hypot(dx, dz) || 1
        awayX += dx / length
        awayZ += dz / length
      }
    } else {
      const yaw = Number.isFinite(bot.entity.yaw) ? bot.entity.yaw : 0
      awayX = Math.sin(yaw)
      awayZ = Math.cos(yaw)
    }
    let length = Math.hypot(awayX, awayZ)
    if (length < 0.01) {
      const yaw = Number.isFinite(bot.entity.yaw) ? bot.entity.yaw : 0
      awayX = Math.sin(yaw)
      awayZ = Math.cos(yaw)
      length = 1
    }
    awayX /= length
    awayZ /= length

    const candidates = [distance, distance + 4, distance + 8].map(step => ({
      x: Math.floor(position.x + awayX * step),
      y: Math.floor(position.y),
      z: Math.floor(position.z + awayZ * step)
    }))
    const safe = candidates.find(candidate => this.safeStandAt(candidate))
    const destination = safe || candidates[candidates.length - 1]
    try {
      const { goals } = require('mineflayer-pathfinder')
      bot.pathfinder.setGoal(new goals.GoalNear(destination.x, destination.y, destination.z, 2), true)
      this.escapeDestination = destination
      this.emit('combat_escape_path_started', { destination, hostileCount: nearby.length })
      return { started: true, destination, hostileCount: nearby.length }
    } catch (error) {
      this.emit('combat_escape_path_failed', {
        message: String(error && error.message || error).slice(0, 180)
      })
      return { started: false, reason: 'pathfinder_goal_failed' }
    }
  }

  safeStandAt (candidate) {
    const bot = this.bot
    if (!candidate || typeof bot.blockAt !== 'function' || !bot.entity || !bot.entity.position) return false
    const origin = bot.entity.position
    const feet = bot.blockAt(new origin.constructor(candidate.x, candidate.y, candidate.z), false)
    const head = bot.blockAt(new origin.constructor(candidate.x, candidate.y + 1, candidate.z), false)
    const floor = bot.blockAt(new origin.constructor(candidate.x, candidate.y - 1, candidate.z), false)
    if (!feet || !head || !floor || feet.boundingBox === 'block' || head.boundingBox === 'block' || floor.boundingBox !== 'block') return false
    return !/lava|fire|magma|cactus|powder_snow|cobweb|sweet_berry/.test(String(floor.name || '') + ' ' + String(feet.name || '') + ' ' + String(head.name || ''))
  }

  consumeAvailableFood (item) {
    if (this._eating) return this._eatPromise || Promise.resolve({ alreadyEating: true })
    if (!this.consumeFood || this._ended) return Promise.resolve({ consumed: false, reason: 'unavailable' })
    this._eating = true
    this._eatPromise = Promise.resolve()
      .then(() => this.consumeFood(item))
      .then(result => {
        this.emit('combat_escape_food_used', { result })
        return result
      })
      .catch(error => {
        this.emit('combat_escape_food_failed', {
          message: String(error && error.message || error).slice(0, 160)
        })
        throw error
      })
      .finally(() => {
        this._eating = false
        this._eatPromise = null
      })
    return this._eatPromise
  }

  clearEscapeGoal () {
    if (!this.escapeDestination || !this.bot.pathfinder) return
    try { this.bot.pathfinder.setGoal(null) } catch (_) {}
  }

  goto ({ x, y, z, radius = 2 } = {}) {
    const values = [x, y, z].map(Number)
    if (!values.every(Number.isInteger) || values.some(value => Math.abs(value) > 30000000)) {
      throw new Error('goto requires integer world coordinates.')
    }
    if (values[1] < -64 || values[1] > 320) throw new Error('goto Y coordinate is outside the supported world height.')
    const safeRadius = Number(radius)
    if (!Number.isInteger(safeRadius) || safeRadius < 1 || safeRadius > 8) {
      throw new Error('goto radius must be between 1 and 8.')
    }
    if (this.state === STATE.FIGHT) this.stopAttack('model_requested_goto')
    if (this.state !== STATE.LOW_HP_ESCAPE) this.setState(STATE.IDLE, { reason: 'model_requested_goto' })
    if (!this.bot.pathfinder || typeof this.bot.pathfinder.setGoal !== 'function') {
      throw new Error('Pathfinder is unavailable.')
    }
    const { goals } = require('mineflayer-pathfinder')
    this.bot.pathfinder.setGoal(new goals.GoalNear(values[0], values[1], values[2], safeRadius), true)
    this._ownsNavigation = true
    this.navigationDestination = { x: values[0], y: values[1], z: values[2], radius: safeRadius }
    return { started: true, destination: { x: values[0], y: values[1], z: values[2] }, radius: safeRadius }
  }

  stopAttack (reason = 'stopped', keepState = false) {
    this._sequence++
    if (this._abortController) this._abortController.abort()
    this._abortController = null
    this._runPromise = null
    this.targetName = ''
    try {
      const target = this.bot.pvp && this.bot.pvp.target
      if (target && target.type !== 'player' && !target.username && this.bot.pvp.forceStop) this.bot.pvp.forceStop()
    } catch (_) {}
    try { if (this.bot.pathfinder) this.bot.pathfinder.setGoal(null) } catch (_) {}
    try {
      if (typeof this.bot.setControlState === 'function') {
        for (const key of ['forward', 'back', 'left', 'right', 'jump', 'sprint']) this.bot.setControlState(key, false)
      }
    } catch (_) {}
    if (!keepState && this.state === STATE.FIGHT) this.setState(STATE.IDLE, { reason })
    this.emit('combat_attack_stopped', { reason })
  }

  stop () {
    this._ended = true
    this.releaseEscapeShield()
    if (this._tickListener && typeof this.bot.removeListener === 'function') {
      this.bot.removeListener('physicsTick', this._tickListener)
      this._tickListener = null
    }
    this.stopAttack('controller_stopped')
    this._ownsNavigation = false
    this.navigationDestination = null
    this.clearEscapeGoal()
    if (this.state !== STATE.IDLE) this.setState(STATE.IDLE, { reason: 'controller_stopped' })
  }
}

module.exports = { CombatController, COMBAT_MODES, FIGHT_ENTER, FIGHT_EXIT, HP_ENTER, HP_EXIT, NO_HIT_MS, SAFE_DISTANCE }
