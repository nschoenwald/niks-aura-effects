/*
 * A small Foundry world for the tests: Foundry's own common code (utils, data models, the ActiveEffect document)
 * with stand-ins for the client. Tokens live on a line, auras reach a distance along it, and changes take a moment to
 * reach the "server", then fire the same hooks as Foundry.
 *
 * Needs a Foundry VTT V14 build: FOUNDRY_PATH, or the newest FoundryVTT-Node-14.* folder next to the repository.
 */
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function findFoundry() {
  if (process.env.FOUNDRY_PATH) return process.env.FOUNDRY_PATH;
  const parent = path.dirname(root);
  const build = name => Number(name.split(".").at(-1));
  const [newest] = readdirSync(parent).filter(n => /^FoundryVTT-Node-14\.\d+$/.test(n)).sort((a, b) => build(b) - build(a));
  if (!newest || !existsSync(path.join(parent, newest, "common"))) throw new Error("No Foundry VTT V14 build found, set FOUNDRY_PATH");
  return path.join(parent, newest);
}

const foundryPath = findFoundry();
const load = file => import(pathToFileURL(path.join(foundryPath, "common", file)));
await load("primitives/_module.mjs");
const CONST = await load("constants.mjs");
const [utils, data, abstract, documents, packages] = await Promise.all(
  ["utils", "data", "abstract", "documents", "packages"].map(d => load(`${d}/_module.mjs`)));

export const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

/** Longer than a refresh takes to start and finish */
export const settle = () => wait(400);

const LATENCY = 5;
const hooks = {};
const once = {};
export const callHooks = (name, ...args) => (hooks[name] ?? []).forEach(fn => fn(...args));

class Docs extends Map {
  get contents() { return Array.from(this.values()); }
  [Symbol.iterator]() { return this.values(); }
  filter(fn) { return this.contents.filter(fn); }
  find(fn) { return this.contents.find(fn); }
  some(fn) { return this.contents.some(fn); }
  map(fn) { return this.contents.map(fn); }
  add(doc) { this.set(doc.id, doc); return doc; }
}

class DocSet extends Set {
  filter(fn) { return new DocSet(Array.from(this).filter(fn)); }
  some(fn) { return Array.from(this).some(fn); }
}

// Node stays open as long as a port listens
const { MessageChannel: NodeMessageChannel } = globalThis;
globalThis.MessageChannel = class extends NodeMessageChannel {
  constructor() {
    super();
    const { port1 } = this;
    Object.defineProperty(this, "port1", { value: { set onmessage(fn) { port1.onmessage = fn; port1.unref(); } } });
  }
};

/* -------------------------------------------- */
/*  Globals                                     */
/* -------------------------------------------- */

Object.assign(globalThis, {
  CONST,
  _loc: key => key,
  _del: new data.operators.ForcedDeletion(),
  _replace: value => new data.operators.ForcedReplacement(value),
  Hooks: {
    on: (name, fn) => (hooks[name] ??= []).push(fn),
    once: (name, fn) => (once[name] = fn),
    callAll: callHooks
  },
  ui: { notifications: { warn: message => world.warnings.push(message), info: () => ({ remove() {} }), success() {} } },
  document: { hidden: false },
  canvas: { scene: null },
  Item: class Item {},
  TokenDocument: class {},
  Roll: class {
    constructor(formula, rollData) { this.formula = Roll.replaceFormulaData(formula, rollData); }
    evaluateSync() {
      if (!/^[\d\s+\-*/(),.maxin]*$/.test(this.formula)) throw new Error("Unresolved formula");
      return { total: Function("max", "min", `return ${this.formula}`)(Math.max, Math.min) };
    }
    static replaceFormulaData(formula, rollData) {
      return formula.replace(/@([\w.]+)/g, (match, key) => utils.getProperty(rollData ?? {}, key) ?? match);
    }
  }
});

/* -------------------------------------------- */
/*  Documents                                   */
/* -------------------------------------------- */

