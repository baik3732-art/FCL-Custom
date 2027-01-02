'use strict'

function finiteVector (value) {
  if (!value) return null
  const vector = { x: Number(value.x), y: Number(value.y), z: Number(value.z) }
  return [vector.x, vector.y, vector.z].every(Number.isFinite) ? vector : null
}

function protocolEntityId (encodedId) {
  // Java 26.1 damage_event sourceCauseId/sourceDirectId are raw entity IDs.
  // The protocol uses -1 for "no source"; no +1/-1 encoding is applied.
  const value = Number(encodedId)
  return Number.isSafeInteger(value) && value >= 0 ? value : null
}

function usesLpVec3EntityVelocity (bot) {
  if (!bot) return false
  try {
    if (typeof bot.supportFeature === 'function' &&
      bot.supportFeature('entityVelocityIsLpVec3')) return true
  } catch (_) {}

  // Fallback for bundled minecraft-data feature tables that predate the
  // 26.x calendar-version naming. The lpVec3 feature begins at 1.21.9 and is
  // present in the Java 26.1 protocol schema used by SYN's runtime.
  const version = String(bot.version || (bot.registry && bot.registry.version && bot.registry.version.minecraftVersion) || '')
  const match = version.match(/^(\d+)\.(\d+)(?:\.(\d+))?/)
  if (!match) return false
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3] || 0)
  return major >= 26 || (major === 1 && (minor > 21 || (minor === 21 && patch >= 9)))
}

function applyEntityVelocityPacket (packet, bot) {
  if (!packet || !bot) return null
  const entityId = Number(packet.entityId)
  if (!Number.isSafeInteger(entityId)) return null
  const packetVelocity = finiteVector(packet.velocity)
  if (!packetVelocity || !usesLpVec3EntityVelocity(bot)) return packetVelocity

  // Since 1.21.9, minecraft-data declares entityVelocityIsLpVec3:
  // the decoded vector is already in blocks per tick. Mineflayer 4.39.1's
  // entities plugin still applies the legacy /8000 Notch conversion, shrinking
  // this new vector by 8000x. Correct that just-applied value for every entity.
  const entity = Number(bot.entity && bot.entity.id) === entityId
    ? bot.entity
    : (bot.entities || {})[entityId]
  if (entity) {
    if (entity.velocity && typeof entity.velocity.update === 'function') {
      entity.velocity.update(packetVelocity)
    } else {
      entity.velocity = { ...packetVelocity }
    }
  }
  return packetVelocity
}

function normalizeDamagePacket (packet, bot) {
  if (!packet || !bot || !bot.entity) return null
  const victimEntityId = Number(packet.entityId)
  if (!Number.isSafeInteger(victimEntityId) || victimEntityId !== Number(bot.entity.id)) return null

  const sourceCauseEntityId = protocolEntityId(packet.sourceCauseId)
  const sourceDirectEntityId = protocolEntityId(packet.sourceDirectId)
  const entities = bot.entities || {}
  const causeEntity = sourceCauseEntityId == null ? null : entities[sourceCauseEntityId] || null
  const directEntity = sourceDirectEntityId == null ? null : entities[sourceDirectEntityId] || null
  const sourceEntity = (causeEntity && causeEntity.position ? causeEntity : null) ||
    (directEntity && directEntity.position ? directEntity : null) ||
    causeEntity || directEntity
  const sourceTypeId = Number.isSafeInteger(Number(packet.sourceTypeId))
    ? Number(packet.sourceTypeId)
    : null
  const sourceEntityId = sourceEntity && Number.isSafeInteger(Number(sourceEntity.id))
    ? Number(sourceEntity.id)
    : (sourceCauseEntityId == null ? sourceDirectEntityId : sourceCauseEntityId)
  const sourcePosition = finiteVector(sourceEntity && sourceEntity.position) ||
    finiteVector(packet.sourcePosition)

  return {
    receivedAt: Date.now(),
    victimEntityId,
    sourceTypeId,
    sourceCauseEntityId,
    sourceDirectEntityId,
    sourceEntityId,
    sourceEntity,
    sourceName: String(
      (sourceEntity && (sourceEntity.name || sourceEntity.username || sourceEntity.displayName || sourceEntity.type)) ||
      (sourceEntityId == null ? 'unknown damage source' : 'entity #' + sourceEntityId)
    ),
    sourceResolved: Boolean(sourceEntity),
    sourcePosition
  }
}

function normalizeVelocityPacket (packet, bot) {
  if (!packet || !bot) return null
  const entityId = Number(packet.entityId)
  if (!Number.isSafeInteger(entityId)) return null
  // Correct non-player entity motion too, including packets received before
  // the local player finishes spawning. Only local-player packets are returned
  // as combat telemetry.
  const rawVelocity = applyEntityVelocityPacket(packet, bot)
  if (!rawVelocity || !bot.entity || entityId !== Number(bot.entity.id)) return null
  return {
    receivedAt: Date.now(),
    entityId,
    rawVelocity,
    velocityEncoding: usesLpVec3EntityVelocity(bot) ? 'lpVec3_blocks_per_tick' : 'legacy_notch',
    appliedVelocity: finiteVector(bot.entity.velocity)
  }
}

function attachCombatPacketListeners (bot, handlers = {}) {
  const client = bot && bot._client
  if (!client || typeof client.on !== 'function') {
    throw new Error('Mineflayer protocol client is unavailable for combat packet monitoring.')
  }

  const onDamage = packet => {
    const normalized = normalizeDamagePacket(packet, bot)
    if (normalized && typeof handlers.onDamage === 'function') handlers.onDamage(normalized)
  }
  const onVelocity = packet => {
    const normalized = normalizeVelocityPacket(packet, bot)
    if (normalized && typeof handlers.onVelocity === 'function') handlers.onVelocity(normalized)
  }
  const onSpawnEntity = packet => {
    // Java 26.1 also encodes the initial spawn_entity velocity as lpVec3.
    // Mineflayer applies its legacy /8000 conversion while creating the
    // entity, so run the same post-handler correction for newly spawned mobs,
    // arrows and other moving entities. Non-local packets are corrected but
    // are not counted as local-player knockback telemetry.
    const normalized = normalizeVelocityPacket(packet, bot)
    if (normalized && typeof handlers.onVelocity === 'function') {
      handlers.onVelocity({ ...normalized, sourcePacket: 'spawn_entity' })
    }
  }

  client.on('damage_event', onDamage)
  client.on('entity_velocity', onVelocity)
  client.on('spawn_entity', onSpawnEntity)

  return () => {
    if (typeof client.off === 'function') {
      client.off('damage_event', onDamage)
      client.off('entity_velocity', onVelocity)
      client.off('spawn_entity', onSpawnEntity)
    } else if (typeof client.removeListener === 'function') {
      client.removeListener('damage_event', onDamage)
      client.removeListener('entity_velocity', onVelocity)
      client.removeListener('spawn_entity', onSpawnEntity)
    }
  }
}

module.exports = {
  finiteVector,
  usesLpVec3EntityVelocity,
  applyEntityVelocityPacket,
  normalizeDamagePacket,
  normalizeVelocityPacket,
  attachCombatPacketListeners
}
