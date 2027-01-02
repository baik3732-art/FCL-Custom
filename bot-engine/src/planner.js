'use strict'

const { normalizeMission } = require('./policy')

const MAX_RESPONSE_CHARS = 8192
const MAX_REPLY_CHARS = 240
const MAX_PLAN_STEPS = 20
const IDENTIFIER = /^(?:[a-z0-9_.-]+:)?[a-z0-9_.-]{1,64}$/

function cleanReply (value) {
  if (typeof value !== 'string') throw new Error('Planner reply must be text.')
  return value.replace(/[\r\n\t\u0000-\u001f]+/g, ' ').trim().slice(0, MAX_REPLY_CHARS)
}

function identifier (value, label) {
  const name = String(value || '').trim().toLowerCase()
  if (!IDENTIFIER.test(name)) throw new Error('Invalid ' + label + ' identifier.')
  return name
}

function coordinate (value, label) {
  const number = Number(value)
  if (!Number.isFinite(number) || !Number.isInteger(number) || Math.abs(number) > 30000000) {
    throw new Error(label + ' must be a finite Minecraft world coordinate.')
  }
  return number
}

function exactKeys (input, allowed, required) {
  if (Object.keys(input).some(key => !allowed.includes(key))) throw new Error('Plan step contains unsupported fields.')
  for (const key of required) {
    if (input[key] == null) throw new Error('Plan step is missing ' + key + '.')
  }
}

function boundedCount (value, fallback, maximum, label) {
  const count = value == null ? fallback : Number(value)
  if (!Number.isInteger(count) || count < 1 || count > maximum) {
    throw new Error(label + ' must be an integer from 1 to ' + maximum + '.')
  }
  return count
}

