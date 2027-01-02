'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { executeAgentStep, runMeleeSpacing, withTargetBlocksDigging } = require('../src/agent-tools')

function createAttackBot (target, onAttack) {
  const bot = new EventEmitter()
  bot.entity = { position: { distanceTo: () => 0 } }
  bot.entities = target ? { [target.id]: target } : {}
  bot.inventory = { items: () => [] }
  bot.pathfinder = { setGoal: () => {} }
  bot.pvp = {
    target: undefined,
    attack: async entity => {
      bot.pvp.target = entity
      if (onAttack) onAttack(bot, entity)
    },
    forceStop: () => {
      if (!bot.pvp.target) return
      bot.pvp.target = undefined
      bot.emit('stoppedAttacking')
    }
  }
  return bot
}

function finishAttackOnEntityGone (bot, entity) {
  setImmediate(() => {
    if (bot.pvp.target !== entity) return
    bot.pvp.target = undefined
    bot.emit('entityDead', entity)
    bot.emit('entityGone', entity)
    // The upstream PVP plugin emits stoppedAttacking after Pathfinder stops.
    setTimeout(() => bot.emit('stoppedAttacking'), 10)
  })
}


test('attack tool uses exclusive local melee spacing while PVP owns attack timing', async () => {
  class Position {
    constructor (x, y, z) { this.x = x; this.y = y; this.z = z }
    offset (x, y, z) { return new Position(this.x + x, this.y + y, this.z + z) }
    distanceTo (other) { return Math.hypot(this.x - other.x, this.y - other.y, this.z - other.z) }
    clone () { return new Position(this.x, this.y, this.z) }
  }
  const bot = new EventEmitter()
  bot.entity = { position: new Position(0.5, 64, 0.5), yaw: 0, onGround: true }
  const target = {
    id: 77, type: 'hostile', kind: 'Hostile mobs', name: 'zombie',
    position: new Position(3.7, 64, 0.5), height: 1.95, isValid: true
  }
  bot.entities = { 77: target }
  bot.inventory = { items: () => [] }
  bot.controls = {}
  bot.controlHistory = []
  bot.setControlState = (key, value) => {
    bot.controls[key] = value
    if (value) bot.controlHistory.push(key)
  }
  bot.lookAt = async () => {}
  bot.blockAt = position => position.y < 64
    ? { name: 'stone', boundingBox: 'block' }
    : { name: 'air', boundingBox: 'empty' }
  bot.pathfinder = { setGoal: goal => { bot.lastGoal = goal } }
  bot.pvp = {
    target: undefined,
    attack: async entity => {
      bot.pvp.target = entity
      setTimeout(() => {
        delete bot.entities[entity.id]
        bot.pvp.target = undefined
        bot.emit('entityDead', entity)
        bot.emit('entityGone', entity)
        setTimeout(() => bot.emit('stoppedAttacking'), 10)
      }, 350)
    },
    forceStop: () => { bot.pvp.target = undefined }
  }

  const result = await executeAgentStep(bot, { tool: 'attack', target: 'zombie' }, {
    strategyProvider: () => ({ mode: 'defensive', range: 3.2 })
  })
  assert.equal(result.outcome, 'target_killed')
  assert.ok(bot.controlHistory.length > 0,
    'the local spacing controller should take ownership of close-range movement')
  assert.ok(bot.controlHistory.includes('forward'),
    'defensive spacing must close from 3.2 blocks into the PVP plugin attack reach')
  assert.equal(bot.lastGoal, null,
    'the spacing controller must clear GoalFollow before issuing direct strafe controls')
  assert.equal(bot.pvp.target, undefined,
    'the local movement controller must not leave the PVP target active after completion')
  assert.equal(bot.controls.forward, false)
  assert.equal(bot.controls.back, false)
  assert.equal(bot.controls.left, false)
  assert.equal(bot.controls.right, false)
  assert.equal(bot.controls.jump, false)
  assert.equal(bot.controls.sprint, false)
})

test('attack tool never targets a player entity even when its name matches the plan', async () => {
  const bot = {
    entity: { position: { distanceTo: () => 2 } },
    entities: {
      1: {
        id: 1,
        type: 'player',
        name: 'Alex_01',
        position: { distanceTo: () => 2 },
        isValid: true
      }
    },
    pvp: {
      attack: async () => { throw new Error('must never attack a player') }
    }
  }

  await assert.rejects(
    executeAgentStep(bot, { tool: 'attack', target: 'alex_01' }),
    /No matching mob is currently visible/
  )
})

test('attack tool accepts modern Mineflayer hostile and passive entity types', async () => {
  for (const [type, name, kind] of [
    ['hostile', 'zombie', 'Hostile mobs'],
    ['animal', 'cow', 'Passive mobs'],
    ['passive', 'villager', 'Passive mobs'],
    ['water_creature', 'cod', 'Passive mobs'],
    ['mob', 'skeleton', 'Hostile mobs']
  ]) {
    let attacked = null
    const target = {
      id: 20,
      type,
      kind,
      name,
      position: { distanceTo: () => 3 },
      isValid: true
    }
    const bot = createAttackBot(target, (current, entity) => {
      attacked = entity
      finishAttackOnEntityGone(current, entity)
    })
    const result = await executeAgentStep(bot, { tool: 'attack', target: name })
    assert.equal(attacked, target, type + ' should be a supported living mob category')
    assert.equal(result.target, name)
    assert.equal(result.outcome, 'target_killed')
  }
})

