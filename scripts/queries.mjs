import { evaluateFormula, planAuraRegions, refreshLiveScenes } from "./helpers.mjs";

const gmQueue = new foundry.utils.Semaphore();

// Live scene refreshes run one after another, and bursts (e.g. pulling every player to a scene) collapse into one
let liveScenesRefresh = Promise.resolve();
const scheduleLiveScenesRefresh = foundry.utils.debounce(() => {
  liveScenesRefresh = liveScenesRefresh.then(refreshLiveScenes).catch(err => console.error(err));
}, 250);

/**
 * Refresh auras on all live scenes, for the active GM only. Requested by players whose canvas changed scene.
 * @returns {boolean}   true
 */
function refreshLiveScenesQuery() {
  if (game.user.isActiveGM) scheduleLiveScenesRefresh();
  return true;
}

/*
 * Any user may send these queries, so the GM checks what it is asked to do: only applied aura copies are deleted, only
 * aura effects are copied (to actors on a scene where that aura has a region), and region data is worked out here
 * from the token, never taken from the request.
 */

/**
 * Whether an effect is an applied aura copy
 * @param {ActiveEffect} effect
 * @returns {boolean}
 */
function isAppliedAura(effect) {
  return Boolean(effect.getFlag("auraeffects", "fromAura"));
}

/**
 * Whether a source aura may be copied to an actor: it is an aura effect, and one of the actor's tokens is on a scene
 * where that aura has a region
 * @param {ActiveEffect} effect
 * @param {Actor} actor
 * @returns {boolean}
 */
function mayApplyTo(effect, actor) {
  if (!(effect instanceof ActiveEffect) || (effect.type !== "auraeffects.aura")) return false;
  const tokens = actor.isToken ? [actor.token].filter(Boolean) : actor.getDependentTokens({ concreteOnly: true });
  return tokens.some(t => t.parent?.regions.some(r => r.flags?.auraeffects?.origin === effect.uuid));
}

/**
 * Collect the ids of the given applied aura copies per parent, skipping effects which are already gone and effects
 * which aren't applied auras
 * @param {string[]} effectUuids
 * @returns {Map<ClientDocument, Set<string>>}
 */
function getDeletionsByParent(effectUuids) {
  const idsByParent = new Map();
  for (const uuid of new Set(Array.isArray(effectUuids) ? effectUuids : [])) {
    const effect = fromUuidSync(uuid, { strict: false });
    if (!(effect instanceof ActiveEffect) || !effect.parent?.effects.has(effect.id) || !isAppliedAura(effect)) continue;
    if (!idsByParent.has(effect.parent)) idsByParent.set(effect.parent, new Set());
    idsByParent.get(effect.parent).add(effect.id);
  }
  return idsByParent;
}

/**
 * The parts of an applied aura copy which stay with the actor once the copy is removed in combat
 * (`flags.auraeffects.linger`, set by system integrations such as Aura of Alacrity). Each part has an `id` and a
 * `duration`; `name`, `img`, `description`, `changes` and `statuses` default to the copy's own.
 * @param {ActiveEffect|object} effect    An applied copy, or the data of one
 * @returns {object[]}
 */
function getLingerData(effect) {
  const linger = foundry.utils.getProperty(effect, "flags.auraeffects.linger");
  return Array.isArray(linger) ? linger.filter(l => l?.id) : [];
}

/**
 * The lingering effects an actor carries for a linger id
 * @param {Actor} actor
 * @param {string} id
 * @returns {ActiveEffect[]}
 */
function getLingeringEffects(actor, id) {
  return actor.effects.filter(e => e.getFlag("auraeffects", "lingerFrom") === id);
}

/**
 * The started combat an actor takes part in
 * @param {Actor} actor
 * @returns {Combat|undefined}
 */
function getActorCombat(actor) {
  if (game.combat?.started && game.combat.getCombatantsByActor(actor).length) return game.combat;
  return game.combats.find(c => c.started && c.getCombatantsByActor(actor).length);
}

