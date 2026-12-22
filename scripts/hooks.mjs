/*
 * Noticing what may change auras. Every client receives these hooks for every change; the active GM's client acts on
 * them (refresh.mjs), and without a GM the user making the change is told that auras stay as they are.
 */
import { getActorTokens, getAuraRegions } from "./helpers.mjs";
import { checkAfterMovement, deleteLingeringEffects, getRegionChanges, queryGM, releaseArrivals, reportArrival, requestActorRefresh, requestRefresh, scheduleLiveScenesRefresh } from "./refresh.mjs";

/** @import { ActiveEffect, Actor, Combat, Combatant, Item, RegionDocument, Scene, TokenDocument, User } from "@client/documents/_module.mjs" */

// Token fields which move or resize the token's aura regions
const MOVEMENT_KEYS = ["x", "y", "elevation", "width", "height", "depth", "shape", "level"];

// Token fields which can change the auras a token emits, or whom they apply to
const EMITTER_KEYS = ["hidden", "disposition", "actorId", "actorLink", "delta"];

// Track whether the "with no GM this no work" warning has been seen
let seenWarning = false;

/**
 * Warn the user making a change if there is no active GM to process it. Only when an aura itself changes, or a token on
 * a scene with auras; the active GM catches up on everything on login anyway.
 * @param {string} userId             The user making the change
 * @param {() => boolean} involved    Whether the change involves auras; only called if needed
 */
function warnWithoutGM(userId, involved) {
  if (seenWarning || (game.user.id !== userId) || game.users.activeGM || !involved()) return;
  ui.notifications.warn("AURAEFFECTS.NoActiveGM", { localize: true });
  seenWarning = true;
}

/**
 * Whether auras are in play for any of the given tokens: their scene holds an aura region, or their actor carries an
 * aura effect
 * @param {TokenDocument[]} tokens
 * @returns {boolean}
 */
function aurasInvolved(tokens) {
  return tokens.some(token => {
    if (token?.parent?.regions.some(r => r.flags?.auraeffects?.origin)) return true;
    for (const effect of token?.actor?.allApplicableEffects() ?? []) if (effect.type === "auraeffects.aura") return true;
    return false;
  });
}

/* -------------------------------------------- */
/*  Tokens and regions                          */
/* -------------------------------------------- */

function onCreateToken(token, options, userId) {
  warnWithoutGM(userId, () => aurasInvolved([token]));
  requestRefresh({ tokens: [token], actors: [token.actor] });
}

function onUpdateToken(token, updates, options, userId) {
  warnWithoutGM(userId, () => aurasInvolved([token]));
  const moved = MOVEMENT_KEYS.some(k => k in updates);
  const { entered, left } = getRegionChanges(token, options);
  // Without entering or leaving a region, a move only matters for the conditions of the auras the token is in
  const check = entered.length || left.length || (moved && getAuraRegions(token).length);

  if (!game.user.isActiveGM) {
    if (check && moved && (game.user.id === userId)) reportArrival(token);
    return;
  }

  if (EMITTER_KEYS.some(k => k in updates)) {
    // An actor the token no longer represents may lose auras too
    const previous = ("actorLink" in updates) ? token.baseActor : game.actors.get(options.previousActorId);
    requestRefresh({ tokens: [token], actors: [token.actor, previous] });
  }
  else if (moved) requestRefresh({ tokens: [token], reevaluate: false });
  // Conditions may check anything else about the token. Region membership is handled below.
  else if (!options._priorRegions?.[token.id]) requestRefresh({ actors: [token.actor] });

  if (check) {
    const sources = [...entered, ...left].map(r => r.attachment.token).filter(Boolean);
    checkAfterMovement(token, sources, entered.map(r => r.id), moved ? game.users.get(userId) : null);
  }
}

/** Regions attached to the token are deleted by core, which onDeleteRegion handles */
function onDeleteToken(token, options, userId) {
  warnWithoutGM(userId, () => token.actorLink && aurasInvolved([token]));
  // An unlinked actor is deleted along with its token
  if (token.actorLink) requestRefresh({ actors: [token.actor] });
}

function onDeleteRegion(region, options, userId) {
  if (!region.getFlag("auraeffects", "origin")) return;
  warnWithoutGM(userId, () => true);
  requestRefresh({ actors: Array.from(region.tokens, t => t.actor) });
}

/* -------------------------------------------- */
/*  Actors, items and effects                   */
/* -------------------------------------------- */

function onUpdateActor(actor) {
  requestActorRefresh(actor);
}

/**
 * Effects on created or deleted items don't fire any ActiveEffect hooks, and item updates (e.g. equipping) can change
 * whether an aura on the item is suppressed. Also without an aura on it: its effects may change statuses which the
 * actor's own auras check.
 * @param {Item} item
 * @param {...*} args   The hook's remaining arguments, ending with the initiating User's ID
 */
function onItemChange(item, ...args) {
  if (!(item.parent instanceof Actor)) return;
  warnWithoutGM(args.at(-1), () => {
    return item.effects.some(e => e.type === "auraeffects.aura") && (getActorTokens(item.parent).length > 0);
  });
  requestActorRefresh(item.parent);
}

/**
 * An effect was created or deleted
 * @param {ActiveEffect} effect
 * @param {object} options
 * @param {string} userId
 */
