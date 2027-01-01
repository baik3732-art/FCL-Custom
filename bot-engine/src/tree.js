'use strict'
const SOIL = new Set(['grass_block','dirt','podzol','coarse_dirt','rooted_dirt','mycelium','moss_block','mud','muddy_mangrove_roots','sand','red_sand','snow_block','netherrack','soul_sand','soul_soil','crimson_nylium','warped_nylium'])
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


function isWoodMissionComplete(collected, target, pendingTree) {
 const have=Number(collected), need=Number(target)
 return Number.isFinite(have)&&Number.isFinite(need)&&have>=need&&!pendingTree
}

module.exports={collectConnectedTreeLogs,findNearestNaturalTree,isNaturalLogName,isWoodMissionComplete}