/**
 * Hand off what lingers when applied copies are removed, within the same batch: an actor in combat which loses a copy
 * carrying linger data gets an effect of its own for each part, running until that part's expiry. An actor gaining a
 * copy with the same part loses the lingering effect again, so the two never add up. Modifies both maps in place.
 * @param {Map<ClientDocument, Set<string>>} idsByParent  Deletions of the batch
 * @param {Map<Actor, Object[]>} createsByActor           Creations of the batch
 */
function addLingerOperations(idsByParent, createsByActor) {
  const deleteFrom = (actor, effect) => {
    if (!idsByParent.has(actor)) idsByParent.set(actor, new Set());
    idsByParent.get(actor).add(effect.id);
  };

  // Copies being applied take over from lingering effects of the same parts
  for (const [actor, data] of createsByActor) {
    for (const id of new Set(data.flatMap(d => getLingerData(d).map(l => l.id)))) {
      for (const effect of getLingeringEffects(actor, id)) deleteFrom(actor, effect);
    }
  }

  // Copies being removed hand their parts over, unless the actor still has (or gains) a copy with the same part
  for (const [actor, ids] of Array.from(idsByParent)) {
    if (!(actor instanceof Actor)) continue;
    const removed = Array.from(ids, id => actor.effects.get(id)).filter(e => e && isAppliedAura(e));
    const parts = removed.flatMap(effect => {
      // The source's own copy: its own feature still gives it the benefit
      // TODO: For version 3.0, simplify this with the assumption that the old boolean-style fromAura flags are gone
      const fromAura = effect.getFlag("auraeffects", "fromAura");
      const sourceUuid = (fromAura === true) ? effect.origin : fromAura;
      const source = (typeof sourceUuid === "string") ? fromUuidSync(sourceUuid, { strict: false }) : null;
      if ((source?.actor === actor) || sourceUuid?.startsWith?.(`${actor.uuid}.`)) return [];
      return getLingerData(effect).map(l => ({ linger: l, copy: effect }));
    });
    if (!parts.length) continue;
    const combat = getActorCombat(actor);
    if (!combat) continue;
    const covered = new Set([
      ...actor.effects.filter(e => isAppliedAura(e) && !ids.has(e.id)).flatMap(e => getLingerData(e).map(l => l.id)),
      ...(createsByActor.get(actor) ?? []).flatMap(d => getLingerData(d).map(l => l.id))
    ]);
    const start = ActiveEffect.implementation.getEffectStart(combat);
    const data = [];
    for (const { linger, copy } of parts) {
      if (covered.has(linger.id)) continue;
      covered.add(linger.id);
      // A newer hand-off restarts the timer
      for (const effect of getLingeringEffects(actor, linger.id)) deleteFrom(actor, effect);
      data.push({
        name: linger.name ?? copy.name,
        img: linger.img ?? copy.img,
        type: "base",
        origin: copy.origin,
        transfer: false,
        description: linger.description ?? copy._source.description ?? "",
        statuses: Array.from(linger.statuses ?? copy._source.statuses ?? []),
        system: { changes: foundry.utils.deepClone(linger.changes ?? copy._source.system?.changes ?? []) },
        duration: { value: null, units: "seconds", ...foundry.utils.deepClone(linger.duration ?? {}) },
        start,
        showIcon: CONST.ACTIVE_EFFECT_SHOW_ICON.ALWAYS,
        flags: { auraeffects: { lingerFrom: linger.id } }
      });
    }
    if (!data.length) continue;
    if (!createsByActor.has(actor)) createsByActor.set(actor, []);
    createsByActor.get(actor).push(...data);
  }
}

/**
 * Build the batch operations for deletions and creations. Deletions come first, so a removed copy and its replacement
 * reach every client in one batch.
 * @param {Map<ClientDocument, Set<string>>} idsByParent
 * @param {Map<Actor, Object[]>} createsByActor
 * @returns {Object[]}
 */
