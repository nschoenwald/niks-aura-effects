/*
 * Bringing auras up to date. Only the active GM's client does this: every client sees every document change, so the GM
 * notices them by itself (hooks.mjs) and works out the result from the current state, right before changing anything.
 */
import { askPlayers } from "./conditions.mjs";
import { getActorTokens, getAuraRegions, getLiveScenes, getSourceUuid } from "./helpers.mjs";
import { addLingerOperations } from "./linger.mjs";
import { createContext, getPlayerChecks, planActor, planAuraRegions } from "./plan.mjs";

/** @import { ActiveEffect, Actor, TokenDocument, User } from "@client/documents/_module.mjs" */

// Changes are made one after another, so that each is worked out from the result of the one before
const queue = new foundry.utils.Semaphore();

// How long a refresh waits for further changes, and the longest it may be put off, in milliseconds
const REFRESH_DELAY = 100;
const MAX_REFRESH_DELAY = 500;

// The longest a check waits for movement animations, in milliseconds
const MAX_ANIMATION_WAIT = 10000;

/* -------------------------------------------- */
/*  Making changes                              */
/* -------------------------------------------- */

/**
 * Create, update and delete the regions of tokens' auras
 * @param {Iterable<TokenDocument>} tokens
 */
async function updateRegions(tokens) {
  for (const token of tokens) {
    // One broken aura must not stop the others
    try {
      await queue.add(() => {
        const scene = token.parent;
        if (!scene?.tokens.has(token.id)) return;
        const { toCreate, toUpdate, toDelete } = planAuraRegions(token);
        const operations = [];
        if (toCreate.length) operations.push({ action: "create", documentName: "Region", parent: scene, data: toCreate });
        if (toUpdate.length) operations.push({ action: "update", documentName: "Region", parent: scene, updates: toUpdate });
        if (toDelete.length) operations.push({ action: "delete", documentName: "Region", parent: scene, ids: toDelete });
        if (operations.length) return foundry.documents.modifyBatch(operations);
      });
    } catch (err) {
      console.error(`Aura Effects | Updating the aura regions of ${token.name} failed`, err);
    }
  }
}

/**
 * Bring the applied aura copies of actors up to date, in one batch: every client prepares the affected actors and
 * redraws their tokens once instead of once per change
 * @param {Map<Actor, Set<string>>} actors    The actors, each with the IDs of the regions its tokens just entered
 * @param {Set<string>} [sync]                UUIDs of source auras which were edited
 */
async function updateActors(actors, sync) {
  // Before waiting in the queue: a player's client may take a moment to answer
  const answers = await askPlayers(Array.from(actors.keys()).map(getCurrentActor).filter(Boolean).flatMap(getPlayerChecks));
  await queue.add(() => {
    if (!game.user.isActiveGM) return;
    const context = createContext({ answers, sync });
    const deletions = new Map();
    const creations = new Map();
    const updates = new Map();
    for (const [key, entered] of actors) {
      const actor = getCurrentActor(key);
      if (!actor) continue;
      try {
        const plan = planActor(actor, context, entered);
        if (plan.remove.length) deletions.set(actor, new Set(plan.remove));
        if (plan.create.length) creations.set(actor, plan.create);
        if (plan.update.length) updates.set(actor, plan.update);
      } catch (err) {
        console.error(`Aura Effects | Checking the auras of ${actor.name} failed`, err);
      }
    }
    addLingerOperations(deletions, creations, updates);
    const operations = getEffectOperations(deletions, creations);
    for (const [parent, data] of updates) {
      operations.push({ action: "update", documentName: "ActiveEffect", parent, updates: data });
    }
    if (operations.length) return foundry.documents.modifyBatch(operations);
  });
}

/**
 * The current document of an actor: core recreates the actor of an unlinked token on some changes, and an actor may
 * have been deleted while its refresh was waiting
 * @param {Actor} actor
 * @returns {Actor|null}
 */
function getCurrentActor(actor) {
  return (actor.isToken ? actor.token?.actor : game.actors.get(actor.id)) ?? null;
}

/**
 * Build the batch operations for deletions and creations. Deletions come first, so a removed copy and its replacement
 * reach every client in one batch.
 * @param {Map<Actor, Set<string>>} deletions
 * @param {Map<Actor, object[]>} [creations]
 * @returns {object[]}
 */
function getEffectOperations(deletions, creations = new Map()) {
  const animate = !game.settings.get("auraeffects", "disableScrollingText");
  const operations = [];
  for (const [parent, ids] of deletions) {
    if (ids.size) operations.push({ action: "delete", documentName: "ActiveEffect", parent, ids: Array.from(ids), animate });
  }
  for (const [parent, data] of creations) {
    if (data.length) operations.push({ action: "create", documentName: "ActiveEffect", parent, data, animate });
  }
  return operations;
}

