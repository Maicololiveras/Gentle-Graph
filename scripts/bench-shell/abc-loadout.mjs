import {setTimeout as delay} from "node:timers/promises";

export const isNativeCodeGraph = name => name === "codegraph";
export const isCodeGraph = name => /^(?:codegraph$|mcp__codegraph__|codegraph_)/i.test(name);

export async function waitForLoadout(snapshot,arm,{timeout=45000,interval=200}={}){
  const deadline=performance.now()+timeout;
  for(;;){
    const state=snapshot();
    if(arm!=="B" || state.active.some(isNativeCodeGraph) || performance.now()>=deadline)return state;
    await delay(interval);
  }
}

export const defaultRoute={model:"openai-codex/gpt-6.2-sol",thinking:"high"};

export function checkTools(state,arm,events=[],route=defaultRoute){
  if(!state)return false;
  const native=state.active.some(isNativeCodeGraph) || (state.registered.some(isNativeCodeGraph) &&
    events.some(e=>isNativeCodeGraph(e.tool) && e.success===true));
  const allTools=[...state.active,...state.registered,...events.map(e=>e.tool)];
  const wrongCG=allTools.some(n=>isCodeGraph(n) && (arm!=="B" || !isNativeCodeGraph(n)));
  const gg=state.active.includes("graph_guide");
  return state.model===route.model && state.thinking===route.thinking && native===(arm==="B") && gg===(arm==="C") && !wrongCG &&
    (arm==="C" || ![...state.registered,...events.map(e=>e.tool)].some(n=>n.startsWith("graph_"))) &&
    (arm!=="C" || ["graph_inspect","graph_impact","graph_register_pattern"].every(n=>state.registered.includes(n))) &&
    state.registered.some(n=>/^gentle_|^gentle-/.test(n));
}
