import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {it} from "node:test";
import {fileURLToPath} from "node:url";

for (const child of ["0", "1"]) {
  it(`keeps the graph store and query engine lazy through idle shutdown (child=${child})`, () => {
    const script = `
      import {registerHooks} from "node:module";
      const loaded = [];
      registerHooks({load(url, context, next) {
        if (url.includes("/lib/gentle-graph/")) loaded.push(url.split("/").pop());
        return next(url, context);
      }});
      const {default: register} = await import("./extensions/gentle-graph.ts");
      const hooks = new Map();
      const tools = [];
      register({on(name, fn) { hooks.set(name, fn); }, registerTool(tool) { tools.push(tool.name); }});
      await hooks.get("session_shutdown")();
      console.log(JSON.stringify({loaded, tools}));
    `;
    const {loaded, tools} = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: fileURLToPath(new URL("../", import.meta.url)),
      encoding: "utf8",
      env: {...process.env, GENTLE_PI_AGENTS_CHILD: child},
    }));
    assert.ok(tools.includes("graph_register_pattern"));
    for (const file of ["index.ts", "store.ts", "diff-guard.ts", "query-guide.ts"]) {
      assert.ok(!loaded.includes(file), file);
    }
  });
}