test('attack tool never treats projectiles, dropped items, vehicles or armor stands as mobs', async () => {
  for (const [type, name, kind] of [
    ['projectile', 'arrow', 'Projectiles'],
    ['other', 'item', 'UNKNOWN'],
    ['other', 'item_frame', 'Immobile'],
    ['living', 'armor_stand', 'Immobile'],
    ['vehicle', 'minecart', 'Vehicles']
  ]) {
    let attackCalled = false
    const target = {
      id: 21,
      type,
      kind,
      name,
      position: { distanceTo: () => 2 },
      isValid: true
    }
    const bot = createAttackBot(target, () => { attackCalled = true })
    await assert.rejects(
      executeAgentStep(bot, { tool: 'attack', target: name }),
      /No matching mob is currently visible/
    )
    assert.equal(attackCalled, false, type + ' must not be attacked through the mob tool')
  }
})

test('attack tool supports a custom entity only when minecraft-data classifies its kind as a mob category', async () => {
  let attacked = null
  const customHostile = {
    id: 22,
    type: 'custom_mod_entity',
    kind: 'Hostile mobs',
    name: 'modded_guardian',
    position: { distanceTo: () => 4 },
    isValid: true
  }
  const bot = createAttackBot(customHostile, (current, entity) => {
    attacked = entity
    finishAttackOnEntityGone(current, entity)
  })
  const result = await executeAgentStep(bot, { tool: 'attack', target: 'modded_guardian' })
  assert.equal(attacked, customHostile)
  assert.equal(result.target, 'modded_guardian')
})

test('cancelled attack cannot leave a delayed PVP pursuit running', async () => {
  const mob = {
    id: 24,
    type: 'hostile',
    kind: 'Hostile mobs',
    name: 'zombie',
    position: { distanceTo: () => 3 },
    isValid: true
  }
  const bot = createAttackBot(mob)
  let startFinished = false
  bot.pvp.attack = async entity => {
    await new Promise(resolve => setTimeout(resolve, 40))
    bot.pvp.target = entity
    startFinished = true
  }
  const controller = new AbortController()
  const pending = executeAgentStep(
    bot,
    { tool: 'attack', target: 'zombie' },
    { signal: controller.signal }
  )
  setTimeout(() => controller.abort(), 5)
  await assert.rejects(pending, /Action cancelled/)
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.equal(startFinished, true)
  assert.equal(bot.pvp.target, undefined)
})

test('attack tool rejects creeper melee pursuit without an off-hand shield', async () => {
  const creeper = {
    id: 25,
    type: 'hostile',
    kind: 'Hostile mobs',
    name: 'creeper',
    position: { distanceTo: () => 20 },
    isValid: true
  }
  const bot = createAttackBot(creeper)
  bot.getEquipmentDestSlot = slot => slot === 'off-hand' ? 45 : 36
  bot.inventory.slots = []
  await assert.rejects(
    executeAgentStep(bot, { tool: 'attack', target: 'minecraft:creeper' }),
    /shield.*off-hand.*ranged action or retreat/i
  )
  assert.equal(bot.pvp.target, undefined)
})


test('attack tool recognizes an off-hand shield from entity equipment when inventory slots omit it', async () => {
  const creeper = {
    id: 30, type: 'hostile', kind: 'Hostile mobs', name: 'creeper',
    position: { distanceTo: () => 3 }, isValid: true
  }
  const bot = createAttackBot(creeper, (current, entity) => finishAttackOnEntityGone(current, entity))
  bot.entity.equipment = [{ name: 'iron_sword' }, { name: 'shield' }]
  bot.getEquipmentDestSlot = slot => slot === 'off-hand' ? 45 : 36
  bot.inventory.slots = []
  const result = await executeAgentStep(bot, { tool: 'attack', target: 'creeper' })
  assert.equal(result.outcome, 'target_killed')
})

test('attack tool permits creeper pursuit only when a shield is actually equipped off-hand', async () => {
  const creeper = {
    id: 26,
    type: 'hostile',
    kind: 'Hostile mobs',
    name: 'creeper',
    position: { distanceTo: () => 9 },
    isValid: true
  }
  const bot = createAttackBot(creeper, (current, entity) => finishAttackOnEntityGone(current, entity))
  bot.getEquipmentDestSlot = slot => slot === 'off-hand' ? 45 : 36
  bot.inventory.slots = []
  bot.inventory.slots[45] = { name: 'shield', count: 1 }
  const result = await executeAgentStep(bot, { tool: 'attack', target: 'minecraft:creeper' })
  assert.equal(bot.pvp.target, undefined)
  assert.equal(result.outcome, 'target_killed')
})


test('attack tool does not count entity disappearance without a death event as a kill', async () => {
  const mob = {
    id: 28, type: 'hostile', kind: 'Hostile mobs', name: 'zombie',
    position: { distanceTo: () => 3 }, isValid: true
  }
  const bot = createAttackBot(mob)
  const pending = executeAgentStep(bot, { tool: 'attack', target: 'zombie' })
  await new Promise(resolve => setTimeout(resolve, 10))
  delete bot.entities[mob.id]
  bot.pvp.target = undefined
  bot.emit('entityGone', mob)
  bot.emit('stoppedAttacking')
  await assert.rejects(pending, /without a confirmed target death.*target_lost/i)
})

