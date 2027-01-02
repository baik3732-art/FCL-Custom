'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const policy = require('../src/policy')

test('calling the bot by name works without @ and filters incidental mentions', () => {
  assert.equal(policy.extractAddressedPrompt('SYN_Bot', '小铁', '小铁，你能做什么？'), '你能做什么？')
  assert.equal(policy.extractAddressedPrompt('SYN_Bot', '小铁', '小铁你在干嘛？'), '你在干嘛？')
  assert.equal(policy.extractAddressedPrompt('SYN_Bot', '小铁', '小铁'), '有人呼唤了我的名字，请自然回应。')
  assert.equal(policy.extractAddressedPrompt('SYN_Bot', '小铁', '@小铁 你好'), '你好')
  assert.equal(policy.extractAddressedPrompt('SYN_Bot', '小铁', '小铁+来帮我'), '来帮我')
  assert.equal(policy.extractAddressedPrompt('SYN_Bot', '小铁', '@小铁>看这里'), '看这里')
  assert.equal(policy.extractAddressedPrompt('SYN_Bot', '小铁', '大家好，小铁你在吗？'), '大家好，你在吗？')
  assert.equal(policy.extractAddressedPrompt('SYN_Bot', '小铁', '小铁猫 你好'), null)
  assert.equal(policy.extractAddressedPrompt('SYN_Bot', '小铁', '我昨天见到小铁了'), null)
  assert.equal(policy.extractAddressedPrompt('SYN_Bot', '小铁', '!syn ask 查一下村庄'), '查一下村庄')
})

test('active chat follow-ups are accepted only for the last addressed player and within the timeout', () => {
  assert.equal(policy.isActiveChatFollowUp('Alex', 10_000, 'Alex', 9_999), true)
  assert.equal(policy.isActiveChatFollowUp('Alex', 10_000, 'aLeX', 9_999), true)
  assert.equal(policy.isActiveChatFollowUp('Alex', 10_000, 'Steve', 9_999), false)
  assert.equal(policy.isActiveChatFollowUp('Alex', 10_000, 'Alex', 10_000), false)
  assert.equal(policy.isActiveChatFollowUp('', 10_000, 'Alex', 9_999), false)
})

test('offline connection requires explicit server configuration and Java 26.1', () => {
  const valid = {
    host: 'private.example', port: 25565, username: 'SYN_Bot',
    version: '26.1', serverOfflineModeConfirmed: true
  }
  assert.equal(policy.validateConnection(valid), null)
  assert.match(policy.validateConnection({ ...valid, serverOfflineModeConfirmed: false }), /online-mode=false/)
  assert.match(policy.validateConnection({ ...valid, version: '26.3' }), /26.1/)
  assert.match(policy.validateConnection({ ...valid, host: 'https://private.example' }), /host/)
})

test('missions are typed and reject raw server commands or oversized ore lists', () => {
  assert.equal(policy.normalizeMission({ type: 'mine' }).type, 'mine')
  assert.equal(policy.normalizeMission({ type: 'follow', player: 'Alex_01' }).player, 'Alex_01')
  assert.throws(() => policy.normalizeMission({ type: 'run_server_command', command: '/op me' }), /Unsupported/)
  assert.throws(() => policy.normalizeMission({ type: 'mine', ores: Array(25).fill('iron_ore') }), /ore/)
})

test('autonomous mining is local-only and the planner cannot override its internal flag', () => {
  const mission = policy.normalizeMission({ type: 'mine', autonomous: true })
  assert.equal(mission.type, 'mine')
  assert.equal(mission.autonomous, true)
  assert.equal(policy.normalizeMission({ type: 'mine' }).autonomous, undefined)
  assert.throws(() => policy.normalizeMission({ type: 'mine', autonomous: 'yes' }), /autonomous must be a boolean/)

  const { parsePlannerResponse } = require('../src/planner')
  assert.throws(() => parsePlannerResponse(JSON.stringify({
    action: 'mission',
    mission: { type: 'mine', autonomous: true },
    reply: '开始。'
  })), /cannot disable or forge/)
  assert.throws(() => parsePlannerResponse(JSON.stringify({
    action: 'mission',
    mission: { type: 'idle' },
    reply: '我停下。'
  })), /cannot disable or forge/)
})