/**
 * Delete lingering effects (see linger.mjs) for the active GM
 * @param {ActiveEffect[]} effects
 */
export function deleteLingeringEffects(effects) {
  if (!effects.length) return;
  queue.add(() => {
    const deletions = new Map();
    for (const effect of effects) {
      if (!effect.parent?.effects.has(effect.id)) continue;
      if (!deletions.has(effect.parent)) deletions.set(effect.parent, new Set());
      deletions.get(effect.parent).add(effect.id);
    }
    const operations = getEffectOperations(deletions);
    if (operations.length) return foundry.documents.modifyBatch(operations);
  }).catch(err => console.error(err));
}

/* -------------------------------------------- */
/*  Refreshing after changes                    */
/* -------------------------------------------- */

const createPending = () => ({ tokens: new Map(), actors: new Map(), sync: new Set(), since: Date.now() });

let pending = null;
let pendingTimer;

/**
 * Request a refresh once a burst of changes has ended. Damage, item uses and effect changes often come as several
 * updates in a row (e.g. midi-qol), so they are merged into one refresh.
 * @param {object} request
 * @param {Iterable<TokenDocument>} [request.tokens]    Tokens whose own auras may have changed: their regions, and
 *                                                      which creatures inside them the auras apply to
 * @param {boolean} [request.reevaluate=true]           false if the tokens only moved: core then updates which tokens
 *                                                      are in their regions, and the updateToken hook handles those
 * @param {Iterable<Actor>} [request.actors]            Actors which may gain or lose auras
 * @param {ActiveEffect} [request.sync]                 A source aura which was edited
 */
export function requestRefresh({ tokens = [], reevaluate = true, actors = [], sync }) {
  if (!game.user.isActiveGM) return;
  pending ??= createPending();
  for (const token of tokens) {
    if (token) pending.tokens.set(token, reevaluate || (pending.tokens.get(token) ?? false));
  }
  for (const actor of actors) if (actor && !pending.actors.has(actor)) pending.actors.set(actor, new Set());
  if (sync) pending.sync.add(sync.uuid);
  clearTimeout(pendingTimer);
  const delay = Math.min(REFRESH_DELAY, Math.max(0, pending.since + MAX_REFRESH_DELAY - Date.now()));
  pendingTimer = setTimeout(() => {
    const request = pending;
    pending = null;
    runRefresh(request).catch(err => console.error(err));
  }, delay);
}

/**
 * Request a refresh of an actor's own auras and the auras it receives
 * @param {Actor} actor
 * @param {ActiveEffect} [sync]   A source aura of the actor which was edited
 */
export function requestActorRefresh(actor, sync) {
  if (!actor || !game.user.isActiveGM) return;
  requestRefresh({ tokens: getActorTokens(actor), actors: [actor], sync });
}

async function runRefresh({ tokens, actors, sync }) {
  await updateRegions(tokens.keys());
  for (const [token, reevaluate] of tokens) {
    if (!reevaluate) continue;
    for (const region of token.attachments.regions) {
      if (!region.getFlag("auraeffects", "origin")) continue;
      for (const { actor } of region.tokens) if (actor && !actors.has(actor)) actors.set(actor, new Set());
    }
  }
  await updateActors(actors, sync);
}

/**
 * Rebuild all aura regions on the live scenes and bring every actor there up to date. World actors without a linked
 * token on any live scene lose all applied auras, since those can only stem from elsewhere.
 */
export async function refreshLiveScenes() {
  if (!game.user.isActiveGM) return;
  const tokens = getLiveScenes().flatMap(s => s.tokens.contents);
  await updateRegions(tokens);
  const actors = new Map();
  for (const { actor } of tokens) if (actor) actors.set(actor, new Set());
  for (const actor of game.actors) if (actor.effects.some(getSourceUuid)) actors.set(actor, new Set());
  await updateActors(actors);
}

// Bursts (e.g. pulling every player to a scene) collapse into one
export const scheduleLiveScenesRefresh = foundry.utils.debounce(() => {
  refreshLiveScenes().catch(err => console.error(err));
}, 250);

/**
 * Query handler: a player's canvas changed scene, which may just have become a live one
 * @returns {boolean}   true
 */
export function refreshLiveScenesQuery() {
  if (game.user.isActiveGM) scheduleLiveScenesRefresh();
  return true;
}

/* -------------------------------------------- */
/*  Checking after movement                     */
/* -------------------------------------------- */

/**
 * @typedef PendingArrival
 * @property {TokenDocument} token
 * @property {Set<TokenDocument>} waitFor   The tokens whose movement animations to wait for
 * @property {Set<string>} entered          IDs of the regions the token entered
 * @property {User|null} mover              The user moving the token, whose client reports the end of its animation
 * @property {boolean} arrived              Whether it did
 * @property {Function} [wake]              Stops waiting for the report
 */