function getBatchOperations(idsByParent, createsByActor = new Map()) {
  const animate = !game.settings.get("auraeffects", "disableScrollingText");
  const operations = [];
  for (const [parent, ids] of idsByParent) {
    if (ids.size) operations.push({ action: "delete", documentName: "ActiveEffect", parent, ids: Array.from(ids), animate });
  }
  for (const [parent, data] of createsByActor) {
    if (data.length) operations.push({ action: "create", documentName: "ActiveEffect", parent, data, animate });
  }
  return operations;
}

/**
 * Delete all Active Effects whose UUIDs are provided (ignoring any UUIDs which do NOT correspond to Active Effects)
 * @param {Object} data                 Query input data
 * @param {string[]} data.effectUuids   A list of UUIDs for each Active Effect that should be deleted 
 * @returns {Promise<boolean>}          true
 */
async function deleteEffects({ effectUuids }) {
  await gmQueue.add(() => {
    const idsByParent = getDeletionsByParent(effectUuids);
    const createsByActor = new Map();
    addLingerOperations(idsByParent, createsByActor);
    const batchOperations = getBatchOperations(idsByParent, createsByActor);
    if (batchOperations.length) return foundry.documents.modifyBatch(batchOperations);
  });
  return true;
}

/**
 * Get the data for the copy of an aura effect which is applied to an actor
 * @param {ActiveEffect} effect   The source aura effect
 * @param {Actor} actor           The actor receiving the copy
 * @returns {Object}              The applied effect's data
 */
function getAppliedEffectData(effect, actor) {
  const effectData = foundry.utils.mergeObject(effect.toObject(), {
    name: effect.system.overrideName?.trim() || effect.name,
    origin: effect.uuid,
    type: effect.getFlag("auraeffects", "originalType") ?? "base",
    transfer: false,
    "flags.auraeffects.fromAura": effect.uuid
  });
  if (!effect.system.canStack) {
    const bestValue = evaluateFormula(effect.system.bestFormula?.trim() || "0", effect.parent?.getRollData?.());
    foundry.utils.setProperty(effectData, "flags.auraeffects.bestValue", bestValue);
  }
  const changes = effectData.system.changes ?? [];
  if (game.modules.get("dae")?.active) {
    for (const change of changes) {
      if (typeof change.value !== "string") continue;
      change.value = Roll.replaceFormulaData(change.value, effect.parent?.getRollData?.());
      change.value = change.value.replaceAll("##", "@");
    }
  } else if (effect.system.evaluatePreApply) {
    for (const change of changes) {
      if (typeof change.value !== "string") continue;
      change.value = Roll.replaceFormulaData(change.value, effect.parent?.getRollData?.());
    }
  }
  // Copies on the source's own actor stay hidden. Elsewhere, the default "if temporary" would hide the copy (auras have
  // no duration), so it becomes "always"; an explicit "never" or "always" on the source is kept.
  const { NEVER, CONDITIONAL, ALWAYS } = CONST.ACTIVE_EFFECT_SHOW_ICON;
  if (actor === effect.actor) effectData.showIcon = NEVER;
  else if ((effectData.showIcon ?? CONDITIONAL) === CONDITIONAL) effectData.showIcon = ALWAYS;
  return effectData;
}

/**
 * Work out the copies to create for the given actors and auras, skipping auras which are already applied; also
 * choosing best of multiple if a non-stacking effect, so that only one is applied. Copies being deleted in the same
 * batch count as gone. A weaker non-stacking copy that gets replaced is added to the deletions.
 * @param {Object<string, string[]>} actorToEffectsMap    Actor UUIDs as keys, lists of source ActiveEffect UUIDs as values
 * @param {Map<ClientDocument, Set<string>>} idsByParent  Deletions in the same batch, extended in place
 * @returns {Map<Actor, Object[]>}                        The effect data to create per actor
 */