globalThis.ActiveEffect = class ActiveEffect extends documents.BaseActiveEffect {
  static get implementation() { return ActiveEffect; }
  static getEffectStart(combat) { return { combat: combat?.id ?? null, time: 0 }; }
  get uuid() { return `${this.parent.uuid}.ActiveEffect.${this.id}`; }
  get actor() { return this.parent; }
  get target() { return this.parent; }
  get isSuppressed() { return !!(this.system.isSuppressed ?? this.duration.expired); }
  get modifiesActor() { return !this.disabled && !this.isSuppressed; }
  get isOwner() { return this.testUserPermission(game.user, "OWNER"); }
  testUserPermission(user) { return this.parent.testUserPermission(user); }
};

globalThis.Actor = class Actor extends abstract.DataModel {
  static defineSchema() {
    return { _id: new data.fields.DocumentIdField(), name: new data.fields.StringField() };
  }
  static getCollectionName() { return "effects"; }
  effects = new Docs();
  items = new Docs();
  owner = null;
  rollData = {};
  documentName = "Actor";
  statuses = new Set();
  get id() { return this._id; }
  get uuid() { return `Actor.${this.id}`; }
  get isToken() { return false; }
  allApplicableEffects() { return this.effects.values(); }
  getRollData() { return this.rollData; }
  testUserPermission(user) { return user.isGM || (this.owner === user); }
  getDependentTokens({ scenes } = {}) { return (scenes ?? game.scenes.contents).flatMap(s => s.tokens.filter(t => t.actor === this)); }

  /** The applied copies, as "source actor: value of the first change" */
  get applied() {
    return this.effects.filter(e => e.flags.auraeffects?.fromAura)
      .map(e => `${fromUuidSync(e.flags.auraeffects.fromAura)?.actor.name}: ${e.system.changes[0]?.value}`);
  }
};

class User {
  constructor(id, isGM) { Object.assign(this, { id, name: id, isGM, active: true, viewedScene: null, character: null, role: isGM ? 4 : 1 }); }
  get isSelf() { return game.user === this; }
  get isActiveGM() { return game.users.activeGM === this; }
  hasPermission() { return true; }
  async query(name, queryData) {
    world.queries.push({ to: this.id, name, data: queryData });
    const from = game.user;
    await wait(LATENCY);
    // The handler runs on the other user's client
    game.user = this;
    try {
      return CONFIG.queries[name](structuredClone(queryData), { user: from });
    } finally {
      game.user = from;
    }
  }
}

class Region {
  constructor(regionData, scene) {
    this.id = utils.randomID();
    this.parent = scene;
    this.data = structuredClone(regionData);
    this.tokens = new DocSet();
    this.attachment = { token: scene.tokens.get(regionData.attachment.token) };
  }
  get flags() { return this.data.flags; }
  get radius() { return this.data.shapes[0].radius; }
  getFlag(scope, key) { return this.flags[scope]?.[key]; }
  updateSource(changes) { return utils.diffObject(this.data, utils.mergeObject(utils.deepClone(this.data), changes)); }
}

class Token {
  constructor(scene, actor, x, disposition) {
    Object.assign(this, { id: `token${actor.name}`, parent: scene, actor, actorId: actor.id, actorLink: true, x, disposition, hidden: false, level: "ground" });
    this.name = actor.name;
    this.uuid = `${scene.uuid}.Token.${this.id}`;
    this.regions = new DocSet();
    this.attachments = { regions: new DocSet() };
    this.rendered = false;
  }
  get _source() { return { x: this.x, y: 0, elevation: 0, width: 1, height: 1, depth: 1, shape: 0 }; }
  testInsideRegion(region) { return Math.abs(this.x - region.attachment.token.x) <= region.radius; }
}

/** Core's bookkeeping of which tokens are in which regions, and the hook it leads to */
function updateMembership(scene, userId, changes = new Map()) {
  for (const token of scene.tokens) {
    const prior = Array.from(token.regions);
    const current = scene.regions.filter(r => token.testInsideRegion(r));
    const isChanged = (prior.length !== current.length) || prior.some(r => !current.includes(r));
    if (!isChanged && !changes.has(token)) continue;
    for (const region of prior) region.tokens.delete(token);
    token.regions = new DocSet(current);
    for (const region of current) region.tokens.add(token);
    callHooks("updateToken", token, changes.get(token) ?? {}, isChanged ? { _priorRegions: { [token.id]: prior.map(r => r.id) } } : {}, userId);
  }
}

