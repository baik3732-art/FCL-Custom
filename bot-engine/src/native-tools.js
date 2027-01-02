'use strict'

const { normalizePlanStep } = require('./planner')

function parameters (properties, required) {
  return { type: 'object', properties, required, additionalProperties: false }
}

const identifier = {
  type: 'string',
  minLength: 1,
  maxLength: 96,
  description: 'Minecraft registry name, such as oak_log or minecraft:oak_log.'
}
const coordinate = { type: 'integer', minimum: -30000000, maximum: 30000000 }
const yCoordinate = { type: 'integer', minimum: -64, maximum: 320 }

const definitions = [
  {
    name: 'collect_blocks', step: 'collect',
    description: '在附近搜索并采集指定种类的可挖方块。执行器会验证掉落是否进入背包；只有确实需要穿过地形时才打开 allowDigging。',
    parameters: parameters({
      blocks: { type: 'array', minItems: 1, maxItems: 16, items: identifier },
      count: { type: 'integer', minimum: 1, maximum: 64 },
      radius: { type: 'integer', minimum: 4, maximum: 96 },
      allowDigging: { type: 'boolean' }
    }, ['blocks', 'count'])
  },
  {
    name: 'craft_item', step: 'craft',
    description: '根据当前背包材料和可用工作台制作物品；配方不可用时会返回具体错误。',
    parameters: parameters({
      item: identifier,
      count: { type: 'integer', minimum: 1, maximum: 64 }
    }, ['item', 'count'])
  },
  {
    name: 'smelt_item', step: 'smelt',
    description: '使用附近的熔炉、高炉或烟熏炉熔炼背包中的材料。',
    parameters: parameters({
      item: identifier,
      count: { type: 'integer', minimum: 1, maximum: 16 },
      fuel: identifier,
      fuelCount: { type: 'integer', minimum: 1, maximum: 64 }
    }, ['item', 'count'])
  },
  {
    name: 'equip_item', step: 'equip',
    description: '装备背包中的物品到指定槽位。',
    parameters: parameters({
      item: identifier,
      slot: { type: 'string', enum: ['hand', 'head', 'torso', 'legs', 'feet', 'off-hand'] }
    }, ['item'])
  },
  {
    name: 'use_item', step: 'use',
    description: '装备并使用背包中的物品，例如拉弓或使用可激活物品。',
    parameters: parameters({
      item: identifier,
      durationMs: { type: 'integer', minimum: 100, maximum: 5000 }
    }, ['item'])
  },
  {
    name: 'use_item_on_block', step: 'use_on_block',
    description: '在指定坐标对附近的实体方块使用背包中的物品。',
    parameters: parameters({
      item: identifier, x: coordinate, y: yCoordinate, z: coordinate
    }, ['item', 'x', 'y', 'z'])
  },
  {
    name: 'move_to', step: 'move',
    description: '在世界中导航到指定坐标附近。默认不破坏路径上的方块。',
    parameters: parameters({
      x: coordinate, y: yCoordinate, z: coordinate,
      radius: { type: 'integer', minimum: 1, maximum: 8 },
      allowDigging: { type: 'boolean' }
    }, ['x', 'y', 'z'])
  },
  {
    name: 'place_block', step: 'place',
    description: '在附近指定坐标放置背包中的方块；目标必须为空且有相邻支撑面。',
    parameters: parameters({
      item: identifier, x: coordinate, y: yCoordinate, z: coordinate
    }, ['item', 'x', 'y', 'z'])
  },
  {
    name: 'inspect_area', step: 'inspect_area',
    description: '扫描机器人附近的小型三维区域，返回方块坐标、名称和状态；未加载区域会标记为 unknown。',
    parameters: parameters({
      x: coordinate, y: yCoordinate, z: coordinate,
      radius: { type: 'integer', minimum: 1, maximum: 3 },
      verticalRadius: { type: 'integer', minimum: 1, maximum: 2 }
    }, ['x', 'y', 'z'])
  },
  {
    name: 'attack_mob', step: 'attack',
    description: '攻击附近可见的生物目标，包括 hostile、animal、passive、water_creature 等 Mineflayer 生物类别；明确排除玩家、箭矢、掉落物、载具和非生物对象。近战追击苦力怕必须已在副手装备盾牌；没有盾牌时应改用远程方式或撤退。',
    parameters: parameters({ target: identifier }, ['target'])
  },
  {
    name: 'set_combat_mode', step: 'combat_mode',
    description: '调整本地 CombatController 的战术参数。只改变攻击执行器的策略，不直接攻击、瞄准或发送逐 tick 指令。模式可选 auto、aggressive、defensive、circle、kite；range 为期望近战距离。',
    parameters: parameters({
      mode: { type: 'string', enum: ['auto', 'aggressive', 'defensive', 'circle', 'kite'] },
      range: { type: 'number', minimum: 2, maximum: 4.2 }
    }, ['mode'])
  },
  {
    name: 'reposition', step: 'reposition',
    description: '调用本地走位脚本调整战斗姿态：circle 环绕、backstep 后撤、left/right 侧移、kite 风筝。脚本层负责实际移动。',
    parameters: parameters({
      mode: { type: 'string', enum: ['circle', 'backstep', 'left', 'right', 'kite'] }
    }, ['mode'])
  },
  {
    name: 'retreat', step: 'retreat',
    description: '立即停止当前生物追击，并由本地寻路器选择远离附近敌人的安全方向撤退。低血量时优先使用。',
    parameters: parameters({
      distance: { type: 'integer', minimum: 6, maximum: 24 }
    }, [])
  },
  {
    name: 'consume_item', step: 'consume',
    description: '调用本地物品脚本吃掉指定食物；不传 item 时由执行器挑选可用食物。',
    parameters: parameters({ item: identifier }, [])
  },
  {
    name: 'switch_weapon', step: 'switch_weapon',
    description: '由本地装备脚本切换近战武器；不传 item 时自动选择当前背包中评分最高的剑或斧。',
    parameters: parameters({ item: identifier }, [])
  },
  {
    name: 'goto', step: 'goto',
    description: '调用本地寻路脚本移动到指定坐标附近。它会停止冲突的近战追击；低血量状态下仍保留撤退权限。',
    parameters: parameters({
      x: coordinate, y: yCoordinate, z: coordinate,
      radius: { type: 'integer', minimum: 1, maximum: 8 }
    }, ['x', 'y', 'z'])
  },
  {
    name: 'interact_block', step: 'interact',
    description: '与附近指定方块交互，例如箱子、门、拉杆或按钮。',
    parameters: parameters({ block: identifier }, ['block'])
  },
  {
    name: 'deposit_items', step: 'deposit',
    description: '把指定物品存入附近箱子或木桶；不传 items 时按本地存储策略存入可储存材料。',
    parameters: parameters({
      items: { type: 'array', maxItems: 36, items: identifier }
    }, [])
  },
  {
    name: 'withdraw_item', step: 'withdraw',
    description: '从附近箱子或木桶取出指定数量的物品。',
    parameters: parameters({
      item: identifier,
      count: { type: 'integer', minimum: 1, maximum: 64 }
    }, ['item', 'count'])
  },
  {
    name: 'pickup_drops', step: 'pickup',
    description: '拾取附近可见的掉落物，并验证背包数量是否增加。',
    parameters: parameters({
      count: { type: 'integer', minimum: 1, maximum: 16 }
    }, [])
  },
  {
    name: 'fish_for_food', step: 'fish',
    description: '使用背包中的钓鱼竿在附近钓鱼，并验证是否获得物品。',
    parameters: parameters({
      maxWaitSeconds: { type: 'integer', minimum: 15, maximum: 180 }
    }, [])
  },
  {
    name: 'eat_food', step: 'eat',
    description: '吃掉背包中的食物；不指定 item 时由执行器选择已知食物。',
    parameters: parameters({ item: identifier }, [])
  },
  {
    name: 'look_at', step: 'look',
    description: '转向指定世界坐标，用于改变观察方向。',
    parameters: parameters({
      x: coordinate, y: coordinate, z: coordinate
    }, ['x', 'y', 'z'])
  },
  {
    name: 'wait_seconds', step: 'wait',
    description: '等待指定秒数后重新观察。不要用等待代替可执行的行动。',
    parameters: parameters({
      seconds: { type: 'integer', minimum: 1, maximum: 300 }
    }, ['seconds'])
  }
]

