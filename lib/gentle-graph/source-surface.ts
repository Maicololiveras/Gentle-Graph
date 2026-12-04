/** Parser changes that invalidate a reusable source node, not its Git metadata. */
export function sourceSurfaceRevision(file:string):string {
  if (/\.svelte(?:\.[cm]?[jt]s)?$|(?:^|\/)\+(?:page|layout|error|server)(?:\.server)?\.[cm]?[jt]s$/.test(file)) return "svelte2:";
  return /\.cs$/i.test(file) ? "csharp-callsite1:" : "";
}
