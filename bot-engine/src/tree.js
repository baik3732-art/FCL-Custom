'use strict'
const SOIL = new Set(['grass_block','dirt','podzol','coarse_dirt','rooted_dirt','mycelium','moss_block','mud','muddy_mangrove_roots','sand','red_sand','snow_block','netherrack','soul_sand','soul_soil','crimson_nylium','warped_nylium'])
const HAZARDS = new Set(['water','flowing_water','lava','flowing_lava','fire','soul_fire','cactus','sweet_berry_bush','powder_snow'])
function isNaturalLogName(name){const n=String(name||'').toLowerCase();return /_(?:log|stem|hyphae)$/.test(n)&&!n.startsWith('stripped_')}
function family(name){return String(name||'').replace(/_(?:log|stem|hyphae)$/,'')}
function key(p){return Math.floor(p.x)+','+Math.floor(p.y)+','+Math.floor(p.z)}
function bottomLog(bot,candidate){let b=candidate;const f=family(candidate.name);for(let i=0;i<24;i++){const below=bot.blockAt(b.position.offset(0,-1,0));if(!below||!isNaturalLogName(below.name)||family(below.name)!==f)break;b=below}return b}
function collectConnectedTreeLogs(bot,start,max=48){
 if(!bot||!start||!start.position||!isNaturalLogName(start.name))return []
 const f=family(start.name),origin=start.position,queue=[origin],seen=new Set(),out=[]
 for(let i=0;i<queue.length&&out.length<max;i++){
  const q=queue[i],k=key(q);if(seen.has(k))continue;seen.add(k)
  if(Math.abs(q.x-origin.x)>4||Math.abs(q.z-origin.z)>4||Math.abs(q.y-origin.y)>24)continue
  const b=bot.blockAt(q);if(!b||!isNaturalLogName(b.name)||family(b.name)!==f)continue
  out.push(q);for(let x=-1;x<=1;x++)for(let y=-1;y<=1;y++)for(let z=-1;z<=1;z++)if(x||y||z)queue.push(q.offset(x,y,z))
 }
 return out.sort((a,b)=>a.y-b.y||a.x-b.x||a.z-b.z)
}
function findNearestNaturalTree(bot,maxDistance=48,blacklist=new Map()){
 if(!bot||!bot.entity||!bot.registry||!bot.registry.blocksByName)return null
 const entries=Object.entries(bot.registry.blocksByName)
 const logIds=entries.filter(([n,b])=>isNaturalLogName(n)&&Number.isInteger(b.id)).map(([,b])=>b.id)
 const leafIds=entries.filter(([n,b])=>/_leaves$/.test(n)&&Number.isInteger(b.id)).map(([,b])=>b.id)
 if(!logIds.length||!leafIds.length)return null
 const logs=bot.findBlocks({matching:logIds,maxDistance,count:256});if(!logs||!logs.length)return null
 const leaves=bot.findBlocks({matching:leafIds,maxDistance,count:512})||[],origin=bot.entity.position
 logs.sort((a,b)=>a.distanceTo(origin)-b.distanceTo(origin))
 for(const pos of logs){
  const candidate=bot.blockAt(pos);if(!candidate||!candidate.diggable||!isNaturalLogName(candidate.name))continue
  const bottom=bottomLog(bot,candidate),support=bot.blockAt(bottom.position.offset(0,-1,0))
  if(!support||!SOIL.has(support.name))continue
  const base=bottom.position,k=key(base),until=blacklist instanceof Map?Number(blacklist.get(k)||0):0
  if(until>Date.now())continue
  if(!leaves.some(l=>Math.abs(l.x-base.x)<=4&&Math.abs(l.z-base.z)<=4&&l.y>=base.y-1&&l.y<=base.y+12))continue
  const same=logs.filter(q=>q.y===candidate.position.y&&Math.abs(q.x-candidate.position.x)<=2&&Math.abs(q.z-candidate.position.z)<=2&&key(q)!==key(candidate.position)).length
  if(same>3)continue
  const positions=collectConnectedTreeLogs(bot,bottom,48);if(!positions.length)continue
  return {base:{x:base.x,y:base.y,z:base.z},positions,distance:Number(candidate.position.distanceTo(origin).toFixed(1)),species:family(candidate.name)}
 }
 return null
}

