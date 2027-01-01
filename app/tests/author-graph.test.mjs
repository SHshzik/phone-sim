import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { loadGamePackage, loadGamePackage as load } from "../src/game-package.ts";
import { validateGamePackage } from "../src/game-package-validation.ts";
import { authorGraph, variableConditionSites } from "../src/author-graph.ts";
const fixture = file => ({readText:path=>readFile(new URL(path,new URL(file,import.meta.url)),"utf8")});
test("graph derives true/false transfers, joins, endings, choices and effect use",async()=>{
 const game=await loadGamePackage(fixture("./fixtures/game-v1-transfers/"));
 assert.deepEqual(validateGamePackage(game),[]);
 const graph=authorGraph(game);
 assert.equal(graph.nodes.length,6);
 assert.equal(graph.edges.filter(edge=>edge.kind==="end").length,2);
 assert.deepEqual(graph.outgoing.get("start").map(edge=>[edge.kind,edge.to]),[["then","agreement"],["else","discussion"]]);
 assert.equal(graph.nodes.find(node=>node.id==="next_morning").incoming,2);
 assert.equal(graph.nodes.find(node=>node.id==="start").controls[0].type,"choice");
 assert.ok(variableConditionSites(graph,"trust").some(site=>site.episodeId==="start"));
 assert.equal(graph.mainReach.size,6);
});
test("graph marks unreachable episodes and named starts independently",async()=>{
 const game=await load(fixture("./fixtures/game-v1-transfers/"));
 game.chapters[0].episodes[0].commands=[{id:"jump",type:"goto_episode",target_episode_id:"next_morning"}];
 let graph=authorGraph(game);
 assert.equal(graph.nodes.find(node=>node.id==="agreement").reachableFromNamedStart,false);
 game.manifest.start_points=[{id:"side",title:"Side",chapter_id:"evening",episode_id:"agreement"}];
 graph=authorGraph(game);
 const node=graph.nodes.find(node=>node.id==="agreement");
 assert.equal(node.reachable,false);assert.equal(node.reachableFromNamedStart,true);
});
test("real author package structure only",async()=>{
 const game=await load(fixture("../chloe_kat_chris/"));
 const graph=authorGraph(game);
 assert.equal(graph.chapters.length,42);
 assert.equal(graph.nodes.length,53);
 assert.deepEqual(validateGamePackage(game),[]);
 assert.ok(graph.edges.some(edge=>edge.kind==="then"));
 assert.ok(graph.edges.some(edge=>edge.kind==="end"));
});
