'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { CombatController } = require('../src/combat-controller')
const { STATE } = require('../src/combat-permission')

function createBot () {
  const bot = new EventEmitter()
  bot.health = 20
  bot.entity = {
    position: {
      x: 0, y: 64, z: 0,
      distanceTo (other) {
        return Math.hypot(this.x - other.x, this.y - other.y, this.z - other.z)
      }
    },
    yaw: 0
  }
  bot.entities = {}
  bot.pvp = {
    target: null,
    forceStop () { this.target = null }
  }
  bot.controls = {}
  bot.setControlState = (key, value) => { bot.controls[key] = value }
  bot.pathfinder = { setGoal: goal => { bot.goal = goal } }
  return bot
}

test('attack requests start executor-owned combat in the background and return immediately', async () => {
  const bot = createBot()
  let finish
  let strategyProvider
  const controller = new CombatController(bot, {
    runAttack: (target, signal, getStrategy) => {
      strategyProvider = getStrategy
      return new Promise(resolve => { finish = resolve })
    }
  })
  const response = await controller.engage('minecraft:zombie')
  assert.deepEqual(response.started, true)
  assert.equal(response.target, 'zombie')
  assert.equal(controller.state, STATE.FIGHT)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(typeof finish, 'function')

  controller.applyStrategy({ mode: 'circle', range: 3.2 })
  assert.deepEqual(strategyProvider(), { mode: 'circle', range: 3.2, style: null })
  finish({ outcome: 'target_killed' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(controller.state, STATE.IDLE)
  assert.equal(controller.snapshot().active, false)
})

test('low-health damage preempts the background attack and automatically requests retreat and food', async () => {
  const bot = createBot()
  let aborted = false
  let foodCalls = 0
  const controller = new CombatController(bot, {
    runAttack: (target, signal) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => {
        aborted = true
        reject(new Error('Action cancelled.'))
      }, { once: true })
    }),
    consumeFood: () => { foodCalls++; return { ate: true } }
  })
  await controller.engage('zombie')
  await new Promise(resolve => setImmediate(resolve))
  bot.health = 5
  controller.onDamage({ sourceName: 'zombie', sourceResolved: true })
  assert.equal(controller.state, STATE.LOW_HP_ESCAPE)
  assert.equal(aborted, true)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(foodCalls, 1)
})

test('low-health escape uses hysteresis and never exits merely because a timer elapsed', async () => {
  const bot = createBot()
  let now = 1000
  const hostile = {
    id: 1,
    type: 'hostile',
    kind: 'Hostile mobs',
    position: { x: 10, y: 64, z: 0, distanceTo (other) {
      return Math.hypot(this.x - other.x, this.y - other.y, this.z - other.z)
    } }
  }
  bot.entities[1] = hostile
  bot.health = 5
  const controller = new CombatController(bot, {
    runAttack: () => new Promise(() => {}),
    now: () => now
  })
  await controller.engage('zombie')
  controller.onDamage({ sourceName: 'zombie' })
  assert.equal(controller.state, STATE.LOW_HP_ESCAPE)

  now = 100000
  bot.health = 17
  controller.tick()
  assert.equal(controller.state, STATE.LOW_HP_ESCAPE,
    'a distant timeout must not release escape while a hostile is still close')

  hostile.position.x = 30
  controller.tick()
  assert.equal(controller.state, STATE.IDLE,
    'escape exits only after healing, a no-hit window and safe distance')
})

test('automatic and model-requested food actions share one in-flight consumption promise', async () => {
  const bot = createBot()
  let calls = 0
  let finish
  const controller = new CombatController(bot, {
    runAttack: () => new Promise(() => {}),
    consumeFood: item => {
      calls++
      assert.equal(item, undefined, 'automatic escape selects its own best food item')
      return new Promise(resolve => { finish = resolve })
    }
  })
  const automatic = controller.consumeAvailableFood()
  const model = controller.consumeAvailableFood('golden_carrot')
  assert.equal(calls, 0, 'food execution starts asynchronously')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls, 1, 'only one food action may be active')
  finish({ consumed: true, item: 'golden_carrot' })
  const [a, b] = await Promise.all([automatic, model])
  assert.deepEqual(a, { consumed: true, item: 'golden_carrot' })
  assert.deepEqual(b, a)
  assert.equal(calls, 1)
})

