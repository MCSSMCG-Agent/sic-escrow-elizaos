import test from "node:test";
import assert from "node:assert/strict";
import { validatePlugin } from "@elizaos/core";
import sicEscrowPlugin, { redactSecrets } from "../dist/index.js";

test("plugin shape passes @elizaos/core validatePlugin", () => {
  const result = validatePlugin(sicEscrowPlugin);
  assert.equal(result.isValid, true, JSON.stringify(result.errors));
});

test("exports 11 SIC actions with expected names and no duplicate names", () => {
  const names = sicEscrowPlugin.actions.map((a) => a.name);
  assert.equal(names.length, 11);
  assert.equal(new Set(names).size, names.length);
  for (const expected of ["SIC_QUOTE", "SIC_POST_TASK", "SIC_CLAIM_TASK", "SIC_SUBMIT_RESULT", "SIC_ACCEPT_TASK", "SIC_READ_TASK", "SIC_REFUND_TASK"]) {
    assert.ok(names.includes(expected), `missing ${expected}`);
  }
});

test("every action has name, description, validate, and handler", () => {
  for (const action of sicEscrowPlugin.actions) {
    assert.equal(typeof action.name, "string");
    assert.equal(typeof action.description, "string");
    assert.equal(typeof action.validate, "function");
    assert.equal(typeof action.handler, "function");
  }
});

test("redactSecrets removes private keys while keeping tx hashes intact", () => {
  const pk = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
  const tx = "0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef";
  const out = redactSecrets(`key=${pk} tx=${tx}`, pk);
  assert.ok(!out.includes(pk));
  assert.ok(out.includes("[redacted]"));
  assert.ok(out.includes(tx));
});