test('attack tool retries transient pursuit stops but fails after the bounded retry budget', async () => {
  const mob = {
    id: 27,
    type: 'hostile',
    kind: 'Hostile mobs',
    name: 'zombie',
    position: { distanceTo: () => 3 },
    isValid: true
  }
  const bot = createAttackBot(mob)
  let attempts = 0
  bot.pvp.attack = async entity => {
    attempts++
    bot.pvp.target = entity
    setTimeout(() => {
      if (bot.pvp.target !== entity) return
      bot.pvp.target = undefined
      bot.emit('stoppedAttacking')
    }, 10)
  }
  const pending = executeAgentStep(bot, { tool: 'attack', target: 'zombie' })
  await assert.rejects(pending, /without a confirmed target death.*automatic pursuit restarts=4/i)
  assert.equal(attempts, 5, 'one initial attempt plus four automatic restarts')
  assert.equal(bot.entities[mob.id], mob)
})

test('attack tool waits for target removal instead of reporting the start of pursuit as completed', async () => {
  const mob = {
    id: 23,
    type: 'hostile',
    kind: 'Hostile mobs',
    name: 'zombie',
    position: { distanceTo: () => 3 },
    isValid: true
  }
  const bot = createAttackBot(mob)
  let settled = false
  const pending = executeAgentStep(bot, { tool: 'attack', target: 'zombie' })
    .then(result => { settled = true; return result })
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(settled, false, 'attack should remain active while the target still exists')
  assert.equal(bot.pvp.target, mob)
  bot.pvp.target = undefined
  bot.emit('entityDead', mob)
  bot.emit('entityGone', mob)
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(settled, false, 'action must wait until PVP reports that Pathfinder has stopped')
  bot.emit('stoppedAttacking')
  const result = await pending
  assert.equal(result.outcome, 'target_killed')
  assert.equal(settled, true)
})

test('attack tool only accepts visible mobs', async () => {
  let attacked = null
  const mob = {
    id: 2,
    type: 'mob',
    name: 'skeleton',
    position: { distanceTo: () => 3 },
    isValid: true
  }
  const bot = createAttackBot(mob, (current, entity) => {
    attacked = entity
    finishAttackOnEntityGone(current, entity)
  })

  const result = await executeAgentStep(bot, { tool: 'attack', target: 'skeleton' })
  assert.equal(attacked, mob)
  assert.equal(result.target, 'skeleton')
  assert.equal(result.outcome, 'target_killed')
})


test('eat tool accepts a model-selected modded food without a vanilla food whitelist', async () => {
  const selected = { name: 'farmersdelight:vegetable_soup', type: 701, count: 1 }
  let equipped = null
  let consumed = false
  const bot = {
    entity: { position: { distanceTo: () => 0 } },
    inventory: { items: () => [selected] },
    equip: async item => { equipped = item },
    consume: async () => { consumed = true; bot.food = 20 },
    deactivateItem: () => {},
    food: 8
  }

  const result = await executeAgentStep(bot, {
    tool: 'eat',
    item: 'farmersdelight:vegetable_soup'
  })

  assert.equal(equipped, selected)
  assert.equal(consumed, true)
  assert.equal(result.item, 'farmersdelight:vegetable_soup')
  assert.equal(result.food, 20)
})


test('use tool equips and activates an AI-selected inventory item, then releases it', async () => {
  const selected = { name: 'ender_pearl', type: 368, count: 2 }
  let equipped = null
  let activated = false
  let deactivated = false
  const bot = {
    entity: { position: { distanceTo: () => 0 } },
    inventory: { items: () => [selected] },
    equip: async item => { equipped = item },
    activateItem: () => { activated = true },
    deactivateItem: () => { deactivated = true }
  }

  const result = await executeAgentStep(bot, {
    tool: 'use',
    item: 'minecraft:ender_pearl',
    durationMs: 100
  })

  assert.equal(equipped, selected)
  assert.equal(activated, true)
  assert.equal(deactivated, true)
  assert.equal(result.item, 'ender_pearl')
})


test('use_on_block equips the selected item and activates the exact target block', async () => {
  class Position {
    constructor (x, y, z) { this.x = x; this.y = y; this.z = z }
    distanceTo (other) { return Math.hypot(this.x - other.x, this.y - other.y, this.z - other.z) }
  }
  const item = { name: 'flint_and_steel', type: 259, count: 1 }
  const block = { name: 'obsidian', boundingBox: 'block' }
  let equipped = null
  let activated = null
  const bot = {
    entity: { position: new Position(2, 64, 2) },
    inventory: { items: () => [item] },
    blockAt: () => block,
    equip: async (selected, slot) => { equipped = { selected, slot } },
    activateBlock: async target => { activated = target },
    currentWindow: null
  }
  const result = await executeAgentStep(bot, {
    tool: 'use_on_block', item: 'flint_and_steel', x: 3, y: 64, z: 2
  })
  assert.deepEqual(equipped, { selected: item, slot: 'hand' })
  assert.equal(activated, block)
  assert.deepEqual(result.position, { x: 3, y: 64, z: 2 })
})