test('player tasks do not silently replace an already accepted task', () => {
  assert.equal(policy.canAcceptPlayerMission({ type: 'mine', autonomous: true }, { type: 'follow', player: 'Alex' }), true)
  assert.equal(policy.canAcceptPlayerMission({ type: 'mine', autonomous: false }, { type: 'follow', player: 'Alex' }), false)
  assert.equal(policy.canAcceptPlayerMission({ type: 'mine', autonomous: false }, { type: 'hunt', resource: 'ender_pearl', count: 2 }), true)
  assert.equal(policy.canAcceptPlayerMission({ type: 'follow', player: 'Alex' }, { type: 'mine' }), false)
  assert.equal(policy.canAcceptPlayerMission({ type: 'survive' }, { type: 'mine' }), true)
  assert.equal(policy.canAcceptPlayerMission({ type: 'mine' }, { type: 'idle' }), false)
})

test('pathfinder uses only curated common blocks for safe one-block scaffolding', () => {
  const movements = { allow1by1towers: false, scafoldingBlocks: [] }
  const registry = {
    itemsByName: {
      dirt: { id: 3 },
      cobblestone: { id: 4 },
      cobbled_deepslate: { id: 5 },
      diamond_block: { id: 99 }
    }
  }
  const configured = policy.configureScaffolding(movements, registry)
  assert.equal(movements.allow1by1towers, true)
  assert.deepEqual(configured, [3, 4, 5])
  assert.deepEqual(movements.scafoldingBlocks, [3, 4, 5])
  assert.equal(policy.isScaffoldingItem('cobblestone'), true)
  assert.equal(policy.isScaffoldingItem('diamond_block'), false)
  assert.equal(policy.countScaffoldingItems([
    { name: 'dirt', count: 5 },
    { name: 'cobblestone', count: 3 },
    { name: 'diamond', count: 64 }
  ]), 8)
  assert.equal(policy.SCAFFOLDING_RESERVE_COUNT, 8)
})

test('PVE recognizes current Mineflayer hostile entity categories', () => {
  assert.equal(policy.isHostileMob({ type: 'mob', name: 'zombie' }), true)
  assert.equal(policy.isHostileMob({ type: 'hostile', name: 'zombie', kind: 'Hostile mobs' }), true)
  assert.equal(policy.isHostileMob({ type: 'hostile', name: 'creeper', kind: 'Hostile mobs' }), true)
  assert.equal(policy.isHostileMob({ type: 'hostile', name: 'spider', kind: 'Hostile mobs' }), true)
  assert.equal(policy.isHostileMob({ type: 'animal', name: 'cow', kind: 'Passive mobs' }), false)
  assert.equal(policy.isHostileMob({ type: 'player', name: 'zombie', kind: 'Hostile mobs' }), false)
  assert.equal(policy.isHostileMob({ type: 'projectile', name: 'zombie', kind: 'Hostile mobs' }), false)
  assert.equal(policy.isHostileMob({ type: 'mob', name: 'unknown_new_mob' }), false)
  assert.equal(policy.isHostileMob({ type: 'hostile', name: 'new_vanilla_hostile', kind: 'Hostile mobs' }), true)
  assert.equal(policy.isHostileMob({ type: 'custom_mod_mob', name: 'modded_hostile', kind: 'Hostile mobs' }), true)
  assert.equal(policy.isHostileMob({ type: 'hostile', name: 'enderman', kind: 'Hostile mobs' }), false)
})

