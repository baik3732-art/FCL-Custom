'use strict'

const { normalizeMission } = require('./policy')

const MAX_RESPONSE_CHARS = 2048
const MAX_REPLY_CHARS = 240

function cleanReply (value) {
  if (typeof value !== 'string') throw new Error('Planner reply must be text.')
  return value.replace(/[\\r\\n\\t\\u0000-\\u001f]+/g, ' ').trim().slice(0, MAX_REPLY_CHARS)
}

/**
 * Validate the compact JSON contract returned by the low-cost model.
 * The model cannot supply server commands, credentials, tools or direct PvP targets.
 */
function parsePlannerResponse (raw) {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_RESPONSE_CHARS) {
    throw new Error('Planner response is empty or too large.')
  }

  let data
  try {
    data = JSON.parse(raw)
  } catch (_) {
    throw new Error('Planner must return one JSON object without markdown.')
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('Planner response must be a JSON object.')
  }

  const action = String(data.action || '').trim().toLowerCase()
  if (!['mission', 'reply', 'clarify', 'stop'].includes(action)) {
    throw new Error('Unsupported planner action.')
  }
  if (typeof data.reply !== 'string') throw new Error('Planner response requires a reply string.')
  const expectedKeys = action === 'mission'
    ? ['action', 'mission', 'reply']
    : action === 'stop'
      ? ['action', 'reply']
      : ['action', 'reply']
  if (Object.keys(data).some(key => !expectedKeys.includes(key))) {
    throw new Error('Planner response contains unsupported fields.')
  }

  const reply = cleanReply(data.reply == null ? '' : data.reply)
  if (action === 'mission') {
    if (!data.mission) throw new Error('Mission action requires a typed mission.')
    if (data.mission.type === 'idle' || data.mission.autonomous === true) {
      throw new Error('The planner cannot disable or forge the bot autonomous routine.')
    }
    return { action, mission: normalizeMission(data.mission), reply }
  }
  if (action === 'stop') return { action, mission: { type: 'idle' }, reply }
  if (data.mission != null) throw new Error('Reply and clarification actions cannot contain a mission.')
  if (!reply) throw new Error('Reply and clarification actions require reply text.')
  return { action, reply }
}

module.exports = { MAX_REPLY_CHARS, MAX_RESPONSE_CHARS, parsePlannerResponse }