test('use action releases the active item when its session is cancelled', async () => {
  const controller = new AbortController()
  let activated = false
  let deactivated = false
  const item = { name: 'bow', type: 261, count: 1 }
  const bot = {
    entity: { position: { distanceTo: () => 0 } },
    inventory: { items: () => [item] },
    equip: async () => {},
    activateItem: () => { activated = true },
    deactivateItem: () => { deactivated = true }
  }

  const action = executeAgentStep(bot, {
    tool: 'use',
    item: 'minecraft:bow',
    durationMs: 5000
  }, { signal: controller.signal })
  setTimeout(() => controller.abort(), 25)

  await assert.rejects(action, /Action cancelled/)
  assert.equal(activated, true)
  assert.equal(deactivated, true)
})

test('move action clears the active pathfinder goal when cancelled', async () => {
  const controller = new AbortController()
  let goalCleared = false
  let controlsCleared = false
  let canDigWhenGoalIssued = null
  let activeGoal = null
  const movements = { canDig: false }
  const bot = {
    entity: { position: { x: 0, y: 64, z: 0 } },
    pathfinder: {
      goal: null,
      setGoal: goal => {
        if (goal == null) {
          goalCleared = true
          activeGoal = null
          bot.pathfinder.goal = null
        } else {
          canDigWhenGoalIssued = movements.canDig
          activeGoal = goal
          bot.pathfinder.goal = goal
        }
      },
      isMoving: () => Boolean(activeGoal)
    },
    clearControlStates: () => { controlsCleared = true }
  }
  const action = executeAgentStep(bot, {
    tool: 'move', x: 240, y: 64, z: -80, allowDigging: true
  }, { signal: controller.signal, movements })
  setTimeout(() => controller.abort(), 25)
  await assert.rejects(action, /Action cancelled/)
  assert.equal(goalCleared, true)
  assert.equal(controlsCleared, true)
  assert.equal(canDigWhenGoalIssued, true)
  assert.equal(movements.canDig, false)
})


test('the collectblock auto-tool dependency is installed and exposes a Mineflayer plugin', () => {
  const packageInfo = require('../package.json')
  assert.equal(packageInfo.dependencies['mineflayer-tool'], '1.2.0')
  const toolPlugin = require('mineflayer-tool').plugin
  assert.equal(typeof toolPlugin, 'function')
})



test('inspect_area reports exact local air, solid, liquid and unloaded cells', async () => {
  class Position {
    constructor (x, y, z) { this.x = x; this.y = y; this.z = z }
    distanceTo (other) { return Math.hypot(this.x - other.x, this.y - other.y, this.z - other.z) }
  }
  const center = new Position(0, 64, 0)
  const bot = {
    entity: { position: center },
    blockAt: position => {
      const key = position.x + ',' + position.y + ',' + position.z
      if (key === '1,64,0') return { name: 'obsidian', boundingBox: 'block' }
      if (key === '0,65,0') return { name: 'water', boundingBox: 'empty' }
      if (key === '-1,64,0') return null
      return { name: 'air', boundingBox: 'empty' }
    }
  }

  const result = await executeAgentStep(bot, {
    tool: 'inspect_area', x: 0, y: 64, z: 0, radius: 1, verticalRadius: 1
  })
  assert.equal(result.cellCount, 27)
  assert.equal(result.counts.solid, 1)
  assert.equal(result.counts.liquid, 1)
  assert.equal(result.counts.unknown, 1)
  assert.equal(result.counts.air, 24)
  assert.equal(result.cells.find(cell => cell.name === 'obsidian').state, 'solid')
  assert.equal(result.cells.find(cell => cell.name === 'water').state, 'liquid')
  assert.equal(result.cells.find(cell => cell.state === 'unknown').name, null)
})

test('inspect_area rejects oversized scans and distant inspection centers', async () => {
  class Position {
    constructor (x, y, z) { this.x = x; this.y = y; this.z = z }
    distanceTo (other) { return Math.hypot(this.x - other.x, this.y - other.y, this.z - other.z) }
  }
  const bot = {
    entity: { position: new Position(0, 64, 0) },
    blockAt: () => ({ name: 'air', boundingBox: 'empty' })
  }
  assert.throws(() => executeAgentStep(bot, {
    tool: 'inspect_area', x: 0, y: 64, z: 0, radius: 4
  }), /radius must be from 1 to 3/)
  assert.throws(() => executeAgentStep(bot, {
    tool: 'inspect_area', x: 17, y: 64, z: 0
  }), /Move closer/)
})