function normalizePlanStep (input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Each plan step must be an object.')
  const tool = String(input.tool || '').trim().toLowerCase()
  const out = { tool }

  if (tool === 'collect') {
    exactKeys(input, ['tool', 'blocks', 'count', 'radius', 'allowDigging'], ['blocks', 'count'])
    if (input.allowDigging != null && typeof input.allowDigging !== 'boolean') throw new Error('collect.allowDigging must be a boolean.')
    if (input.allowDigging != null) out.allowDigging = input.allowDigging
    if (!Array.isArray(input.blocks) || input.blocks.length < 1 || input.blocks.length > 16) {
      throw new Error('collect.blocks must contain between 1 and 16 block identifiers.')
    }
    out.blocks = [...new Set(input.blocks.map(value => identifier(value, 'block')))]
    out.count = boundedCount(input.count, null, 64, 'collect.count')
    // Model-generated search radii are advisory. Normalize them to the executor's
    // safe range instead of rejecting the entire autonomous plan for one bad number.
    const requestedRadius = input.radius == null ? 48 : Number(input.radius)
    out.radius = Number.isFinite(requestedRadius)
      ? Math.max(4, Math.min(96, Math.round(requestedRadius)))
      : 48
  } else if (tool === 'craft') {
    exactKeys(input, ['tool', 'item', 'count'], ['item', 'count'])
    out.item = identifier(input.item, 'item')
    out.count = boundedCount(input.count, 1, 64, 'craft.count')
  } else if (tool === 'smelt') {
    exactKeys(input, ['tool', 'item', 'count', 'fuel', 'fuelCount'], ['item', 'count'])
    out.item = identifier(input.item, 'item')
    out.count = boundedCount(input.count, 1, 16, 'smelt.count')
    if (input.fuel != null) out.fuel = identifier(input.fuel, 'smelt.fuel')
    if (input.fuelCount != null) out.fuelCount = boundedCount(input.fuelCount, 1, 64, 'smelt.fuelCount')
  } else if (tool === 'equip') {
    exactKeys(input, ['tool', 'item', 'slot'], ['item'])
    out.item = identifier(input.item, 'item')
    out.slot = input.slot == null ? 'hand' : String(input.slot).trim().toLowerCase()
    if (!['hand', 'head', 'torso', 'legs', 'feet', 'off-hand'].includes(out.slot)) {
      throw new Error('equip.slot is not a supported equipment slot.')
    }
  } else if (tool === 'use') {
    exactKeys(input, ['tool', 'item', 'durationMs'], ['item'])
    out.item = identifier(input.item, 'item')
    out.durationMs = input.durationMs == null ? 500 : Number(input.durationMs)
    if (!Number.isInteger(out.durationMs) || out.durationMs < 100 || out.durationMs > 5000) {
      throw new Error('use.durationMs must be from 100 to 5000.')
    }
  } else if (tool === 'use_on_block') {
    exactKeys(input, ['tool', 'item', 'x', 'y', 'z'], ['item', 'x', 'y', 'z'])
    out.item = identifier(input.item, 'item')
    out.x = coordinate(input.x, 'use_on_block.x')
    out.y = coordinate(input.y, 'use_on_block.y')
    out.z = coordinate(input.z, 'use_on_block.z')
    if (out.y < -64 || out.y > 320) throw new Error('use_on_block.y is outside the supported world height.')
  } else if (tool === 'move') {
    exactKeys(input, ['tool', 'x', 'y', 'z', 'radius', 'allowDigging'], ['x', 'y', 'z'])
    if (input.allowDigging != null && typeof input.allowDigging !== 'boolean') throw new Error('move.allowDigging must be a boolean.')
    if (input.allowDigging != null) out.allowDigging = input.allowDigging
    out.x = coordinate(input.x, 'move.x')
    out.y = coordinate(input.y, 'move.y')
    out.z = coordinate(input.z, 'move.z')
    if (out.y < -64 || out.y > 320) throw new Error('move.y is outside the supported world height.')
    out.radius = input.radius == null ? 2 : Number(input.radius)
    if (!Number.isInteger(out.radius) || out.radius < 1 || out.radius > 8) throw new Error('move.radius must be from 1 to 8.')
  } else if (tool === 'place') {
    exactKeys(input, ['tool', 'item', 'x', 'y', 'z'], ['item', 'x', 'y', 'z'])
    out.item = identifier(input.item, 'item')
    out.x = coordinate(input.x, 'place.x')
    out.y = coordinate(input.y, 'place.y')
    out.z = coordinate(input.z, 'place.z')
    if (out.y < -64 || out.y > 320) throw new Error('place.y is outside the supported world height.')
  } else if (tool === 'attack') {
    exactKeys(input, ['tool', 'target'], ['target'])
    out.target = identifier(input.target, 'entity')
  } else if (tool === 'combat_mode') {
    exactKeys(input, ['tool', 'mode', 'range'], ['mode'])
    out.mode = String(input.mode).trim().toLowerCase()
    if (!['auto', 'aggressive', 'defensive', 'circle', 'kite'].includes(out.mode)) {
      throw new Error('combat_mode.mode is not supported.')
    }
    if (input.range != null) {
      out.range = Number(input.range)
      if (!Number.isFinite(out.range) || out.range < 2 || out.range > 4.2) {
        throw new Error('combat_mode.range must be from 2 to 4.2 blocks.')
      }
    }
  } else if (tool === 'reposition') {
    exactKeys(input, ['tool', 'mode'], ['mode'])
    out.mode = String(input.mode).trim().toLowerCase()
    if (!['circle', 'backstep', 'left', 'right', 'kite'].includes(out.mode)) {
      throw new Error('reposition.mode is not supported.')
    }
  } else if (tool === 'retreat') {
    exactKeys(input, ['tool', 'distance'], [])
    out.distance = input.distance == null ? 12 : Number(input.distance)
    if (!Number.isInteger(out.distance) || out.distance < 6 || out.distance > 24) {
      throw new Error('retreat.distance must be from 6 to 24 blocks.')
    }
  } else if (tool === 'consume') {
    exactKeys(input, ['tool', 'item'], [])
    if (input.item != null) out.item = identifier(input.item, 'food')
  } else if (tool === 'switch_weapon') {
    exactKeys(input, ['tool', 'item'], [])
    if (input.item != null) out.item = identifier(input.item, 'weapon')
  } else if (tool === 'goto') {
    exactKeys(input, ['tool', 'x', 'y', 'z', 'radius'], ['x', 'y', 'z'])
    out.x = coordinate(input.x, 'goto.x')
    out.y = coordinate(input.y, 'goto.y')
    out.z = coordinate(input.z, 'goto.z')
    out.radius = input.radius == null ? 2 : Number(input.radius)
    if (out.y < -64 || out.y > 320) throw new Error('goto.y is outside the supported world height.')
    if (!Number.isInteger(out.radius) || out.radius < 1 || out.radius > 8) {
      throw new Error('goto.radius must be from 1 to 8.')
    }
  } else if (tool === 'interact') {
    exactKeys(input, ['tool', 'block'], ['block'])
    out.block = identifier(input.block, 'block')
  } else if (tool === 'deposit') {
    exactKeys(input, ['tool', 'items'], [])
    if (input.items != null) {
      if (!Array.isArray(input.items) || input.items.length > 36) throw new Error('deposit.items must contain at most 36 item identifiers.')
      out.items = [...new Set(input.items.map(value => identifier(value, 'item')))]
    } else {
      out.items = []
    }
  } else if (tool === 'pickup') {
    exactKeys(input, ['tool', 'count'], [])
    out.count = input.count == null ? 8 : boundedCount(input.count, null, 16, 'pickup.count')
  } else if (tool === 'withdraw') {
    exactKeys(input, ['tool', 'item', 'count'], ['item', 'count'])
    out.item = identifier(input.item, 'item')
    out.count = boundedCount(input.count, null, 64, 'withdraw.count')
  } else if (tool === 'fish') {
    exactKeys(input, ['tool', 'maxWaitSeconds'], [])
    out.maxWaitSeconds = input.maxWaitSeconds == null ? 90 : Number(input.maxWaitSeconds)
    if (!Number.isInteger(out.maxWaitSeconds) || out.maxWaitSeconds < 15 || out.maxWaitSeconds > 180) {
      throw new Error('fish.maxWaitSeconds must be from 15 to 180.')
    }
  } else if (tool === 'eat') {
    exactKeys(input, ['tool', 'item'], [])
    if (input.item != null) out.item = identifier(input.item, 'food')
  } else if (tool === 'inspect_area') {
    exactKeys(input, ['tool', 'x', 'y', 'z', 'radius', 'verticalRadius'], ['x', 'y', 'z'])
    out.x = coordinate(input.x, 'inspect_area.x')
    out.y = coordinate(input.y, 'inspect_area.y')
    out.z = coordinate(input.z, 'inspect_area.z')
    out.radius = input.radius == null ? 2 : Number(input.radius)
    out.verticalRadius = input.verticalRadius == null ? 2 : Number(input.verticalRadius)
    if (!Number.isInteger(out.radius) || out.radius < 1 || out.radius > 3) {
      throw new Error('inspect_area.radius must be from 1 to 3.')
    }
    if (!Number.isInteger(out.verticalRadius) || out.verticalRadius < 1 || out.verticalRadius > 2) {
      throw new Error('inspect_area.verticalRadius must be from 1 to 2.')
    }
    if (out.y - out.verticalRadius < -64 || out.y + out.verticalRadius > 320) {
      throw new Error('inspect_area area is outside the supported world height.')
    }
  } else if (tool === 'look') {
    exactKeys(input, ['tool', 'x', 'y', 'z'], ['x', 'y', 'z'])
    out.x = coordinate(input.x, 'look.x')
    out.y = coordinate(input.y, 'look.y')
    out.z = coordinate(input.z, 'look.z')
  } else if (tool === 'wait') {
    exactKeys(input, ['tool', 'seconds'], ['seconds'])
    out.seconds = boundedCount(input.seconds, null, 300, 'wait.seconds')
  } else {
    throw new Error('Unsupported autonomous tool.')
  }
  return out
}

