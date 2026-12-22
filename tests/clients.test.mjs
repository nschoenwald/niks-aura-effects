import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { api, callHooks, migrate, settle, world } from "./world.mjs";

beforeEach(async () => {
  // Let the previous test's refreshes run out
  await settle();
  world.reset();
});

afterEach(() => assert.deepEqual(world.errors, []));

test("conditions on a player's effect are checked by that player's client", async () => {
  const { actor: hero } = world.addActor("Hero");
  hero.owner = world.player;
  world.addAura(hero, { script: "actor.name === 'Friend' && !game.user.isGM // only there" });
  const { actor: friend } = world.addActor("Friend", { x: 5 });
  const { actor: other } = world.addActor("Other", { x: 5 });
  await settle();
  assert.deepEqual(friend.applied, ["Hero: 1"]);
  assert.deepEqual(other.applied, []);

  // Nobody to ask: things stay as they are
  world.player.active = false;
  world.updateRollData(hero, {});
  await settle();
  assert.deepEqual(friend.applied, ["Hero: 1"]);
  assert.deepEqual(other.applied, []);
});

test("a broken condition doesn't stop other auras", async () => {
  const { actor: paladin } = world.addActor("Paladin");
  world.addAura(paladin, { name: "Broken", script: "noSuchFunction()" });
  world.addAura(paladin, { name: "Broken radius", distanceFormula: "no formula" });
  world.addAura(paladin, { name: "Fine", value: "2" });
  const { actor: ally } = world.addActor("Ally", { x: 5 });
  await settle();
  assert.deepEqual(ally.applied, ["Paladin: 2"]);
  assert.ok(world.errors.length && world.errors.every(e => e === "AURAEFFECTS.Errors.ScriptError"));
  world.errors = [];
});

test("a character keeps to its home scene and loses auras once a player leaves the other one", async () => {
  const { actor: hero } = world.addActor("Hero", { x: 0 });
  hero.owner = world.player;
  const other = world.addScene("other");
  world.addAura(world.addActor("Totem", { scene: other }).actor);
  world.addToken(other, hero);
  world.player.viewedScene = "other";
  callHooks("updateScene", world.scene, { active: true }, {}, "gm");
  await settle();
  await settle();
  assert.deepEqual(hero.applied, ["Totem: 1"]);
  world.player.active = false;
  callHooks("userConnected", world.player, false);
  await settle();
  await settle();
  assert.deepEqual(hero.applied, []);
});

test("while the GM doesn't see the move, the mover's client reports its end", async () => {
  world.addAura(world.addActor("Paladin").actor);
  const { actor: hero, token } = world.addActor("Hero", { x: 50 });
  await settle();
  world.move(token, 5, world.player);
  await settle();
  assert.deepEqual(hero.applied, [], "still moving on the player's screen");
  await CONFIG.queries["auraeffects.tokenArrived"]({ tokenUuid: token.uuid }, { user: world.player });
  await settle();
  assert.deepEqual(hero.applied, ["Paladin: 1"]);

  world.move(token, 50, world.player);
  world.player.active = false;
  callHooks("userConnected", world.player, false);
  await settle();
  assert.deepEqual(hero.applied, [], "not waiting for someone who left");
});

test("only the active GM changes anything; without one the user is warned once", async () => {
  world.gm.active = false;
  game.user = world.player;
  const { actor: hero } = world.addActor("Hero");
  world.addAura(hero);
  world.addAura(hero);
  world.addActor("Ally", { x: 5 });
  await settle();
  assert.equal(world.operations.length, 0);
  assert.deepEqual(world.warnings, ["AURAEFFECTS.NoActiveGM"]);
});

test("the Active Auras migration keeps the effect's changes", async () => {
  const { actor } = world.addActor("Old");
  const [effect] = actor.createEffects([{
    name: "Old aura", system: { changes: [{ key: "system.bonus", type: "add", value: "3" }] },
    flags: { ActiveAuras: { isAura: true, radius: "10", aura: "Allies" } }
  }]);
  actor.updateEmbeddedDocuments = async (type, updates) => updates.forEach(({ _id, ...update }) => actor.effects.get(_id).updateSource(update));
  await api.migrateActiveAuras();
  assert.equal(effect._source.type, "auraeffects.aura");
  assert.equal(effect._source.system.distanceFormula, "10");
  assert.deepEqual(effect._source.system.changes.map(c => [c.key, c.value]), [["system.bonus", "3"]]);
});

test("Region Display Tweaks settings reach the region from the flags and from the old place", async () => {
  const id = "region-display-tweaks";
  const values = { alpha: 0.8, enableEdge: true, hideFill: false, band: 30 };
  const { actor, token } = world.addActor("Paladin");
  const old = world.addAura(actor, { name: "Old", regionDisplay: values });
  world.addAura(actor, { name: "New", flags: { regionFlags: { [id]: { alpha: 0.2 } } } });
  world.addAura(actor, { name: "None" });
  await settle();
  const flags = () => Object.fromEntries(Array.from(token.attachments.regions, r => [r.data.name, r.flags[id]]));
  assert.deepEqual(flags(), { Old: values, New: { alpha: 0.2 }, None: undefined });

  actor.updateEmbeddedDocuments = async (type, updates) => updates.forEach(({ _id, ...update }) => actor.effects.get(_id).updateSource(update));
  world.set("migrationVersion", "14.11.0");
  await migrate();
  assert.equal(old._source.system.regionDisplay, null);
  assert.deepEqual(old._source.flags.auraeffects.regionFlags[id], values);
});

test("the sheet's Region Display Tweaks fields write to the flags and show old settings", async () => {
  const { default: SheetMixin } = await import("../scripts/AuraActiveEffectSheet.mjs");
  const aura = world.addAura(world.addActor("Paladin").actor, { regionDisplay: { alpha: 0.8, enableEdge: true, hideFill: false, band: 30 } });
  class Config {
    static PARTS = { header: {}, footer: {} };
    static TABS = { sheet: { tabs: [] } };
    document = aura;
    async _preparePartContext(id, context) { return context; }
  }
  const sheet = new (SheetMixin(Config))();
  assert.equal((await sheet._preparePartContext("aura", {})).regionDisplay, null, "only with the module active");
  game.modules.set("region-display-tweaks", { active: true });
  const { regionDisplay } = await sheet._preparePartContext("aura", {});
  game.modules.delete("region-display-tweaks");
  const path = "flags.auraeffects.regionFlags.region-display-tweaks";
  assert.deepEqual(regionDisplay.map(f => [f.field.fieldPath, f.value]), [
    [`${path}.alpha`, 0.8], [`${path}.enableEdge`, true], [`${path}.hideFill`, false], [`${path}.band`, 30]
  ]);
});