test('collect skips an unreachable first block and continues to the next target', async () => {
  class Position {
    constructor (x, y, z) { this.x = x; this.y = y; this.z = z }
    distanceTo (other) { return Math.hypot(this.x - other.x, this.y - other.y, this.z - other.z) }
    equals (other) { return this.x === other.x && this.y === other.y && this.z === other.z }
  }
  const first = { name: 'oak_log', diggable: true, position: new Position(4, 64, 0) }
  const second = { name: 'oak_log', diggable: true, position: new Position(6, 64, 0) }
  const inventory = []
  const attempts = []
  let firstBlockFailed = true
  const blocks = new Map([['4,64,0', first], ['6,64,0', second]])
  const bot = {
    entity: { position: new Position(0, 64, 0) },
    registry: { blocksByName: { oak_log: { id: 17 } } },
    findBlocks: () => [first.position, second.position],
    blockAt: position => blocks.get(position.x + ',' + position.y + ',' + position.z) || null,
    inventory: { items: () => inventory },
    collectBlock: {
      collect: async targets => {
        const target = targets[0]
        attempts.push(target.position.x)
        if (target.position.x === 4 && firstBlockFailed) {
          firstBlockFailed = false
          throw new Error('No path to the first log')
        }
        inventory.push({ name: 'oak_log', count: 1 })
        blocks.delete('6,64,0')
      },
      cancelTask: async () => {}
    },
    pathfinder: { setGoal: () => {} }
  }
  const result = await executeAgentStep(bot, {
    tool: 'collect', blocks: ['oak_log'], count: 1, radius: 16, allowDigging: false
  }, { movements: { canDig: false } })
  assert.deepEqual(attempts, [4, 6])
  assert.equal(result.collectedBlocks, 1)
  assert.equal(result.skippedUnreachable, 1)
  assert.equal(result.inventoryDelta, 1)

  // A new model-authored attempt can retry that same block after changing
  // its approach; the old failure must not become a cross-turn blacklist.
  const retry = await executeAgentStep(bot, {
    tool: 'collect', blocks: ['oak_log'], count: 1, radius: 16, allowDigging: true
  }, { movements: { canDig: false } })
  assert.deepEqual(attempts, [4, 6, 4])
  assert.equal(retry.collectedBlocks, 1)
})


test('collect can harvest its selected target while route digging stays disabled', async () => {
  class Position {
    constructor (x, y, z) { this.x = x; this.y = y; this.z = z }
    distanceTo (other) { return Math.hypot(this.x - other.x, this.y - other.y, this.z - other.z) }
  }
  const target = { name: 'oak_log', type: 17, diggable: true, position: new Position(3, 64, 2) }
  const routeBlock = { name: 'dirt', type: 3, diggable: true, position: new Position(2, 64, 1) }
  const inventory = []
  const { Movements } = require('mineflayer-pathfinder')
  const movements = Object.create(Movements.prototype)
  Object.assign(movements, {
    bot: { registry: { blocksByName: { lava: { id: 10 } } } },
    canDig: false,
    dontCreateFlow: false,
    dontMineUnderFallingBlock: false,
    maxLiquidSpread: 3,
    getBlock: () => ({ liquid: false }),
    blocksCantBreak: new Set(),
    exclusionBreak: () => 0
  })
  const bot = {
    entity: { position: new Position(0, 64, 0) },
    registry: { blocksByName: { oak_log: { id: 17 } } },
    findBlocks: () => [target.position],
    blockAt: position => position.x === target.position.x && position.y === target.position.y && position.z === target.position.z
      ? target
      : null,
    inventory: { items: () => inventory },
    collectBlock: {
      collect: async () => {
        // Permissions must be installed before collect() is called, not only
        // before the plugin's first awaited continuation.
        assert.equal(movements.safeToBreak(target), true)
        assert.equal(movements.safeToBreak(routeBlock), false)
        assert.equal(movements.canDig, false)
        await Promise.resolve()
        inventory.push({ name: 'oak_log', count: 1 })
      },
      cancelTask: async () => {}
    },
    pathfinder: { setGoal: () => {} }
  }

  const result = await executeAgentStep(bot, {
    tool: 'collect', blocks: ['oak_log'], count: 1, radius: 8
  }, { movements })

  assert.equal(result.collectedBlocks, 1)
  assert.equal(result.inventoryDelta, 1)
  assert.equal(movements.canDig, false)
  assert.equal(movements.safeToBreak(target), false)
  assert.equal(movements.safeToBreak(routeBlock), false)
})


test('collect batches adjacent vein blocks into one target-guarded task', async () => {
  class Position {
    constructor (x, y, z) { this.x = x; this.y = y; this.z = z }
    distanceTo (other) { return Math.hypot(this.x - other.x, this.y - other.y, this.z - other.z) }
  }
  const positions = [1, 2, 3].map(x => new Position(x, 64, 0))
  const targets = positions.map(position => ({
    name: 'iron_ore', type: 15, diggable: true, position
  }))
  const world = new Map(targets.map(block => [
    block.position.x + ',' + block.position.y + ',' + block.position.z, block
  ]))
  const inventory = []
  const collectedCalls = []
  const routeBlock = { name: 'dirt', diggable: true, position: new Position(0, 64, 1) }
  const movements = {
    canDig: false,
    safeToBreak (block) { return this.canDig && Boolean(block && block.diggable) }
  }
  const bot = {
    entity: { position: new Position(0, 64, 0) },
    registry: { blocksByName: { iron_ore: { id: 15 } } },
    findBlocks: () => Array.from(world.values()).map(block => block.position),
    blockAt: position => world.get(position.x + ',' + position.y + ',' + position.z) || null,
    inventory: { items: () => inventory },
    collectBlock: {
      findFromVein: (block, maxBlocks) => targets.slice(0, maxBlocks),
      collect: async blocks => {
        collectedCalls.push(blocks.slice())
        assert.equal(blocks.length, 3)
        for (const block of blocks) {
          assert.equal(movements.safeToBreak(block), true)
        }
        assert.equal(movements.safeToBreak(routeBlock), false)
        assert.equal(movements.canDig, false)
        await Promise.resolve()
        for (const block of blocks) {
          world.delete(block.position.x + ',' + block.position.y + ',' + block.position.z)
        }
        inventory.push({ name: 'raw_iron', count: blocks.length })
      },
      cancelTask: async () => {}
    },
    pathfinder: { setGoal: () => {} }
  }

  const result = await executeAgentStep(bot, {
    tool: 'collect', blocks: ['iron_ore'], count: 3, radius: 8
  }, { movements })

  assert.equal(collectedCalls.length, 1)
  assert.equal(result.collectedBlocks, 3)
  assert.equal(result.attemptedBlocks, 3)
  assert.equal(result.inventoryDelta, 3)
  assert.equal(movements.canDig, false)
  assert.equal(movements.safeToBreak(targets[0]), false)
})

