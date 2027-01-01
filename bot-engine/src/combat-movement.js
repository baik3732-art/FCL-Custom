'use strict'

const ATTACK_SPEEDS = Object.freeze({
  wooden_sword: 1.6, golden_sword: 1.6, stone_sword: 1.6, iron_sword: 1.6,
  diamond_sword: 1.6, netherite_sword: 1.6, trident: 1.1,
  wooden_shovel: 1.0, golden_shovel: 1.0, stone_shovel: 1.0, iron_shovel: 1.0,
  diamond_shovel: 1.0, netherite_shovel: 1.0,
  wooden_pickaxe: 1.2, golden_pickaxe: 1.2, stone_pickaxe: 1.2, iron_pickaxe: 1.2,
  diamond_pickaxe: 1.2, netherite_pickaxe: 1.2,
  wooden_axe: 0.8, golden_axe: 1.0, stone_axe: 0.8, iron_axe: 0.9,
  diamond_axe: 1.0, netherite_axe: 1.0,
  wooden_hoe: 1.0, golden_hoe: 1.0, stone_hoe: 2.0, iron_hoe: 3.0,
  diamond_hoe: 4.0, netherite_hoe: 4.0,
  other: 4.0
})

const STRAFE_SWITCH_TICKS = 8
const STRAFE_MIN_DISTANCE = 1.65
const STRAFE_MAX_DISTANCE = 5.5
const CRIT_FALL_WINDOW_TICKS = 9

function attackCooldownTicks (itemName) {
  const name = String(itemName || '').replace(/^minecraft:/, '').toLowerCase()
  const speed = ATTACK_SPEEDS[name] || ATTACK_SPEEDS.other
  return Math.max(1, Math.floor(20 / speed))
}

function distanceToTarget (bot, target) {
  if (!bot || !bot.entity || !target || !target.position || !bot.entity.position) return Infinity
  const dx = target.position.x - bot.entity.position.x
  const dy = target.position.y - bot.entity.position.y
  const dz = target.position.z - bot.entity.position.z
  return Math.sqrt(dx * dx + dy * dy + dz * dz)
}

function canJumpCrit (bot) {
  const entity = bot && bot.entity
  if (!entity || !entity.onGround) return false
  if (entity.isInWater || entity.isInLava || entity.isInWeb || entity.isOnLadder) return false
  if (entity.vehicle) return false
  if (bot.controlState && bot.controlState.sneak) return false
  return true
}

