// SvelteKit route identity, kept in its own module so the TypeScript adapter can
// use it without importing the Svelte adapter. A static import in the other
// direction would create a cycle and defeat lazy adapter loading: a pure
// TypeScript repository would eagerly evaluate svelte.ts.

// Groups are transparent, dynamic segments become readable keys, and the file
// convention suffix is dropped.
export function routeNamespace(file: string): string | undefined {
  const match = /^(?:.*\/)?src\/routes\/(.+)$/.exec(file) ?? /^routes\/(.+)$/.exec(file);
  if (!match) return undefined;
  const segments = match[1].split("/").filter(Boolean);
  const leaf = segments.pop() ?? "";
  if (!leaf.startsWith("+")) return undefined;
  const key = segments.filter(segment => !/^\(.*\)$/.test(segment)).map(routeSegment).join("/");
  return key ? "routes/" + key : "routes";
}

// A segment may carry a matcher: `[id=integer]` matches integers, `[[lang=lang]]`
// is an optional language. The matcher constrains the value; the route key is still
// the parameter name, so the suffix is dropped before normalising.
const withoutMatcher = (name: string) => name.split("=")[0];

function routeSegment(segment: string): string {
  const optionalRest = /^\[\[\.\.\.(.+)\]\]$/.exec(segment);
  if (optionalRest) return "*" + withoutMatcher(optionalRest[1]) + "?";
  const rest = /^\[\.\.\.(.+)\]$/.exec(segment);
  if (rest) return "*" + withoutMatcher(rest[1]);
  const optional = /^\[\[(.+)\]\]$/.exec(segment);
  if (optional) return withoutMatcher(optional[1]) + "?";
  return segment.replace(/^\[(.+)\]$/, (_, name) => ":" + withoutMatcher(name));
}

// Files an adapter other than Svelte owns (`.ts` server modules) still describe a
// route, so they need the same namespace without a Svelte parse.
export function routeFileNamespace(file: string): string | undefined {
  return /(?:^|\/)\+(?:page|layout|error)(?:\.server)?\.(?:[cm]?[jt]s|svelte)$|(?:^|\/)\+server\.[cm]?[jt]s$/.test(file)
    ? routeNamespace(file)
    : undefined;
}