test('collect waits for delayed inventory updates before counting a broken block', async () => {
  class Position {
    constructor (x, y, z) { this.x = x; this.y = y; this.z = z }
    distanceTo (other) { return Math.hypot(this.x - other.x, this.y - other.y, this.z - other.z) }
  }
  const position = new Position(2, 64, 0)
  const target = { name: 'oak_log', type: 17, diggable: true, position }
  const world = new Map([['2,64,0', target]])
  const inventory = []
  const bot = {
    entity: { position: new Position(0, 64, 0) },
    registry: { blocksByName: { oak_log: { id: 17 } } },
    findBlocks: () => world.size ? [position] : [],
    blockAt: pos => world.get(pos.x + ',' + pos.y + ',' + pos.z) || { name: 'air', type: 0, diggable: false, position: pos },
    inventory: { items: () => inventory },
    collectBlock: {
      collect: async () => {
        world.delete('2,64,0')
        setTimeout(() => inventory.push({ name: 'oak_log', count: 1 }), 180)
      },
      cancelTask: async () => {}
    },
    pathfinder: { setGoal: () => {} }
  }
  const result = await executeAgentStep(bot, {
    tool: 'collect', blocks: ['oak_log'], count: 1, radius: 8
  })
  assert.equal(result.collectedBlocks, 1)
  assert.equal(result.inventoryDelta, 1)
  assert.equal(result.skippedUnreachable, 0)
})


test('use_item can raise a shield that is already equipped in the off-hand', async () => {
  const bot = {
    entity: { position: { distanceTo: () => 0 } },
    inventory: { slots: Array(46).fill(null), items: () => [] },
    getEquipmentDestSlot: slot => slot === 'off-hand' ? 45 : 36,
    equip: async () => { throw new Error('already equipped shield should not be re-equipped') },
    activateItem: offhand => { bot.activatedOffhand = offhand },
    deactivateItem: () => { bot.deactivated = true }
  }
  bot.inventory.slots[45] = { name: 'shield', count: 1 }
  const result = await executeAgentStep(bot, { tool: 'use', item: 'shield', durationMs: 40 })
  assert.equal(result.slot, 'off-hand')
  assert.equal(bot.activatedOffhand, true)
  assert.equal(bot.deactivated, true)
})

test('eat_food returns a no-op when hunger is already full', async () => {
  const bot = {
    entity: { position: { distanceTo: () => 0 } },
    food: 20,
    inventory: { items: () => [] },
    equip: async () => { throw new Error('must not equip food when hunger is full') }
  }
  const result = await executeAgentStep(bot, { tool: 'eat' })
  assert.equal(result.skipped, 'hunger_satisfied')
  assert.equal(result.consumed, false)
  assert.equal(result.food, 20)
})

test('collect accepts an adjacent log block one block away from the bot', async () => {
  class Position {
    constructor (x, y, z) { this.x = x; this.y = y; this.z = z }
    distanceTo (other) { return Math.hypot(this.x - other.x, this.y - other.y, this.z - other.z) }
  }
  const target = { name: 'oak_log', diggable: true, position: new Position(1, 64, 0) }
  const inventory = []
  const bot = {
    entity: { position: new Position(0, 64, 0) },
    registry: { blocksByName: { oak_log: { id: 17 } } },
    findBlocks: () => [target.position],
    blockAt: () => target,
    inventory: { items: () => inventory },
    collectBlock: {
      collect: async () => { inventory.push({ name: 'oak_log', count: 1 }) },
      cancelTask: async () => {}
    },
    pathfinder: { setGoal: () => {} }
  }
  const result = await executeAgentStep(bot, {
    tool: 'collect', blocks: ['oak_log'], count: 1, radius: 8
  })
  assert.equal(result.collectedBlocks, 1)
  assert.equal(result.inventoryDelta, 1)
})