function installCombatMovement (bot, { onEvent = () => {} } = {}) {
  if (!bot || !bot.pvp || typeof bot.on !== 'function') {
    throw new Error('Combat movement requires a loaded Mineflayer PVP plugin.')
  }

  let tick = 0
  let activeTarget = null
  let strafeDirection = 1
  let strafeTicks = 0
  let critPlan = null
  let jumpReleaseAt = 0
  let stopped = false
  const originalAttackRate = bot.pvp.meleeAttackRate

  function emit (type, detail = {}) {
    try { onEvent({ type, ...detail }) } catch (_) {}
  }

  function setControl (name, value) {
    try { bot.setControlState(name, value) } catch (_) {}
  }

  function clearMovementControls () {
    setControl('left', false)
    setControl('right', false)
    setControl('jump', false)
    jumpReleaseAt = 0
  }

  function targetIsSafeForStrafe (target, distance) {
    if (!target || target.name === 'creeper') return false
    if (distance < STRAFE_MIN_DISTANCE || distance > STRAFE_MAX_DISTANCE) return false
    const entity = bot.entity
    return Boolean(entity && entity.onGround && !entity.isInWater && !entity.isInLava &&
      !entity.isInWeb && !entity.isOnLadder && !entity.vehicle)
  }

  function hasSafeLateralStep (direction) {
    const entity = bot.entity
    if (!entity || !entity.position || typeof bot.blockAt !== 'function') return false
    const yaw = Number(entity.yaw) || 0
    const sideX = Math.cos(yaw) * direction
    const sideZ = -Math.sin(yaw) * direction
    const destination = entity.position.offset(sideX * 0.85, 0, sideZ * 0.85)
    try {
      const support = bot.blockAt(destination.offset(0, -1, 0))
      const body = bot.blockAt(destination)
      const head = bot.blockAt(destination.offset(0, 1, 0))
      return Boolean(support && support.boundingBox === 'block' &&
        body && body.boundingBox === 'empty' && head && head.boundingBox === 'empty')
    } catch (_) {
      return false
    }
  }

  function scheduleCrit (currentBot, cooldown) {
    const target = currentBot.pvp && currentBot.pvp.target
    const distance = distanceToTarget(currentBot, target)
    const attackRange = Number(currentBot.pvp.attackRange) || 3
    if (!target || target.name === 'creeper' || distance > attackRange ||
        cooldown <= CRIT_FALL_WINDOW_TICKS || !canJumpCrit(currentBot)) {
      critPlan = null
      return
    }

    // Start the jump late enough that the attack lands during descent, after
    // the weapon cooldown has recovered. Axes therefore jump later than swords.
    const startDelay = Math.max(1, cooldown - CRIT_FALL_WINDOW_TICKS)
    critPlan = {
      target,
      startAt: tick + startDelay,
      attackAt: tick + cooldown,
      cooldownTicks: cooldown,
      jumped: false
    }
  }

  const timingSolver = {
    getTicks (currentBot) {
      const item = currentBot.heldItem || currentBot.inventory?.slots?.[
        currentBot.getEquipmentDestSlot ? currentBot.getEquipmentDestSlot('hand') : -1
      ]
      const cooldown = attackCooldownTicks(item && item.name)
      scheduleCrit(currentBot, cooldown)
      return cooldown
    }
  }

  bot.pvp.meleeAttackRate = timingSolver

  function onPhysicsTick () {
    if (stopped || !bot.entity) return
    tick++

    const target = bot.pvp && bot.pvp.target
    if (!target) {
      if (activeTarget) {
        clearMovementControls()
        critPlan = null
        emit('combat_movement_stopped', { reason: 'target_lost' })
      }
      activeTarget = null
      return
    }

    if (target !== activeTarget) {
      activeTarget = target
      strafeDirection = 1
      strafeTicks = 0
      critPlan = null
      clearMovementControls()
      emit('combat_movement_started', { target: target.name || target.type || 'entity' })
    }

    const distance = distanceToTarget(bot, target)
    if (targetIsSafeForStrafe(target, distance)) {
      strafeTicks++
      if (strafeTicks >= STRAFE_SWITCH_TICKS) {
        strafeTicks = 0
        strafeDirection *= -1
      }
      if (!hasSafeLateralStep(strafeDirection)) {
        if (hasSafeLateralStep(-strafeDirection)) strafeDirection *= -1
        else {
          setControl('left', false)
          setControl('right', false)
        }
      }
      if (hasSafeLateralStep(strafeDirection)) {
        setControl('left', strafeDirection < 0)
        setControl('right', strafeDirection > 0)
      } else {
        setControl('left', false)
        setControl('right', false)
      }
    } else {
      setControl('left', false)
      setControl('right', false)
      strafeTicks = 0
    }

    if (jumpReleaseAt && tick >= jumpReleaseAt) {
      setControl('jump', false)
      jumpReleaseAt = 0
    }

    if (!critPlan || critPlan.target !== target) return

    if (!critPlan.jumped && tick >= critPlan.startAt) {
      if (distance <= (Number(bot.pvp.attackRange) || 3) && canJumpCrit(bot)) {
        setControl('sprint', false)
        setControl('jump', true)
        jumpReleaseAt = tick + 1
        critPlan.jumped = true
        emit('combat_crit_jump_started', {
          target: target.name || target.type || 'entity',
          cooldownTicks: critPlan.cooldownTicks,
          distance: Number(distance.toFixed(2))
        })
      } else {
        critPlan = null
      }
    }

    if (critPlan && critPlan.jumped && tick <= critPlan.attackAt) {
      // Suppress sprint through the scheduled hit; sprinting invalidates Java
      // critical-hit conditions. Pathfinder may resume sprinting afterwards.
      setControl('sprint', false)
    }
    if (critPlan && tick > critPlan.attackAt + 2) critPlan = null
  }

  function onAttackedTarget () {
    if (!critPlan || !critPlan.jumped) return
    const entity = bot.entity
    const falling = Boolean(entity && entity.velocity && entity.velocity.y < -0.02)
    const airborne = Boolean(entity && !entity.onGround)
    const sprinting = Boolean(bot.controlState && bot.controlState.sprint)
    emit('combat_crit_window_estimated', {
      target: critPlan.target && (critPlan.target.name || critPlan.target.type) || 'entity',
      falling,
      airborne,
      sprinting,
      likelyCriticalWindow: falling && airborne && !sprinting &&
        !entity.isInWater && !entity.isInLava && !entity.isInWeb && !entity.isOnLadder
    })
    critPlan = null
  }

  function stop () {
    if (stopped) return
    stopped = true
    clearMovementControls()
    bot.removeListener('physicsTick', onPhysicsTick)
    bot.removeListener('attackedTarget', onAttackedTarget)
    if (bot.pvp && bot.pvp.meleeAttackRate === timingSolver) {
      bot.pvp.meleeAttackRate = originalAttackRate
    }
  }

  bot.on('physicsTick', onPhysicsTick)
  bot.on('attackedTarget', onAttackedTarget)
  bot.once('end', stop)

  return { stop, attackCooldownTicks }
}

module.exports = {
  ATTACK_SPEEDS,
  STRAFE_SWITCH_TICKS,
  STRAFE_MIN_DISTANCE,
  STRAFE_MAX_DISTANCE,
  CRIT_FALL_WINDOW_TICKS,
  attackCooldownTicks,
  distanceToTarget,
  canJumpCrit,
  installCombatMovement
}
