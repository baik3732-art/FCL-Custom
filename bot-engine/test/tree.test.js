'use strict'
const test=require('node:test')
const assert=require('node:assert/strict')
const tree=require('../src/tree')
class Position{
 constructor(x,y,z){this.x=x;this.y=y;this.z=z}
 offset(x,y,z){return new Position(this.x+x,this.y+y,this.z+z)}
 distanceTo(p){return Math.sqrt((this.x-p.x)**2+(this.y-p.y)**2+(this.z-p.z)**2)}
}
function makeWorld(blocks){
 const entries=[['oak_log',1],['stripped_oak_log',2],['oak_leaves',3],['birch_log',4],['birch_leaves',5],['dirt',6]]
 const names=Object.fromEntries(entries.map(([n,id])=>[n,{id}]))
 const world=new Map(blocks.map(b=>[b.position.x+','+b.position.y+','+b.position.z,b]))
 return {
  entity:{position:new Position(2,64,2)},registry:{blocksByName:names},
  blockAt(p){return world.get(Math.floor(p.x)+','+Math.floor(p.y)+','+Math.floor(p.z))||{name:'air',diggable:false,position:p}},
  findBlocks({matching,maxDistance,count}){
   const ids=new Set(matching)
   return [...world.values()].filter(b=>ids.has(names[b.name]?.id)&&b.position.distanceTo(this.entity.position)<=maxDistance)
    .sort((a,b)=>a.position.distanceTo(this.entity.position)-b.position.distanceTo(this.entity.position)).slice(0,count).map(b=>b.position)
  }
 }
}
function oakTree(){
 const blocks=[{name:'dirt',position:new Position(0,63,0),diggable:true}]
 for(let y=64;y<=68;y++)blocks.push({name:'oak_log',position:new Position(0,y,0),diggable:true})
 for(let x=-2;x<=2;x++)for(let z=-2;z<=2;z++)if(Math.abs(x)+Math.abs(z)<=3&&!(x===0&&z===0))blocks.push({name:'oak_leaves',position:new Position(x,68,z),diggable:true})
 return blocks
}
test('finds a soil-supported natural tree and its connected trunk logs',()=>{
 const found=tree.findNearestNaturalTree(makeWorld(oakTree()),48)
 assert.ok(found);assert.deepEqual(found.base,{x:0,y:64,z:0});assert.equal(found.positions.length,5)
 assert.equal(tree.isNaturalLogName('oak_log'),true);assert.equal(tree.isNaturalLogName('stripped_oak_log'),false)
})
test('does not classify a log wall without a canopy as a tree',()=>{
 const blocks=[{name:'dirt',position:new Position(0,63,0),diggable:true}]
 for(const [x,z] of [[0,0],[1,0],[0,1],[1,1]])blocks.push({name:'oak_log',position:new Position(x,64,z),diggable:true})
 assert.equal(tree.findNearestNaturalTree(makeWorld(blocks),48),null)
})
test('does not recognize stripped decorative logs as trees',()=>{
 const blocks=[{name:'dirt',position:new Position(0,63,0),diggable:true},{name:'stripped_oak_log',position:new Position(0,64,0),diggable:true},{name:'oak_leaves',position:new Position(0,66,0),diggable:true}]
 assert.equal(tree.findNearestNaturalTree(makeWorld(blocks),48),null)
})


test('wood mission cannot finish at target count while the selected tree still has trunk logs',()=>{
 const pending={base:{x:1,y:64,z:1},positions:[{x:1,y:68,z:1}]}
 assert.equal(tree.isWoodMissionComplete(4,4,pending),false)
 assert.equal(tree.isWoodMissionComplete(5,5,pending),false)
})
test('wood mission finishes when the target count is reached and no tree remains pending',()=>{
 assert.equal(tree.isWoodMissionComplete(5,5,null),true)
 assert.equal(tree.isWoodMissionComplete(4,5,null),false)
})