async function modifyBatch(operations) {
  await wait(LATENCY);
  world.operations.push(...operations);
  const userId = game.user.id;
  const scenes = new Set();
  for (const { action, documentName, parent, ids, data: creations, updates } of operations) {
    if (documentName === "Region") {
      scenes.add(parent);
      for (const id of ids ?? []) {
        const region = parent.regions.get(id);
        parent.regions.delete(id);
        region.attachment.token?.attachments.regions.delete(region);
        callHooks("deleteRegion", region, {}, userId);
      }
      for (const creation of creations ?? []) {
        const region = parent.regions.add(new Region(creation, parent));
        region.attachment.token.attachments.regions.add(region);
      }
      for (const { _id, ...update } of updates ?? []) utils.mergeObject(parent.regions.get(_id).data, update);
      continue;
    }
    if (action === "delete") await parent.deleteEffects(ids);
    if (action === "create") await parent.createEffects(creations);
    if (action === "update") for (const { _id, ...update } of updates) await parent.effects.get(_id).change(update);
  }
  for (const scene of scenes) updateMembership(scene, userId);
}

Object.assign(Actor.prototype, {
  createEffects(creations) {
    return creations.map(creation => {
      const effect = new ActiveEffect({ ...creation, _id: utils.randomID() }, { parent: this });
      this.effects.set(effect.id, effect);
      callHooks("createActiveEffect", effect, {}, game.user.id);
      return effect;
    });
  },
  deleteEffects(ids) {
    for (const id of ids) {
      const effect = this.effects.get(id);
      if (!effect) throw new Error(`ActiveEffect ${id} does not exist`);
      this.effects.delete(id);
      callHooks("deleteActiveEffect", effect, {}, game.user.id);
    }
  }
});
ActiveEffect.prototype.change = function(update) {
  const diff = this.updateSource(update);
  if (!utils.isEmpty(diff)) callHooks("updateActiveEffect", this, diff, {}, game.user.id);
};

/* -------------------------------------------- */
/*  The world                                   */
/* -------------------------------------------- */

const gm = new User("gm", true);
const player = new User("player", false);
const users = new Docs([[gm.id, gm], [player.id, player]]);
Object.defineProperty(users, "activeGM", { get: () => users.find(u => u.active && u.isGM) ?? null });
users.getDesignatedUser = fn => users.find(fn) ?? null;

globalThis.CONFIG = {
  DatabaseBackend: { getFlagScopes: () => ["auraeffects", "ActiveAuras"] },
  queries: {},
  ActiveEffect: { documentClass: ActiveEffect, dataModels: { base: data.ActiveEffectTypeDataModel }, sheetClasses: { base: {} } }
};
/** The system's model for effects: D&D 5e's has this field, which its antimagic rule checks */
class SystemEffectData extends data.ActiveEffectTypeDataModel {
  static defineSchema() {
    return { ...super.defineSchema(), magical: new data.fields.BooleanField() };
  }
}
CONFIG.ActiveEffect.dataModels.base = SystemEffectData;

class TokenLayer { _confirmDeleteKey() {} }
globalThis.foundry = {
  utils, data, abstract, packages,
  documents: { ...documents, modifyBatch },
  canvas: { layers: { TokenLayer } }
};
const settings = new Map();
globalThis.game = {
  release: { version: "14.371", generation: 14, build: 371 },
  version: "14.371",
  system: { id: "test", version: "1.0.0", documentTypes: { Actor: { base: {} }, ActiveEffect: { base: {} } } },
  model: { Actor: { base: {} }, ActiveEffect: { base: {}, "auraeffects.aura": {} } },
  // A module type is only valid while its module is there
  modules: new Map([["auraeffects", { active: true, documentTypes: { ActiveEffect: { aura: {} } } }]]),
  packs: new Docs(),
  users, user: gm,
  settings: {
    register: (module, key, config) => settings.set(key, config.default),
    get: (module, key) => settings.get(key),
    set: (module, key, value) => settings.set(key, value),
    storage: new Map([["world", []]])
  }
};
globalThis.fromUuidSync = uuid => {
  const [, actorId, , effectId] = uuid?.startsWith("Actor.") ? uuid.split(".") : [];
  const actor = game.actors.get(actorId);
  if (actor) return (effectId ? actor.effects.get(effectId) : actor) ?? null;
  return game.scenes.contents.flatMap(s => s.tokens.contents).find(t => t.uuid === uuid) ?? null;
};

