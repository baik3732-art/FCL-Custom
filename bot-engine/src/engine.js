'use strict'

const policy = require('./policy')
const treeSkills = require('./tree')
const agentTools = require('./agent-tools')
const navigation = require('./navigation')
const { installMindcraftReflexes } = require('./mindcraft-reflexes')
const combatKnowledge = require('./combat-knowledge')
const { createExperienceMemory } = require('./experience-memory')
const nativeTools = require('./native-tools')
const { attachCombatPacketListeners } = require('./combat-network')
const { NativeToolStallGuard } = require('./native-tool-stall-guard')
const { CombatController } = require('./combat-controller')
const { RewardTracker } = require('./reward-system')
const { PermissionGate, STATE: COMBAT_STATE } = require('./combat-permission')

const LOOP_MS = 1000
// The supervisor ticks every second; avoid a multi-second idle gap between completed veins.
const ORE_SCAN_MS = 1000
const EVENT_THROTTLE_MS = 30000
const AI_DECISION_INTERVAL_MS = 10 * 1000
const KNOCKBACK_SAMPLE_TICKS = 8
const KNOCKBACK_SAMPLE_TIMEOUT_MS = 900
const COMBAT_DECISION_TIMEOUT_MS = 20000
const RECENT_KNOCKBACK_CONTEXT_MS = 120000