test('neutral mobs across modern entity categories are retaliation-only', () => {
  assert.equal(policy.isHostileMob({ type: 'hostile', name: 'enderman', kind: 'Hostile mobs' }), false)
  assert.equal(policy.isMobThreat({ type: 'hostile', name: 'enderman', kind: 'Hostile mobs' }), true)
  assert.equal(policy.isMobThreat({ type: 'hostile', name: 'piglin', kind: 'Hostile mobs' }), true)
  assert.equal(policy.isMobThreat({ type: 'animal', name: 'bee', kind: 'Passive mobs' }), true)
  assert.equal(policy.isMobThreat({ type: 'mob', name: 'iron_golem' }), true)
  assert.equal(policy.isMobThreat({ type: 'animal', name: 'cow', kind: 'Passive mobs' }), false)
  assert.equal(policy.isMobThreat({ type: 'player', name: 'Alex' }), false)
  assert.equal(policy.isMobThreat({ type: 'projectile', name: 'arrow' }), false)
  assert.equal(policy.isMobThreat({ type: 'hostile', name: 'new_vanilla_hostile', kind: 'Hostile mobs' }), true)
  assert.equal(policy.isMobThreat({ type: 'animal', name: 'angry_modded_animal', kind: 'Passive mobs' }), false)
  assert.equal(policy.isMobThreat(null), false)
})

test('resource hunting maps items to a narrow mob whitelist and validates quotas', () => {
  assert.equal(policy.isResourceHuntTarget('ender_pearl', 'enderman'), true)
  assert.equal(policy.isResourceHuntTarget('ender_pearl', 'zombie'), false)
  assert.equal(policy.isResourceHuntTarget('bone', 'skeleton'), true)
  assert.equal(policy.isResourceHuntTarget('diamond', 'enderman'), false)
  assert.deepEqual(policy.normalizeMission({ type: 'hunt', resource: 'ender_pearl' }), {
    type: 'hunt', resource: 'ender_pearl', count: 1
  })
  assert.deepEqual(policy.normalizeMission({ type: 'hunt', resource: 'ender_pearl', count: 8 }), {
    type: 'hunt', resource: 'ender_pearl', count: 8
  })
  assert.throws(() => policy.normalizeMission({ type: 'hunt', resource: 'diamond' }), /Unsupported resource/)
  assert.throws(() => policy.normalizeMission({ type: 'hunt', resource: 'ender_pearl', count: 65 }), /1 to 64/)
})

test('explicit addressed Minecraft PvP challenges are recognized without accepting refusals', () => {
  assert.equal(policy.isExplicitPvpChallenge('fight me'), true)
  assert.equal(policy.isExplicitPvpChallenge('Can we PvP?'), true)
  assert.equal(policy.isExplicitPvpChallenge('PvP with me'), true)
  assert.equal(policy.isExplicitPvpChallenge('我想跟你PVP'), true)
  assert.equal(policy.isExplicitPvpChallenge('来和我决斗'), true)
  assert.equal(policy.isExplicitPvpChallenge('来跟我打'), true)
  assert.equal(policy.isExplicitPvpChallenge('我要跟你PVP'), true)
  assert.equal(policy.isExplicitPvpChallenge('跟我PVP'), true)
  assert.equal(policy.isExplicitPvpChallenge("don't fight me"), false)
  assert.equal(policy.isExplicitPvpChallenge('不要和我PVP'), false)
  assert.equal(policy.isExplicitPvpChallenge('I saw a PvP match yesterday'), false)
})

