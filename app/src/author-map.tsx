import { useMemo, useRef, useState, type PointerEvent } from "react";
import { createRoot } from "react-dom/client";
import { loadGamePackage, type GamePackageV1, type StoryCommandV1 } from "./game-package.ts";
import { validateGamePackage } from "./game-package-validation.ts";
import { authorGraph, variableConditionSites, type GraphEpisode } from "./author-graph.ts";
import { localeCoverage } from "./author-locale.ts";
import "./author-map.css";

const abbreviate=(text:string)=>text.length>90?text.slice(0,87)+"…":text;
const edgeName={next:"По порядку",jump:"Переход",then:"Да",else:"Нет",end:"Финал"};
type Graph=ReturnType<typeof authorGraph>;
type PackageData={game:GamePackageV1; diagnostics:string[]; folder:string};
function Controls({node,graph}:{node:GraphEpisode;graph:Graph}){
  function variableEffects(effects: readonly {variable_id:string;op:string;value:unknown}[]=[]){
    return effects.map((effect,index)=><li key={index}><code>{effect.variable_id} {effect.op} {JSON.stringify(effect.value)}</code>
      {variableConditionSites(graph,effect.variable_id).map(site=><small key={site.episodeId+"/"+site.commandId}> → {site.episodeId}/{site.commandId}</small>)}</li>);
  }
  function details(command:StoryCommandV1){
    switch(command.type){
      case "choice":return <ul>{command.options.map(option=><li key={option.id}><strong>{option.id}</strong> · {abbreviate(option.text)}<ul>{variableEffects(option.effects)}</ul></li>)}</ul>;
      case "poll":return <><p>{abbreviate(command.question)}</p><ul>{command.options.map(option=><li key={option.id}><strong>{option.id}</strong> · {abbreviate(option.text)}<ul>{variableEffects(option.vote_effects)}{variableEffects(option.winner_effects)}</ul></li>)}</ul></>;
      case "branch":return <><code>{JSON.stringify(command.condition)}</code><p>Да → {command.then_episode_id} · Нет → {command.else_episode_id}</p></>;
      case "goto_episode":return <p>→ {command.target_episode_id}</p>;
      case "end_story":return <p>Конец истории.</p>;
      case "message":return <><p>Локальное условие показа, не переход.</p><code>{JSON.stringify(command.condition)}</code></>;
      case "update_variables":return <ul>{variableEffects(command.effects)}</ul>;
      case "wait_for_action":return <code>{JSON.stringify(command.action)}</code>;
      default:return null;
    }
  }
  return <section><h3>Условия, выборы и действия</h3>{!node.controls.length&&<p>Нет управляющих команд.</p>}{node.controls.map(command=><details key={command.id}><summary><code>{command.type}</code> · {command.id}</summary>{details(command)}</details>)}</section>;
}
type Position={x:number;y:number;w:number;h:number;id:string;chapterId:string;collapsed?:boolean;ids:string[]};
function MapView({graph}:{graph:Graph}){
  const [collapsed,setCollapsed]=useState<Set<string>>(new Set());
  const [selected,setSelected]=useState<string>();
  const [zoom,setZoom]=useState(0.75);
  const viewport=useRef<HTMLDivElement>(null);
  const drag=useRef<{x:number;y:number;left:number;top:number}|undefined>(undefined);
  const layout=useMemo(()=>{
    const positions:Position[]=[], headings:{id:string;x:number}[]=[];
    const lookup=new Map<string,Position>();let x=24,maxY=100;
    for(const id of graph.chapters){
      headings.push({id,x});
      const nodes=graph.nodes.filter(node=>node.chapterId===id);
      let y=72;
      if(collapsed.has(id)){
        const position={id:"chapter:"+id,chapterId:id,x,y,w:230,h:74,collapsed:true,ids:nodes.map(n=>n.id)};
        positions.push(position);nodes.forEach(n=>lookup.set(n.id,position));y+=112;
      }else for(const node of nodes){
        const position={id:node.id,chapterId:id,x,y,w:230,h:85,ids:[node.id]};
        positions.push(position);lookup.set(node.id,position);y+=112;
      }
      maxY=Math.max(maxY,y+26);x+=310;
    }
    return {positions,lookup,headings,width:Math.max(x,400),height:maxY};
  },[graph,collapsed]);
  const node=graph.nodes.find(item=>item.id===selected);
  function toggle(id:string){setCollapsed(old=>{const next=new Set(old);if(next.has(id))next.delete(id);else next.add(id);return next;});}
  function pointerDown(event:PointerEvent<HTMLDivElement>){
    if(event.button!==0||(event.target as HTMLElement).closest("button,input"))return;
    const element=viewport.current!;drag.current={x:event.clientX,y:event.clientY,left:element.scrollLeft,top:element.scrollTop};element.setPointerCapture(event.pointerId);
  }
  const renderedEdges=graph.edges.flatMap((edge,index)=>{
    const from=layout.lookup.get(edge.from),to=edge.to?layout.lookup.get(edge.to):undefined;if(!from||from===to||(!to&&edge.to))return [];
    const startX=from.x+from.w,startY=from.y+from.h/2;
    const same=to?.x===from.x;
    const endX=to?(same?to.x+to.w:to.x):startX+34,endY=to?to.y+to.h/2:startY;
    const bend=same?startX+28:startX+(endX-startX)/2;
    return [{edge,index,d:`M ${startX} ${startY} C ${bend} ${startY}, ${bend} ${endY}, ${endX} ${endY}`, labelX: same ? bend+3 : bend-12,labelY:(startY+endY)/2-5}];
  });
  return <div className="map-shell"><section className="map-main">
    <div className="map-tools"><label>Масштаб <input aria-label="Масштаб" type="range" min=".15" max="1.5" step=".05" value={zoom} onChange={event=>setZoom(Number(event.target.value))}/>{Math.round(zoom*100)}%</label>
      <button onClick={()=>setCollapsed(new Set(graph.chapters))}>Свернуть главы</button><button onClick={()=>setCollapsed(new Set())}>Раскрыть главы</button>
      <button onClick={()=>{setZoom(.75);viewport.current?.scrollTo(0,0);}}>Сброс вида</button>
      <span>{graph.nodes.length} эпизодов · {graph.edges.filter(e=>e.kind==="end").length} финалов</span></div>
    <div className="map-viewport" ref={viewport} onPointerDown={pointerDown} onPointerMove={event=>{
      if(!drag.current)return;event.preventDefault();const p=drag.current;viewport.current?.scrollTo(p.left+p.x-event.clientX,p.top+p.y-event.clientY);
    }} onPointerUp={()=>{drag.current=undefined;}} onPointerCancel={()=>{drag.current=undefined;}}>
      <div style={{width:layout.width*zoom,height:layout.height*zoom}}><div className="map-canvas" style={{width:layout.width,height:layout.height,transform:`scale(${zoom})`}}>
        <svg className="map-edges" width={layout.width} height={layout.height} aria-label="Переходы">
          <defs><marker id="arrow" markerWidth="8" markerHeight="8" refX="7" refY="3" orient="auto" markerUnits="strokeWidth"><path d="M0 0 L0 6 L8 3Z" fill="#6c829c"/></marker></defs>
          {renderedEdges.map(({edge,index,d,labelX,labelY})=><g key={index}><path d={d} className={`edge-${edge.kind}`} fill="none" strokeWidth="2" markerEnd="url(#arrow)"/><text x={labelX} y={labelY}>{edgeName[edge.kind]}</text></g>)}
        </svg>
        {layout.headings.map(heading=><button className="chapter-heading" title={heading.id} key={heading.id} style={{left:heading.x,top:12,width:230}} onClick={()=>toggle(heading.id)}>{collapsed.has(heading.id)?"▸":"▾"} {heading.id}</button>)}
        {layout.positions.map(position=>{
          const item=graph.nodes.find(n=>n.id===position.id);
          return <button key={position.id} className={`map-node ${item?.reachableFromNamedStart===false?"unreachable":""} ${selected===position.id?"selected":""}`}
            style={{left:position.x,top:position.y,width:position.w,height:position.h}} onClick={()=>position.collapsed?toggle(position.chapterId):setSelected(position.id)}>
            <strong>{position.collapsed?position.chapterId:position.id}</strong><small>{position.collapsed?position.ids.length+" эпизодов":item?.commandCount+" команд"}</small>
            {!!item?.starts.length&&<span className="badge">Старт</span>}{(item?.incoming??0)>1&&<span className="badge">Схождение</span>}{item?.reachableFromNamedStart===false&&<span className="badge warn">Недостижим</span>}
          </button>;
        })}
      </div></div>
    </div>
    <p className="map-hint">Прокручивайте карту или перетаскивайте пустой фон. Стрелки показывают структурные переходы; достижимость не доказывает существование комбинации состояний переменных.</p>
  </section><aside className="map-detail">{node?<><h2>{node.id}</h2><p>{node.chapterId} · <code>{node.file}</code></p>
    <p>{node.reachable?"Достижим от основного старта":node.reachableFromNamedStart?"Достижим только от авторской точки старта":"Структурно недостижим от объявленных стартов"}</p>
    {!!node.starts.length&&<p>Старт: {node.starts.join(", ")}</p>}
    <h3>Переходы</h3><ul>{(graph.outgoing.get(node.id)??[]).map((edge,index)=><li key={index}>{edgeName[edge.kind]} {edge.to&&<button onClick={()=>setSelected(edge.to)}>{edge.to}</button>}{edge.condition!==undefined&&<code>{JSON.stringify(edge.condition)}</code>}</li>)}</ul>
    <h3>Входы</h3><ul>{graph.edges.filter(edge=>edge.to===node.id).map((edge,index)=><li key={index}><button onClick={()=>setSelected(edge.from)}>{edge.from}</button> · {edgeName[edge.kind]}</li>)}</ul>
    <Controls node={node} graph={graph}/>
  </>:<p>Выберите эпизод, чтобы открыть подробности.</p>}</aside></div>;
}
function AuthorMap(){
  const [data,setData]=useState<PackageData>();
  const [errors,setErrors]=useState<string[]>([]);const [loading,setLoading]=useState(false);
  async function load(files:FileList){
    setLoading(true);setData(undefined);setErrors([]);
    try{
      const entries=[...files];
      const first=entries[0]?.webkitRelativePath.split("/")[0];if(!first)throw new Error("Выберите папку авторской игры.");
      const index=new Map(entries.map(file=>[file.webkitRelativePath.slice(first.length+1),file]));
      const game=await loadGamePackage({async readText(path){const file=index.get(path);if(!file)throw new Error("Файл не найден.");return file.text();}});
      const diagnostics=validateGamePackage(game).map(error=>error.code+" · "+error.message);
      for(const path of [...(game.media??[]).map(item=>item.path),...game.characters.flatMap(item=>item.avatar_path?[item.avatar_path]:[]),...(game.contacts??[]).flatMap(item=>item.avatar_path?[item.avatar_path]:[]),...(game.social?.profiles??[]).flatMap(item=>item.avatar_path?[item.avatar_path]:[])]){
        if(!index.has(path))diagnostics.push("MEDIA_UNREADABLE · "+path);
      }
      setData({game,diagnostics,folder:first});
    }catch(error){setErrors([String(error)]);} finally{setLoading(false);}
  }
  const graph=useMemo(()=>data&&authorGraph(data.game),[data]);
  return <main className="author-map"><header><h1>PhoneSim · карта сценария</h1><p>Локальная проверка пакета: файлы не отправляются, не редактируются, изображения не читаются.</p><label className="picker">Папка игры <input aria-label="Папка игры" type="file" {...{webkitdirectory:"",directory:""}} multiple onChange={event=>{if(event.target.files?.length)void load(event.target.files);}}/></label></header>
    {loading&&<p role="status">Загрузка пакета…</p>}{errors.map(error=><p role="alert" key={error}>{error}</p>)}
    {data&&graph&&<><section className="diagnostics"><h2>{data.game.manifest.title} <small>{data.folder}</small></h2>
      <details open={data.diagnostics.length>0}><summary>{data.diagnostics.length?data.diagnostics.length+" ошибок пакета":"Структурная и семантическая проверка пройдена"}</summary><ul>{data.diagnostics.map((error,index)=><li key={index}>{error}</li>)}</ul></details>
      <p>Структурно недостижимых эпизодов: {graph.nodes.filter(n=>!n.reachableFromNamedStart).length} · От основного старта: {graph.mainReach.size}</p>
      {(data.game.manifest.translations??[]).map(entry=>{const coverage=localeCoverage(data.game,entry.language);return <details key={entry.language}><summary>{entry.language}: {coverage.translated}/{coverage.total} строк переведено</summary><ul>{coverage.missing.map(key=><li key={key}>{key}</li>)}</ul></details>;})}
    </section><MapView key={data.folder} graph={graph}/></>}
  </main>;
}
createRoot(document.getElementById("root")!).render(<AuthorMap/>);
