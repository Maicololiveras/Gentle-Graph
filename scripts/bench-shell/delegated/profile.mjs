import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

export const roles = ["explore", "worker", "verify"];
const name = "abc-delegated";
const route = {model: "openai-codex/gpt-6.2-sol", thinking: "high"};

export function provisionProfile(home) {
  const routes = Object.fromEntries(roles.map(role => ["gentle-ai-" + role, route]));
  fs.mkdirSync(home, {recursive: true});
  fs.writeFileSync(path.join(home, "profiles.json"), JSON.stringify({
    kind: "gentle-pi.agent_model_profiles", version: 1, active: name, profiles: {[name]: routes}
  }));
}

export function verifyChild(home, role, state) {
  const file = JSON.parse(fs.readFileSync(path.join(home, "profiles.json"), "utf8"));
  assert.equal(file.kind, "gentle-pi.agent_model_profiles");
  assert.equal(file.version, 1);
  assert.equal(file.active, name);
  assert.deepEqual(file.profiles[name]["gentle-ai-" + role], route);
  assert.equal(state.model?.provider, "openai-codex");
  assert.equal(state.model?.id, "gpt-6.2-sol");
  assert.equal(state.thinkingLevel, "high");
}
