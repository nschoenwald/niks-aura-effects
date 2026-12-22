/* global MessageChannel */
/** @import { ActiveEffect, Actor, Scene, TokenDocument } from "@client/documents/_module.mjs" */

// Short-lived results of scene lookups, see memoize()
const memo = new Map();

// Clears them. A message arrives as a task of its own like a timer does, but browsers don't delay it in hidden tabs.
const memoReset = new MessageChannel();
memoReset.port1.onmessage = () => memo.clear();

/**
 * Remember the result of a lookup until the current task ends. Aura handlers ask the same questions (which scenes are
 * live, which scene is an actor's home) once per token in loops, while the answers only change between tasks: user
 * activity, scene activation and token changes all arrive as separate socket messages.
 * @param {string} key
 * @param {Function} fn
 * @returns {*}
 */
function memoize(key, fn) {
  if (memo.has(key)) return memo.get(key);
  if (!memo.size) memoReset.port2.postMessage(null);
  const value = fn();
  memo.set(key, value);
  return value;
}

/**
 * Evaluate a formula synchronously, without throwing: dice and unknown terms don't stop it, and a formula which
 * can't be parsed gives the fallback (with a console warning)
 * @param {string} formula
 * @param {object} [rollData]
 * @param {number} [fallback=0]
 * @returns {number}
 */
export function evaluateFormula(formula, rollData, fallback = 0) {
  try {
    const total = new Roll(formula, rollData).evaluateSync({ strict: false }).total;
    return Number.isFinite(total) ? total : fallback;
  } catch (err) {
    console.warn(`Aura Effects | Could not evaluate the formula "${formula}"`, err);
    return fallback;
  }
}

/**
 * Get the relationship between two tokens' dispositions: 1 if allied, -1 if opposed, 0 if either is neutral.
 * Secret tokens count as hostile.
 * @param {TokenDocument} tokenA
 * @param {TokenDocument} tokenB
 * @returns {number}
 */
export function getDispositionRelation(tokenA, tokenB) {
  const { SECRET, HOSTILE } = CONST.TOKEN_DISPOSITIONS;
  const normalize = d => (d === SECRET) ? HOSTILE : d;
  return Math.sign(normalize(tokenA.disposition) * normalize(tokenB.disposition));
}

/**
 * Get the scenes on which play currently happens: the active scene, then every scene a connected player is viewing.
 * Viewed scenes are tracked from user activity, which every client receives.
 * @returns {Scene[]}
 */
export function getLiveScenes() {
  return memoize("liveScenes", () => {
    const ids = new Set();
    if (game.scenes?.active) ids.add(game.scenes.active.id);
    for (const user of game.users ?? []) {
      if (user.active && !user.isGM && user.viewedScene) ids.add(user.viewedScene);
    }
    return Array.from(ids, id => game.scenes.get(id)).filter(Boolean);
  });
}

/**
 * Get the scene whose auras a world actor's applied auras follow. Applied auras live on the actor and so show on every
 * scene, which means only one scene may decide them: of the live scenes holding a linked token of the actor, the one
 * a connected owning player is viewing, else the first (the active scene if it qualifies).
 * @param {Actor} actor   A world actor
 * @returns {Scene|null}
 */
export function getHomeScene(actor) {
  return memoize(`homeScene.${actor.id}`, () => findHomeScene(actor));
}

/**
 * Find the home scene of a world actor, see getHomeScene
 * @param {Actor} actor
 * @returns {Scene|null}
 */
function findHomeScene(actor) {
  const candidates = getLiveScenes().filter(s => s.tokens.some(t => t.actorLink && (t.actorId === actor.id)));
  if (candidates.length < 2) return candidates[0] ?? null;
  const viewed = game.users.find(u => u.active && !u.isGM && actor.testUserPermission(u, "OWNER")
    && candidates.some(s => s.id === u.viewedScene))?.viewedScene;
  return candidates.find(s => s.id === viewed) ?? candidates[0];
}

/**
 * Get the tokens which represent an actor on the live scenes and on the scene this client is viewing (active scene
 * first). Unlike Actor#getActiveTokens, this doesn't depend solely on which scene the current user happens to view.
 * @param {Actor} actor
 * @returns {TokenDocument[]}
 */