test('environmental critical health plus a nearby hostile also activates escape', async () => {
  const bot = createBot()
  bot.health = 5
  bot.entities[1] = {
    id: 1, type: 'hostile', kind: 'Hostile mobs',
    position: { x: 8, y: 64, z: 0, distanceTo (other) {
      return Math.hypot(this.x - other.x, this.y - other.y, this.z - other.z)
    } }
  }
  const controller = new CombatController(bot, { runAttack: () => new Promise(() => {}) })
  controller.tick()
  assert.equal(controller.state, STATE.LOW_HP_ESCAPE)
})

test('reposition supports directional strafes and backstep while fighting', async () => {
  const bot = createBot()
  const controller = new CombatController(bot, { runAttack: () => new Promise(() => {}) })
  await controller.engage('zombie')
  for (const mode of ['circle', 'backstep', 'left', 'right', 'kite']) {
    const result = controller.reposition(mode)
    assert.equal(result.reposition, mode)
    assert.equal(controller.strategy.mode, mode)
  }
  controller.stop()
})

test('low-health reposition refreshes the retreat path instead of changing to an attack strategy', async () => {
  const bot = createBot()
  bot.health = 4
  const controller = new CombatController(bot, { runAttack: () => new Promise(() => {}) })
  controller.onDamage({ sourceName: 'zombie' })
  assert.equal(controller.state, STATE.LOW_HP_ESCAPE)
  const result = controller.reposition('backstep')
  assert.equal(result.state, STATE.LOW_HP_ESCAPE)
  assert.equal(result.reposition, 'backstep')
})

test('nearest hostile recognizes raw Mineflayer mob entities but excludes passive animals', async () => {
  const bot = createBot()
  const zombie = {
    id: 3, type: 'mob', name: 'zombie',
    position: { x: 6, y: 64, z: 0, distanceTo (other) {
      return Math.hypot(this.x - other.x, this.y - other.y, this.z - other.z)
    } }
  }
  const cow = {
    id: 4, type: 'mob', name: 'cow',
    position: { x: 2, y: 64, z: 0, distanceTo (other) {
      return Math.hypot(this.x - other.x, this.y - other.y, this.z - other.z)
    } }
  }
  bot.entities[3] = zombie
  bot.entities[4] = cow
  const controller = new CombatController(bot, { runAttack: () => new Promise(() => {}) })
  const nearest = controller.nearestHostile()
  assert.equal(nearest.entity, zombie)
  assert.equal(nearest.distance, 6)
})

test('exactly three hearts does not trigger emergency retreat', async () => {
  const bot = createBot()
  bot.health = 6
  bot.entities[8] = {
    id: 8, type: 'mob', name: 'zombie',
    position: { x: 8, y: 64, z: 0, distanceTo (other) {
      return Math.hypot(this.x - other.x, this.y - other.y, this.z - other.z)
    } }
  }
  const controller = new CombatController(bot, { runAttack: () => new Promise(() => {}) })
  controller.tick()
  assert.notEqual(controller.state, STATE.LOW_HP_ESCAPE)
})

test('emergency retreat starts only below three hearts', async () => {
  const bot = createBot()
  bot.health = 5.99
  bot.entities[8] = {
    id: 8, type: 'mob', name: 'zombie',
    position: { x: 8, y: 64, z: 0, distanceTo (other) {
      return Math.hypot(this.x - other.x, this.y - other.y, this.z - other.z)
    } }
  }
  const controller = new CombatController(bot, { runAttack: () => new Promise(() => {}) })
  controller.tick()
  assert.equal(controller.state, STATE.LOW_HP_ESCAPE)
})

test('nearby hostile proximity starts one executor-owned attack before the model request', async () => {
  const bot = createBot()
  bot.entities[1] = {
    id: 1, type: 'mob', name: 'zombie',
    position: { x: 8, y: 64, z: 0, distanceTo (other) {
      return Math.hypot(this.x - other.x, this.y - other.y, this.z - other.z)
    } }
  }
  let starts = 0
  const controller = new CombatController(bot, {
    runAttack: () => {
      starts++
      return new Promise(() => {})
    }
  })
  controller.tick()
  controller.tick()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(controller.state, STATE.FIGHT)
  assert.equal(controller.snapshot().active, true)
  assert.equal(starts, 1, 'nearby hostile reflex starts only one background attack')
  const modelRequest = await controller.engage('zombie')
  assert.equal(modelRequest.alreadyActive, true)
  assert.equal(modelRequest.executorOwned, true)
  assert.equal(starts, 1, 'model acknowledgement must not create a duplicate attack loop')
  controller.stop()
})

