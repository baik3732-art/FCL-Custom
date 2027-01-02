'use strict'

const EPSILON = 1e-6

function clamp (value, minimum, maximum) {
  return Math.max(minimum, Math.min(maximum, value))
}

function wrapAngle (angle) {
  let value = Number(angle)
  if (!Number.isFinite(value)) return 0
  while (value > Math.PI) value -= Math.PI * 2
  while (value < -Math.PI) value += Math.PI * 2
  return value
}

/**
 * Returns a world-space tangent around the target with a bounded radial
 * correction. Positive side means increasing the bot's polar angle around
 * the target; negative side means decreasing it.
 */
function relativeOrbitStep ({ self, target, side = 1, preferredRange = 2.8 } = {}) {
  if (!self || !target ||
      ![self.x, self.z, target.x, target.z].every(value => Number.isFinite(Number(value)))) {
    return null
  }

  const dx = Number(self.x) - Number(target.x)
  const dz = Number(self.z) - Number(target.z)
  const horizontalDistance = Math.hypot(dx, dz)
  if (horizontalDistance < EPSILON) return null

  const direction = side < 0 ? -1 : 1
  const radial = { x: dx / horizontalDistance, z: dz / horizontalDistance }
  const tangent = { x: -radial.z * direction, z: radial.x * direction }
  const range = Number.isFinite(Number(preferredRange))
    ? clamp(Number(preferredRange), 1.8, 4.5)
    : 2.8
  const rangeError = horizontalDistance - range

  // Too far: add a small component toward the target. Too close: move
  // outward. Tangential movement remains the dominant component.
  const radialCorrection = clamp(rangeError * 0.28, -0.32, 0.32)
  const x = tangent.x - radial.x * radialCorrection
  const z = tangent.z - radial.z * radialCorrection
  const length = Math.hypot(x, z) || 1

  return {
    angle: Math.atan2(dz, dx),
    horizontalDistance,
    radialError: rangeError,
    direction: { x: x / length, z: z / length },
    side: direction
  }
}

/**
 * Decompose a world-space direction into Mineflayer's movement keys. Yaw
 * follows the target, so the tangent normally maps to a lateral key while
 * radial correction can add a small forward/back component.
 */
function orbitControls ({ direction, yaw = 0, threshold = 0.34 } = {}) {
  if (!direction || ![direction.x, direction.z].every(Number.isFinite)) {
    return { forward: false, back: false, left: false, right: false }
  }

  const safeYaw = Number.isFinite(Number(yaw)) ? Number(yaw) : 0
  const ahead = { x: -Math.sin(safeYaw), z: -Math.cos(safeYaw) }
  const right = { x: -ahead.z, z: ahead.x }
  const forwardAmount = direction.x * ahead.x + direction.z * ahead.z
  const rightAmount = direction.x * right.x + direction.z * right.z
  const gate = clamp(Number(threshold) || 0.34, 0.15, 0.8)

  return {
    forward: forwardAmount > gate,
    back: forwardAmount < -gate,
    left: rightAmount < -gate,
    right: rightAmount > gate
  }
}

module.exports = { orbitControls, relativeOrbitStep, wrapAngle }