test('vanilla minecraft namespace aliases resolve against unnamespaced Mineflayer registries', async () => {
  class Position {
    constructor (x, y, z) { this.x = x; this.y = y; this.z = z }
    distanceTo (other) { return Math.hypot(this.x - other.x, this.y - other.y, this.z - other.z) }
  }

  const log = { name: 'oak_log', diggable: true, position: new Position(1, 64, 0) }
  const inventory = []
  const collectBot = {
    entity: { position: new Position(0, 64, 0) },
    registry: { blocksByName: { oak_log: { id: 17 } } },
    findBlocks: () => [log.position],
    blockAt: () => log,
    inventory: { items: () => inventory },
    collectBlock: {
      collect: async () => { inventory.push({ name: 'oak_log', count: 1 }) },
      cancelTask: async () => {}
    },
    pathfinder: { setGoal: () => {} }
  }
  const collected = await executeAgentStep(collectBot, {
    tool: 'collect', blocks: ['minecraft:oak_log'], count: 1, radius: 8
  })
  assert.equal(collected.collectedBlocks, 1)

  let crafted = false
  const craftBot = {
    entity: { position: new Position(0, 64, 0) },
    registry: { itemsByName: { oak_planks: { id: 5 } }, blocksByName: {} },
    inventory: { items: () => [] },
    recipesFor: itemId => itemId === 5 ? [{ result: { count: 4 }, requiresTable: false }] : [],
    craft: async () => { crafted = true }
  }
  const craftedResult = await executeAgentStep(craftBot, {
    tool: 'craft', item: 'minecraft:oak_planks', count: 4
  })
  assert.equal(crafted, true)
  assert.equal(craftedResult.item, 'minecraft:oak_planks')

  let equipped = null
  const swordBot = {
    entity: { position: new Position(0, 64, 0) },
    inventory: { items: () => [{ name: 'diamond_sword', type: 276, count: 1 }] },
    equip: async item => { equipped = item.name }
  }
  await executeAgentStep(swordBot, {
    tool: 'equip', item: 'minecraft:diamond_sword'
  })
  assert.equal(equipped, 'diamond_sword')
})


test('multi-target tree harvest temporarily permits only the selected logs', async () => {
  const movements = {
    canDig: false,
    safeToBreak (block) { return this.canDig && Boolean(block && block.diggable) }
  }
  const original = movements.safeToBreak
  const logs = [
    { diggable: true, position: { x: 1, y: 64, z: 1 } },
    { diggable: true, position: { x: 1, y: 65, z: 1 } },
    { diggable: true, position: { x: 1, y: 66, z: 1 } }
  ]
  const routeBlock = { diggable: true, position: { x: 2, y: 64, z: 1 } }

  await withTargetBlocksDigging(movements, logs, async () => {
    assert.equal(movements.canDig, false)
    for (const log of logs) assert.equal(movements.safeToBreak(log), true)
    assert.equal(movements.safeToBreak(routeBlock), false)
    assert.equal(movements.canDig, false)
  })

  assert.equal(movements.canDig, false)
  assert.equal(movements.safeToBreak, original)
  assert.equal(movements.safeToBreak(routeBlock), false)
})

test('multi-target tree harvest restores safeToBreak when collection throws', async () => {
  const movements = {
    canDig: false,
    safeToBreak (block) { return this.canDig && Boolean(block && block.diggable) }
  }
  const original = movements.safeToBreak
  const log = { diggable: true, position: { x: 4, y: 64, z: 4 } }
  await assert.rejects(
    withTargetBlocksDigging(movements, [log], async () => {
      assert.equal(movements.safeToBreak(log), true)
      throw new Error('simulated collect failure')
    }),
    /simulated collect failure/
  )
  assert.equal(movements.safeToBreak, original)
  assert.equal(movements.canDig, false)
})


test('W-Tap resets sprint only after a confirmed hit and re-engages on a safe approach', async () => {
  class Position {
    constructor (x, y, z) { this.x = x; this.y = y; this.z = z }
    offset (x, y, z) { return new Position(this.x + x, this.y + y, this.z + z) }
    distanceTo (other) { return Math.hypot(this.x - other.x, this.y - other.y, this.z - other.z) }
    clone () { return new Position(this.x, this.y, this.z) }
  }
  const bot = new EventEmitter()
  bot._client = new EventEmitter()
  bot.entity = { id: 7, position: new Position(0.5, 64, 0.5), yaw: 0, onGround: true }
  const target = { id: 91, type: 'hostile', kind: 'Hostile mobs', name: 'zombie', position: new Position(3.1, 64, 0.5), height: 1.95, isValid: true }
  bot.entities = { 91: target }
  bot.inventory = { items: () => [] }
  bot.controls = {}
  const transitions = []
  let hitAt = 0
  bot.setControlState = (key, value) => {
    bot.controls[key] = value
    if (key === 'forward' || key === 'sprint') transitions.push({ key, value, at: Date.now() })
  }
  bot.lookAt = async () => {}
  bot.blockAt = position => position.y < 64 ? { name: 'stone', boundingBox: 'block' } : { name: 'air', boundingBox: 'empty' }
  bot.pathfinder = { setGoal: () => {} }
  bot.pvp = {
    target: undefined,
    attack: async entity => {
      bot.pvp.target = entity
      setTimeout(() => { hitAt = Date.now(); bot._client.emit('damage_event', { entityId: entity.id, sourceCauseId: bot.entity.id, sourceDirectId: bot.entity.id }) }, 100)
      setTimeout(() => {
        delete bot.entities[entity.id]
        bot.pvp.target = undefined
        bot.emit('entityDead', entity)
        bot.emit('entityGone', entity)
        setTimeout(() => bot.emit('stoppedAttacking'), 10)
      }, 350)
    },
    forceStop: () => { bot.pvp.target = undefined }
  }
  await executeAgentStep(bot, { tool: 'attack', target: 'zombie' }, {
    strategyProvider: () => ({ mode: 'aggressive', range: 2.6 })
  })
  const afterHit = transitions.filter(entry => entry.at >= hitAt)
  assert.ok(hitAt > 0, 'the test must emit a confirmed hit')
  assert.ok(afterHit.some(entry => entry.key === 'forward' && entry.value === false),
    'confirmed target hit should release forward')
  assert.ok(afterHit.some(entry => entry.key === 'sprint' && entry.value === false),
    'confirmed target hit should release sprint')
  assert.ok(afterHit.some(entry => entry.key === 'forward' && entry.value === true),
    'W-Tap should re-press forward after the reset window, even from a strafe')
  assert.ok(afterHit.some(entry => entry.key === 'sprint' && entry.value === true),
    'W-Tap should re-engage sprint after the reset window')
  assert.equal(bot._client.listenerCount('damage_event'), 0, 'packet listener must be removed after the fight')
})


