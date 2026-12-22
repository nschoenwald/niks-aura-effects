import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { settle, world } from "./world.mjs";

beforeEach(async () => {
  await settle();
  world.reset();
});

afterEach(() => assert.deepEqual(world.errors, []));

const FEATURES = {
  warding: ["necrotic", "psychic", "radiant"].map(value => ({ key: "dr", type: "add", value })),
  courage: [{ key: "ci", type: "add", value: "frightened" }],
  alacrity: [{ key: "speed", type: "add", value: "10" }]
};

/** A paladin whose Aura of Protection has the given features merged in, as setup and protection.mjs do it */
function addPaladin(name, cha, features, options = {}) {
  const paladin = world.addActor(name, { rollData: { cha }, ...options });
  const parts = features.map(id => ({
    id, name: id, description: `<h4>${id}</h4>`, changes: FEATURES[id], statuses: [],
    ...(id === "alacrity" ? { alliesOnly: true, linger: { duration: { expiry: "turnEnd" } } } : {})
  }));
  paladin.aura = world.addAura(paladin.actor, {
    name: "Protected", bestFormula: "@cha", applyToSelf: true,
    changes: [{ key: "save", type: "add", value: "@cha" }, ...features.flatMap(id => FEATURES[id])],
    flags: { parts: [{ id: "protection", base: true, description: "<h4>protection</h4>" }, ...parts] }
  });
  paladin.aura.updateSource({ description: ["protection", ...features].map(id => `<h4>${id}</h4>`).join("") });
  return paladin;
}

/** What an actor has, as effect name: values */
const getEffects = actor => Object.fromEntries(actor.effects.filter(e => e.type !== "auraeffects.aura")
  .map(e => [e.name, e._source.system.changes.map(c => `${c.key} ${c.value}`).join(", ")]));

const WARDING = "dr necrotic, dr psychic, dr radiant";

test("an ally of an Ancients and a Glory paladin gets every benefit once, with one effect per paladin", async () => {
  addPaladin("Ancients", 3, ["courage", "warding"]);
  const glory = addPaladin("Glory", 5, ["courage", "alacrity"]);
  const { actor: ally } = world.addActor("Ally", { x: 5 });
  await settle();
  assert.deepEqual(getEffects(ally), {
    "Protected (Ancients)": WARDING,
    "Protected (Glory)": "save 5, ci frightened, speed 10"
  });
  const descriptions = Object.fromEntries(ally.effects.map(e => [e.name, e.description]));
  assert.equal(descriptions["Protected (Ancients)"], "<h4>warding</h4>");
  assert.equal(descriptions["Protected (Glory)"], "<h4>protection</h4><h4>courage</h4><h4>alacrity</h4>");

  // Nothing to do while nothing changes
  world.operations = [];
  world.updateRollData(ally, { hp: 1 });
  await settle();
  assert.equal(world.operations.length, 0);

  // The other paladin takes over, in one batch
  world.move(glory.token, 50);
  await settle();
  assert.deepEqual(getEffects(ally), { "Protected (Ancients)": `save 3, ci frightened, ${WARDING}` });

  world.move(glory.token, 0);
  await settle();
  assert.deepEqual(getEffects(ally)["Protected (Glory)"], "save 5, ci frightened, speed 10");
  assert.deepEqual(getEffects(ally)["Protected (Ancients)"], WARDING);
});

test("the save bonus follows the higher Charisma", async () => {
  const ancients = addPaladin("Ancients", 3, ["warding"]);
  addPaladin("Glory", 5, ["alacrity"]);
  const { actor: ally } = world.addActor("Ally", { x: 5 });
  await settle();
  world.updateRollData(ancients.actor, { cha: 6 });
  await settle();
  assert.deepEqual(getEffects(ally), { "Protected (Ancients)": `save 6, ${WARDING}`, "Protected (Glory)": "speed 10" });
});

test("two Glory paladins: no doubled speed for allies, none from each other for themselves", async () => {
  const a = addPaladin("A", 5, ["alacrity"]);
  const b = addPaladin("B", 3, ["alacrity"]);
  const { actor: ally } = world.addActor("Ally", { x: 5 });
  await settle();
  assert.deepEqual(getEffects(ally), { "Protected (A)": "save 5, speed 10" }, "B adds nothing");
  assert.deepEqual(getEffects(a.actor), { "Protected (A)": "save 5" });
  assert.deepEqual(getEffects(b.actor), { "Protected (A)": "save 5" });
});

test("only the speed lingers, and not while another paladin gives it", async () => {
  const a = addPaladin("A", 5, ["warding", "alacrity"]);
  addPaladin("B", 3, ["alacrity"]);
  const { actor: ally, token } = world.addActor("Ally", { x: 5 });
  world.startCombat(token);
  await settle();
  world.move(a.token, 50);
  await settle();
  assert.deepEqual(getEffects(ally), { "Protected (B)": "save 3, speed 10" });
  world.move(token, 25);
  await settle();
  assert.deepEqual(getEffects(ally), { alacrity: "speed 10" });
  const [lingering] = ally.effects;
  assert.equal(lingering.description, "<h4>alacrity</h4>");
  world.move(token, 5);
  await settle();
  assert.deepEqual(getEffects(ally), { "Protected (B)": "save 3, speed 10" });
});

test("a lingering speed bonus ends when an applied effect gains the speed", async () => {
  const b = addPaladin("B", 3, []);
  const a = addPaladin("A", 5, ["alacrity"]);
  const { actor: ally, token } = world.addActor("Ally", { x: 5 });
  world.startCombat(token);
  await settle();
  world.move(a.token, 50);
  await settle();
  assert.deepEqual(getEffects(ally), { alacrity: "speed 10", "Protected (B)": "save 3" });
  const parts = a.aura.toObject().flags.auraeffects.parts;
  await b.aura.change({ system: { changes: a.aura._source.system.changes }, flags: { auraeffects: { parts } } });
  await settle();
  assert.deepEqual(getEffects(ally), { "Protected (B)": "save 3, speed 10" });
});

test("copies from before 14.12.0 and hand-made auras of the same name fit in", async () => {
  addPaladin("Auto", 3, ["warding"]);
  const manual = world.addActor("Manual", { rollData: { cha: 5 } }).actor;
  world.addAura(manual, { name: "Protected", bestFormula: "@cha", changes: [{ key: "save", type: "add", value: "@cha" }] });
  const { actor: ally } = world.addActor("Ally", { x: 5 });
  await settle();
  assert.deepEqual(getEffects(ally), { "Protected (Auto)": WARDING, Protected: "save 5" });

  // As 14.11.0 applied it: everything from one paladin, no record of parts
  const copy = ally.effects.find(e => e.name === "Protected (Auto)");
  const { appliedParts, ...flags } = copy._source.flags.auraeffects;
  copy.updateSource({
    name: "Protected", system: { changes: [{ key: "save", type: "add", value: "3" }, ...FEATURES.warding] },
    flags: { auraeffects: _replace(flags) }
  });
  world.updateRollData(ally, {});
  await settle();
  assert.ok(appliedParts);
  assert.deepEqual(getEffects(ally), { "Protected (Auto)": WARDING, Protected: "save 5" });
});