/**
 * Validate model-authored strategy as a short sequence of general game actions.
 * The model chooses the objective and action order; execution still uses Mineflayer
 * APIs and verifies that requested world objects exist before interacting with them.
 */
function normalizeAutonomousPlan (input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Autonomous plan must be an object.')
  const allowed = ['action', 'mode', 'goal', 'steps', 'reply']
  if (Object.keys(input).some(key => !allowed.includes(key))) throw new Error('Autonomous plan contains unsupported fields.')
  const goal = String(input.goal || '').trim().slice(0, 300)
  if (!goal) throw new Error('Autonomous plan requires a goal.')
  if (!Array.isArray(input.steps) || input.steps.length < 1 || input.steps.length > MAX_PLAN_STEPS) {
    throw new Error('Autonomous plan must contain between 1 and ' + MAX_PLAN_STEPS + ' steps.')
  }
  const mode = input.mode == null ? 'experiment' : String(input.mode).trim().toLowerCase()
  if (!['experiment', 'batch'].includes(mode)) {
    throw new Error('Plan mode must be experiment or batch.')
  }
  return {
    action: 'plan',
    mode,
    goal,
    steps: input.steps.map(normalizePlanStep),
    reply: cleanReply(input.reply == null ? '' : input.reply)
  }
}

/**
 * Validate the JSON contract returned by the configured model.
 * Raw commands, credentials, arbitrary JavaScript and direct PvP targets are not
 * accepted; gameplay decisions are expressed through the general action interface.
 */