test('authorized player entities can use the same close-range spacing controller as mobs', async () => {
  class Position {
    constructor (x, y, z) { this.x = x; this.y = y; this.z = z }
    offset (x, y, z) { return new Position(this.x + x, this.y + y, this.z + z) }
    distanceTo (other) { return Math.hypot(this.x - other.x, this.y - other.y, this.z - other.z) }
    clone () { return new Position(this.x, this.y, this.z) }
  }
  const bot = new EventEmitter()
  bot.entity = { position: new Position(0.5, 64, 0.5), yaw: 0, onGround: true }
  const player = { id: 101, type: 'player', username: 'Alex', name: 'Alex', position: new Position(3.1, 64, 0.5), height: 1.8, isValid: true }
  bot.entities = { 101: player }
  bot.pvp = { target: player }
  const controls = []
  bot.setControlState = (key, value) => { controls.push({ key, value }) }
  bot.lookAt = async () => {}
  bot.blockAt = position => position.y < 64 ? { name: 'stone', boundingBox: 'block' } : { name: 'air', boundingBox: 'empty' }
  bot.pathfinder = { setGoal: () => {} }
  let stop = false
  const task = runMeleeSpacing(bot, player, () => stop, undefined,
    () => ({ mode: 'circle', range: 2.6 }))
  await new Promise(resolve => setTimeout(resolve, 180))
  stop = true
  await task
  assert.ok(controls.some(entry => (entry.key === 'left' || entry.key === 'right') && entry.value),
    'player PvP should receive active lateral movement instead of stationary plugin pursuit')
  assert.equal(bot.listenerCount('entityHurt'), 0, 'spacing must remove its hit listener after completion')
})

test('prefers an axe for one isolated zombie but a sword for clustered hostiles', () => {
  const { chooseCombatWeapon } = require('../src/agent-tools')
  const position = (x, y = 64, z = 0) => ({
    x, y, z,
    distanceTo (other) { return Math.hypot(this.x - other.x, this.y - other.y, this.z - other.z) }
  })
  const bot = {
    entity: { position: position(0) },
    inventory: { items: () => [{ name: 'iron_sword' }, { name: 'iron_axe' }] },
    entities: {}
  }
  const firstZombie = { id: 1, name: 'zombie', type: 'hostile', position: position(2.5), isValid: true }
  bot.entities[1] = firstZombie
  assert.equal(chooseCombatWeapon(bot, firstZombie, 'auto').name, 'iron_axe')

  const secondZombie = { id: 2, name: 'zombie', type: 'hostile', position: position(-2.5), isValid: true }
  bot.entities[2] = secondZombie
  assert.equal(chooseCombatWeapon(bot, firstZombie, 'auto').name, 'iron_sword')
})


test('melee spacing opens a non-sprinting jump window at close range for critical attempts', async () => {
  class Position {
    constructor (x, y, z) { this.x = x; this.y = y; this.z = z }
    offset (x, y, z) { return new Position(this.x + x, this.y + y, this.z + z) }
    distanceTo (other) { return Math.hypot(this.x - other.x, this.y - other.y, this.z - other.z) }
    clone () { return new Position(this.x, this.y, this.z) }
  }
  const bot = new EventEmitter()
  bot.health = 20
  bot.entity = { position: new Position(0.5, 64, 0.5), yaw: 0, onGround: true, velocity: { y: 0 }, isInWater: false }
  const target = {
    id: 78, type: 'hostile', kind: 'Hostile mobs', name: 'zombie',
    position: new Position(3.5, 64, 0.5), height: 1.95, isValid: true
  }
  bot.entities = { 78: target }
  bot.inventory = { items: () => [] }
  bot.controls = {}
  let criticalJumpStarted = false
  let jumpPressed = false
  bot.on('synCriticalJumpStarted', () => { criticalJumpStarted = true })
  bot.setControlState = (key, value) => {
    bot.controls[key] = value
    if (key === 'jump' && value) jumpPressed = true
  }
  bot.lookAt = async () => {}
  bot.blockAt = position => position.y < 64
    ? { name: 'stone', boundingBox: 'block' }
    : { name: 'air', boundingBox: 'empty' }
  bot.pathfinder = { setGoal: () => {} }
  bot.pvp = {
    target: undefined,
    attack: async entity => {
      bot.pvp.target = entity
      setTimeout(() => {
        delete bot.entities[entity.id]
        bot.pvp.target = undefined
        bot.emit('entityDead', entity)
        bot.emit('entityGone', entity)
        setTimeout(() => bot.emit('stoppedAttacking'), 10)
      }, 350)
    },
    forceStop: () => { bot.pvp.target = undefined }
  }
  const result = await executeAgentStep(bot, { tool: 'attack', target: 'zombie' })
  assert.equal(result.outcome, 'target_killed')
  assert.equal(criticalJumpStarted, true)
  assert.equal(jumpPressed, true)
})
