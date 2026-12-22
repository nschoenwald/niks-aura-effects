import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { settle, world } from "./world.mjs";

beforeEach(async () => {
  // Let the previous test's refreshes run out
  await settle();
  world.reset();
});

afterEach(() => assert.deepEqual(world.errors, []));

test("the best of several auras applies, also when their order changes", async () => {
  const a = world.addActor("A", { rollData: { cha: 3 } }).actor;
  const b = world.addActor("B", { rollData: { cha: 4 } }).actor;
  for (const actor of [a, b]) world.addAura(actor, { value: "@cha", bestFormula: "@cha" });
  const { actor: ally } = world.addActor("Ally", { x: 5 });
  await settle();
  assert.deepEqual(ally.applied, ["B: 4"]);
  world.updateRollData(b, { cha: 1 });
  await settle();
  assert.deepEqual(ally.applied, ["A: 3"]);
});

for (const preferLatest of [false, true]) {
  test(`tied auras don't swap every turn (preferLatest: ${preferLatest})`, async () => {
    world.set("preferLatest", preferLatest);
    const tokens = ["A", "B"].map(name => {
      const { actor, token } = world.addActor(name);
      world.addAura(actor, { script: "true" });
      return token;
    });
    const { actor: ally, token } = world.addActor("Ally", { x: 5 });
    const combat = world.startCombat(...tokens, token);
    await settle();
    const before = ally.applied;
    assert.equal(before.length, 1);
    world.operations = [];
    world.queries = [];
    for (let i = 0; i < 3; i++) {
      world.nextTurn(combat);
      await settle();
    }
    assert.deepEqual(ally.applied, before);
    assert.equal(world.operations.length + world.queries.length, 0);
  });
}

test("with \"Prefer Most Recent Aura\", a tied aura replaces the applied one on entering", async () => {
  for (const preferLatest of [false, true]) {
    world.reset();
    world.set("preferLatest", preferLatest);
    world.addAura(world.addActor("A", { x: 0 }).actor);
    world.addAura(world.addActor("B", { x: 15 }).actor);
    const { actor: ally, token } = world.addActor("Ally", { x: 0 });
    await settle();
    assert.deepEqual(ally.applied, ["A: 1"]);
    world.move(token, 8);
    await settle();
    assert.deepEqual(ally.applied, [preferLatest ? "B: 1" : "A: 1"]);
  }
});

test("stacking auras all apply", async () => {
  for (const name of ["A", "B"]) world.addAura(world.addActor(name).actor, { canStack: true });
  const { actor: ally } = world.addActor("Ally", { x: 5 });
  await settle();
  assert.deepEqual(ally.applied.sort(), ["A: 1", "B: 1"]);
});