function getCreations(actorToEffectsMap, idsByParent) {
  const createsByActor = new Map();
  for (const [actorUuid, effectUuids] of Object.entries(actorToEffectsMap ?? {})) {
    const actor = fromUuidSync(actorUuid, { strict: false });
    // The actor may have been deleted while this request was queued
    if (!(actor instanceof Actor) || !Array.isArray(effectUuids)) continue;
    const batchCreate = [];
    if (!idsByParent.has(actor)) idsByParent.set(actor, new Set());
    const batchDelete = idsByParent.get(actor);
    const allEffects = actor.effects.filter(e => !batchDelete.has(e.id));
    for (const uuid of new Set(effectUuids)) {
      // TODO: For version 3.0, simplify this with the assumption that the old boolean-style fromAura flags are gone
      if (allEffects.some(e => [e.getFlag("auraeffects", "fromAura"), e.origin].includes(uuid))) continue;
      const effect = fromUuidSync(uuid, { strict: false });
      if (!mayApplyTo(effect, actor)) continue;
      const effectData = getAppliedEffectData(effect, actor);
      if (!effect.system.canStack) {
        const bestValue = effectData.flags.auraeffects.bestValue;
        const existingEffect = allEffects.find(e => e.flags?.auraeffects?.fromAura && e.name === effectData.name);
        if (existingEffect) {
          const currBest = existingEffect.flags.auraeffects.bestValue ?? 0;
          if (!game.settings.get("auraeffects", "preferLatest") && (currBest >= bestValue)) continue;
          else if (currBest > bestValue) continue;
          batchDelete.add(existingEffect.id);
        }
      }
      const existing = batchCreate.find(e => e.name === effectData.name);
      const existingBestValue = existing?.flags.auraeffects.bestValue;
      if (existingBestValue === undefined) batchCreate.push(effectData);
      else if (effectData.flags.auraeffects.bestValue > existingBestValue) batchCreate.findSplice(e => e === existing, effectData);
    }
    if (batchCreate.length) createsByActor.set(actor, batchCreate);
  }
  return createsByActor;
}

/**
 * Create potentially multiple Active Effects on potentially multiple Actors, modifying the provided effects as
 * necessary for "aura effect" treatment and skipping effects which already exist; also choosing best of multiple
 * if a non-stacking effect, so that only one is applied
 * @param {Object<string, string[]>} actorToEffectsMap  An object with Actor UUIDs as keys, and lists of ActiveEffect UUIDs as values
 * @returns {Promise<boolean>}                          true
 */
async function applyAuraEffects(actorToEffectsMap) {
  return modifyAuras({ apply: actorToEffectsMap });
}

/**
 * Remove applied aura copies and apply auras in one batch, so that every client prepares the affected actors and
 * redraws their tokens once instead of once per step
 * @param {Object} data
 * @param {string[]} [data.remove]                    UUIDs of applied copies to delete
 * @param {Object<string, string[]>} [data.apply]     Actor UUIDs as keys, lists of source ActiveEffect UUIDs as values
 * @returns {Promise<boolean>}                        true
 */
async function modifyAuras({ remove = [], apply = {} } = {}) {
  await gmQueue.add(() => {
    const idsByParent = getDeletionsByParent(remove);
    const createsByActor = getCreations(apply, idsByParent);
    addLingerOperations(idsByParent, createsByActor);
    const batchOperations = getBatchOperations(idsByParent, createsByActor);
    if (batchOperations.length) return foundry.documents.modifyBatch(batchOperations);
  });
  return true;
}

/**
 * Bring already-applied copies of aura effects up to date with their (possibly edited) source effects
 * @param {Object<string, string[]>} actorToEffectsMap  An object with Actor UUIDs as keys, and lists of source ActiveEffect UUIDs as values
 * @returns {Promise<boolean>}                          true
 */