function createMinecraftBotEngine ({ onEvent = () => {} } = {}) {
  let bot = null
  let state = 'stopped'
  let mission = { type: 'idle' }
  let loopTimer = null
  let mining = false
  let eating = false
  let lastOreScan = 0
  let lastStorageAttempt = 0
  let storingInventory = false
  let lastEventAt = new Map()
  const chatFilterStats = {
    received: 0, routed: 0, handled: 0, ignored: 0,
    lastDecision: null, lastReason: null, lastPlayer: null, lastAt: null
  }
  let home = null
  let pathfinderMovements = null
  let stuckMonitor = null
  let experienceMemory = createExperienceMemory('')
  let autonomousPlanMode = 'experiment'
  let displayName = ''
  let chatSessionPlayer = ''
  let chatSessionExpiresAt = 0
  let chatSessionMessagesRemaining = 4
  let explorationOrigin = null
  let explorationIndex = 0
  let explorationGoal = null
  let explorationStartedAt = 0
  let followTarget = ''
  let manualPvpTarget = ''
  let playerPvpSpacingAbort = null
  let playerPvpSpacingTask = null
  let resumeMission = null
  let pendingDamageSource = null
  let knockbackAssessment = null
  let lastKnockback = null
  let detachCombatPacketListeners = null
  let combatNetworkStats = {
    damageEventCount: 0,
    velocityPacketCount: 0,
    lastDamagePacket: null,
    lastVelocityPacket: null
  }
  let combatDecisionPendingUntil = 0
  let lastHuntScan = 0
  let lastScaffoldingGatherAt = 0
  let lastAiDecisionAt = 0
  let latestPlannerRequestId = 0
  let nativeToolRunRequestId = 0
  let nativeToolRunHadAction = false
  let nativeToolRunActive = false
  let deferredCombatDecision = false
  let reflexController = null
  let combatController = null
  let recentCombatRejections = []
  const permissionGate = new PermissionGate()
  // One tracker per live bot engine session. It survives mission changes and
  // feeds verified progress back through status() to every subsequent planner turn.
  const rewardTracker = new RewardTracker()
  // Last server-confirmed hit by this bot, keyed by target entity ID. A death
  // shortly after that hit can then be attributed to the weapon that landed it.
  const recentCombatHits = new Map()
  const nativeToolStallGuard = new NativeToolStallGuard()
  const urgentReplanReasons = new Set()
  let lastWoodScan = 0
  let woodCollectedThisMission = 0
  let pendingWoodTree = null
  let woodRetryCount = 0
  const failedWoodTrees = new Map()
  let autonomousSteps = []
  let autonomousGoal = ''
  let autonomousStepBusy = false
  let autonomousPaused = false
  let autonomousController = null
  let pendingAutonomousPlan = null
  let autonomousStepIndex = 0

  function emit (type, detail = {}) {
    try { onEvent({ type, at: Date.now(), ...detail }) } catch (_) {}
  }

  function emitThrottled (type, detail = {}) {
    const now = Date.now()
    if (now - (lastEventAt.get(type) || 0) < EVENT_THROTTLE_MS) return
    lastEventAt.set(type, now)
    emit(type, detail)
  }

  function recordChatFilter (decision, reason, player, message, prompt = '') {
    chatFilterStats.received++
    if (decision === 'routed') chatFilterStats.routed++
    else if (decision === 'handled') chatFilterStats.handled++
    else chatFilterStats.ignored++
    chatFilterStats.lastDecision = decision
    chatFilterStats.lastReason = reason
    chatFilterStats.lastPlayer = String(player || '').slice(0, 32)
    chatFilterStats.lastAt = Date.now()
    emit('chat_filter', {
      player: chatFilterStats.lastPlayer,
      decision,
      reason,
      messagePreview: String(message || '').slice(0, 100),
      promptLength: String(prompt || '').length,
      totals: {
        received: chatFilterStats.received,
        routed: chatFilterStats.routed,
        handled: chatFilterStats.handled,
        ignored: chatFilterStats.ignored
      }
    })
  }

  function recordCombatRejection (detail) {
    const entry = {
      at: Date.now(),
      tool: String(detail.tool || 'unknown').slice(0, 64),
      state: String(detail.state || COMBAT_STATE.IDLE),
      reason: String(detail.reason || 'permission_denied').slice(0, 80)
    }
    recentCombatRejections.push(entry)
    if (recentCombatRejections.length > 24) recentCombatRejections = recentCombatRejections.slice(-24)
    emit('combat_permission_denied', entry)
    return entry
  }

  function setState (next, detail = {}) {
    if (state === next && !detail.force) return
    state = next
    emit('state', { state, mission: mission.type, ...detail })
  }

  function requireBot () {
    if (!bot || !bot.entity) throw new Error('Bot is not connected to the world yet.')
    return bot
  }

  function learningSnapshot () {
    const current = bot
    if (!current || !current.entity) return null
    const position = current.entity.position
    return {
      health: Number.isFinite(current.health) ? current.health : null,
      food: Number.isFinite(current.food) ? current.food : null,
      position: position ? {
        x: Number(position.x.toFixed(1)),
        y: Number(position.y.toFixed(1)),
        z: Number(position.z.toFixed(1))
      } : null,
      dimension: current.game && current.game.dimension ? String(current.game.dimension) : null,
      timeOfDay: current.time && Number.isFinite(current.time.timeOfDay) ? current.time.timeOfDay : null,
      heldItem: current.heldItem ? current.heldItem.name : null,
      inventory: current.inventory ? current.inventory.items().slice(0, 24).map(item => ({
        name: item.name,
        count: item.count
      })) : [],
      nearbyEntities: Object.values(current.entities || {})
        .filter(entity => entity && entity !== current.entity && entity.position)
        .map(entity => ({
          name: String(entity.name || entity.username || entity.type || 'unknown'),
          type: String(entity.type || 'unknown'),
          kind: entity.kind == null ? null : String(entity.kind),
          distance: Number(entity.position.distanceTo(position).toFixed(1)),
          position: {
            x: Math.floor(entity.position.x),
            y: Math.floor(entity.position.y),
            z: Math.floor(entity.position.z)
          }
        }))
        .filter(entity => entity.distance <= 16)
        .sort((a, b) => a.distance - b.distance)
        .slice(0, 8)
    }
  }

  function defaultAutonomousMission () {
    // No gameplay task starts without a model decision or explicit player request.
    return policy.normalizeMission({ type: 'idle' })
  }

  async function restoreSuspendedMission (eventType, detail = {}) {
    const restored = resumeMission || defaultAutonomousMission()
    resumeMission = null
    await setMission(restored, { preserveWoodProgress: true })
    emit(eventType, { ...detail, resumedMission: restored.type })
    return restored
  }

  function stopLoop () {
    if (loopTimer) clearInterval(loopTimer)
    loopTimer = null
  }

  async function cancelMining () {
    if (!bot || !mining) return
    try { await bot.collectBlock.cancelTask() } catch (_) {}
    mining = false
  }

  async function stopCombat () {
    stopPlayerPvpSpacing()
    if (combatController && combatController.state === COMBAT_STATE.FIGHT) {
      combatController.stopAttack('combat_owner_released')
    }
    if (bot && bot.pvp && bot.pvp.target) {
      try { await bot.pvp.stop() } catch (_) { bot.pvp.forceStop() }
    }
  }

  function createCombatController (currentBot) {
    if (combatController) combatController.stop()
    if (!currentBot.__synCombatTelemetryInstalled) {
      currentBot.__synCombatTelemetryInstalled = true
      currentBot.on('attackedTarget', () => {
        const target = currentBot.pvp && currentBot.pvp.target
        const velocity = currentBot.entity && currentBot.entity.velocity
        const controls = currentBot.controlState || {}
        emit('combat_attack_swing', {
          target: target ? String(target.name || target.type || 'unknown') : null,
          targetEntityId: target && target.id != null ? target.id : null,
          attackerOnGround: Boolean(currentBot.entity && currentBot.entity.onGround),
          attackerVerticalVelocity: velocity && Number.isFinite(velocity.y) ? Number(velocity.y.toFixed(3)) : null,
          attackerSprinting: Boolean(controls.sprint),
          attackerInWater: Boolean(currentBot.entity && currentBot.entity.isInWater),
          criticalHitCandidate: Boolean(currentBot.entity && !currentBot.entity.onGround &&
            velocity && Number(velocity.y) < -0.02 && !controls.sprint && !currentBot.entity.isInWater)
        })
      })
      currentBot.on('synSprintReset', detail => {
        emit('combat_wtap_triggered', detail || {})
      })
      currentBot.on('synCriticalJumpStarted', detail => {
        emit('combat_critical_jump_started', detail || {})
      })
      currentBot.on('entityHurt', (entity, source) => {
        if (!entity) return
        const targetId = entity.id == null ? null : Number(entity.id)
        if (source !== currentBot.entity) {
          // A later hit from another source invalidates our provisional kill attribution.
          if (Number.isSafeInteger(targetId)) recentCombatHits.delete(targetId)
          return
        }
        const weapon = currentBot.heldItem && currentBot.heldItem.name
        if (weapon && Number.isSafeInteger(targetId)) {
          const now = Date.now()
          for (const [id, hit] of recentCombatHits) {
            if (now - hit.at > 3000) recentCombatHits.delete(id)
          }
          recentCombatHits.set(targetId, { weapon: String(weapon), at: now })
          const eventCount = rewardTracker.events.length
          const reward = rewardTracker.observeWeaponUse({ weapon, hitConfirmed: true })
          if (rewardTracker.events.length > eventCount) {
            emit('reward_updated', { reward, source: 'confirmed_combat_hit', weapon, targetEntityId: targetId })
          }
        }
        const velocity = currentBot.entity && currentBot.entity.velocity
        const controls = currentBot.controlState || {}
        emit('combat_target_hurt', {
          target: String(entity.name || entity.type || 'unknown'),
          targetEntityId: entity.id == null ? null : entity.id,
          weapon: weapon ? String(weapon) : null,
          attackerOnGround: Boolean(currentBot.entity && currentBot.entity.onGround),
          attackerVerticalVelocity: velocity && Number.isFinite(velocity.y) ? Number(velocity.y.toFixed(3)) : null,
          attackerSprinting: Boolean(controls.sprint),
          attackerInWater: Boolean(currentBot.entity && currentBot.entity.isInWater)
        })
      })
      currentBot.on('entityDead', entity => {
        if (!entity || entity.id == null || !Number.isSafeInteger(Number(entity.id))) return
        const id = Number(entity.id)
        const hit = recentCombatHits.get(id)
        recentCombatHits.delete(id)
        // entityDead is a server-observed death. Attribute it only when the
        // bot's own confirmed damage event was recent; disappearance alone
        // never earns a kill reward.
        if (!hit || Date.now() - hit.at > 3000) return
        const eventCount = rewardTracker.events.length
        const reward = rewardTracker.observeWeaponUse({ weapon: hit.weapon, killConfirmed: true })
        if (rewardTracker.events.length > eventCount) {
          emit('reward_updated', { reward, source: 'recent_confirmed_hit_then_death', weapon: hit.weapon, targetEntityId: id })
        }
        emit('combat_target_killed', {
          target: String(entity.name || entity.type || 'unknown'),
          targetEntityId: id,
          weapon: hit.weapon,
          killAttributed: true
        })
      })
      currentBot.on('death', () => {
        emit('combat_bot_died', { health: Number(currentBot.health) })
      })
      currentBot.on('respawn', () => {
        emit('combat_bot_respawned', {
          health: Number(currentBot.health),
          position: currentBot.entity && currentBot.entity.position
            ? {
                x: currentBot.entity.position.x,
                y: currentBot.entity.position.y,
                z: currentBot.entity.position.z
              }
            : null
        })
      })
    }
    combatController = new CombatController(currentBot, {
      runAttack: (target, signal, strategyProvider) =>
        agentTools.attackMob(
          currentBot,
          { target },
          signal,
          strategyProvider,
          () => Boolean(reflexController && reflexController.isMovementLocked && reflexController.isMovementLocked())
        ),
      consumeFood: item => {
        // Food consumption does not own navigation. Low-health escape has
        // already cancelled attack/work and installed its retreat path; do
        // not wait on autonomousStepBusy here because a model-requested
        // consume_item is itself counted as an active native step.
        return agentTools.executeAgentStep(currentBot, { tool: 'eat', ...(item ? { item } : {}) })
      },
      onEvent: event => {
        if (event && event.type === 'combat_auto_engage_triggered' && autonomousStepBusy) {
          // A close-range hostile is a local emergency: stop the current gather/move
          // action immediately so the combat executor can take the controls.
          // Preserve the remaining plan. The interrupted step is cancelled,
          // then queued work may resume after the local fight releases control.
          interruptAutonomousAction()
          emit('combat_preempted_autonomous_action', {
            target: event.target || null,
            distance: event.distance == null ? null : event.distance,
            reason: 'close_hostile_reflex'
          })
        }
        emit(event.type, event)
      }
    })
    return combatController
  }

  function stopPlayerPvpSpacing () {
    if (playerPvpSpacingAbort) {
      try { playerPvpSpacingAbort.abort() } catch (_) {}
    }
    playerPvpSpacingAbort = null
    playerPvpSpacingTask = null
    const combatOwns = Boolean(combatController && typeof combatController.ownsControls === 'function' && combatController.ownsControls())
    const reflexOwns = Boolean(reflexController && typeof reflexController.isMovementLocked === 'function' && reflexController.isMovementLocked())
    if (!combatOwns && !reflexOwns && !autonomousStepBusy && bot && typeof bot.setControlState === 'function') {
      for (const key of ['forward', 'back', 'left', 'right', 'jump', 'sprint']) {
        try { bot.setControlState(key, false) } catch (_) {}
      }
    }
  }

  function startPlayerPvpSpacing (currentBot, target) {
    if (!currentBot || !target || !currentBot.pvp || currentBot.pvp.target !== target) return false
    if (playerPvpSpacingAbort) return true
    const controller = new AbortController()
    playerPvpSpacingAbort = controller
    const task = agentTools.runMeleeSpacing(
      currentBot,
      target,
      () => controller.signal.aborted || currentBot.pvp.target !== target ||
        !manualPvpTarget ||
        manualPvpTarget.toLowerCase() !== String(target.username || target.name || '').toLowerCase(),
      controller.signal,
      () => combatController ? { ...combatController.strategy } : { mode: 'defensive', range: 2.6 },
      () => Boolean(reflexController && reflexController.isMovementLocked && reflexController.isMovementLocked())
    ).catch(error => {
      if (!controller.signal.aborted) emit('player_pvp_spacing_failed', {
        target: String(target.username || target.name || 'player'),
        message: String(error && error.message || error).slice(0, 160)
      })
    }).finally(() => {
      if (playerPvpSpacingAbort === controller) {
        playerPvpSpacingAbort = null
        playerPvpSpacingTask = null
      }
    })
    playerPvpSpacingTask = task
    return true
  }

  async function handleLocalWoodRequest (player, task, sourceMessage = '') {
    if (!bot || !bot.entity) return false
    const requestedCount = Number.isInteger(task && task.count) ? task.count : 8
    emit('ai_request', {
      player,
      message: String(sourceMessage || '').slice(0, 240),
      prompt: '玩家明确请求收集约 ' + requestedCount + ' 个原木。请把这个请求作为当前目标之一，结合真实树木位置、工具、背包、危险和其他生存需求自主制定计划；不要直接套用固定 gather_wood 任务。'
    })
    return true
  }


  function releaseNativeActionControls () {
    if (!bot) return
    if (combatController && combatController.ownsControls()) {
      // The combat executor owns its own target/path and frame-level controls.
      try { bot.stopDigging() } catch (_) {}
      return
    }
    try { if (bot.pathfinder) bot.pathfinder.setGoal(null) } catch (_) {}
    try { bot.stopDigging() } catch (_) {}
    try { bot.clearControlStates() } catch (_) {}
    try { if (bot.pvp) bot.pvp.forceStop() } catch (_) {}
  }

  function interruptAutonomousAction () {
    if (autonomousController) {
      try { autonomousController.abort() } catch (_) {}
    }
    if (!bot) return
    const preserveCombat = Boolean(combatController && combatController.ownsControls())
    if (!preserveCombat) {
      try { bot.pathfinder.setGoal(null) } catch (_) {}
      try { bot.clearControlStates() } catch (_) {}
      try { if (bot.pvp) bot.pvp.forceStop() } catch (_) {}
    }
    try { bot.stopDigging() } catch (_) {}
    try { if (bot.collectBlock) bot.collectBlock.cancelTask() } catch (_) {}
  }

  function installAutonomousPlan (plan) {
    combatDecisionPendingUntil = 0
    autonomousGoal = plan.goal
    autonomousPlanMode = plan.mode === 'batch' ? 'batch' : 'experiment'
    autonomousSteps = plan.steps.map(step => ({ ...step }))
    autonomousStepIndex = 0
    autonomousPaused = false
    pendingAutonomousPlan = null
    setState('autonomous_planning', {
      goal: autonomousGoal,
      mode: autonomousPlanMode,
      steps: autonomousSteps.length,
      force: true
    })
    emit('autonomous_plan_started', {
      goal: autonomousGoal,
      mode: autonomousPlanMode,
      steps: autonomousSteps.length
    })
  }

  async function runAutonomousStep () {
    if (!bot || !bot.entity || autonomousPaused || autonomousStepBusy || autonomousSteps.length === 0) return false
    const step = autonomousSteps.shift()
    const toolNameByStep = {
      collect: 'collect_blocks', craft: 'craft_item', smelt: 'smelt_item',
      equip: 'equip_item', use: 'use_item', use_on_block: 'use_item_on_block',
      move: 'move_to', place: 'place_block', attack: 'attack_mob',
      combat_mode: 'set_combat_mode', reposition: 'reposition',
      retreat: 'retreat', consume: 'consume_item', switch_weapon: 'switch_weapon',
      goto: 'goto', interact: 'interact_block', deposit: 'deposit_items',
      withdraw: 'withdraw_item', pickup: 'pickup_drops', fish: 'fish_for_food',
      eat: 'eat_food', look: 'look_at', wait: 'wait_seconds'
    }
    const authority = permissionGate.check(toolNameByStep[step.tool] || step.tool,
      combatController ? combatController.state : COMBAT_STATE.IDLE)
    if (!authority.ok) {
      const failure = authority.message
      recordCombatRejection({
        tool: toolNameByStep[step.tool] || step.tool,
        state: combatController ? combatController.state : COMBAT_STATE.IDLE,
        reason: authority.reason,
        source: 'autonomous_plan'
      })
      emit('autonomous_step_failed', {
        goal: autonomousGoal,
        index: autonomousStepIndex + 1,
        step,
        message: failure
      })
      autonomousSteps = []
      autonomousGoal = ''
      setState('idle', { lastActionFailed: true, permissionDenied: true, force: true })
      lastAiDecisionAt = Date.now()
      emit('ai_decision_request', {
        reason: 'combat_permission_denied',
        failure,
        observation: status()
      })
      return false
    }
    const beforeObservation = learningSnapshot()
    const beforeRewardStatus = status()
    const index = ++autonomousStepIndex
    const controller = new AbortController()
    autonomousController = controller
    autonomousStepBusy = true
    if (step.tool === 'collect') mining = true
    emit('autonomous_step_started', {
      goal: autonomousGoal,
      index,
      remaining: autonomousSteps.length,
      step
    })
    let failure = null
    let result = null
    try {
      result = await agentTools.executeAgentStep(bot, step, {
        signal: controller.signal,
        home: home ? { ...home } : null,
        movements: pathfinderMovements,
        combatController
      })
      if (!controller.signal.aborted) {
        emit('autonomous_step_completed', {
          goal: autonomousGoal,
          index,
          step,
          result
        })
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        failure = String(error && error.message || error).slice(0, 240)
        emit('autonomous_step_failed', {
          goal: autonomousGoal,
          index,
          step,
          message: failure
        })
      }
    } finally {
      mining = false
      autonomousStepBusy = false
      if (autonomousController === controller) autonomousController = null
    }

    const afterObservation = learningSnapshot()
    const afterRewardStatus = status()
    const rewardActionName = ({ collect: 'collect_blocks', craft: 'craft_item', equip: 'equip_item' })[step.tool] || step.tool
    const rewardState = rewardTracker.observeAction({
      action: { name: rewardActionName, args: step, status: controller.signal.aborted ? 'cancelled' : (failure ? 'failed' : 'ok') },
      before: beforeRewardStatus,
      after: afterRewardStatus
    })
    if (rewardState.events.length) emit('reward_updated', { reward: rewardState })

    const experience = experienceMemory.record({
      goal: autonomousGoal,
      mode: autonomousPlanMode,
      step,
      outcome: controller.signal.aborted ? 'interrupted' : (failure ? 'action_failed' : 'action_succeeded'),
      result,
      error: failure,
      before: beforeObservation,
      after: learningSnapshot()
    })
    emit('learning_experience_recorded', {
      id: experience.id,
      goal: experience.goal,
      tool: step.tool,
      outcome: experience.outcome
    })

    if (pendingAutonomousPlan) {
      installAutonomousPlan(pendingAutonomousPlan)
      return true
    }
    if (controller.signal.aborted || autonomousPaused) return true

    if (failure) {
      const failedGoal = autonomousGoal
      autonomousSteps = []
      autonomousGoal = ''
      setState('idle', { lastActionFailed: true, force: true })
      lastAiDecisionAt = Date.now()
      emit('ai_decision_request', {
        reason: 'action_failed',
        failedGoal,
        failure,
        observation: status()
      })
    } else if (autonomousPlanMode === 'experiment') {
      const completedGoal = autonomousGoal
      const proposedRemainder = autonomousSteps.slice(0, 6)
      autonomousSteps = []
      autonomousGoal = ''
      autonomousPlanMode = 'experiment'
      setState('idle', { experimentStepCompleted: true, force: true })
      lastAiDecisionAt = Date.now()
      emit('ai_decision_request', {
        reason: 'experiment_step_completed',
        completedGoal,
        completedStep: step,
        actionResult: result,
        unexecutedProposal: proposedRemainder,
        observation: status()
      })
    } else if (autonomousSteps.length === 0) {
      const completedGoal = autonomousGoal
      autonomousGoal = ''
      autonomousPlanMode = 'experiment'
      setState('idle', { planCompleted: true, force: true })
      emit('autonomous_plan_completed', { goal: completedGoal, steps: autonomousStepIndex })
      lastAiDecisionAt = Date.now()
      emit('ai_decision_request', {
        reason: 'plan_completed',
        completedGoal,
        observation: status()
      })
    } else {
      setState('autonomous_executing', {
        goal: autonomousGoal,
        nextTool: autonomousSteps[0].tool,
        remaining: autonomousSteps.length
      })
    }
    return true
  }

  function requestUrgentReplan (reason) {
    if (!bot || !bot.entity || autonomousPaused) return false
    const key = String(reason || 'world_update')
    if (Date.now() < combatDecisionPendingUntil) {
      // Do not mark this reason as handled: the supervisor must retry it after
      // the knockback sample/decision window closes.
      emitThrottled('urgent_replan_deferred', { reason: key })
      return false
    }
    if (urgentReplanReasons.has(key)) {
      emitThrottled('urgent_replan_deduplicated', { reason: key })
      return false
    }
    urgentReplanReasons.add(key)
    autonomousSteps = []
    autonomousGoal = ''
    pendingAutonomousPlan = null
    if (autonomousStepBusy) interruptAutonomousAction()
    lastAiDecisionAt = Date.now()
    emit('ai_decision_request', { reason: key, observation: status() })
    return true
  }

  function attachCombatListeners () {
    if (!bot || !bot._client) return false
    if (detachCombatPacketListeners) detachCombatPacketListeners()
    detachCombatPacketListeners = attachCombatPacketListeners(bot, {
      onDamage: damage => {
        combatNetworkStats.damageEventCount++
        const packetSummary = {
          receivedAt: damage.receivedAt,
          victimEntityId: damage.victimEntityId,
          sourceTypeId: damage.sourceTypeId,
          sourceCauseEntityId: damage.sourceCauseEntityId,
          sourceDirectEntityId: damage.sourceDirectEntityId,
          sourceEntityId: damage.sourceEntityId,
          sourceName: damage.sourceName,
          sourceResolved: damage.sourceResolved,
          sourcePosition: damage.sourcePosition
        }
        combatNetworkStats.lastDamagePacket = packetSummary
        if (combatController) {
          const previousCombatState = combatController.state
          combatController.onDamage(damage)
          // Emergency retreat may interrupt a model-started harvest/craft action,
          // while preserving the retreat goal owned by CombatController.
          if (previousCombatState !== COMBAT_STATE.LOW_HP_ESCAPE &&
              combatController.state === COMBAT_STATE.LOW_HP_ESCAPE &&
              autonomousStepBusy) {
            interruptAutonomousAction()
            emit('combat_preempted_autonomous_action', {
              reason: 'low_health_escape',
              previousState: previousCombatState
            })
          }
        }
        if (reflexController && typeof reflexController.onDamage === 'function') {
          void reflexController.onDamage(damage).catch(error => emit('combat_reflex_error', {
            message: String(error && error.message || error).slice(0, 160)
          }))
        }
        // The following supervisor tick must not replace this hit-specific
        // decision with a duplicate generic nearby-hostile request.
        urgentReplanReasons.add('nearby_hostile_mob')
        if (Number.isFinite(bot.health) && bot.health < 6) urgentReplanReasons.add('critical_health')
        emit('damage_packet_received', packetSummary)
        emit('threat_detected', {
          target: damage.sourceName,
          targetType: damage.sourceEntity ? (damage.sourceEntity.type || 'entity') : 'unknown',
          targetId: damage.sourceEntityId,
          sourceVerified: damage.sourceResolved,
          damageTypeId: damage.sourceTypeId
        })

        if (knockbackAssessment) {
          // A second hit used to overwrite pendingDamageSource and then be
          // discarded because observeConfirmedDamageSource() returned early.
          // Merge hits arriving during the current sample and restart the
          // tick window so the decision reflects the latest server impulse.
          const assessment = knockbackAssessment
          assessment.hitCount = (Number(assessment.hitCount) || 1) + 1
          const attackerName = String(damage.sourceName || 'unknown damage source')
          if (!assessment.attackers.includes(attackerName) && assessment.attackers.length < 6) {
            assessment.attackers.push(attackerName)
          }
          assessment.latestDamageReceivedAt = damage.receivedAt
          assessment.latestDamagePacket = packetSummary
          assessment.physicsTicks = 0
          emit('damage_burst_aggregated', {
            hitCount: assessment.hitCount,
            attackers: assessment.attackers.slice(),
            latestDamageReceivedAt: assessment.latestDamageReceivedAt
          })
          return
        }

        pendingDamageSource = damage
        void observeConfirmedDamageSource().catch(error => {
          emit('knockback_assessment_error', {
            message: String(error && error.message || error).slice(0, 180)
          })
        })
      },
      onVelocity: update => {
        combatNetworkStats.velocityPacketCount++
        combatNetworkStats.lastVelocityPacket = update
      }
    })
    return true
  }

  function connect (config) {
    const error = policy.validateConnection(config)
    if (error) throw new Error(error)
    if (bot) throw new Error('A bot session already exists.')

    const mineflayer = require('mineflayer')
    const pathfinderPlugin = require('mineflayer-pathfinder')
    const pvp = require('mineflayer-pvp').plugin
    const collectBlock = require('mineflayer-collectblock').plugin
    const toolPlugin = require('mineflayer-tool').plugin

    state = 'connecting'
    displayName = String(config.displayName || '').trim()
    experienceMemory = createExperienceMemory(config.experienceFile)
    bot = mineflayer.createBot({
      host: String(config.host).trim(),
      port: Number(config.port || 25565),
      username: String(config.username),
      version: policy.TARGET_VERSION,
      auth: 'offline',
      hideErrors: true,
      logErrors: true,
      keepAlive: true,
      checkTimeoutInterval: 30000
    })
    bot.loadPlugin(pathfinderPlugin.pathfinder)
    bot.loadPlugin(pvp)
    bot.loadPlugin(toolPlugin)
    bot.loadPlugin(collectBlock)

    // Mineflayer defers its internal plugin injection until "inject_allowed".
    // Register SYN's correction listener after that event: Mineflayer 4.39.1
    // otherwise applies its legacy /8000 velocity conversion after SYN restores
    // the 1.21.9+ lpVec3 value, silently shrinking knockback back to zero.
    bot.once('inject_allowed', () => {
      attachCombatListeners()
    })

    bot.once('spawn', () => {
      pendingDamageSource = null
      knockbackAssessment = null
      lastKnockback = null
      urgentReplanReasons.clear()
      combatDecisionPendingUntil = 0
      combatNetworkStats = {
        damageEventCount: 0,
        velocityPacketCount: 0,
        lastDamagePacket: null,
        lastVelocityPacket: null
      }
      // Keep Mineflayer's normal physics active so server-authored velocity impulses
      // are simulated instead of being overwritten by the agent's movement controls.
      bot.physicsEnabled = true
      const movements = new pathfinderPlugin.Movements(bot)
      pathfinderMovements = movements
      // Continue along useful partial A* paths after a search time slice expires.
      bot.pathfinder.walkOutTimeouts = true
      // Improve traversal without enabling destructive digging globally.
      movements.allowSprinting = true
      movements.allowParkour = true
      movements.canOpenDoors = true
      stuckMonitor = navigation.createStuckMonitor(bot, {
        onRecovery: detail => emit('navigation_stuck_recovered', detail)
      })
      stuckMonitor.start()
      // The AI can opt into digging for a specific route or collection action.
      // This avoids destructive pathfinding by default without making mining impossible.
      movements.canDig = false
      policy.configureScaffolding(movements, bot.registry)
      bot.pathfinder.setMovements(movements)
      // Mindcraft-inspired always-on reflexes run on physics ticks and never wait for the LLM.
      reflexController = installMindcraftReflexes(bot, {
        onEvent: event => emit(event.type, event),
        shouldDeferShield: attacker => {
          // Emergency retreat owns shield input as well as navigation. Letting
          // the generic reflex timer release it would cancel the escape shield.
          if (combatController && combatController.state === COMBAT_STATE.LOW_HP_ESCAPE) return true
          const target = bot.pvp && bot.pvp.target
          if (!target) return false
          if (target === attacker) return true
          if (target.username || String(target.type || '').toLowerCase() === 'player') return true
          if (combatController && combatController.state === COMBAT_STATE.FIGHT &&
              bot.pvp && typeof bot.pvp.forceStop === 'function') {
            let shieldEquipped = false
            try {
              const offhand = bot.getEquipmentDestSlot('off-hand')
              const slotItem = bot.inventory && bot.inventory.slots && offhand >= 0
                ? bot.inventory.slots[offhand]
                : null
              shieldEquipped = Boolean(slotItem && /shield/.test(String(slotItem.name || ''))) ||
                Boolean(bot.entity && Array.isArray(bot.entity.equipment) &&
                  bot.entity.equipment.some(item => item && /shield/.test(String(item.name || ''))))
            } catch (_) {}
            if (!shieldEquipped) return true
            try { bot.pvp.forceStop() } catch (_) {}
            emit('combat_pvp_paused_for_flank_defense', {
              activeTarget: String(target.name || target.type || 'mob'),
              incomingAttacker: String(attacker && (attacker.name || attacker.type) || 'hostile'),
              attackerId: attacker && attacker.id != null ? attacker.id : null
            })
            return 'pause'
          }
          return true
        }
      })
      createCombatController(bot)
      bot.pvp.movements = movements
      bot.collectBlock.movements = movements
      explorationOrigin = {
        x: Math.floor(bot.entity.position.x),
        y: Math.floor(bot.entity.position.y),
        z: Math.floor(bot.entity.position.z)
      }
      explorationIndex = 0
      explorationGoal = null
      lastScaffoldingGatherAt = 0
      // Autonomous mode starts with a model decision, not a hard-coded starter task.
      mission = { type: 'idle' }
      resumeMission = null
      autonomousSteps = []
      autonomousGoal = ''
      autonomousPaused = false
      pendingAutonomousPlan = null
      autonomousStepBusy = false
      autonomousStepIndex = 0
      lastAiDecisionAt = Date.now()
      setState('connected', { username: bot.username, version: bot.version, autonomous: true, force: true })
      emit('ai_decision_request', { reason: 'spawn', observation: status() })
      loopTimer = setInterval(() => { void supervise() }, LOOP_MS)
      if (typeof loopTimer.unref === 'function') loopTimer.unref()
    })

    bot.on('chat', (username, message) => {
      if (!username || username === bot.username || typeof message !== 'string') return
      const text = message.trim()
      if (!text) return
      emit('player_chat', { player: username, message: text.slice(0, 240) })
      if (text.toLowerCase() === '!syn status') {
        recordChatFilter('handled', 'status_command', username, text)
        bot.chat(
          '我在线。聊天统计：收到 ' + chatFilterStats.received +
          '，交给 AI ' + chatFilterStats.routed +
          '，本地处理 ' + chatFilterStats.handled +
          '，已过滤 ' + chatFilterStats.ignored + '。'
        )
        return
      }
      if (text.toLowerCase() === '!syn help') {
        recordChatFilter('handled', 'help_command', username, text)
        bot.chat('提到我的名字或使用 !syn ask 内容即可开始对话；首次称呼后 60 秒内可连续发最多 4 条消息，无需重复名字。普通公屏仍过滤。明确邀请我进行游戏内 PvP 时，我只会对挑战者在本次会话接受。')
        return
      }
      if (/^!syn\s+name\s+/i.test(text)) {
        recordChatFilter('handled', 'nickname_command', username, text)
        emit('nickname_proposed', { player: username, nickname: text.replace(/^!syn\s+name\s+/i, '').trim() })
        return
      }
      // An explicit challenge is handled locally and does not consume an AI call.
      if (policy.isExplicitPvpChallenge(text)) {
        recordChatFilter('handled', 'pvp_invitation', username, text)
        emit('pvp_challenge_received', { player: username, inGame: true, sessionOnly: true })
        void attackPlayer(username).then(() => {
          try { bot.chat('接受你的游戏内 PVP。') } catch (_) {}
        }).catch(error => {
          emit('pvp_challenge_unavailable', {
            player: username,
            message: String(error && error.message || error).slice(0, 180)
          })
          try { bot.chat('我接受游戏内 PVP；请靠近到我能看见你。') } catch (_) {}
        })
        return
      }
      const prompt = policy.extractAddressedPrompt(bot.username, displayName, text)
      if (prompt) {
        chatSessionPlayer = username
        chatSessionExpiresAt = Date.now() + 60_000
        chatSessionMessagesRemaining = 4
        const localWoodTask = policy.parseLocalWoodMission(prompt)
        if (localWoodTask) {
          recordChatFilter('handled', 'local_wood_request', username, text, prompt)
          void handleLocalWoodRequest(username, localWoodTask, text)
          return
        }
        const reason = /^!syn\s+ask\b/i.test(text) ? 'explicit_ask' : 'bot_name_mention'
        recordChatFilter('routed', reason, username, text, prompt)
        emit('ai_request', { player: username, message: text.slice(0, 240), prompt: prompt.slice(0, 500) })
        return
      }
      if (chatSessionMessagesRemaining > 0 &&
        policy.isActiveChatFollowUp(chatSessionPlayer, chatSessionExpiresAt, username)) {
        chatSessionMessagesRemaining--
        recordChatFilter('routed', 'active_chat_followup', username, text, text)
        emit('ai_request', { player: username, message: text.slice(0, 240), prompt: text.slice(0, 500) })
        return
      }
      if (Date.now() > chatSessionExpiresAt) {
        chatSessionPlayer = ''
        chatSessionExpiresAt = 0
        chatSessionMessagesRemaining = 0
      }
      const names = [bot.username, displayName].filter(Boolean)
      const looksLikeMention = names.some(name => text.toLocaleLowerCase().includes(String(name).toLocaleLowerCase()))
      recordChatFilter('ignored', looksLikeMention ? 'mention_not_matched' : 'not_addressed', username, text)
      // Unaddressed public chat stays local to avoid unnecessary model calls.
    })

    bot.on('goal_reached', () => {
      if (mission.type === 'return_home') {
        const reachedHome = home ? { ...home } : null
        void restoreSuspendedMission('home_reached', { home: reachedHome })
      }
    })
    bot.on('respawn', () => {
      if (!bot || !bot.entity) return
      pendingDamageSource = null
      knockbackAssessment = null
      lastKnockback = null
      urgentReplanReasons.clear()
      combatDecisionPendingUntil = 0
      deferredCombatDecision = false
      autonomousSteps = []
      autonomousGoal = ''
      autonomousPaused = false
      pendingAutonomousPlan = null
      lastAiDecisionAt = Date.now()
      createCombatController(bot)
      emit('ai_decision_request', { reason: 'respawn', observation: status() })
    })
    bot.on('kicked', reason => emit('kicked', { reason: String(reason).slice(0, 300) }))
    bot.on('error', error => emit('error', { message: String(error && error.message || error).slice(0, 300) }))
    bot.on('end', reason => {
      chatSessionPlayer = ''
      chatSessionExpiresAt = 0
      chatSessionMessagesRemaining = 0
      if (detachCombatPacketListeners) {
        detachCombatPacketListeners()
        detachCombatPacketListeners = null
      }
      stopLoop()
      if (stuckMonitor) {
        stuckMonitor.stop()
        stuckMonitor = null
      }
      state = 'disconnected'
      emit('disconnected', { reason: String(reason || '').slice(0, 200) })
      bot = null
      mining = false
      eating = false
      pendingDamageSource = null
      knockbackAssessment = null
      combatDecisionPendingUntil = 0
      deferredCombatDecision = false
      if (reflexController) { reflexController.stop(); reflexController = null }
      if (combatController) { combatController.stop(); combatController = null }
    })
    return { state }
  }

  async function setMission (input, options = {}) {
    const next = policy.normalizeMission(input)
    if (autonomousSteps.length || autonomousStepBusy || pendingAutonomousPlan) {
      autonomousSteps = []
      autonomousGoal = ''
      autonomousPaused = true
      pendingAutonomousPlan = null
      interruptAutonomousAction()
    }
    if (next.type !== 'idle') autonomousPaused = false
    const current = next.type === 'idle' ? bot : requireBot()
    if (next.type === 'return_home' && !home) {
      throw new Error('No home position is saved. Use setHome at the base first.')
    }

    // Bounded player tasks temporarily suspend independent work.
    const temporaryMission = ['gather_wood', 'hunt', 'follow', 'return_home'].includes(next.type)
    if (temporaryMission) {
      if (!resumeMission && mission.type !== next.type) {
        resumeMission = mission.type === 'idle' ? defaultAutonomousMission() : { ...mission }
      }
    } else {
      resumeMission = null
    }

    // Stop the previous activity before installing a new navigation goal. Otherwise,
    // collectBlock.cancelTask() can finish later and cancel the new mission's path.
    if (next.type === 'gather_wood' && options.preserveWoodProgress !== true) {
      woodCollectedThisMission = 0; pendingWoodTree = null; woodRetryCount = 0; lastWoodScan = 0; failedWoodTrees.clear()
    }
    if (next.type === 'idle' && options.preserveWoodProgress !== true) pendingWoodTree = null
    mission = next
    followTarget = ''
    manualPvpTarget = ''
    storingInventory = false
    if (next.type === 'mine') {
      explorationOrigin = home ? { ...home } : (bot && bot.entity ? {
        x: Math.floor(bot.entity.position.x),
        y: Math.floor(bot.entity.position.y),
        z: Math.floor(bot.entity.position.z)
      } : explorationOrigin)
      explorationIndex = 0
      explorationGoal = null
    }
    await cancelMining()
    await stopCombat()

    if (next.type === 'idle') {
      if (current && current.pathfinder) current.pathfinder.setGoal(null)
      setState('idle', { force: true })
      return mission
    }

    if (next.type === 'return_home') {
      const { GoalNear } = require('mineflayer-pathfinder').goals
      current.pathfinder.setGoal(new GoalNear(home.x, home.y, home.z, 2))
      setState('returning_home', { home, force: true })
    } else {
      current.pathfinder.setGoal(null)
      if (next.type === 'follow') {
        setState('following', { player: next.player, force: true })
      } else if (next.type === 'hunt') {
        lastHuntScan = 0
        setState('hunting_resource', { resource: next.resource, count: next.count, force: true })
      } else if (next.type === 'gather_wood') {
        lastWoodScan = 0
        setState('collecting_wood', { count: next.count, autonomous: next.autonomous === true, force: true })
      } else {
        setState(next.type === 'mine' ? 'mining' : 'survival', { force: true })
      }
    }
    return mission
  }

  function setDisplayName (value) {
    const next = String(value || '').trim()
    if (!next || next.length > 24 || /[\\u0000-\\u001f\\u007f]/.test(next)) {
      throw new Error('Display name must contain 1–24 printable characters.')
    }
    displayName = next
    emit('display_name_changed', { displayName })
    return { displayName }
  }

  function setHome () {
    const current = requireBot()
    home = {
      x: Math.floor(current.entity.position.x),
      y: Math.floor(current.entity.position.y),
      z: Math.floor(current.entity.position.z)
    }
    explorationOrigin = { ...home }
    explorationIndex = 0
    explorationGoal = null
    emit('home_saved', { home })
    return home
  }

  function setPvpPolicy () {
    // Legacy IPC compatibility only. A global checkbox or allowlist never grants PvP.
    const sessionPolicy = {
      active: Boolean(manualPvpTarget),
      target: manualPvpTarget || null
    }
    emit('pvp_policy_ignored', { ...sessionPolicy })
    return sessionPolicy
  }

  async function attackPlayer (username) {
    const name = String(username || '').trim()
    if (!/^[A-Za-z0-9_]{3,16}$/.test(name)) {
      throw new Error('Invalid Minecraft player name.')
    }
    // This function is only reached after a direct in-game challenge from this player.
    // No global allow checkbox or model-selected player target can start PvP.
    const current = requireBot()
    const entry = Object.entries(current.players).find(([playerName]) => playerName.toLowerCase() === name.toLowerCase())
    const player = entry && entry[1]
    if (!player || !player.entity) throw new Error('The approved player is not visible to the bot.')
    if (player.entity === current.entity) throw new Error('The bot cannot target itself.')
    await cancelMining()
    if (combatController && combatController.state === COMBAT_STATE.FIGHT) {
      combatController.stopAttack('explicit_player_pvp')
    }
    stopPlayerPvpSpacing()
    await current.pvp.attack(player.entity)
    manualPvpTarget = entry[0]
    startPlayerPvpSpacing(current, player.entity)
    setState('pvp_engaged', { target: name, force: true })
    return { target: name }
  }

  function nearestHostile () {
    if (!bot || !bot.entity) return null
    let best = null
    for (const entity of Object.values(bot.entities || {})) {
      if (!policy.isHostileMob(entity) || !entity.position) continue
      const distance = entity.position.distanceTo(bot.entity.position)
      if (distance > 10) continue
      if (!best || distance < best.distance) best = { entity, distance }
    }
    return best
  }

  async function observeConfirmedDamageSource () {
    if (knockbackAssessment) return true
    const damage = pendingDamageSource
    pendingDamageSource = null
    if (!bot || !damage) return false

    const attacker = damage.sourceEntity || null
    const current = bot
    // Never cancel an active model request or locked PVP pursuit on an ordinary
    // hit. The short shield reflex handles immediate defence; the model receives
    // the measured hit after the current tool releases pathfinder control.
    const preserveCurrentAction = nativeToolRunActive || Boolean(current.pvp && current.pvp.target)
    if (preserveCurrentAction) {
      deferredCombatDecision = true
      emit('combat_action_preserved_after_hit', {
        attacker: damage.sourceName || 'unknown damage source',
        activeTarget: current.pvp && current.pvp.target
          ? String(current.pvp.target.name || current.pvp.target.type || 'unknown')
          : null,
        nativeToolRunActive
      })
    } else {
      autonomousSteps = []
      autonomousGoal = ''
      pendingAutonomousPlan = null
      autonomousPaused = false
      interruptAutonomousAction()
      combatDecisionPendingUntil = Date.now() + COMBAT_DECISION_TIMEOUT_MS
    }

    const position = current.entity.position
    const velocity = current.entity.velocity
    const velocityPacketCountAtStart = combatNetworkStats.velocityPacketCount
    const previousVelocityPacket = combatNetworkStats.lastVelocityPacket
    // Some servers send the velocity packet immediately before damage_event.
    // Preserve a packet from the same hit burst instead of missing it because
    // the sampler starts after the protocol event has already been delivered.
    const velocityPacketAtHit = previousVelocityPacket &&
      previousVelocityPacket.receivedAt >= damage.receivedAt - 250 &&
      previousVelocityPacket.receivedAt <= Date.now()
      ? previousVelocityPacket
      : null
    const initialVelocity = velocityPacketAtHit && velocityPacketAtHit.appliedVelocity
      ? velocityPacketAtHit.appliedVelocity
      : { x: 0, y: 0, z: 0 }
    const assessment = {
      startedAt: Date.now(),
      attacker: damage.sourceName || 'unknown damage source',
      attackerId: damage.sourceEntityId == null ? null : damage.sourceEntityId,
      sourceTypeId: damage.sourceTypeId,
      sourceCauseEntityId: damage.sourceCauseEntityId,
      sourceDirectEntityId: damage.sourceDirectEntityId,
      sourceResolved: Boolean(damage.sourceResolved),
      damagePacketReceivedAt: damage.receivedAt,
      startPosition: position ? { x: position.x, y: position.y, z: position.z } : null,
      startVelocity: velocity ? { x: velocity.x, y: velocity.y, z: velocity.z } : null,
      velocityPacketCountAtStart,
      velocityPacketAtHit,
      physicsTicks: 0,
      peakVelocity: { x: initialVelocity.x, y: initialVelocity.y, z: initialVelocity.z },
      peakHorizontalSpeed: Math.hypot(initialVelocity.x, initialVelocity.z),
      hitCount: 1,
      attackers: [String(damage.sourceName || 'unknown damage source')],
      latestDamageReceivedAt: damage.receivedAt,
      latestDamagePacket: null
    }
    knockbackAssessment = assessment
    if (!preserveCurrentAction) setState('knockback_assessing', { target: assessment.attacker, force: true })

    await new Promise(resolve => {
      let finished = false
      let timer = null
      const finish = () => {
        if (finished) return
        finished = true
        if (timer) clearTimeout(timer)
        current.removeListener('physicsTick', onPhysicsTick)
        resolve()
      }
      const onPhysicsTick = () => {
        if (bot !== current || !current.entity) return finish()
        assessment.physicsTicks++
        const v = current.entity.velocity
        if (v && [v.x, v.y, v.z].every(Number.isFinite)) {
          const horizontal = Math.hypot(v.x, v.z)
          if (horizontal >= assessment.peakHorizontalSpeed) {
            assessment.peakHorizontalSpeed = horizontal
            assessment.peakVelocity = { x: v.x, y: v.y, z: v.z }
          }
        }
        if (assessment.physicsTicks >= KNOCKBACK_SAMPLE_TICKS) finish()
      }
      timer = setTimeout(finish, KNOCKBACK_SAMPLE_TIMEOUT_MS)
      current.on('physicsTick', onPhysicsTick)
    })

    // Respawn/disconnect invalidates an in-flight sample; never make a stale
    // fight-or-retreat decision from the previous life/session.
    if (knockbackAssessment !== assessment) return true
    knockbackAssessment = null
    if (bot !== current || !current.entity || current.isAlive === false) {
      combatDecisionPendingUntil = 0
      return true
    }

    const endPosition = current.entity.position
      ? { x: current.entity.position.x, y: current.entity.position.y, z: current.entity.position.z }
      : null
    const finalVelocity = current.entity.velocity
      ? { x: current.entity.velocity.x, y: current.entity.velocity.y, z: current.entity.velocity.z }
      : null
    const attackerVisible = Boolean(
      attacker && attacker.id != null && current.entities[attacker.id] === attacker
    )
    const attackerDistance = attacker && attacker.position && current.entity.position &&
      typeof attacker.position.distanceTo === 'function'
      ? Number(attacker.position.distanceTo(current.entity.position).toFixed(2))
      : null
    lastKnockback = {
      ...policy.summarizeKnockback(
        assessment.startPosition,
        endPosition,
        assessment.peakVelocity,
        finalVelocity,
        assessment.physicsTicks
      ),
      attacker: assessment.attacker,
      attackerId: assessment.attackerId,
      sourceTypeId: assessment.sourceTypeId,
      sourceCauseEntityId: assessment.sourceCauseEntityId,
      sourceDirectEntityId: assessment.sourceDirectEntityId,
      sourceResolved: assessment.sourceResolved,
      attackerVisible,
      attackerDistance,
      hitCount: assessment.hitCount,
      attackers: assessment.attackers.slice(),
      latestDamageReceivedAt: assessment.latestDamageReceivedAt,
      latestDamagePacket: assessment.latestDamagePacket,
      damagePacketReceivedAt: assessment.damagePacketReceivedAt,
      velocityPacketsDuringSample: Math.max(0, combatNetworkStats.velocityPacketCount - assessment.velocityPacketCountAtStart),
      velocityPacketAtHit: assessment.velocityPacketAtHit,
      latestVelocityPacket: combatNetworkStats.lastVelocityPacket,
      observedAt: Date.now(),
      physicsEnabled: current.physicsEnabled !== false
    }

    // Do not decide attack versus retreat locally. Keep the verified hit,
    // packet path and measured movement as evidence for the model.
    emit('damage_source_observed', {
      target: assessment.attacker,
      distance: attackerDistance,
      attackerVisible,
      health: current.health,
      damagePacketVerified: true,
      sourceResolved: assessment.sourceResolved
    })

    lastAiDecisionAt = Date.now()
    emit('knockback_assessed', lastKnockback)
    if (preserveCurrentAction) {
      emit('combat_decision_deferred', {
        reason: 'knockback_decision',
        attacker: assessment.attacker,
        waitingForNativeToolCompletion: nativeToolRunActive,
        observation: status()
      })
    } else {
      emit('ai_decision_request', {
        reason: 'knockback_decision',
        attacker: assessment.attacker,
        knockback: lastKnockback,
        observation: status()
      })
    }
    return true
  }

  async function followStep () {
    if (!bot || mission.type !== 'follow') return
    const player = bot.players[mission.player]
    if (!player || !player.entity) {
      emitThrottled('follow_target_not_visible', { player: mission.player })
      return
    }
    if (followTarget !== mission.player) {
      const { GoalFollow } = require('mineflayer-pathfinder').goals
      bot.pathfinder.setGoal(new GoalFollow(player.entity, 2), true)
      followTarget = mission.player
    }
  }


  function prospectForNextOre () {
    if (!bot || !bot.entity || !bot.pathfinder) return false
    const now = Date.now()
    if (explorationGoal) {
      const distance = bot.entity.position.distanceTo(explorationGoal.position)
      if (distance <= 5) {
        bot.pathfinder.setGoal(null)
        explorationGoal = null
        emitThrottled('prospecting_reached', {
          x: Math.floor(bot.entity.position.x),
          y: Math.floor(bot.entity.position.y),
          z: Math.floor(bot.entity.position.z)
        })
        return true
      }
      if (now - explorationStartedAt < 45000) {
        setState('prospecting', {
          x: explorationGoal.position.x,
          z: explorationGoal.position.z,
          distance: Number(distance.toFixed(1))
        })
        return true
      }
      // A blocked landmark is abandoned; no terrain is dug to force a route.
      bot.pathfinder.setGoal(null)
      explorationGoal = null
    }

    if (!explorationOrigin) {
      explorationOrigin = {
        x: Math.floor(bot.entity.position.x),
        y: Math.floor(bot.entity.position.y),
        z: Math.floor(bot.entity.position.z)
      }
    }

    const target = policy.prospectingTarget(explorationOrigin, explorationIndex)
    explorationIndex = target.nextIndex
    const position = bot.entity.position
    const destination = {
      x: target.x,
      y: Math.floor(position.y),
      z: target.z
    }
    try {
      const { GoalNear } = require('mineflayer-pathfinder').goals
      bot.pathfinder.setGoal(new GoalNear(destination.x, destination.y, destination.z, 3))
      explorationGoal = {
        position: bot.entity.position.constructor
          ? new bot.entity.position.constructor(destination.x, destination.y, destination.z)
          : destination
      }
      explorationStartedAt = now
      setState('prospecting', {
        x: destination.x,
        y: destination.y,
        z: destination.z,
        radius: target.radius
      })
      emitThrottled('prospecting_started', {
        x: destination.x,
        y: destination.y,
        z: destination.z,
        radius: target.radius
      })
      return true
    } catch (error) {
      emit('action_error', {
        action: 'prospecting',
        message: String(error && error.message || error).slice(0, 200)
      })
      return false
    }
  }

  async function storeInventoryAtHome () {
    if (!bot || !bot.entity || !home || storingInventory) return false
    const now = Date.now()
    if (now - lastStorageAttempt < 12000) return true
    lastStorageAttempt = now

    const { GoalNear } = require('mineflayer-pathfinder').goals
    const homeDistance = bot.entity.position.distanceTo(
      new bot.entity.position.constructor(home.x, home.y, home.z)
    )
    if (homeDistance > 4) {
      if (state !== 'returning_home_inventory') {
        await cancelMining()
        await stopCombat()
        bot.pathfinder.setGoal(new GoalNear(home.x, home.y, home.z, 2))
        setState('returning_home_inventory', { home })
      }
      return true
    }

    const chestNames = ['chest', 'trapped_chest', 'barrel']
    const chestIds = chestNames
      .map(name => bot.registry.blocksByName[name] && bot.registry.blocksByName[name].id)
      .filter(Number.isInteger)
    const chest = chestIds.length
      ? bot.findBlock({ matching: chestIds, maxDistance: 8, count: 1 })
      : null

    if (!chest) {
      setState('waiting_for_storage')
      emitThrottled('storage_chest_missing', { radius: 8 })
      return true
    }

    storingInventory = true
    let deposited = 0
    try {
      await cancelMining()
      await stopCombat()
      const container = await bot.openContainer(chest)
      try {
        const candidates = policy.getStorageDepositPlan(
          bot.inventory.items(),
          mission.type === 'hunt' ? [mission.resource] : []
        )
        for (const item of candidates) {
          try {
            await container.deposit(item.type, null, item.count)
            deposited += item.count
          } catch (error) {
            emit('storage_item_blocked', {
              item: item.name,
              message: String(error && error.message || error).slice(0, 160)
            })
            break
          }
        }
      } finally {
        try { container.close() } catch (_) {}
      }

      if (deposited === 0) {
        setState('waiting_for_storage')
        emitThrottled('storage_full_or_no_items', {
          emptySlots: bot.inventory.emptySlotCount()
        })
        return true
      }

      emit('items_stored', { count: deposited, position: chest.position })
      if (bot.inventory.emptySlotCount() > 2) {
        explorationOrigin = { ...home }
        explorationIndex = 0
        explorationGoal = null
        lastOreScan = 0
        lastHuntScan = 0
        if (mission.type === 'hunt') {
          setState('hunting_resource', { resource: mission.resource, count: mission.count, stored: deposited })
        } else if (mission.type === 'gather_wood') {
          setState('collecting_wood', { collected: woodCollectedThisMission, target: mission.count, stored: deposited })
        } else {
          setState('mining', { stored: deposited })
        }
      } else {
        setState('waiting_for_storage')
      }
      return true
    } catch (error) {
      setState('waiting_for_storage')
      emit('action_error', {
        action: 'storage',
        message: String(error && error.message || error).slice(0, 200)
      })
      return true
    } finally {
      storingInventory = false
    }
  }

  async function gatherWoodStep () {
    if (!bot || mission.type !== 'gather_wood' || mining || eating) return
    const target = mission.count || 8
    if (treeSkills.isWoodMissionComplete(woodCollectedThisMission, target, pendingWoodTree)) {
      const count = woodCollectedThisMission, automatic = mission.autonomous === true
      await restoreSuspendedMission('wood_gather_complete', { collected: count, target })
      if (bot && bot.entity) sendChat('砍树完成，已收集 ' + count + ' 个原木。')
      if (automatic && mission.type === 'idle' && bot && bot.entity) { lastAiDecisionAt = Date.now(); emit('ai_decision_request', { reason: 'starter_wood_collected', observation: status() }) }
      return
    }
    if (Date.now() - lastWoodScan < ORE_SCAN_MS) return
    lastWoodScan = Date.now()
    if (bot.inventory.emptySlotCount() <= 1) { if (home) await storeInventoryAtHome(); else { setState('inventory_full_no_home'); emitThrottled('wood_inventory_full_no_home', { collected: woodCollectedThisMission, target }) }; return }
    if (!pendingWoodTree) {
      const found = treeSkills.findNearestNaturalTree(bot, 48, failedWoodTrees)
      if (!found) { setState('waiting_for_tree'); emitThrottled('natural_tree_missing', { radius: 48, collected: woodCollectedThisMission, target }); return }
      pendingWoodTree = { base: found.base, positions: found.positions }; woodRetryCount = 0
      emit('natural_tree_found', { base: found.base, species: found.species, logs: found.positions.length, distance: found.distance })
    }
    const blocks = pendingWoodTree.positions.map(pos => bot.blockAt(pos)).filter(block => block && block.diggable && treeSkills.isNaturalLogName(block.name))
    if (!blocks.length) { pendingWoodTree = null; woodRetryCount = 0; return }
    const before = policy.countWoodItems(bot.inventory.items())
    mining = true; setState('chopping_tree', { base: pendingWoodTree.base, remainingLogs: blocks.length, collected: woodCollectedThisMission, target })
    let failure = null
    try { await agentTools.collectWithTargetPermissions(bot, blocks, pathfinderMovements, false) } catch (error) { failure = String(error && error.message || error).slice(0, 180) } finally { mining = false }
    const gained = Math.max(0, policy.countWoodItems(bot.inventory.items()) - before)
    woodCollectedThisMission += gained
    const remaining = pendingWoodTree.positions.filter(pos => { const block = bot.blockAt(pos); return block && treeSkills.isNaturalLogName(block.name) })
    pendingWoodTree.positions = remaining
    if (failure) emit('action_error', { action: 'gather_wood', base: pendingWoodTree.base, message: failure, gained, remainingLogs: remaining.length })
    if (!remaining.length) {
      emit('tree_chopped', { base: pendingWoodTree.base, gained, totalCollected: woodCollectedThisMission, target })
      pendingWoodTree = null; woodRetryCount = 0
    } else if (gained === 0) {
      woodRetryCount++
      if (woodRetryCount >= 2) {
        const key = pendingWoodTree.base.x + ',' + pendingWoodTree.base.y + ',' + pendingWoodTree.base.z
        failedWoodTrees.set(key, Date.now() + 60000)
        if (failedWoodTrees.size > 64) failedWoodTrees.delete(failedWoodTrees.keys().next().value)
        emitThrottled('tree_unreachable', { base: pendingWoodTree.base, remainingLogs: remaining.length })
        pendingWoodTree = null; woodRetryCount = 0
      }
    } else { woodRetryCount = 0; emit('tree_chop_progress', { gained, remainingLogs: remaining.length, totalCollected: woodCollectedThisMission, target }) }
    if (treeSkills.isWoodMissionComplete(woodCollectedThisMission, target, pendingWoodTree)) {
      const count = woodCollectedThisMission, automatic = mission.autonomous === true
      await restoreSuspendedMission('wood_gather_complete', { collected: count, target })
      if (bot && bot.entity) sendChat('砍树完成，已收集 ' + count + ' 个原木。')
      if (automatic && mission.type === 'idle' && bot && bot.entity) { lastAiDecisionAt = Date.now(); emit('ai_decision_request', { reason: 'starter_wood_collected', observation: status() }) }
    }
  }

  async function miningStep () {
    if (!bot || mission.type !== 'mine' || mining || eating) return
    if (Date.now() - lastOreScan < ORE_SCAN_MS) return
    lastOreScan = Date.now()

    const names = mission.ores || policy.DEFAULT_ORES
    const ids = names.map(name => bot.registry.blocksByName[name] && bot.registry.blocksByName[name].id)
      .filter(Number.isInteger)
    if (ids.length === 0) {
      emit('unsupported_ore_targets', { ores: names })
      setState('waiting_for_targets')
      return
    }
    const emptySlots = bot.inventory.emptySlotCount()
    if (emptySlots <= 1) {
      await cancelMining()
      setState('inventory_full')
      emitThrottled('inventory_full', { emptySlots })
      return
    }
    const block = bot.findBlock({ matching: ids, maxDistance: 48, count: 1 })
    if (!block) {
      setState('searching_ore')
      emitThrottled('no_ore_nearby', { radius: 48 })
      prospectForNextOre()
      return
    }
    const vein = bot.collectBlock && typeof bot.collectBlock.findFromVein === 'function'
      ? bot.collectBlock.findFromVein(block, 16, 8, 1)
      : [block]
    const targets = Array.isArray(vein) && vein.length ? vein : [block]
    mining = true
    setState('collecting_ore', { block: block.name, position: block.position, veinSize: targets.length })
    const inventoryBefore = bot.inventory.items().reduce((total, item) => total + item.count, 0)
    let collectionFailure = null
    try {
      // Only the selected vein is temporarily mineable. Route digging remains
      // disabled while adjacent ore blocks are collected in one plugin task.
      await agentTools.collectWithTargetPermissions(bot, targets, pathfinderMovements, false)
    } catch (error) {
      collectionFailure = String(error && error.message || error).slice(0, 200)
    } finally {
      mining = false
    }

    // A resolved collectblock promise is not proof that the server broke the
    // target or that its drop reached the inventory. Verify both observations
    // before recording progress, rewards or a successful mining event.
    const inventoryDelta = Math.max(0,
      bot.inventory.items().reduce((total, item) => total + item.count, 0) - inventoryBefore)
    const removedBlocks = targets.filter(target => {
      const remaining = bot.blockAt(target.position)
      return !remaining || remaining.type !== target.type
    }).length
    const collectedBlocks = Math.min(removedBlocks, inventoryDelta)
    if (collectedBlocks > 0) {
      emit('ore_collected', {
        block: block.name,
        position: block.position,
        veinSize: targets.length,
        collectedBlocks,
        inventoryDelta
      })
    }
    if (collectionFailure || collectedBlocks < targets.length) {
      emit('action_error', {
        action: 'mine',
        block: block.name,
        message: collectionFailure || (
          'Only ' + collectedBlocks + ' of ' + targets.length +
          ' target ore block(s) were verified by world removal and inventory gain.'
        ),
        removedBlocks,
        inventoryDelta
      })
    }
  }

  function inventoryCount (itemName) {
    if (!bot) return 0
    return bot.inventory.items()
      .filter(item => item.name === itemName)
      .reduce((total, item) => total + item.count, 0)
  }

  async function ensureScaffolding () {
    if (!bot || !bot.entity || !['mine', 'hunt'].includes(mission.type) || mining || eating) return false
    const initialCount = policy.countScaffoldingItems(bot.inventory.items())
    if (initialCount >= policy.SCAFFOLDING_RESERVE_COUNT || bot.inventory.emptySlotCount() <= 1) return false

    const now = Date.now()
    if (now - lastScaffoldingGatherAt < 3500) return false
    lastScaffoldingGatherAt = now

    const sourceIds = policy.SCAFFOLDING_SOURCE_BLOCKS
      .map(name => bot.registry.blocksByName[name] && bot.registry.blocksByName[name].id)
      .filter(Number.isInteger)
    if (sourceIds.length === 0) return false

    const origin = bot.entity.position
    const ownX = Math.floor(origin.x)
    const ownY = Math.floor(origin.y)
    const ownZ = Math.floor(origin.z)
    const homePosition = home
      ? new bot.entity.position.constructor(home.x, home.y, home.z)
      : null
    const positions = bot.findBlocks({ matching: sourceIds, maxDistance: 12, count: 64 })
      .sort((a, b) => a.distanceTo(origin) - b.distanceTo(origin))

    mining = true
    let collected = 0
    try {
      for (const position of positions) {
        if (policy.countScaffoldingItems(bot.inventory.items()) >= policy.SCAFFOLDING_RESERVE_COUNT ||
            collected >= 2) break
        const block = bot.blockAt(position)
        if (!block || !policy.SCAFFOLDING_SOURCE_BLOCKS.includes(block.name) ||
            !block.diggable || block.boundingBox !== 'block') continue
        // Never mine the block directly supporting the bot or a nearby base.
        if (block.position.x === ownX && block.position.y === ownY - 1 && block.position.z === ownZ) continue
        if (homePosition && block.position.distanceTo(homePosition) < 6) continue
        const above = bot.blockAt(block.position.offset(0, 1, 0))
        if (above && ['sand', 'gravel'].includes(above.name)) continue

        try {
          await agentTools.collectWithTargetPermissions(bot, block, pathfinderMovements, false)
          collected += 1
          emit('scaffolding_collected', {
            block: block.name,
            count: policy.countScaffoldingItems(bot.inventory.items())
          })
        } catch (error) {
          emitThrottled('scaffolding_collection_failed', {
            block: block.name,
            message: String(error && error.message || error).slice(0, 180)
          })
        }
      }
    } finally {
      mining = false
    }
    if (collected === 0) {
      emitThrottled('scaffolding_source_missing', {
        count: initialCount,
        required: policy.SCAFFOLDING_RESERVE_COUNT
      })
    }
    return collected > 0
  }

  async function huntStep () {
    if (!bot || mission.type !== 'hunt' || mining || eating) return
    const task = mission
    const have = inventoryCount(task.resource)
    if (have >= task.count) {
      await stopCombat()
      bot.pathfinder.setGoal(null)
      await restoreSuspendedMission('hunt_complete', {
        resource: task.resource,
        count: have
      })
      return
    }

    const emptySlots = bot.inventory.emptySlotCount()
    if (emptySlots <= 1) {
      if (home) await storeInventoryAtHome()
      else {
        setState('inventory_full_no_home')
        emitThrottled('inventory_full_no_home', { emptySlots, task: 'hunt', resource: task.resource })
      }
      return
    }

    if (bot.pvp.target && policy.isResourceHuntTarget(task.resource, bot.pvp.target.name)) return
    if (Date.now() - lastHuntScan < ORE_SCAN_MS) return
    lastHuntScan = Date.now()

    const targetNames = policy.RESOURCE_HUNT_TARGETS[task.resource]?.entities || []
    const target = Object.values(bot.entities || {})
      .filter(entity =>
        entity.type === 'mob' &&
        targetNames.includes(String(entity.name || '').toLowerCase()) &&
        entity.position &&
        entity.isValid !== false
      )
      .map(entity => ({ entity, distance: entity.position.distanceTo(bot.entity.position) }))
      .filter(candidate => Number.isFinite(candidate.distance) && candidate.distance <= 48)
      .sort((a, b) => a.distance - b.distance)[0]

    if (!target) {
      setState('waiting_for_hunt_target', { resource: task.resource, have, needed: task.count })
      emitThrottled('hunt_target_missing', { resource: task.resource, have, needed: task.count })
      // Reuse the bounded reachable-landmark route so a hunt can search beyond
      // the first loaded area. Pathfinder still has digging disabled.
      prospectForNextOre()
      return
    }

    // A mob was found while prospecting. Drop the previous landmark so it
    // cannot be mistaken for an active path after the combat target disappears.
    explorationGoal = null
    await cancelMining()
    await stopCombat()
    bot.pathfinder.setGoal(null)
    await bot.pvp.attack(target.entity)
    setState('hunting_resource', {
      resource: task.resource,
      target: target.entity.name,
      have,
      needed: task.count,
      distance: Number(target.distance.toFixed(1))
    })
  }

  async function supervise () {
    if (!bot || !bot.entity || state === 'disconnected' || state === 'stopped') return
    try {
      // Retaliation to a verified mob damage source takes priority over normal work.
      if (combatController) combatController.tick()
      if (await observeConfirmedDamageSource()) return
      const criticalHealth = Number.isFinite(bot.health) && bot.health < 6
      const criticalFood = Number.isFinite(bot.food) && bot.food <= 12
      if (!criticalHealth) urgentReplanReasons.delete('critical_health')
      if (!criticalFood) urgentReplanReasons.delete('food_critical')

      // A running model request/native action owns the current path. Do not
      // launch a competing request or cancel combat while it is still active.
      if (criticalHealth || criticalFood) deferredCombatDecision = true
      if (nativeToolRunActive) return
      const combatState = combatController ? combatController.state : COMBAT_STATE.IDLE
      if (combatState !== COMBAT_STATE.IDLE) {
        // Combat and emergency retreat are local real-time control loops.
        // Do not query the LLM every few seconds while a fight is active.
        // Damage/knockback feedback is accumulated and sent once the local
        // combat controller releases ownership, through the deferred branch below.
        return
      }
      if (deferredCombatDecision && bot.pvp && bot.pvp.target) return
      if (deferredCombatDecision && !autonomousStepBusy) {
        deferredCombatDecision = false
        urgentReplanReasons.clear()
        lastAiDecisionAt = Date.now()
        emit('ai_decision_request', {
          reason: 'post_action_combat_reassessment',
          knockback: lastKnockback,
          observation: status()
        })
        return
      }

      // Prioritize survival in the planner context without choosing the action
      // locally. One request carries both health and food observations.
      if (criticalHealth && !urgentReplanReasons.has('critical_health')) {
        setState('low_health_decision_pending', { health: bot.health })
        requestUrgentReplan('critical_health')
        return
      }
      if (!criticalHealth && criticalFood && !urgentReplanReasons.has('food_critical')) {
        setState('needs_food_decision', { food: bot.food })
        requestUrgentReplan('food_critical')
        return
      }

      const activePvpEntity = bot.pvp && bot.pvp.target
      const playerPvpActive = Boolean(
        manualPvpTarget && activePvpEntity &&
        (activePvpEntity.username || String(activePvpEntity.type || '').toLowerCase() === 'player')
      )
      const currentThreat = playerPvpActive ? null : nearestHostile()
      if (!currentThreat) {
        urgentReplanReasons.delete('nearby_hostile_mob')
        urgentReplanReasons.delete('retreat_from_threat')
      } else if (!criticalHealth && !criticalFood &&
          !urgentReplanReasons.has('nearby_hostile_mob')) {
        requestUrgentReplan('nearby_hostile_mob')
        return
      }

      if (Date.now() < combatDecisionPendingUntil) {
        setState('combat_decision_pending', { target: lastKnockback ? lastKnockback.attacker : null })
        return
      }

      // Player PvP remains scoped to the challenger whose attack was successfully started.
      // Mineflayer PVP executes that target; no global allowlist or model-selected target is used.
      if (manualPvpTarget) {
        const entry = Object.entries(bot.players).find(([name]) => name.toLowerCase() === manualPvpTarget.toLowerCase())
        const player = entry && entry[1]
        if (player && player.entity) {
          if (bot.pvp.target !== player.entity) {
            stopPlayerPvpSpacing()
            await cancelMining()
            await bot.pvp.attack(player.entity)
          }
          startPlayerPvpSpacing(bot, player.entity)
          setState('pvp_engaged', { target: entry[0] })
          return
        }
        stopPlayerPvpSpacing()
        if (bot.pvp.target && (bot.pvp.target.username || String(bot.pvp.target.type || '').toLowerCase() === 'player')) await stopCombat()
        emitThrottled('pvp_target_not_visible', { player: manualPvpTarget })
      } else if (bot.pvp.target && bot.pvp.target.type !== 'player' &&
          !(combatController && combatController.ownsControls())) {
        await stopCombat()
      }

      if (['mine', 'hunt', 'gather_wood'].includes(mission.type) && bot.inventory.emptySlotCount() <= 1) {
        if (home) {
          await storeInventoryAtHome()
        } else {
          setState('inventory_full_no_home')
          emitThrottled('inventory_full_no_home', { emptySlots: bot.inventory.emptySlotCount() })
        }
        return
      }

      if (mission.type === 'follow') return await followStep()
      if (mission.type === 'return_home') return
      if (autonomousStepBusy) return
      if (autonomousSteps.length > 0 && !autonomousPaused) {
        await runAutonomousStep()
        return
      }
      if (mission.type === 'idle') {
        const now = Date.now()
        if (!autonomousPaused && now - lastAiDecisionAt >= AI_DECISION_INTERVAL_MS) {
          lastAiDecisionAt = now
          emit('ai_decision_request', { reason: 'periodic_world_review', observation: status() })
        }
        return
      }
      if (['mine', 'hunt'].includes(mission.type) && await ensureScaffolding()) return
      if (mission.type === 'mine') return await miningStep()
      if (mission.type === 'hunt') return await huntStep()
      if (mission.type === 'gather_wood') return await gatherWoodStep()
      if (mission.type === 'survive') setState('survival')
    } catch (error) {
      emit('supervisor_error', { message: String(error && error.message || error).slice(0, 240) })
    }
  }

  async function disconnect (reason = 'SYN user stopped the bot') {
    stopLoop()
    // Failure history survives ordinary model turns, but never crosses server sessions.
    nativeToolStallGuard.reset()
    autonomousPaused = true
    autonomousSteps = []
    autonomousGoal = ''
    pendingAutonomousPlan = null
    nativeToolRunActive = false
    nativeToolRunRequestId = 0
    nativeToolRunHadAction = false
    deferredCombatDecision = false
    recentCombatRejections = []
    if (reflexController) { reflexController.stop(); reflexController = null }
    if (combatController) { combatController.stop(); combatController = null }
    interruptAutonomousAction()
    mission = { type: 'idle' }
    resumeMission = null
    pendingDamageSource = null
    knockbackAssessment = null
    combatDecisionPendingUntil = 0
    manualPvpTarget = ''
    await cancelMining()
    await stopCombat()
    if (bot) {
      if (detachCombatPacketListeners) {
        detachCombatPacketListeners()
        detachCombatPacketListeners = null
      }
      const current = bot
      bot = null
      try { current.quit(String(reason).slice(0, 120)) } catch (_) {}
    }
    state = 'stopped'
    emit('state', { state, mission: 'idle' })
  }

  function beginPlannerRequest (requestId) {
    const id = Number(requestId)
    if (!Number.isSafeInteger(id) || id < 1) {
      throw new Error('Planner request ID must be a positive safe integer.')
    }
    if (id > latestPlannerRequestId) {
      latestPlannerRequestId = id
      nativeToolRunActive = true
      nativeToolRunRequestId = id
      emit('native_tool_run_started', { requestId: id })
      nativeToolRunHadAction = false
      if (pendingAutonomousPlan) {
        pendingAutonomousPlan = null
        autonomousPaused = false
        combatDecisionPendingUntil = 0
        lastAiDecisionAt = Date.now()
        emit('autonomous_plan_handoff_cancelled', {
          requestId: id,
          reason: 'newer_planner_request'
        })
      }
      // A newer player/urgent decision supersedes an action already in flight.
      if (autonomousStepBusy) {
        autonomousSteps = []
        pendingAutonomousPlan = null
        autonomousPaused = true
        interruptAutonomousAction()
        emit('native_tool_interrupted', { requestId: id, reason: 'newer_planner_request' })
      }
    }
    const accepted = id === latestPlannerRequestId
    emit('planner_request_registered', {
      requestId: id,
      latestRequestId: latestPlannerRequestId,
      accepted
    })
    return { accepted, latestRequestId: latestPlannerRequestId }
  }

  function validatePlannerResponse (raw) {
    return require('./planner').parsePlannerResponse(raw)
  }

  async function applyPlannerResponse (raw, requestId = null) {
    const responseId = requestId === null || requestId === undefined ? null : Number(requestId)
    if (responseId !== null && (!Number.isSafeInteger(responseId) || responseId < 1)) {
      throw new Error('Planner response ID must be a positive safe integer.')
    }
    const isCurrentRequest = () => responseId === null || responseId === latestPlannerRequestId
    const discardStaleResponse = () => {
      emit('planner_response_discarded', {
        requestId: responseId,
        latestRequestId: latestPlannerRequestId,
        reason: 'stale_planner_response'
      })
      return { action: 'stale', applied: false, latestRequestId: latestPlannerRequestId }
    }
    if (!isCurrentRequest()) return discardStaleResponse()
    let plan = validatePlannerResponse(raw)
    if (plan.action === 'plan') {
      const nextPlan = { mode: plan.mode, goal: plan.goal, steps: plan.steps }
      if (autonomousStepBusy) {
        // Keep a pending planner handoff while the interrupted action is still unwinding.
        combatDecisionPendingUntil = Date.now() + 60000
        pendingAutonomousPlan = nextPlan
        autonomousPaused = true
        autonomousSteps = []
        interruptAutonomousAction()
      } else {
        if (mission.type !== 'idle') {
          await setMission({ type: 'idle' })
          if (!isCurrentRequest()) return discardStaleResponse()
        }
        installAutonomousPlan(nextPlan)
      }
    } else if (plan.action === 'mission' && !policy.canAcceptPlayerMission(mission, plan.mission)) {
      emit('mission_declined', {
        currentMission: mission.type,
        requestedMission: plan.mission.type
      })
      plan = { action: 'reply', reply: '我正忙着，等完成再说。' }
    } else if (plan.action === 'mission') {
      autonomousSteps = []
      autonomousGoal = ''
      autonomousPaused = true
      pendingAutonomousPlan = null
      interruptAutonomousAction()
      await setMission(plan.mission)
      if (!isCurrentRequest()) return discardStaleResponse()
    } else if (plan.action === 'stop') {
      combatDecisionPendingUntil = 0
      autonomousPaused = true
      autonomousSteps = []
      autonomousGoal = ''
      pendingAutonomousPlan = null
      interruptAutonomousAction()
      if (bot && bot.entity) {
        await cancelMining()
        if (!isCurrentRequest()) return discardStaleResponse()
        await stopCombat()
        if (!isCurrentRequest()) return discardStaleResponse()
        bot.pathfinder.setGoal(null)
        await setMission(defaultAutonomousMission())
        if (!isCurrentRequest()) return discardStaleResponse()
      } else {
        mission = { type: 'idle' }
        resumeMission = null
      }
      setState('idle', { autonomousPaused: true, force: true })
    } else if (plan.action === 'reply' || plan.action === 'clarify') {
      lastAiDecisionAt = Date.now()
    }
    const replyDelivered = Boolean(plan.reply && bot && bot.entity && sendChat(plan.reply))
    emit('planner_applied', {
      action: plan.action,
      mission: plan.mission || null,
      goal: plan.goal || null,
      steps: plan.steps ? plan.steps.length : 0,
      replyDelivered
    })
    return { ...plan, replyDelivered }
  }

  function sendChat (message) {
    const current = requireBot()
    const text = String(message || '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 240)
    if (!text || text.startsWith('/')) throw new Error('Empty messages and server commands are not allowed.')
    current.chat(text)
    return true
  }

  function getNativeTools (group = null) {
    return {
      group: group == null ? null : String(group),
      groups: nativeTools.getNativeToolGroups(),
      tools: nativeTools.getNativeToolDefinitions(group)
    }
  }

  async function executeNativeTool (name, args, requestId, goal = '') {
    const responseId = Number(requestId)
    if (!Number.isSafeInteger(responseId) || responseId < 1) {
      throw new Error('Native tool request ID must be a positive safe integer.')
    }
    if (responseId !== latestPlannerRequestId) {
      throw new Error('This native tool call is stale and was not executed.')
    }
    const combatState = combatController ? combatController.state : COMBAT_STATE.IDLE
    const authority = permissionGate.check(name, combatState)
    if (!authority.ok) {
      recordCombatRejection({
        requestId: responseId,
        tool: String(name || ''),
        state: combatState,
        reason: authority.reason,
        source: 'native_tool'
      })
      return {
        status: 'blocked',
        name: String(name || ''),
        error: authority.message,
        permission: authority.reason,
        combatState,
        observation: status(goal)
      }
    }
    const step = nativeTools.normalizeNativeToolCall(name, args)
    requireBot()

    if (autonomousStepBusy) {
      interruptAutonomousAction()
      const deadline = Date.now() + 7000
      while (autonomousStepBusy && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 40))
      }
      if (autonomousStepBusy) throw new Error('The previous Minecraft action has not released control yet.')
    }
    if (responseId !== latestPlannerRequestId) {
      throw new Error('This native tool call was superseded before execution.')
    }
    if (mission.type !== 'idle') await setMission({ type: 'idle' })
    if (responseId !== latestPlannerRequestId) {
      throw new Error('This native tool call was superseded before execution.')
    }

    const before = learningSnapshot()
    const beforeRewardStatus = status()
    const stallCheck = nativeToolStallGuard.check(name, args, before)
    if (stallCheck.blocked) {
      emit('native_tool_stall_blocked', {
        requestId: responseId,
        name,
        error: stallCheck.error,
        previousError: stallCheck.previousError,
        count: stallCheck.count
      })
      return {
        status: 'blocked',
        name,
        action: step.tool,
        error: stallCheck.error,
        previousError: stallCheck.previousError,
        observation: status(goal)
      }
    }

    autonomousSteps = []
    const actionGoal = String(goal || ('Native tool: ' + name)).trim().slice(0, 180)
    autonomousGoal = actionGoal
    autonomousPlanMode = 'experiment'
    autonomousPaused = false
    nativeToolRunRequestId = responseId
    nativeToolRunHadAction = true
    const controller = new AbortController()
    autonomousController = controller
    autonomousStepBusy = true
    if (step.tool === 'collect') mining = true
    emit('native_tool_started', { requestId: responseId, name, goal: actionGoal, step })

    let result = null
    let failure = null
    try {
      result = await agentTools.executeAgentStep(bot, step, {
        signal: controller.signal,
        home: home ? { ...home } : null,
        movements: pathfinderMovements,
        combatController
      })
    } catch (error) {
      failure = String(error && error.message || error).slice(0, 280)
    } finally {
      // Native actions must not leave sprint/forward/pathfinder controls active
      // while the model is thinking about the next action.
      releaseNativeActionControls()
      mining = false
      autonomousStepBusy = false
      if (autonomousController === controller) autonomousController = null
      lastAiDecisionAt = Date.now()
    }

    const superseded = responseId !== latestPlannerRequestId
    const interrupted = controller.signal.aborted || superseded
    const outcome = interrupted ? 'interrupted' : (failure ? 'action_failed' : 'action_succeeded')
    const after = learningSnapshot()
    const afterRewardStatus = status()
    const stall = nativeToolStallGuard.record(
      name, args, interrupted ? 'cancelled' : (failure ? 'failed' : 'ok'), failure, before, after
    )
    if (stall.warning) emit('native_tool_stall_warning', { requestId: responseId, name, count: stall.count, warning: stall.warning })
    const experience = experienceMemory.record({
      goal: actionGoal,
      mode: 'experiment',
      step,
      outcome,
      result,
      error: failure,
      before,
      after
    })
    emit('learning_experience_recorded', {
      id: experience.id,
      goal: experience.goal,
      tool: step.tool,
      outcome
    })

    const toolStatus = interrupted ? 'cancelled' : (failure ? 'failed' : 'ok')
    const rewardState = rewardTracker.observeAction({
      action: { name, args, status: toolStatus },
      before: beforeRewardStatus,
      after: afterRewardStatus
    })
    if (rewardState.events.length) emit('reward_updated', { reward: rewardState })
    emit('native_tool_finished', {
      requestId: responseId,
      name,
      status: toolStatus,
      result,
      error: failure
    })
    return {
      status: toolStatus,
      name,
      action: step.tool,
      result,
      error: failure,
      warning: stall.warning,
      before,
      after,
      observation: status(goal)
    }
  }

  function finishNativeToolRun (requestId) {
    const responseId = Number(requestId)
    if (!Number.isSafeInteger(responseId) || responseId < 1) {
      throw new Error('Native tool request ID must be a positive safe integer.')
    }
    if (responseId !== latestPlannerRequestId) return { finished: false, stale: true }
    if (nativeToolRunRequestId === responseId) {
      nativeToolRunActive = false
      if (nativeToolRunHadAction) {
        autonomousGoal = ''
        if (mission.type === 'idle' && !autonomousStepBusy) {
          setState('idle', { nativeToolRunFinished: true, force: true })
        }
      }
      nativeToolRunRequestId = 0
      nativeToolRunHadAction = false
    }
    if (!autonomousStepBusy && mission.type === 'idle') autonomousPaused = false
    lastAiDecisionAt = Date.now()
    if (deferredCombatDecision && !nativeToolRunActive && !autonomousStepBusy) {
      deferredCombatDecision = false
      urgentReplanReasons.clear()
      emit('ai_decision_request', {
        reason: 'post_action_combat_reassessment',
        knockback: lastKnockback,
        observation: status()
      })
    }
    return { finished: true }
  }

  function status (experienceQuery = '') {
    const current = bot
    const pos = current && current.entity && current.entity.position
    const snapshot = {
      state,
      mission: { ...mission },
      // Exposed in every planner observation so rewards influence the next decision,
      // not merely a benchmark's final report.
      reward: rewardTracker.snapshot(),
      username: current ? current.username : '',
      version: current ? current.version : policy.TARGET_VERSION,
      health: current && Number.isFinite(current.health) ? current.health : null,
      food: current && Number.isFinite(current.food) ? current.food : null,
      physics: current ? {
        enabled: current.physicsEnabled !== false,
        velocity: current.entity && current.entity.velocity
          ? { x: Number(current.entity.velocity.x.toFixed(3)), y: Number(current.entity.velocity.y.toFixed(3)), z: Number(current.entity.velocity.z.toFixed(3)) }
          : null,
        onGround: Boolean(current.entity && current.entity.onGround),
        inWater: Boolean(current.entity && current.entity.isInWater),
        inLava: Boolean(current.entity && current.entity.isInLava),
        onFire: Boolean(current.entity && current.entity.isOnFire)
      } : null,
      lastKnockback,
      combatNetwork: {
        damageEventCount: combatNetworkStats.damageEventCount,
        velocityPacketCount: combatNetworkStats.velocityPacketCount,
        lastDamagePacket: combatNetworkStats.lastDamagePacket,
        lastVelocityPacket: combatNetworkStats.lastVelocityPacket
      },
      world: current ? {
        timeOfDay: current.time && Number.isFinite(current.time.timeOfDay) ? current.time.timeOfDay : null,
        day: current.time && Number.isFinite(current.time.day) ? current.time.day : null,
        isDay: current.time && typeof current.time.isDay === 'boolean' ? current.time.isDay : null,
        rain: Number(current.rainState || 0) > 0,
        thunder: Number(current.thunderState || 0) > 0,
        groundBlock: pos ? ((current.blockAt(pos.offset(0, -1, 0)) || {}).name || null) : null
      } : null,
      position: pos ? { x: Number(pos.x.toFixed(1)), y: Number(pos.y.toFixed(1)), z: Number(pos.z.toFixed(1)) } : null,
      pvp: { active: Boolean(manualPvpTarget), target: manualPvpTarget || null },
      combat: current ? (() => {
        const target = current.pvp && current.pvp.target ? current.pvp.target : null
        const controls = {}
        for (const name of ['forward', 'back', 'left', 'right', 'jump', 'sprint', 'sneak']) {
          try {
            controls[name] = typeof current.getControlState === 'function' && current.getControlState(name)
          } catch (_) {
            controls[name] = false
          }
        }
        return {
          controller: combatController ? combatController.snapshot() : {
            state: COMBAT_STATE.IDLE,
            active: false,
            target: null,
            strategy: { mode: 'defensive', range: 2.6 }
          },
          recentRejections: recentCombatRejections.slice(-12),
          targetActive: Boolean(target),
          shieldEquipped: Boolean(Array.isArray(current.entity && current.entity.equipment) &&
            current.entity.equipment.some(item => item && /shield/.test(String(item.name || '')))),
          shieldActive: Boolean(current.usingHeldItem &&
            Array.isArray(current.entity && current.entity.equipment) &&
            current.entity.equipment.some(item => item && /shield/.test(String(item.name || '')))),
          targetEntityId: target && Number.isSafeInteger(Number(target.id)) ? Number(target.id) : null,
          targetName: target ? String(target.name || target.username || target.type || 'unknown') : null,
          targetPosition: target && target.position
            ? { x: Number(target.position.x.toFixed(2)), y: Number(target.position.y.toFixed(2)), z: Number(target.position.z.toFixed(2)) }
            : null,
          targetVelocity: target && target.velocity
            ? { x: Number(target.velocity.x.toFixed(3)), y: Number(target.velocity.y.toFixed(3)), z: Number(target.velocity.z.toFixed(3)) }
            : null,
          targetDistance: target && target.position && pos
            ? Number(target.position.distanceTo(pos).toFixed(2))
            : null,
          controls
        }
      })() : null,
      home: home ? { ...home } : null,
      nativeToolRun: { active: nativeToolRunActive, requestId: nativeToolRunRequestId || null },
      chatFilter: { ...chatFilterStats },
      autonomous: {
        goal: autonomousGoal || null,
        mode: autonomousPlanMode,
        paused: autonomousPaused,
        stepBusy: autonomousStepBusy,
        remainingSteps: autonomousSteps.length,
        nextTool: autonomousSteps.length ? autonomousSteps[0].tool : null
      },
      heldItem: current && current.heldItem ? current.heldItem.name : null,
      equipment: current && current.entity && Array.isArray(current.entity.equipment)
        ? current.entity.equipment.map(item => item ? item.name : null)
        : [],
      inventory: current && current.inventory ? { emptySlots: current.inventory.emptySlotCount(), items: current.inventory.items().map(item => ({ name: item.name, count: item.count })).slice(0, 36), storableItems: current.inventory.items().filter(item => policy.isStorableItem(item.name)).length } : null,
      nearbyEntities: current && current.entity && current.entity.position ? Object.values(current.entities || {}).filter(entity => entity && entity.position && entity !== current.entity).map(entity => ({ name: String(entity.name || entity.username || entity.type || 'unknown'), type: String(entity.type || 'unknown'), distance: Number(entity.position.distanceTo(current.entity.position).toFixed(1)), position: { x: Math.floor(entity.position.x), y: Math.floor(entity.position.y), z: Math.floor(entity.position.z) } })).filter(entity => entity.distance <= 32).sort((a, b) => a.distance - b.distance).slice(0, 16) : [],
      wood: current && current.entity && current.inventory ? { logsInInventory: policy.countWoodItems(current.inventory.items()), missionCollected: woodCollectedThisMission, missionTarget: mission.type === 'gather_wood' ? mission.count : null, nearbyNaturalTree: (() => { const found = pendingWoodTree || treeSkills.findNearestNaturalTree(current, 48, failedWoodTrees); return found ? { base: found.base, logs: found.positions.length, species: found.species || null } : null })() } : null,
      visibleOres: current && current.entity && current.registry && current.registry.blocksByName && typeof current.findBlocks === 'function' ? (() => { const ids = policy.DEFAULT_ORES.map(name => current.registry.blocksByName[name] && current.registry.blocksByName[name].id).filter(Number.isInteger); return ids.length ? current.findBlocks({ matching: ids, maxDistance: 32, count: 16 }).map(position => { const block = current.blockAt(position); return block ? { name: block.name, x: position.x, y: position.y, z: position.z, distance: Number(position.distanceTo(current.entity.position).toFixed(1)) } : null }).filter(Boolean) : [] })() : [],
      nearbyBlocks: current && current.entity && current.registry && current.registry.blocksByName && typeof current.findBlocks === 'function' ? (() => {
        const excluded = new Set(['air', 'cave_air', 'void_air', 'structure_void'])
        const ids = Object.entries(current.registry.blocksByName || {})
          .filter(([name, block]) => !excluded.has(name) && Number.isInteger(block.id))
          .map(([, block]) => block.id)
        const positions = current.findBlocks({ matching: ids, maxDistance: 16, count: 48 }) || []
        const grouped = new Map()
        for (const position of positions) {
          const block = current.blockAt(position)
          if (!block || excluded.has(block.name)) continue
          const entry = grouped.get(block.name) || {
            name: block.name,
            count: 0,
            nearest: { x: Math.floor(position.x), y: Math.floor(position.y), z: Math.floor(position.z) },
            distance: Number(position.distanceTo(current.entity.position).toFixed(1))
          }
          entry.count++
          grouped.set(block.name, entry)
        }
        return [...grouped.values()].sort((a, b) => a.distance - b.distance).slice(0, 24)
      })() : [],
      scaffolding: current && current.inventory ? { available: policy.countScaffoldingItems(current.inventory.items()), reserve: policy.SCAFFOLDING_RESERVE_COUNT } : null,
      exploration: explorationGoal ? {
        target: {
          x: explorationGoal.position.x,
          y: explorationGoal.position.y,
          z: explorationGoal.position.z
        },
        attempts: explorationIndex
      } : { target: null, attempts: explorationIndex }
    }
    const retrievedCombatKnowledge = combatKnowledge.retrieveCombatKnowledge(snapshot)
    const learning = experienceMemory.context(String(experienceQuery || autonomousGoal), 6)
    // Knowledge is reference material; observed attempts are supplied separately as experience.
    return { combatKnowledge: retrievedCombatKnowledge, learning, ...snapshot }
  }
  return { applyPlannerResponse, attackPlayer, beginPlannerRequest, connect, disconnect, executeNativeTool, finishNativeToolRun, getNativeTools, sendChat, setDisplayName, setHome, setMission, setPvpPolicy, status, validatePlannerResponse }
}

module.exports = { createMinecraftBotEngine }