export function getActorTokens(actor) {
  if (!actor) return [];
  if (actor.isToken) return actor.token?.parent ? [actor.token] : [];
  // Remembered until the current task ends: the source aura's isSuppressed getter asks on every data preparation
  return memoize(`actorTokens.${actor.uuid}`, () => {
    const scenes = Array.from(new Set([...getLiveScenes(), canvas?.scene].filter(Boolean)));
    if (!scenes.length) return [];
    return actor.getDependentTokens({ scenes, concreteOnly: true });
  });
}

/**
 * Get all active (enabled & unsuppressed) "source" aura effects on a given actor
 * @param {Actor} actor               The actor to check
 * @param {TokenDocument} [token]     The emitting token, if suppression should be checked for that token
 * @returns {ActiveEffect[]}          The active aura effects
 */
export function getActiveAuraEffects(actor, token) {
  const activeAuras = [];
  for (const effect of actor?.allApplicableEffects() ?? []) {
    if (effect.type !== "auraeffects.aura") continue;
    const suppressed = token ? effect.system.isSuppressedFor(token) : effect.isSuppressed;
    if (!effect.disabled && !suppressed) activeAuras.push(effect);
  }
  return activeAuras;
}

/**
 * Get all aura-providing regions that a token is currently within
 * @param {TokenDocument} token
 * @returns {RegionDocument[]} 
 */
export function getAuraRegions(token) {
  return Array.from(token.regions.filter(r => r.getFlag("auraeffects", "origin")));
}

/**
 * The UUID of the source aura an applied copy came from
 * @param {ActiveEffect} effect
 * @returns {string|null}   null if the effect isn't an applied copy
 */
export function getSourceUuid(effect) {
  // TODO: For version 3.0, simplify this with the assumption that the old boolean-style fromAura flags are gone
  const fromAura = effect.flags?.auraeffects?.fromAura;
  return ((fromAura === true) ? effect.origin : fromAura) || null;
}

/**
 * Whether a token (or an actor without one) takes part in any combat. Unlike TokenDocument#inCombat, this doesn't depend
 * on which combat the current user has open in the combat tracker.
 * @param {TokenDocument|null} token
 * @param {Actor|null} actor
 * @returns {boolean}
 */
export function isInCombat(token, actor) {
  if (!game.combats) return false;
  if (token) return game.combats.some(c => c.combatants.some(t => (t.tokenId === token.id) && (t.sceneId === token.parent?.id)));
  return !!actor && game.combats.some(c => c.getCombatantsByActor(actor).length > 0);
}

/**
 * Get the system data submitted by an Active Effect Config form, with changes serialized into an array
 * @param {Object} submitData   The processed form data
 * @returns {Object}
 */
export function getFormSystemData(submitData) {
  const system = submitData.system ?? {};
  if (system.changes && (foundry.utils.getType(system.changes) !== "Array")) system.changes = Object.values(system.changes);
  return system;
}

/**
 * Insert the new "aura" tab's Handlebars template part into an existing object of PARTS, for use when
 * extending an existing AE Config Sheet
 * @param {Record<string, HandlebarsTemplatePart} origParts     The application's original PARTS
 * @returns {Record<string, HandlebarsTemplatePart>}            The extended PARTS
 */
export function getExtendedParts(origParts) {
  return Object.fromEntries(Object.entries(origParts).toSpliced(-1, 0, ["aura", { template: "modules/auraeffects/templates/auraConfig.hbs", scrollable: [""] }]));
}

/**
 * Add the new "aura" tab to an existing TABS object, for use when extending an existing AE Config Sheet
 * @param {Record<string, ApplicationTabsConfiguration>} origTabs   The application's original TABS
 * @returns {Record <string, ApplicationTabsConfiguration>}         The extended TABS
 */
export function getExtendedTabs(origTabs) {
  return {
    sheet: {
      ...origTabs.sheet,
      tabs: [
        ...origTabs.sheet.tabs,
        { id: "aura", icon: "fa-solid fa-person-rays" }
      ]
    }
  };
}