test('storage preserves eight scaffold blocks total across material types', () => {
  const plan = policy.getStorageDepositPlan([
    { type: 3, name: 'dirt', count: 6 },
    { type: 4, name: 'cobblestone', count: 7 },
    { type: 5, name: 'diamond', count: 3 },
    { type: 6, name: 'bread', count: 4 }
  ])
  assert.deepEqual(plan, [
    { type: 4, name: 'cobblestone', count: 5 },
    { type: 5, name: 'diamond', count: 3 }
  ])
  const huntPlan = policy.getStorageDepositPlan([
    { type: 7, name: 'ender_pearl', count: 4 },
    { type: 8, name: 'dirt', count: 8 },
    { type: 9, name: 'cobblestone', count: 8 }
  ], ['ender_pearl'])
  assert.deepEqual(huntPlan, [{ type: 9, name: 'cobblestone', count: 8 }])
  assert.equal(policy.isScaffoldingItem('dirt'), true)
  assert.equal(policy.isScaffoldingItem('diamond'), false)
})

test('survival prioritizes retreat, combat, food and inventory before mining', () => {
  const mission = { type: 'mine' }
  assert.equal(policy.survivalPriority({ health: 5, food: 20, emptySlots: 20, mission }), 'retreat')
  assert.equal(policy.survivalPriority({ health: 20, food: 5, emptySlots: 20, mission }), 'eat')
  assert.equal(policy.survivalPriority({ health: 20, food: 20, emptySlots: 1, mission }), 'inventory_full')
  assert.equal(policy.survivalPriority({ health: 20, food: 20, emptySlots: 20, hostileDistance: 4, mission }), 'defend')
  assert.equal(policy.survivalPriority({ health: 20, food: 20, emptySlots: 20, mission }), 'work')
})

test('mob entity classifier accepts documented living mob categories and rejects non-mobs', () => {
  assert.equal(policy.isMobEntity({ type: 'hostile', name: 'zombie' }), true)
  assert.equal(policy.isMobEntity({ type: 'animal', name: 'cow' }), true)
  assert.equal(policy.isMobEntity({ type: 'passive', name: 'villager' }), true)
  assert.equal(policy.isMobEntity({ type: 'water_creature', name: 'cod' }), true)
  assert.equal(policy.isMobEntity({ type: 'custom_mod_mob', name: 'guard', kind: 'Hostile mobs' }), true)
  assert.equal(policy.isMobEntity({ type: 'player', name: 'zombie' }), false)
  assert.equal(policy.isMobEntity({ type: 'projectile', name: 'arrow' }), false)
  assert.equal(policy.isMobEntity({ type: 'other', name: 'item' }), false)
  assert.equal(policy.isMobEntity({ type: 'living', name: 'armor_stand' }), false)
  assert.equal(policy.isMobEntity({ type: 'hostile', username: 'Player', name: 'zombie' }), false)
})

test('PVE never classifies non-mob entities as hostile targets', () => {
  assert.equal(policy.isHostileMob({ type: 'player', name: 'zombie' }), false)
  assert.equal(policy.isHostileMob({ type: 'object', name: 'creeper' }), false)
})

test('planner accepts a compact typed mining mission', () => {
  const { parsePlannerResponse } = require('../src/planner')
  const result = parsePlannerResponse(JSON.stringify({
    action: 'mission',
    mission: { type: 'mine', ores: ['iron_ore', 'coal_ore'] },
    reply: '我去附近找铁和煤。'
  }))
  assert.equal(result.action, 'mission')
  assert.deepEqual(result.mission.ores, ['iron_ore', 'coal_ore'])
})

test('planner refuses server commands and direct player attack targets', () => {
  const { parsePlannerResponse } = require('../src/planner')
  assert.throws(() => parsePlannerResponse(JSON.stringify({
    action: 'mission',
    mission: { type: 'mine', command: '/op me' },
    reply: '开始。'
  })), /unsupported fields/)
  assert.throws(() => parsePlannerResponse(JSON.stringify({
    action: 'attack_player',
    player: 'Alex',
    reply: '攻击。'
  })), /Unsupported planner action/)
})