/** @type {Map<string, PendingArrival>} */
const pendingArrivals = new Map();

/**
 * Check a token's auras once the given tokens have finished their movement animations. Applying or removing effects
 * makes every client prepare the actor and redraw its token, which stutters a running animation; waiting also makes the
 * aura change when the token visibly arrives. Requests for the same token while one waits are merged.
 * @param {TokenDocument} token             The token whose regions changed
 * @param {TokenDocument[]} sources         The tokens emitting the auras it entered or left
 * @param {string[]} entered                IDs of the aura regions the token entered
 * @param {User|null} mover                 The user who moved the token, if it moved
 */
export function checkAfterMovement(token, sources, entered, mover) {
  if (!game.user.isActiveGM) return;
  let entry = pendingArrivals.get(token.uuid);
  const isNew = !entry;
  if (isNew) pendingArrivals.set(token.uuid, entry = { token, waitFor: new Set(), entered: new Set(), mover: null, arrived: false });
  for (const t of [token, ...sources]) entry.waitFor.add(t);
  for (const id of entered) entry.entered.add(id);
  if (mover) Object.assign(entry, { mover, arrived: false });
  if (!isNew) return;
  waitForArrival(entry)
    .finally(() => pendingArrivals.delete(token.uuid))
    .then(() => {
      if (token.actor && token.parent?.tokens.has(token.id)) return updateActors(new Map([[token.actor, entry.entered]]));
    })
    .catch(err => console.error(err));
}

/**
 * Wait until a token's movement has finished: by the animations on this client, or if it doesn't show them (another
 * scene, a hidden browser tab), until the client of the user who moved the token reports it
 * @param {PendingArrival} entry
 */
async function waitForArrival(entry) {
  const deadline = Date.now() + MAX_ANIMATION_WAIT;
  while (Date.now() < deadline) {
    let wait;
    if (document.hidden || !entry.token.rendered) {
      const { mover } = entry;
      if (entry.arrived || !mover?.active || mover.isSelf || !mover.hasPermission("QUERY_USER")) return;
      wait = new Promise(resolve => entry.wake = resolve);
    } else {
      const animations = getAnimations(entry.waitFor);
      if (!animations.length) return;
      wait = Promise.allSettled(animations);
    }
    await Promise.race([wait, new Promise(resolve => setTimeout(resolve, deadline - Date.now()))]);
  }
}

function getAnimations(tokens) {
  return Array.from(tokens, t => t.rendered ? t.object.movementAnimationPromise : null).filter(Boolean);
}

/**
 * On the client of the user who moved a token: tell the active GM once its movement animation has finished
 * @param {TokenDocument} token
 */
export async function reportArrival(token) {
  const deadline = Date.now() + MAX_ANIMATION_WAIT;
  let animations;
  while (!document.hidden && (Date.now() < deadline) && (animations = getAnimations([token])).length) {
    await Promise.race([
      Promise.allSettled(animations),
      new Promise(resolve => setTimeout(resolve, deadline - Date.now()))
    ]);
  }
  await queryGM("auraeffects.tokenArrived", { tokenUuid: token.uuid });
}

/**
 * Query handler: a token moved by the asking user finished its movement animation
 * @param {{tokenUuid: string}} data
 * @param {{user: User}} context
 * @returns {boolean}   true
 */
export function tokenArrivedQuery({ tokenUuid } = {}, { user } = {}) {
  const entry = pendingArrivals.get(tokenUuid);
  if (entry && (entry.mover === user)) {
    entry.arrived = true;
    entry.wake?.();
  }
  return true;
}

/**
 * Stop waiting for reports of a user who disconnected
 * @param {User} user
 */
export function releaseArrivals(user) {
  for (const entry of pendingArrivals.values()) if (entry.mover === user) entry.wake?.();
}

/**
 * Send a query to the active GM, if there is one and this user may
 * @param {string} name
 * @param {object} data
 */
export async function queryGM(name, data) {
  const activeGM = game.users.activeGM;
  if (!activeGM || !game.user.hasPermission("QUERY_USER")) return;
  await activeGM.query(name, data).catch(err => console.warn("Aura Effects | The GM's client didn't answer", err));
}

/**
 * The aura regions a token update entered and left
 * @param {TokenDocument} token
 * @param {object} options    The update's options
 * @returns {{entered: RegionDocument[], left: RegionDocument[]}}
 */
export function getRegionChanges(token, options) {
  const priorIds = options._priorRegions?.[token.id];
  if (!priorIds) return { entered: [], left: [] };
  const prior = new Set(priorIds);
  const current = getAuraRegions(token);
  return {
    entered: current.filter(r => !prior.has(r.id)),
    left: priorIds.map(id => token.parent.regions.get(id)).filter(r => r?.getFlag("auraeffects", "origin") && !token.regions.has(r))
  };
}
