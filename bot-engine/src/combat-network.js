'use strict'

function finiteVector (value) {
  if (!value) return null
  const vector = { x: Number(value.x), y: Number(value.y), z: Number(value.z) }
  return [vector.x, vector.y, vector.z].every(Number.isFinite) ? vector : null
}

function protocolEntityId (encodedId) {
  const value = Number(encodedId)
  return Number.isSafeInteger(value) && value > 0 ? value - 1 : null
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
  if (!packet || !bot || !bot.entity) return null
  const entityId = Number(packet.entityId)
  if (!Number.isSafeInteger(entityId) || entityId !== Number(bot.entity.id)) return null
  const rawVelocity = finiteVector(packet.velocity)
  if (!rawVelocity) return null
  return {
    receivedAt: Date.now(),
    entityId,
    rawVelocity,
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

  client.on('damage_event', onDamage)
  client.on('entity_velocity', onVelocity)

  return () => {
    if (typeof client.off === 'function') {
      client.off('damage_event', onDamage)
      client.off('entity_velocity', onVelocity)
    } else if (typeof client.removeListener === 'function') {
      client.removeListener('damage_event', onDamage)
      client.removeListener('entity_velocity', onVelocity)
    }
  }
}

module.exports = {
  finiteVector,
  normalizeDamagePacket,
  normalizeVelocityPacket,
  attachCombatPacketListeners
}
