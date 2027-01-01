import type { GamePackageV1, StoryCommandV1 } from "./game-package.ts";
import { isStoryTransfer } from "./game-package.ts";

export type GraphEdge = Readonly<{ from: string; to?: string; kind: "next" | "jump" | "then" | "else" | "end"; commandId?: string; condition?: unknown }>;
export type GraphEpisode = Readonly<{
  id: string; chapterId: string; file: string;
  commandCount: number; controls: readonly StoryCommandV1[];
  starts: readonly string[]; reachable: boolean; reachableFromNamedStart: boolean;
  incoming: number;
}>;
export function authorGraph(game: GamePackageV1) {
  const ordered = game.chapters.flatMap(chapter => chapter.episodes.map(episode => ({ chapter, episode })));
  const ids = new Set(ordered.map(({ episode }) => episode.id));
  const edges: GraphEdge[] = [];
  ordered.forEach(({ episode }, index) => {
    const control = episode.commands.find(isStoryTransfer);
    if (control?.type === "branch") {
      edges.push({from:episode.id,to:control.then_episode_id,kind:"then",commandId:control.id,condition:control.condition},
        {from:episode.id,to:control.else_episode_id,kind:"else",commandId:control.id,condition:control.condition});
    } else if (control?.type === "goto_episode") edges.push({from:episode.id,to:control.target_episode_id,kind:"jump",commandId:control.id});
    else if (control?.type === "end_story") edges.push({from:episode.id,kind:"end",commandId:control.id});
    else if (index+1 < ordered.length) edges.push({from:episode.id,to:ordered[index+1].episode.id,kind:"next"});
    else edges.push({from:episode.id,kind:"end"});
  });
  const outgoing=new Map<string,GraphEdge[]>(), incoming=new Map<string,Set<string>>();
  for(const edge of edges) {
    outgoing.set(edge.from,[...(outgoing.get(edge.from)??[]),edge]);
    if(edge.to) {const set=incoming.get(edge.to)??new Set<string>();set.add(edge.from);incoming.set(edge.to,set);}
  }
  function reachable(roots: string[]) {
    const reached=new Set<string>(), queue=[...roots];
    for(let i=0;i<queue.length;i++){
      const id=queue[i];if(reached.has(id)||!ids.has(id))continue;
      reached.add(id);for(const edge of outgoing.get(id)??[])if(edge.to)queue.push(edge.to);
    }
    return reached;
  }
  const mainReach=reachable([game.manifest.start_episode_id]);
  const allReach=reachable([game.manifest.start_episode_id,...(game.manifest.start_points??[]).map(point=>point.episode_id)]);
  const nodes: GraphEpisode[]=ordered.map(({chapter,episode})=>({
    id:episode.id,chapterId:chapter.id,file:game.manifest.chapters.find(c=>c.id===chapter.id)?.episodes.find(e=>e.id===episode.id)?.file??"",
    commandCount:episode.commands.length,
    controls:episode.commands.filter(c=>c.type==="choice"||c.type==="poll"||c.type==="branch"||c.type==="goto_episode"||c.type==="end_story"||
      c.type==="update_variables"||c.type==="wait_for_action"||(c.type==="message"&&c.condition!==undefined)),
    starts:[...(episode.id===game.manifest.start_episode_id?["Основной старт"]:[]),...(game.manifest.start_points??[]).filter(point=>point.episode_id===episode.id).map(point=>point.title)],
    reachable:mainReach.has(episode.id),reachableFromNamedStart:allReach.has(episode.id),incoming:incoming.get(episode.id)?.size??0,
  }));
  return {nodes,edges,outgoing,chapters:game.chapters.map(({id})=>id), mainReach, allReach};
}
export function variableConditionSites(graph: ReturnType<typeof authorGraph>, variableId: string) {
  return graph.nodes.flatMap(node=>node.controls.flatMap(command=>{
    if((command.type==="branch"||command.type==="message")&&command.condition&&"variable_id" in command.condition&&command.condition.variable_id===variableId){
      return [{episodeId:node.id,commandId:command.id}];
    }return [];
  }));
}