// Errors the module logs instead of throwing: every test ends by checking that there are none
console.error = (...args) => world.errors.push(args.map(a => a?.stack ?? String(a)).join(" "));

export const world = {
  gm, player,
  errors: [],
  warnings: [],
  queries: [],
  operations: [],
  set: (key, value) => settings.set(key, value),

  /** Start over with one active scene */
  reset() {
    Object.assign(this, { errors: [], warnings: [], queries: [], operations: [] });
    Object.assign(game, { scenes: new Docs(), actors: new Docs(), items: new Docs(), combats: new Docs(), combat: null, user: gm });
    Object.assign(gm, { active: true });
    Object.assign(player, { active: true, viewedScene: null, character: null });
    for (const key of ["preferLatest", "ignoreElevation"]) settings.set(key, false);
    globalThis.document.hidden = false;
    this.scene = this.addScene("main");
    game.scenes.active = this.scene;
  },
  addScene(id) {
    return game.scenes.add({
      id, uuid: `Scene.${id}`, tokens: new Docs(), regions: new Docs(),
      dimensions: { distancePixels: 1 }, grid: { distance: 5 }
    });
  },
  addActor(name, { x = 0, disposition = 1, rollData = {}, scene = this.scene } = {}) {
    const actor = game.actors.add(new Actor({ _id: utils.randomID(), name }));
    actor.rollData = rollData;
    const token = scene.tokens.add(new Token(scene, actor, x, disposition));
    callHooks("createToken", token, {}, game.user.id);
    return { actor, token };
  },
  /** Another token of an actor, on another scene */
  addToken(scene, actor, x = 0) {
    return scene.tokens.add(new Token(scene, actor, x, 1));
  },
  addAura(actor, { name = "Aura", value = "1", flags = {}, ...system } = {}) {
    const [aura] = actor.createEffects([{
      name, type: "auraeffects.aura", flags: { auraeffects: flags },
      system: {
        distanceFormula: "10", collisionType: "", disposition: 1, applyToSelf: false, evaluatePreApply: true,
        changes: [{ key: "system.bonus", type: "add", value }], ...system
      }
    }]);
    return aura;
  },
  move(token, x, user = game.user) {
    token.x = x;
    updateMembership(token.parent, user.id, new Map([[token, { x }]]));
  },
  updateToken(token, changes) {
    Object.assign(token, changes);
    callHooks("updateToken", token, changes, {}, game.user.id);
  },
  updateRollData(actor, rollData) {
    actor.rollData = rollData;
    callHooks("updateActor", actor, {}, {}, game.user.id);
  },
  startCombat(...tokens) {
    const combat = { id: utils.randomID(), started: true, combatants: new Docs() };
    combat.getCombatantsByActor = actor => combat.combatants.filter(c => c.actor === actor);
    for (const token of tokens) {
      combat.combatants.add({ id: token.id, tokenId: token.id, sceneId: token.parent.id, token, actor: token.actor });
    }
    game.combats.add(combat);
    for (const combatant of combat.combatants) callHooks("createCombatant", combatant, {}, game.user.id);
    return combat;
  },
  nextTurn(combat) {
    callHooks("updateCombat", combat, { turn: 1 }, {}, game.user.id);
  }
};

world.reset();
const module = file => import(pathToFileURL(path.join(root, "scripts", file)));
await module("auras.mjs");
once.init();
export const { api } = await module("api.mjs");
export const { migrate } = await module("migrations.mjs");
