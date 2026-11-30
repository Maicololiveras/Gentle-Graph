import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

export const roles = ["explore", "worker", "verify"];
const name = "abc-delegated";

export function provisionProfile(home, route) {
  const routes = Object.fromEntries(roles.map(role => ["gentle-ai-" + role, route]));
  fs.mkdirSync(home, {recursive: true});
  fs.writeFileSync(path.join(home, "profiles.json"), JSON.stringify({
    kind: "gentle-pi.agent_model_profiles", version: 1, active: name, profiles: {[name]: routes}
  }));
}

export function verifyChild(home, role, state, route) {
  const file = JSON.parse(fs.readFileSync(path.join(home, "profiles.json"), "utf8"));
  assert.equal(file.kind, "gentle-pi.agent_model_profiles");
  assert.equal(file.version, 1);
  assert.equal(file.active, name);
  assert.deepEqual(file.profiles[name]["gentle-ai-" + role], route);
  const idx = route.model.indexOf("/");
  assert.ok(idx > 0 && idx < route.model.length - 1, "Expected provider/model");
  assert.equal(state.model?.provider, route.model.slice(0, idx));
  assert.equal(state.model?.id, route.model.slice(idx + 1));
  assert.equal(state.thinkingLevel, route.thinking);
}