test('planner accepts a bounded ender-pearl resource hunt', () => {
  const { parsePlannerResponse } = require('../src/planner')
  const result = parsePlannerResponse(JSON.stringify({
    action: 'mission',
    mission: { type: 'hunt', resource: 'ender_pearl', count: 4 },
    reply: '我会寻找末影人并收集四颗末影珍珠。'
  }))
  assert.equal(result.mission.type, 'hunt')
  assert.equal(result.mission.resource, 'ender_pearl')
  assert.equal(result.mission.count, 4)
})

test('planner conversation does not replace the current task', () => {
  const { parsePlannerResponse } = require('../src/planner')
  const result = parsePlannerResponse(JSON.stringify({ action: 'reply', reply: '你好。' }))
  assert.deepEqual(result, { action: 'reply', reply: '你好。' })
})

test('planner rejects oversized raw input before interpreting it', () => {
  const { parsePlannerResponse } = require('../src/planner')
  assert.throws(() => parsePlannerResponse('x'.repeat(8193)), /too large/)
})

test('mission fields have strict types', () => {
  assert.throws(() => policy.normalizeMission({ type: 'mine', ores: 'iron_ore' }), /ore target/)
  assert.throws(() => policy.normalizeMission({ type: 'mine', autoDefend: 'false' }), /boolean/)
  assert.throws(() => policy.normalizeMission({ type: 'survive', autoDefend: 1 }), /boolean/)
})

test('planner requires the reply field that its JSON schema declares', () => {
  const { parsePlannerResponse } = require('../src/planner')
  assert.throws(() => parsePlannerResponse(JSON.stringify({
    action: 'mission',
    mission: { type: 'mine', ores: ['iron_ore'] }
  })), /requires a reply string/)
  assert.throws(() => parsePlannerResponse(JSON.stringify({ action: 'stop' })), /requires a reply string/)
})

test('engine installs model-authored plans as the autonomous default and stop clears them', async () => {
  const { createMinecraftBotEngine } = require('../src/engine')
  const engine = createMinecraftBotEngine()

  const applied = await engine.applyPlannerResponse(JSON.stringify({
    action: 'plan',
    goal: '准备基础生存工具',
    steps: [
      { tool: 'collect', blocks: ['oak_log'], count: 4 },
      { tool: 'craft', item: 'oak_planks', count: 12 }
    ],
    reply: ''
  }))
  assert.equal(applied.action, 'plan')
  assert.equal(engine.status().autonomous.goal, '准备基础生存工具')
  assert.equal(engine.status().autonomous.paused, false)
  assert.equal(engine.status().autonomous.remainingSteps, 2)
  assert.equal(engine.status().autonomous.nextTool, 'collect')

  const stopped = await engine.applyPlannerResponse(JSON.stringify({
    action: 'stop',
    reply: '我停下了。'
  }))
  assert.equal(stopped.action, 'stop')
  assert.equal(engine.status().autonomous.goal, null)
  assert.equal(engine.status().autonomous.paused, true)
  assert.equal(engine.status().autonomous.remainingSteps, 0)
})

test('engine applies stop locally and does not change task for ordinary replies', async () => {
  const { createMinecraftBotEngine } = require('../src/engine')
  const engine = createMinecraftBotEngine()
  const before = engine.status()
  const reply = await engine.applyPlannerResponse(JSON.stringify({
    action: 'reply',
    reply: '我在。'
  }))
  assert.equal(reply.action, 'reply')
  assert.equal(reply.replyDelivered, false)
  assert.deepEqual(engine.status().mission, before.mission)

  const stopped = await engine.applyPlannerResponse(JSON.stringify({
    action: 'stop',
    reply: '我先停下。'
  }))
  assert.equal(stopped.action, 'stop')
  assert.equal(engine.status().mission.type, 'idle')
})

test('planner response sends a bounded chat reply through the bot session', async () => {
  const { createMinecraftBotEngine } = require('../src/engine')
  const engine = createMinecraftBotEngine()
  const parsed = engine.validatePlannerResponse(JSON.stringify({
    action: 'reply',
    reply: '你好。'
  }))
  assert.equal(parsed.action, 'reply')
  assert.equal(parsed.reply, '你好。')
})

