import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { settle, world } from "./world.mjs";

beforeEach(async () => {
  // Let the previous test's refreshes run out
  await settle();
  world.reset();
});

afterEach(() => assert.deepEqual(world.errors, []));

test("an aura is applied on entering and removed on leaving", async () => {
  const { actor: paladin } = world.addActor("Paladin");
  world.addAura(paladin);
  const { actor: ally, token } = world.addActor("Ally", { x: 50 });
  await settle();
  assert.deepEqual(ally.applied, []);
  world.move(token, 5);
  await settle();
  assert.deepEqual(ally.applied, ["Paladin: 1"]);
  assert.deepEqual(paladin.applied, [], "not applied to the source");
  world.move(token, 50);
  await settle();
  assert.deepEqual(ally.applied, []);
});

test("copies follow the source actor's data, and are otherwise left alone", async () => {
  const { actor: paladin } = world.addActor("Paladin", { rollData: { cha: 3 } });
  world.addAura(paladin, { value: "@cha", bestFormula: "@cha" });
  const { actor: ally } = world.addActor("Ally", { x: 5 });
  await settle();
  assert.deepEqual(ally.applied, ["Paladin: 3"]);
  world.updateRollData(paladin, { cha: 5 });
  await settle();
  assert.deepEqual(ally.applied, ["Paladin: 5"]);
  const [copy] = ally.effects;
  assert.equal(copy.flags.auraeffects.bestValue, 5);

  copy.updateSource({ disabled: true });
  world.operations = [];
  world.updateRollData(paladin, { cha: 5, hp: 1 });
  await settle();
  assert.equal(world.operations.length, 0, "nothing to do");
  assert.equal(copy.disabled, true);
});

test("editing an aura updates its copies and its region", async () => {
  const { actor: paladin, token } = world.addActor("Paladin");
  const aura = world.addAura(paladin);
  const { actor: ally } = world.addActor("Ally", { x: 5 });
  await settle();
  await aura.change({ name: "Renamed", system: { distanceFormula: "20" } });
  await settle();
  assert.equal(ally.effects.contents[0].name, "Renamed");
  assert.equal(Array.from(token.attachments.regions)[0].radius, 20);
  await aura.change({ disabled: true });
  await settle();
  assert.deepEqual(ally.applied, []);
  assert.equal(world.scene.regions.size, 0);
});

test("a source changing disposition loses its allies and gets them back", async () => {
  const { actor: paladin, token } = world.addActor("Paladin");
  world.addAura(paladin);
  const { actor: ally } = world.addActor("Ally", { x: 5 });
  await settle();
  world.updateToken(token, { disposition: -1 });
  await settle();
  assert.deepEqual(ally.applied, []);
  world.updateToken(token, { disposition: 1 });
  await settle();
  assert.deepEqual(ally.applied, ["Paladin: 1"]);
});