// Pick a real ground-level standing cell beside the trunk. Never use the
// trunk, leaves, or a canopy block as a navigation destination.
function findSafeGroundApproach(bot, base){
 if(!bot||!bot.entity||!bot.entity.position||!base)return null
 const x=Math.floor(base.x),y=Math.floor(base.y),z=Math.floor(base.z)
 const dirs=[[1,0],[-1,0],[0,1],[0,-1],[1,1],[1,-1],[-1,1],[-1,-1]]
 const candidates=[]
 for(const [dx,dz] of dirs){
  const feet=bot.blockAt(new bot.entity.position.constructor(x+dx,y,z+dz))
  const head=bot.blockAt(new bot.entity.position.constructor(x+dx,y+1,z+dz))
  const floor=bot.blockAt(new bot.entity.position.constructor(x+dx,y-1,z+dz))
  if(!feet||!head||!floor)continue
  if(feet.boundingBox!=='empty'||head.boundingBox!=='empty'||floor.boundingBox!=='block')continue
  if(HAZARDS.has(feet.name)||HAZARDS.has(floor.name))continue
  candidates.push({x:x+dx,y,z:z+dz})
 }
 candidates.sort((a,b)=>{
  const p=bot.entity.position
  return Math.hypot(a.x+0.5-p.x,a.y-p.y,a.z+0.5-p.z)-Math.hypot(b.x+0.5-p.x,b.y-p.y,b.z+0.5-p.z)
 })
 return candidates[0]||null
}

// Collect only logs reachable from a ground stance. Parkour and terrain
// digging are temporarily disabled so a high canopy log cannot lure the bot
// onto the tree. Upper logs beyond normal reach are deliberately left alone.
async function collectNaturalLogsFromGround(bot, positions, options={}){
 if(!bot||!bot.entity||!bot.collectBlock)throw new Error('Tree collection is unavailable.')
 const signal=options.signal
 const movements=options.movements||bot.collectBlock.movements
 const blocks=(positions||[]).map(pos=>bot.blockAt(pos)).filter(block=>block&&block.diggable&&isNaturalLogName(block.name))
 if(!blocks.length)return {collectedBlocks:0,remainingLogs:0,skippedUpperLogs:0}
 const seed=blocks.reduce((a,b)=>a.position.distanceTo(bot.entity.position)<=b.position.distanceTo(bot.entity.position)?a:b)
 const connected=collectConnectedTreeLogs(bot,seed,48)
 const treeBlocks=(connected.length?connected.map(pos=>bot.blockAt(pos)):blocks).filter(block=>block&&block.diggable&&isNaturalLogName(block.name))
 const base=treeBlocks.reduce((a,b)=>b.position.y<a.position.y?b:a).position
 const approach=findSafeGroundApproach(bot,base)
 if(!approach)throw new Error('No safe ground-level standing position beside this tree.')
 const previous=movements?{canDig:movements.canDig,allowParkour:movements.allowParkour}:null
 if(movements){movements.canDig=false;movements.allowParkour=false}
 try{
  const navigation=require('./navigation')
  await navigation.walkToward(bot,approach,1,{signal,timeoutMs:30000,noProgressMs:10000,pollMs:250,longTravelBlocks:32})
  const eye=bot.entity.position.offset(0,1.62,0)
  const reachable=treeBlocks.filter(block=>{
   const p=block.position
   return p.y<=base.y+3&&eye.distanceTo(p.offset(0.5,0.5,0.5))<=4.5
  }).sort((a,b)=>a.position.y-b.position.y||a.position.distanceTo(bot.entity.position)-b.position.distanceTo(bot.entity.position)).slice(0,Math.max(1,Number(options.maxBlocks)||blocks.length))
  const inventoryBefore=bot.inventory.items().reduce((sum,item)=>sum+item.count,0)
  let collectedBlocks=0
  for(const target of reachable){
   if(signal&&signal.aborted)throw new Error('Action cancelled.')
   const current=bot.blockAt(target.position)
   if(!current||!isNaturalLogName(current.name)||!current.diggable)continue
   await bot.collectBlock.collect(current)
   collectedBlocks++
  }
  const inventoryAfter=bot.inventory.items().reduce((sum,item)=>sum+item.count,0)
  const remainingLogs=treeBlocks.filter(block=>{const current=bot.blockAt(block.position);return current&&isNaturalLogName(current.name)}).length
  return {collectedBlocks:Math.max(0,inventoryAfter-inventoryBefore),remainingLogs,skippedUpperLogs:Math.max(0,remainingLogs)}
 }finally{
  if(movements&&previous){movements.canDig=previous.canDig;movements.allowParkour=previous.allowParkour}
 }
}
module.exports={collectConnectedTreeLogs,findNearestNaturalTree,findSafeGroundApproach,collectNaturalLogsFromGround,isNaturalLogName}