function extractJsonObject (raw) {
  const source = raw.replace(/^\uFEFF/, '').trim()
  const fenced = source.match(/^\x60{3}(?:json)?\s*([\s\S]*?)\s*\x60{3}$/i)
  const candidates = fenced ? [fenced[1].trim()] : [source]

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
    } catch (_) {}

    // Gateways sometimes prepend a status sentence or append a suffix. Extract
    // one complete balanced object while respecting quoted strings and escapes.
    for (let start = 0; start < candidate.length; start++) {
      if (candidate[start] !== '{') continue
      let depth = 0
      let inString = false
      let escaped = false
      for (let index = start; index < candidate.length; index++) {
        const char = candidate[index]
        if (inString) {
          if (escaped) escaped = false
          else if (char === '\\') escaped = true
          else if (char === '"') inString = false
          continue
        }
        if (char === '"') inString = true
        else if (char === '{') depth++
        else if (char === '}') {
          depth--
          if (depth === 0) {
            const jsonText = candidate.slice(start, index + 1)
            try {
              const parsed = JSON.parse(jsonText)
              if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
            } catch (_) {}
            break
          }
        }
      }
    }
  }
  throw new Error('Planner must return a complete JSON object. Markdown fences and surrounding text are accepted only when the object itself is valid JSON.')
}

function parsePlannerResponse (raw) {
  if (typeof raw !== 'string' || raw.trim().length === 0 || raw.length > MAX_RESPONSE_CHARS) {
    throw new Error('Planner response is empty or too large.')
  }

  const data = extractJsonObject(raw)
  const action = String(data.action || '').trim().toLowerCase()
  if (!['plan', 'mission', 'reply', 'clarify', 'stop'].includes(action)) {
    throw new Error('Unsupported planner action.')
  }

  if (action === 'plan') return normalizeAutonomousPlan(data)
  if (typeof data.reply !== 'string') throw new Error('Planner response requires a reply string.')
  const expectedKeys = action === 'mission' ? ['action', 'mission', 'reply'] : ['action', 'reply']
  if (Object.keys(data).some(key => !expectedKeys.includes(key))) {
    throw new Error('Planner response contains unsupported fields.')
  }

  const reply = cleanReply(data.reply)
  if (action === 'mission') {
    if (!data.mission) throw new Error('Mission action requires a typed mission.')
    if (data.mission.type === 'idle' || data.mission.autonomous === true) {
      throw new Error('The planner cannot disable or forge the bot autonomous routine.')
    }
    return { action, mission: normalizeMission(data.mission), reply }
  }
  if (action === 'stop') return { action, mission: { type: 'idle' }, reply }
  if (!reply) throw new Error('Reply and clarification actions require reply text.')
  return { action, reply }
}

module.exports = {
  MAX_PLAN_STEPS,
  MAX_REPLY_CHARS,
  MAX_RESPONSE_CHARS,
  normalizeAutonomousPlan,
  normalizePlanStep,
  parsePlannerResponse
}