function onAddRemoveEffect(effect, options, userId) {
  // Applied copies are this module's own doing
  if (effect.flags?.auraeffects?.fromAura) return;
  const isAura = effect.type === "auraeffects.aura";
  if (!(effect.target instanceof Actor) || (!isAura && !effect.modifiesActor)) return;
  // Without a GM, other effects need no warning: they only matter for conditions, which the GM catches up on
  warnWithoutGM(userId, () => isAura && effect.modifiesActor && (getActorTokens(effect.target).length > 0));
  requestActorRefresh(effect.target);
}

function onUpdateEffect(effect, updates, options, userId) {
  // Also an effect which no longer is an aura: its region has to go
  if ((effect.type === "auraeffects.aura") || ("type" in updates)) {
    warnWithoutGM(userId, () => getActorTokens(effect.actor).length > 0);
    requestActorRefresh(effect.actor, effect);
    return;
  }
  // Delete a lingering effect once it expired. Core only marks it as expired (CONFIG.ActiveEffect.expiryAction
  // "update"), which would leave it on the actor, suppressed.
  if (effect.flags?.auraeffects?.lingerFrom && (updates.duration?.expired === true) && game.user.isActiveGM) {
    deleteLingeringEffects([effect]);
  }
  if (effect.flags?.auraeffects?.fromAura || !(effect.target instanceof Actor)) return;
  requestActorRefresh(effect.target);
}

/* -------------------------------------------- */
/*  Combat                                      */
/* -------------------------------------------- */

const getCombatTokens = combat => combat.combatants.map(c => c.token).filter(Boolean);

function onAddRemoveCombatant(combatant, options, userId) {
  if (!combatant.token) return;
  warnWithoutGM(userId, () => aurasInvolved([combatant.token]));
  requestRefresh({ tokens: [combatant.token], actors: [combatant.token.actor] });
}

function onDeleteCombatant(combatant, options, userId) {
  onAddRemoveCombatant(combatant, options, userId);
  deleteCombatLingers([combatant]);
}

/** Conditions may check the round or turn */
function onUpdateCombat(combat, updates, options, userId) {
  if (!("round" in updates) && !("turn" in updates)) return;
  warnWithoutGM(userId, () => aurasInvolved(getCombatTokens(combat)));
  requestRefresh({ actors: getCombatTokens(combat).map(t => t.actor) });
}

function onDeleteCombat(combat, options, userId) {
  const tokens = getCombatTokens(combat);
  warnWithoutGM(userId, () => aurasInvolved(tokens));
  requestRefresh({ tokens, actors: tokens.map(t => t.actor) });
  deleteCombatLingers(combat.combatants);
}

/**
 * Delete the lingering effects of combatants who left the fight: they only last until a turn ends
 * @param {Iterable<Combatant>} combatants
 */
function deleteCombatLingers(combatants) {
  if (!game.user.isActiveGM) return;
  const actors = new Set(Array.from(combatants, c => c.actor).filter(Boolean));
  deleteLingeringEffects(Array.from(actors).flatMap(a => a.effects.filter(e => e.flags?.auraeffects?.lingerFrom)));
}

/* -------------------------------------------- */
/*  Scenes in play                              */
/* -------------------------------------------- */

/** When the active scene changes, auras applied on the previously active one must not linger */
function onUpdateScene(scene, updates) {
  if (("active" in updates) && game.user.isActiveGM) scheduleLiveScenesRefresh();
}

function onDeleteScene() {
  if (game.user.isActiveGM) scheduleLiveScenesRefresh();
}

/**
 * When a player's canvas shows a scene, ask the active GM to refresh the live scenes, since that scene may have just
 * become one. Other users' viewed scenes arrive as user activity, which fires no hook on the GM's client.
 * @param {Canvas} board
 */
function onCanvasReady(board) {
  if (!game.user.isGM && board.scene) queryGM("auraeffects.refreshLiveScenes", {});
}

/**
 * When a user leaves, the scene they were viewing may no longer be in play, or this client may have become the active
 * GM's and has to take over
 * @param {User} user
 * @param {boolean} connected
 */
function onUserConnected(user, connected) {
  if (connected || !game.user.isActiveGM) return;
  releaseArrivals(user);
  scheduleLiveScenesRefresh();
}

export function registerHooks() {
  Hooks.on("createToken", onCreateToken);
  Hooks.on("updateToken", onUpdateToken);
  Hooks.on("deleteToken", onDeleteToken);
  Hooks.on("deleteRegion", onDeleteRegion);
  Hooks.on("updateActor", onUpdateActor);
  Hooks.on("createItem", onItemChange);
  Hooks.on("updateItem", onItemChange);
  Hooks.on("deleteItem", onItemChange);
  Hooks.on("createActiveEffect", onAddRemoveEffect);
  Hooks.on("updateActiveEffect", onUpdateEffect);
  Hooks.on("deleteActiveEffect", onAddRemoveEffect);
  Hooks.on("createCombatant", onAddRemoveCombatant);
  Hooks.on("deleteCombatant", onDeleteCombatant);
  Hooks.on("updateCombat", onUpdateCombat);
  Hooks.on("deleteCombat", onDeleteCombat);
  Hooks.on("updateScene", onUpdateScene);
  Hooks.on("deleteScene", onDeleteScene);
  Hooks.on("canvasReady", onCanvasReady);
  Hooks.on("userConnected", onUserConnected);
}