test('Android entrypoint refuses missing private IPC credentials', () => {
  const fs = require('node:fs')
  const path = require('node:path')
  const entry = fs.readFileSync(path.join(__dirname, '../android-entry.js'), 'utf8')
  assert.match(entry, /authToken\.length < 32/)
  assert.match(entry, /timingSafeEqual/)
  assert.match(entry, /MAX_LINE = 64 \* 1024/)
  assert.match(entry, /server\.listen\(socketPath/)
})

test('planner stop is accepted while disconnected and does not require a bot session', async () => {
  const { createMinecraftBotEngine } = require('../src/engine')
  const engine = createMinecraftBotEngine()
  const result = await engine.applyPlannerResponse(JSON.stringify({
    action: 'stop',
    reply: '我先停下。'
  }))
  assert.equal(result.action, 'stop')
  assert.equal(result.replyDelivered, false)
  assert.equal(engine.status().mission.type, 'idle')
})

test('display nickname accepts printable Unicode and rejects control chars', () => {
  const { createMinecraftBotEngine } = require('../src/engine')
  const engine = createMinecraftBotEngine()
  assert.equal(engine.setDisplayName('小铁').displayName, '小铁')
  assert.throws(() => engine.setDisplayName('bad\\nname'), /printable/)
  assert.throws(() => engine.setDisplayName(''), /printable/)
})

test('ore prospecting walks a bounded 5-ring route around its origin', () => {
  const { prospectingTarget } = policy
  const origin = { x: 100, z: -50 }
  const targets = Array.from({ length: 40 }, (_, index) => prospectingTarget(origin, index))
  assert.equal(targets.length, 40)
  assert.equal(new Set(targets.map(item => item.x + ',' + item.z)).size, 40)
  assert.equal(Math.max(...targets.map(item => item.radius)), 88)
  assert.equal(targets.every(item => Math.abs(item.x - origin.x) <= 88 && Math.abs(item.z - origin.z) <= 88), true)
  assert.equal(prospectingTarget(origin, 40).x, targets[0].x)
  assert.equal(prospectingTarget(origin, 40).z, targets[0].z)
})

test('ore prospecting rejects invalid origins', () => {
  assert.throws(() => policy.prospectingTarget(null, 0), /origin/)
  assert.throws(() => policy.prospectingTarget({ x: NaN, z: 0 }, 0), /origin/)
})

test('storage whitelist keeps equipment and food but accepts mined materials', () => {
  assert.equal(policy.isStorableItem('diamond'), true)
  assert.equal(policy.isStorableItem('raw_iron'), true)
  assert.equal(policy.isStorableItem('cobblestone'), true)
  assert.equal(policy.isStorableItem('iron_pickaxe'), false)
  assert.equal(policy.isStorableItem('diamond_sword'), false)
  assert.equal(policy.isStorableItem('cooked_beef'), false)
  assert.equal(policy.isStorableItem('shield'), false)
})


test('wood gathering missions are bounded and count logs, stems and hyphae', () => {
  assert.deepEqual(policy.normalizeMission({ type: 'gather_wood' }), { type: 'gather_wood', count: 8 })
  assert.deepEqual(policy.normalizeMission({ type: 'gather_wood', count: 12 }), { type: 'gather_wood', count: 12 })
  assert.equal(policy.normalizeMission({ type: 'gather_wood', autonomous: true }).autonomous, true)
  assert.throws(() => policy.normalizeMission({ type: 'gather_wood', count: 65 }), /1 to 64/)
  assert.equal(policy.countWoodItems([{name:'oak_log',count:4},{name:'stripped_birch_log',count:2},{name:'crimson_stem',count:3},{name:'oak_planks',count:64}]), 9)
  assert.equal(policy.isStorableItem('oak_log'), true)
})

test('simple chop-tree chat commands become local work without an AI request', () => {
  assert.deepEqual(policy.parseLocalWoodMission('砍树'), { type: 'gather_wood', count: 8 })
  assert.deepEqual(policy.parseLocalWoodMission('去砍树'), { type: 'gather_wood', count: 8 })
  assert.deepEqual(policy.parseLocalWoodMission('帮我砍树'), { type: 'gather_wood', count: 8 })
  assert.deepEqual(policy.parseLocalWoodMission('帮我收集12个原木'), { type: 'gather_wood', count: 12 })
  assert.deepEqual(policy.parseLocalWoodMission('chop trees'), { type: 'gather_wood', count: 8 })
  assert.equal(policy.parseLocalWoodMission('你会砍树吗？'), null)
  assert.equal(policy.parseLocalWoodMission('你好'), null)
  assert.equal(policy.extractAddressedPrompt('SYN_Bot', '小铁', '小铁砍树'), '砍树')
})

test('natural language wood commands are routed locally without model calls', () => {
  const cases = [
    '砍树',
    '去砍树',
    '帮我砍树',
    '我叫你去砍树',
    '我让你现在砍树',
    '我要求你去把树砍了',
    '你应该去砍树',
    '你现在帮我砍树',
    '把附近的树砍掉',
    '帮我收集12个原木',
    '收集原木',
    'collect 12 logs',
    'chop trees'
  ]
  for (const phrase of cases) {
    const expected = { type: 'gather_wood', count: phrase.includes('12') ? 12 : 8 }
    assert.deepEqual(policy.parseLocalWoodMission(phrase), expected, phrase)
  }
  for (const phrase of ['你会砍树吗？', '我不会砍树', '我知道你会砍树', '你好']) {
    assert.equal(policy.parseLocalWoodMission(phrase), null, phrase)
  }
  assert.equal(policy.extractAddressedPrompt('SYN_Bot', '小铁', '小铁，我叫你去砍树'), '我叫你去砍树')
})

test('combat does not impose a default melee weapon without a target', async () => {
  const { equipBestMeleeWeapon } = require('../src/agent-tools')
  const inventory = [
    { name: 'wooden_sword' },
    { name: 'iron_sword' },
    { name: 'diamond_axe' },
    { name: 'diamond_sword' }
  ]
  let equipped = null
  const bot = {
    inventory: { items: () => inventory },
    heldItem: null,
    equip: async item => { equipped = item.name; bot.heldItem = item }
  }
  assert.equal(await equipBestMeleeWeapon(bot), null)
  assert.equal(equipped, null)
  bot.heldItem = inventory[2]
  assert.equal(await equipBestMeleeWeapon(bot), 'diamond_axe')
  assert.equal(equipped, null)
})

test('knockback assessment reports natural displacement and velocity without fabricating movement', () => {
  const result = policy.summarizeKnockback(
    { x: 10, y: 64, z: 10 },
    { x: 9.2, y: 64.35, z: 10.1 },
    { x: -0.42, y: 0.28, z: 0.05 },
    { x: -0.08, y: -0.1, z: 0.01 },
    8
  )
  assert.equal(result.horizontalDisplacement, 0.806)
  assert.equal(result.verticalDisplacement, 0.35)
  assert.equal(result.peakHorizontalSpeed, 0.423)
  assert.equal(result.physicsTicks, 8)
  assert.equal(result.knockbackObserved, true)
  assert.deepEqual(result.endPosition, { x: 9.2, y: 64.35, z: 10.1 })
})

test('knockback assessment safely reports when no physical impulse is observed', () => {
  const result = policy.summarizeKnockback(
    { x: 10, y: 64, z: 10 },
    { x: 10, y: 64, z: 10 },
    null,
    { x: 0, y: 0, z: 0 },
    0
  )
  assert.equal(result.knockbackObserved, false)
  assert.equal(result.horizontalDisplacement, 0)
  assert.equal(result.physicsTicks, 0)
})