test('tactical item actions take exclusive control and release it after completion', async () => {
  const bot = createBot()
  const controller = new CombatController(bot, {
    runAttack: () => new Promise(() => {})
  })
  await controller.engage('zombie')
  await new Promise(resolve => setImmediate(resolve))
  bot.pvp.target = { id: 9 }

  const result = await controller.withTacticalAction('use_item', async () => {
    assert.equal(controller.state, STATE.FIGHT)
    assert.equal(controller.isTacticalActionActive(), true)
    assert.equal(bot.pvp.target, null, 'the active PVP pursuit should stop while the item action owns controls')
    return { used: true }
  })

  assert.deepEqual(result, { used: true })
  assert.equal(controller.isTacticalActionActive(), false)
  assert.equal(controller.state, STATE.FIGHT, 'a tactical item action must not end the fight')
  controller.stop()
})

test('nested tactical actions retain one movement lock until the outer action releases', async () => {
  const bot = createBot()
  const controller = new CombatController(bot, { runAttack: () => new Promise(() => {}) })
  await controller.engage('zombie')
  await new Promise(resolve => setImmediate(resolve))

  await controller.withTacticalAction('outer', async () => {
    assert.equal(controller.isTacticalActionActive(), true)
    await controller.withTacticalAction('inner', async () => {
      assert.equal(controller.isTacticalActionActive(), true)
    })
    assert.equal(controller.isTacticalActionActive(), true)
  })
  assert.equal(controller.isTacticalActionActive(), false)
  controller.stop()
})

test('authorized player combat selects an inventory style and adapts after repeated ranged pressure', async () => {
  const bot = createBot()
  let now = 1000
  const target = {
    id: 77,
    username: 'Alex',
    type: 'player',
    position: { x: 0, y: 64, z: 5 },
    velocity: { x: 0, y: 0, z: 0 },
    equipment: [{ name: 'bow' }]
  }
  const combatState = {
    health: 20,
    food: 20,
    heldItem: 'iron_sword',
    equipment: [{ name: 'shield' }],
    inventory: { items: [
      { name: 'iron_sword' }, { name: 'iron_axe' },
      { name: 'shield' }, { name: 'bow' }, { name: 'arrow' }
    ] },
    pvp: { enabled: true, allowedTargets: ['Alex'] },
    selfPosition: { x: 0, y: 64, z: 0 },
    targetEntity: target,
    nearbyEntities: [{ name: 'Alex', type: 'player', distance: 5 }]
  }
  const events = []
  const controller = new CombatController(bot, {
    now: () => now,
    getCombatState: () => combatState,
    runAttack: (name, signal) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('Action cancelled.')), { once: true })
    }),
    onEvent: event => events.push(event)
  })

  const started = await controller.engage('Alex', target)
  assert.equal(started.strategy.style, 'SCHUETZE')
  assert.equal(started.strategy.mode, 'kite')
  assert.equal(controller.snapshot().targetType, 'player')

  await new Promise(resolve => setImmediate(resolve))
  for (let i = 1; i <= 32; i++) {
    now = 1000 + i * 250
    controller.tick()
  }

  assert.equal(controller.snapshot().fightStyle, 'KONTER')
  assert.equal(controller.snapshot().strategy.mode, 'defensive')
  assert.ok(events.some(event => event.type === 'combat_style_changed' &&
    event.previousStyle === 'SCHUETZE' && event.style === 'KONTER'))
  controller.stop()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(controller.snapshot().strategy.style, null)
})

test('retreat selects the safest open sector instead of a cancelling average flee vector', async () => {
  const bot = createBot()
  class Vec3 {
    constructor (x, y, z) { this.x = x; this.y = y; this.z = z }
    distanceTo (other) { return Math.hypot(this.x - other.x, this.y - other.y, this.z - other.z) }
  }
  bot.entity.position = new Vec3(0, 64, 0)
  bot.blockAt = position => position.y === 63
    ? { name: 'stone', boundingBox: 'block' }
    : { name: 'air', boundingBox: 'empty' }
  for (const [id, x, z] of [[1, 2, 0], [2, -2, 0], [3, 0, 2]]) {
    bot.entities[id] = {
      id, name: 'zombie', type: 'mob',
      position: new Vec3(x, 64, z), isValid: true
    }
  }
  const controller = new CombatController(bot, { runAttack: () => new Promise(() => {}) })
  const result = controller.startRetreat(12)
  assert.equal(result.started, true)
  assert.ok(result.safeStand)
  assert.ok(result.destination.z < -10,
    'the empty -Z sector should be selected opposite three threats from +X, -X and +Z')
  assert.equal(result.hostileCount, 3)
  assert.ok(result.nearestClearance > 12)
})