async function updateAppliedEffects(actorToEffectsMap) {
  await gmQueue.add(() => {
    const allBatchOperations = [];
    for (const [actorUuid, effectUuids] of Object.entries(actorToEffectsMap ?? {})) {
      const actor = fromUuidSync(actorUuid, { strict: false });
      if (!(actor instanceof Actor) || !Array.isArray(effectUuids)) continue;
      const updates = [];
      for (const uuid of effectUuids) {
        const effect = fromUuidSync(uuid, { strict: false });
        if (!(effect instanceof ActiveEffect) || (effect.type !== "auraeffects.aura")) continue;
        // TODO: For version 3.0, simplify this with the assumption that the old boolean-style fromAura flags are gone
        const applied = actor.effects.find(e => [e.getFlag("auraeffects", "fromAura"), e.origin].includes(uuid));
        if (!effect || !applied) continue;
        const { _id, _stats, ...effectData } = getAppliedEffectData(effect, actor);
        updates.push({ ...effectData, _id: applied.id });
      }
      // Unchanged copies are dropped by the client before reaching the server
      if (updates.length) allBatchOperations.push({
        action: "update",
        documentName: "ActiveEffect",
        parent: actor,
        updates
      });
    }
    if (allBatchOperations.length) return foundry.documents.modifyBatch(allBatchOperations);
  });
  return true;
}

/**
 * For a given token, batch region creation, update, and deletion. The changes are worked out here from the token's
 * current state (planAuraRegions); region data in the request is ignored.
 * @param {Object} data
 * @param {string} data.tokenUuid
 * @returns {Promise<boolean>}
 */
async function updateRegionsForToken({ tokenUuid } = {}) {
  await gmQueue.add(async () => {
    const token = (typeof tokenUuid === "string") ? await fromUuid(tokenUuid) : null;
    const scene = token?.parent;
    if ( !(token instanceof TokenDocument) || !scene ) return;
    const plan = planAuraRegions(token);
    if ( !plan ) return;
    const batchOperations = [];
    if ( plan.toCreate.length ) batchOperations.push({
      action: "create",
      documentName: "Region",
      parent: scene,
      data: plan.toCreate
    });
    if ( plan.toUpdate.length ) batchOperations.push({
      action: "update",
      documentName: "Region",
      parent: scene,
      updates: plan.toUpdate
    });
    if ( plan.toDelete.length ) batchOperations.push({
      action: "delete",
      documentName: "Region",
      parent: scene,
      ids: plan.toDelete
    });
    if ( !batchOperations.length ) return;
    return foundry.documents.modifyBatch(batchOperations);
  });
  return true;
}

/**
 * Delete lingering effects, for the active GM: those which expired, or all on the given actors (their combat ended)
 * @param {Object} data
 * @param {string[]} [data.effectUuids]   Lingering effects to delete
 * @returns {Promise<boolean>}            true
 */
async function deleteLingeringEffects({ effectUuids = [] } = {}) {
  await gmQueue.add(() => {
    const idsByParent = new Map();
    for (const uuid of new Set(Array.isArray(effectUuids) ? effectUuids : [])) {
      const effect = fromUuidSync(uuid, { strict: false });
      if (!(effect instanceof ActiveEffect) || !effect.getFlag("auraeffects", "lingerFrom")) continue;
      if (!(effect.parent instanceof Actor) || !effect.parent.effects.has(effect.id)) continue;
      if (!idsByParent.has(effect.parent)) idsByParent.set(effect.parent, new Set());
      idsByParent.get(effect.parent).add(effect.id);
    }
    const batchOperations = getBatchOperations(idsByParent);
    if (batchOperations.length) return foundry.documents.modifyBatch(batchOperations);
  });
  return true;
}

export {
  applyAuraEffects,
  deleteLingeringEffects,
  deleteEffects,
  modifyAuras,
  refreshLiveScenesQuery,
  scheduleLiveScenesRefresh,
  updateAppliedEffects,
  updateRegionsForToken
};