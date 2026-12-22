import assert from "node:assert/strict";
import { test } from "node:test";
import { world } from "./world.mjs";
import { AUTO_AURAS, getAutoAuraFeature } from "../scripts/systems/dnd5e/rules.mjs";
import { configureAutoAuras, onPreCreateItem } from "../scripts/systems/dnd5e/setup.mjs";

const { mergeObject, deepClone } = foundry.utils;

class TestItem extends Item {
  constructor(identifier, data, parent) {
    super();
    this.id = foundry.utils.randomID();
    this.data = { _id: this.id, name: identifier, type: "feat", system: {}, effects: [], ...data };
    Object.assign(this, { identifier, parent, type: this.data.type });
  }
  toObject() { return deepClone(this.data); }
  updateSource(changes) { mergeObject(this.data, changes); }
}

/** Add an item the way Foundry does: the hook changes it before it is part of the actor */
function addItem(actor, identifier, data) {
  const item = new TestItem(identifier, data, actor);
  onPreCreateItem(item, {}, {}, game.user.id);
  actor.items.add(item);
  return item;
}

function getPaladin() {
  world.reset();
  game.system.id = "dnd5e";
  world.set("paladinAuras", true);
  return world.addActor("Paladin").actor;
}

test("rules are only found for their own identifiers and item types", () => {
  assert.equal(getAutoAuraFeature({ identifier: "aura-of-protection", type: "feat" }), "aura-of-protection");
  assert.equal(getAutoAuraFeature({ identifier: "aura-of-protection", type: "spell" }), null);
  assert.equal(getAutoAuraFeature({ identifier: "constructor", type: "feat" }), null);
  for (const rule of Object.values(AUTO_AURAS)) assert.ok(rule.effects.length);
});

const PHB_ALACRITY = {
  _id: "alacrityPhb00000", name: "Alacrity", type: "base", transfer: true, statuses: [], flags: {},
  system: { changes: [{ key: "system.attributes.movement.bonus", type: "add", value: 10 }] }
};
const getPart = (item, id) => item.data.effects[0].flags.auraeffects.parts.find(p => p.id === id);

test("Aura of Protection becomes an aura and takes in the other features as parts", async () => {
  const actor = getPaladin();
  addItem(actor, "aura-of-courage");
  addItem(actor, "aura-of-alacrity", { effects: [structuredClone(PHB_ALACRITY)] });
  const protection = addItem(actor, "aura-of-protection");
  const [aura] = protection.data.effects;
  assert.equal(aura.type, "auraeffects.aura");
  assert.equal(aura.system.distanceFormula, "max(10, @scale.paladin.aura)");
  assert.deepEqual(aura.system.changes.map(c => c.key),
    ["system.bonuses.abilities.save", "system.traits.ci.value", "system.attributes.movement.bonus"]);
  assert.deepEqual(aura.flags.auraeffects.parts.map(p => p.id), ["aura-of-protection", "aura-of-courage", "aura-of-alacrity"]);
  assert.equal(getPart(protection, "aura-of-alacrity").alliesOnly, true);
  assert.deepEqual(getPart(protection, "aura-of-alacrity").linger, { duration: { expiry: "targetEnd" } });
  const before = JSON.stringify(actor.items.contents.map(i => i.data));
  assert.deepEqual(await configureAutoAuras(actor), [], "a second run changes nothing");
  assert.equal(JSON.stringify(actor.items.contents.map(i => i.data)), before);
});

test("the paladin's own Alacrity effect stays, whichever version set it up", () => {
  const own = flags => ({ ...structuredClone(PHB_ALACRITY), flags });
  const versions = {
    new: [own({})],
    "14.10.0": [{ ...own({ auraeffects: { paladinAura: "aura-of-alacrity" } }), transfer: false }],
    "14.11.0": [own({}), {
      _id: "alacrityAura0000", name: "Aura of Alacrity", type: "auraeffects.aura", transfer: true, statuses: [],
      system: { changes: [{ key: "system.attributes.movement.bonus", type: "add", value: "10" }], distanceFormula: "30", script: "true" },
      flags: { auraeffects: { paladinAura: "aura-of-alacrity", originalType: "base", linger: [{ id: "aura-of-alacrity" }] } }
    }]
  };
  for (const [version, effects] of Object.entries(versions)) {
    const { data } = addItem(getPaladin(), "aura-of-alacrity", { effects });
    assert.equal(data.effects.length, 2, version);
    const [phb, allies] = data.effects;
    assert.deepEqual([phb.type, phb.transfer, phb.flags.auraeffects?.paladinAura], ["base", true, undefined], version);
    assert.deepEqual([allies.type, allies.transfer, allies.flags.auraeffects.alliesOnly], ["base", false, true], version);
    assert.equal("script" in allies.system, false, version);
    assert.equal(allies.flags.auraeffects.linger, undefined, version);
  }
});

test("a spell's aura is linked to the activity casting it", () => {
  const activities = { cast: { type: "utility", activation: { type: "action" }, effects: [] } };
  const { data } = addItem(getPaladin(), "aura-of-life", { type: "spell", system: { activities } });
  assert.equal(data.effects[0].type, "auraeffects.aura");
  assert.equal(data.effects[0].transfer, false);
  assert.deepEqual(data["system.activities.cast.effects"] ?? data.system.activities.cast.effects, [{ _id: data.effects[0]._id }]);
});