const TOOL_GROUPS = Object.freeze({
  world: Object.freeze({
    description: '观察周围方块、转向并在世界中导航。',
    tools: Object.freeze(['inspect_area', 'look_at', 'move_to', 'goto', 'wait_seconds'])
  }),
  gathering: Object.freeze({
    description: '采集附近方块、拾取掉落物和通过钓鱼获取资源。',
    tools: Object.freeze(['collect_blocks', 'pickup_drops', 'fish_for_food'])
  }),
  crafting: Object.freeze({
    description: '合成、熔炼、装备、使用物品和放置方块。',
    tools: Object.freeze(['craft_item', 'smelt_item', 'equip_item', 'use_item', 'use_item_on_block', 'place_block'])
  }),
  combat: Object.freeze({
    description: '攻击怪物、调整战术、走位、撤退和切换武器。',
    tools: Object.freeze(['attack_mob', 'set_combat_mode', 'reposition', 'retreat', 'switch_weapon'])
  }),
  survival: Object.freeze({
    description: '进食和处理基础生存需求。',
    tools: Object.freeze(['consume_item', 'eat_food'])
  }),
  storage: Object.freeze({
    description: '与容器交互，以及存取背包物品。',
    tools: Object.freeze(['interact_block', 'deposit_items', 'withdraw_item'])
  })
})

const byName = new Map(definitions.map(entry => [entry.name, entry]))

function getNativeToolGroups () {
  return Object.entries(TOOL_GROUPS).map(([name, group]) => ({
    name,
    description: group.description,
    toolCount: group.tools.length
  }))
}

function getNativeToolDefinitions (group = null) {
  let selected = definitions
  if (group != null) {
    const key = String(group)
    const selectedGroup = TOOL_GROUPS[key]
    if (!selectedGroup) throw new Error('Unknown native tool group: ' + key)
    const allowed = new Set(selectedGroup.tools)
    selected = definitions.filter(entry => allowed.has(entry.name))
  }
  return selected.map(entry => ({
    type: 'function',
    function: {
      name: entry.name,
      description: entry.description,
      parameters: JSON.parse(JSON.stringify(entry.parameters))
    }
  }))
}

function normalizeNativeToolCall (name, args) {
  const definition = byName.get(String(name || ''))
  if (!definition) throw new Error('Tool not found or disabled: ' + String(name || ''))
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw new Error('Tool arguments must be a JSON object.')
  }
  if (Object.prototype.hasOwnProperty.call(args, 'tool')) {
    throw new Error('Tool arguments must not contain a tool selector.')
  }
  return normalizePlanStep({ tool: definition.step, ...args })
}

module.exports = { getNativeToolDefinitions, getNativeToolGroups, normalizeNativeToolCall }
