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
  assert.deepEqual(strategyProvider(), { mode: 'circle', range: 3.2 })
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
  now += 101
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

test('critical-health reflex starts only below three hearts during nearby combat', async () => {
  const bot = createBot()
  bot.health = 5.9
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

test('physics ticks trigger defensive local combat only inside close range', async () => {
  const bot = createBot()
  const zombie = {
    id: 21, type: 'mob', name: 'zombie',
    position: { x: 8, y: 64, z: 0, distanceTo (other) {
      return Math.hypot(this.x - other.x, this.y - other.y, this.z - other.z)
    } }
  }
  bot.entities[21] = zombie
  let starts = 0
  let now = 1000
  const controller = new CombatController(bot, {
    now: () => now,
    runAttack: () => { starts++; return new Promise(() => {}) }
  })
  assert.equal(controller.snapshot().strategy.mode, 'defensive')
  bot.emit('physicsTick')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(starts, 0, 'distant threats are left for model-level tactical decisions')
  zombie.position.x = 5.5
  now += 101
  bot.emit('physicsTick')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(starts, 1, 'close threats start local combat without waiting for a model turn')
  controller.stop()
  assert.equal(bot.listenerCount('physicsTick'), 0, 'controller removes its physics listener on stop')
})

test('local mob reflex does not steal controls from an explicitly approved player PvP fight', async () => {
  const bot = createBot()
  bot.pvp.target = { type: 'player', username: 'Alex' }
  bot.entities[30] = {
    id: 30, type: 'mob', name: 'zombie',
    position: { x: 3, y: 64, z: 0, distanceTo (other) {
      return Math.hypot(this.x - other.x, this.y - other.y, this.z - other.z)
    } }
  }
  let starts = 0
  const controller = new CombatController(bot, {
    runAttack: () => { starts++; return new Promise(() => {}) }
  })
  bot.emit('physicsTick')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(starts, 0)
  controller.stop()
})

test('close creepers are not blindly pursued without an off-hand shield', async () => {
  const bot = createBot()
  bot.entities[31] = {
    id: 31, type: 'mob', name: 'creeper',
    position: { x: 3.5, y: 64, z: 0, distanceTo (other) {
      return Math.hypot(this.x - other.x, this.y - other.y, this.z - other.z)
    } }
  }
  let starts = 0
  let deferred = 0
  const controller = new CombatController(bot, {
    runAttack: () => { starts++; return new Promise(() => {}) },
    onEvent: event => { if (event.type === 'combat_auto_engage_deferred') deferred++ }
  })
  bot.emit('physicsTick')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(starts, 0)
  assert.equal(deferred, 1)
  controller.stop()
})

test('failed local attack attempts are throttled instead of retried every physics tick', async () => {
  const bot = createBot()
  bot.entities[32] = {
    id: 32, type: 'mob', name: 'zombie',
    position: { x: 4, y: 64, z: 0, distanceTo (other) {
      return Math.hypot(this.x - other.x, this.y - other.y, this.z - other.z)
    } }
  }
  let now = 1000
  let starts = 0
  const controller = new CombatController(bot, {
    now: () => now,
    runAttack: () => { starts++; return Promise.reject(new Error('temporary failure')) }
  })
  bot.emit('physicsTick')
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(starts, 1)
  now += 101
  bot.emit('physicsTick')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(starts, 1, 'a failed attack should observe the 1.5 second retry backoff')
  now += 1400
  bot.emit('physicsTick')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(starts, 2)
  controller.stop()
})

test('nearby hostile proximity starts one executor-owned attack before the model request', async () => {
  const bot = createBot()
  bot.entities[1] = {
    id: 1, type: 'mob', name: 'zombie',
    position: { x: 4.5, y: 64, z: 0, distanceTo (other) {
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


test('exactly three hearts does not trigger emergency retreat', async () => {
  const bot = createBot()
  bot.health = 6
  bot.entities[9] = {
    id: 9, type: 'mob', name: 'zombie',
    position: { x: 4, y: 64, z: 0, distanceTo (other) {
      return Math.hypot(this.x - other.x, this.y - other.y, this.z - other.z)
    } }
  }
  const controller = new CombatController(bot, { runAttack: () => new Promise(() => {}) })
  controller.tick()
  assert.notEqual(controller.state, STATE.LOW_HP_ESCAPE)
  controller.stop()
})


test('healthy tactical retreat requests must use backstep or kite instead of emergency retreat', async () => {
  const bot = createBot()
  bot.health = 12
  const controller = new CombatController(bot, { runAttack: () => new Promise(() => {}) })
  await assert.rejects(controller.retreat(12), /reserved for health below three hearts/i)
  assert.equal(controller.state, STATE.IDLE)
  assert.equal(controller.reposition('backstep').reposition, 'backstep')
  assert.equal(controller.state, STATE.IDLE)
  controller.stop()
})


test('critical-health retreat raises the off-hand shield and faces the nearest attacker', async () => {
  const bot = createBot()
  bot.health = 5.5
  bot.entity.equipment = [{ name: 'shield' }]
  const hostile = {
    id: 77, type: 'mob', name: 'zombie',
    position: { x: 4, y: 64, z: 0, offset (x, y, z) { return { x: this.x + x, y: this.y + y, z: this.z + z } },
      distanceTo (other) { return Math.hypot(this.x - other.x, this.y - other.y, this.z - other.z) } }
  }
  bot.entities[77] = hostile
  let raised = 0
  let released = 0
  bot.activateItem = offHand => { assert.equal(offHand, true); raised++ }
  bot.deactivateItem = () => { released++ }
  bot.lookAt = async point => { bot.lastLookAt = point }
  const events = []
  const controller = new CombatController(bot, {
    runAttack: () => new Promise(() => {}),
    onEvent: event => events.push(event)
  })
  controller.onDamage({ sourceName: 'zombie', sourceResolved: true })
  assert.equal(controller.state, STATE.LOW_HP_ESCAPE)
  assert.equal(raised, 1, 'shield should be raised immediately on emergency retreat')
  assert.deepEqual(bot.lastLookAt, { x: 4, y: 64.8, z: 0 }, 'shield should face the nearest attacker while pathfinding away')
  assert.ok(events.some(event => event.type === 'combat_escape_shield_raised'))
  // A temporary empty equipment snapshot must not drop an already-raised shield.
  bot.entity.equipment = []
  controller.maintainEscapeShield(hostile)
  assert.equal(released, 0, 'transient equipment snapshots must not release the escape shield')
  assert.equal(controller._escapeShieldActive, true)
  controller.releaseEscapeShield()
  assert.equal(released, 1, 'shield use must be released when the escape controller ends')
  controller.stop()
})
