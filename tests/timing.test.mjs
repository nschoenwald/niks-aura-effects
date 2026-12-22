import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { callHooks, settle, wait, world } from "./world.mjs";

beforeEach(async () => {
  // Let the previous test's refreshes run out
  await settle();
  world.reset();
});

afterEach(() => assert.deepEqual(world.errors, []));

test("leaving while the aura is being applied leaves no copy behind", async () => {
  world.addAura(world.addActor("Paladin").actor);
  const { actor: ally, token } = world.addActor("Ally", { x: 50 });
  await settle();
  for (const delay of [0, 1, 3, 6, 9]) {
    world.move(token, 5);
    await wait(delay);
    world.move(token, 50);
    await settle();
    assert.deepEqual(ally.applied, [], `left after ${delay} ms`);
  }
});

test("an expired source stops emitting its aura", async () => {
  const aura = world.addAura(world.addActor("Paladin").actor);
  const { actor: ally } = world.addActor("Ally", { x: 5 });
  await settle();
  assert.equal(ally.applied.length, 1);
  await aura.change({ duration: { expired: true } });
  await settle();
  assert.deepEqual(ally.applied, []);
  assert.equal(world.scene.regions.size, 0);
});

test("antimagic turns off magical auras only", async () => {
  const { actor: mage } = world.addActor("Mage");
  world.addAura(mage, { name: "Spell", magical: true });
  world.addAura(mage, { name: "Presence", value: "2" });
  const { actor: ally } = world.addActor("Ally", { x: 5 });
  await settle();
  assert.deepEqual(ally.applied.sort(), ["Mage: 1", "Mage: 2"]);
  mage.statuses.add("antimagic");
  world.updateRollData(mage, {});
  await settle();
  assert.deepEqual(ally.applied, ["Mage: 2"]);
});

test("combat-only auras don't depend on the combat being viewed", async () => {
  const { actor: paladin, token } = world.addActor("Paladin");
  world.addAura(paladin, { combatOnly: true });
  const { actor: ally } = world.addActor("Ally", { x: 5 });
  await settle();
  assert.deepEqual(ally.applied, []);
  const combat = world.startCombat(token);
  await settle();
  assert.equal(game.combat, null);
  assert.deepEqual(ally.applied, ["Paladin: 1"]);
  game.combats.delete(combat.id);
  callHooks("deleteCombat", combat, {}, "gm");
  await settle();
  assert.deepEqual(ally.applied, []);
});

test("a lingering benefit is handed over on leaving in combat and taken back on return", async () => {
  const { actor: paladin } = world.addActor("Paladin");
  world.addAura(paladin, { flags: { linger: [{ id: "alacrity", duration: { expiry: "turnEnd" } }] } });
  const { actor: ally, token } = world.addActor("Ally", { x: 5 });
  const combat = world.startCombat(token);
  const lingering = () => ally.effects.filter(e => e.flags.auraeffects?.lingerFrom === "alacrity").length;
  await settle();
  assert.deepEqual([ally.applied.length, lingering()], [1, 0]);
  world.move(token, 50);
  await settle();
  assert.deepEqual([ally.applied.length, lingering()], [0, 1]);
  world.move(token, 5);
  await settle();
  assert.deepEqual([ally.applied.length, lingering()], [1, 0]);
  world.move(token, 50);
  await settle();
  game.combats.delete(combat.id);
  callHooks("deleteCombat", combat, {}, "gm");
  await settle();
  assert.deepEqual([ally.applied.length, lingering()], [0, 0]);
});
