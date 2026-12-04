import type {CheckoutContext, CheckoutDirty, QueryPartialReason, QueryTrace} from "./types.ts";

export const gitPartialReason = (error:{timedOut:boolean}):QueryPartialReason => error.timedOut ? "git-timeout" : "git-error";

export function mergeTrace(base:QueryTrace, extra?:QueryTrace, ...reasons:QueryPartialReason[]):QueryTrace {
  const partialReasons=[...new Set([...base.partialReasons??[],...extra?.partialReasons??[],...reasons])];
  return {...base,...extra,...(partialReasons.length ? {partialReasons}: {})};
}

export function checkoutFromStatus(oid:string|undefined, branch:string|undefined, dirty:CheckoutDirty):CheckoutContext {
  if(oid==="(initial)")return {kind:"unborn",...(branch && branch!=="(detached)" ? {branch}:{}),dirty};
  if(!oid || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid) || !branch)return {kind:"unknown"};
  return branch==="(detached)" ? {kind:"detached",head:oid,dirty} : {kind:"branch",branch,head:oid,dirty};
}
