'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { walkToward, createStuckMonitor } = require('../src/navigation')

function makeBot () {
  const position = { x: 0, y: 64, z: 0 }
  let goal = null
  const calls = []
  let controls = {}
  const bot = {
    entity: { position, onGround: true, isInWater: false, isInLava: false },
    pathfinder: {
      goal: null,
      setGoal (next, dynamic) {
        calls.push({ goal: next, dynamic })
        goal = next
        bot.pathfinder.goal = next
      },
      isMoving: () => Boolean(goal)
    },
    setControlState: (name, value) => { controls[name] = value },
    clearControlStates: () => { controls = {} }
  }
  return { bot, position, calls, controls: () => controls }
}

test('long navigation uses distance-scaled time and completes while progress continues', async () => {
  const { bot, position } = makeBot()
  const advance = setInterval(() => { position.x = Math.min(100, position.x + 3) }, 3)
  try {
    const result = await walkToward(bot, () => ({ x: 100, y: 64, z: 0 }), 2, {
      timeoutMs: 10,
      longTravelBlocks: 10,
      noProgressMs: 40,
      maxTravelMs: 500,
      pollMs: 2
    })
    assert.equal(result.arrived, true)
    assert.ok(result.elapsedMs > 10)
  } finally {
    clearInterval(advance)
  }
})

test('navigation refreshes a stalled route once, then reports persistent no-progress', async () => {
  const { bot, calls } = makeBot()
  await assert.rejects(
    walkToward(bot, () => ({ x: 100, y: 64, z: 0 }), 2, {
      timeoutMs: 1000,
      longTravelBlocks: 10,
      noProgressMs: 18,
      maxTravelMs: 250,
      pollMs: 1
    }),
    /Navigation stalled/
  )
  // Initial goal + one recovery reissue + final clear.
  assert.ok(calls.length >= 3)
})

test('navigation cancellation clears the active goal and controls', async () => {
  const { bot, calls, controls } = makeBot()
  const controller = new AbortController()
  const action = walkToward(bot, () => ({ x: 120, y: 64, z: 0 }), 2, {
    signal: controller.signal,
    noProgressMs: 1000,
    pollMs: 100
  })
  setTimeout(() => controller.abort(), 10)
  await assert.rejects(action, /Action cancelled/)
  assert.equal(calls.at(-1).goal, null)
  assert.deepEqual(controls(), {})
})

test('stuck monitor uses a jump pulse then reissues the same dynamic goal', () => {
  const { bot, calls, controls } = makeBot()
  const dynamicGoal = { entity: { id: 42 } }
  bot.pathfinder.goal = dynamicGoal
  let activeGoal = dynamicGoal
  bot.pathfinder.isMoving = () => Boolean(activeGoal)
  bot.pathfinder.setGoal = (goal, dynamic) => {
    calls.push({ goal, dynamic })
    activeGoal = goal
    bot.pathfinder.goal = goal
  }
  const monitor = createStuckMonitor(bot)
  monitor.tick() // establish initial position
  monitor.tick()
  monitor.tick() // jump pulse after ~1.4 s equivalent
  assert.equal(controls().jump, true)
  monitor.tick()
  monitor.tick() // force A* refresh after ~2.8 s equivalent
  assert.equal(calls.at(-1).goal, dynamicGoal)
  assert.equal(calls.at(-1).dynamic, true)
  monitor.stop()
  assert.equal(controls().jump, false)
})


test('outward search checks four distinct spokes from its original position', async () => {
  const { searchOutward } = require('../src/navigation')
  const position = { x: 0, y: 64, z: 0 }
  const visited = []
  let activeGoal = null
  const bot = {
    entity: { position },
    pathfinder: {
      goal: null,
      setGoal (goal) {
        activeGoal = goal
        bot.pathfinder.goal = goal
        if (goal) {
          visited.push([goal.x, goal.z])
          position.x = goal.x
          position.z = goal.z
        }
      },
      isMoving: () => Boolean(activeGoal)
    },
    clearControlStates: () => {}
  }
  const found = await searchOutward(bot, () => false, {
    legs: [[1, 0], [-1, 0], [0, 1], [0, -1]],
    legDistance: 28,
    legTimeoutMs: 40
  })
  assert.equal(found, false)
  assert.deepEqual(visited, [[28, 0], [-28, 0], [0, 28], [0, -28]])
})
