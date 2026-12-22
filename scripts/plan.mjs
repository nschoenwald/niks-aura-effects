/*
 * Working out what should change, without changing anything: the regions a token's auras need (planAuraRegions) and the
 * applied copies an actor should have (planActor). Only the active GM uses the results, see refresh.mjs.
 */
import { REGION_DISPLAY_TWEAKS_ID } from "./constants.mjs";
import { checkCondition, getCheckKey } from "./conditions.mjs";
import { evaluateFormula, getActiveAuraEffects, getAuraRegions, getDispositionRelation, getHomeScene, getLiveScenes, getSourceUuid } from "./helpers.mjs";
import { assignParts, getParts, keepParts } from "./parts.mjs";

/** @import { ActiveEffect, Actor, RegionDocument, TokenDocument } from "@client/documents/_module.mjs" */
/** @import { RegionData } from "@common/documents/_types.mjs" */
/** @import { ConditionCheck } from "./conditions.mjs" */

/* -------------------------------------------- */
/*  Regions                                     */
/* -------------------------------------------- */

/**
 * Work out the aura regions a token should have attached: one per active source aura effect of its actor
 * @param {TokenDocument} token
 * @returns {{toCreate: object[], toUpdate: object[], toDelete: string[]}}
 */
export function planAuraRegions(token) {
  const sources = getActiveAuraEffects(token.actor, token);
  const attached = Array.from(token.attachments.regions).filter(r => r.getFlag("auraeffects", "origin"));
  const plan = { toCreate: [], toUpdate: [], toDelete: [] };
  const wanted = new Set(sources.map(e => e.uuid));
  for (const region of attached) if (!wanted.has(region.getFlag("auraeffects", "origin"))) plan.toDelete.push(region.id);
  for (const source of sources) {
    const data = getRegionData(source, token);
    const region = attached.find(r => r.getFlag("auraeffects", "origin") === source.uuid);
    if (!region) {
      plan.toCreate.push(data);
      continue;
    }
    // Skip regions which wouldn't change
    let changed = true;
    try {
      changed = !foundry.utils.isEmpty(region.updateSource(foundry.utils.deepClone(data), { dryRun: true }));
    } catch {}
    if (changed) plan.toUpdate.push({ _id: region.id, ...data });
  }
  return plan;
}

/**
 * Flags for the region of an aura (`flags.auraeffects.regionFlags`, the format of upstream Aura Effects 2.4.0), which
 * hold the settings of other modules such as Region Display Tweaks. 14.10.0 and 14.11.0 stored these in
 * `system.regionDisplay`, which still counts where the flags aren't set (e.g. in compendiums).
 * @param {ActiveEffect} effect   The source aura effect
 * @returns {object}
 */
export function getRegionFlags(effect) {
  const flags = foundry.utils.deepClone(effect.flags?.auraeffects?.regionFlags ?? {});
  const legacy = effect.system.regionDisplay;
  if (legacy) flags[REGION_DISPLAY_TWEAKS_ID] ??= { ...legacy };
  return flags;
}

/**
 * Get region creation data from an aura effect and a given token
 * @param {ActiveEffect} effect
 * @param {TokenDocument} token
 * @returns {RegionData}
 */
function getRegionData(effect, token) {
  const tokenOwner = game.users.getDesignatedUser(u => u.character && (u.character === token.actor)) ?? game.users.activeGM;
  const restriction = { enabled: false };
  if (effect.system.collisionType.length) {
    restriction.enabled = true;
    restriction.type = effect.system.collisionType;
  }
  // Evaluated once: the distance formula builds the actor's roll data
  const distance = effect.system.distance;
  // Limit the aura to the token's height plus the radius above and below, like Foundry's own token emanations
  // (RegionDocument.createTokenEmanation). Foundry shifts this range along when the token changes elevation.
  // null means unlimited, the behaviour from before this was added.
  let elevation = { bottom: null, top: null };
  if (!game.settings.get("auraeffects", "ignoreElevation")) {
    const tokenElevation = token._source.elevation;
    const head = tokenElevation + (token._source.depth * token.parent.grid.distance);
    elevation = { bottom: tokenElevation - distance, top: head + distance };
  }
  return {
    attachment: { token: token.id },
    color: (effect.system.color ?? tokenOwner?.color)?.css,
    displayMeasurements: false,
    elevation,
    flags: { ...getRegionFlags(effect), auraeffects: { origin: effect.uuid } },
    highlightMode: game.settings.get("auraeffects", "highlightMode"),
    levels: [token.level],
    locked: true,
    name: effect.name,
    restriction,
    shapes: [{
      type: "emanation",
      base: {
        type: "token",
        x: token._source.x,
        y: token._source.y,
        width: token._source.width,
        height: token._source.height,
        shape: token._source.shape
      },
      gridBased: true,
      hole: false,
      radius: token.parent.dimensions.distancePixels * distance
    }],
    visibility: effect.system.showRadius ? CONST.REGION_VISIBILITY.ALWAYS : CONST.REGION_VISIBILITY.LAYER_UNLOCKED
  };
}

/* -------------------------------------------- */
/*  Which auras reach an actor                  */
/* -------------------------------------------- */

/**
 * The tokens through which an actor receives auras: an unlinked token itself, or the linked tokens on the actor's home
 * scene
 * @param {Actor} actor
 * @returns {TokenDocument[]}
 */
function getReceivingTokens(actor) {
  if (actor.isToken) return actor.token?.parent?.tokens.has(actor.token.id) ? [actor.token] : [];
  return getHomeScene(actor)?.tokens.filter(t => t.actorLink && (t.actorId === actor.id)) ?? [];
}

/**
 * The auras whose regions an actor's tokens are in
 * @param {Actor} actor
 * @returns {(ConditionCheck & {region: RegionDocument})[]}
 */
function getAurasInReach(actor) {
  const inReach = [];
  for (const token of getReceivingTokens(actor)) {
    const scene = token.parent;
    for (const region of getAuraRegions(token)) {
      // The token may still list a region which was just deleted
      const sourceToken = region.attachment.token;
      if (!scene.regions.has(region.id) || !sourceToken?.actor || !scene.tokens.has(sourceToken.id)) continue;
      const source = fromUuidSync(region.getFlag("auraeffects", "origin"), { strict: false });
      // The origin may no longer be an aura (reverted with the sheet's Revert button) until its region is removed
      if (source?.type !== "auraeffects.aura") continue;
      inReach.push({ source, sourceToken, token, region });
    }
  }
  return inReach;
}

/**
 * Whether an aura applies to a token in its region, apart from its conditional script
 * @param {ConditionCheck} check
 * @returns {boolean}
 */
function passesSettings({ source, sourceToken, token }) {
  if (source.disabled || source.system.isSuppressedFor(sourceToken)) return false;
  if (!source.system.applyToSelf && (sourceToken.actor === token.actor)) return false;
  return [0, getDispositionRelation(token, sourceToken)].includes(source.system.disposition);
}

/**
 * The conditional scripts which matter for an actor and which only a player's client may run
 * @param {Actor} actor
 * @returns {ConditionCheck[]}
 */
export function getPlayerChecks(actor) {
  return getAurasInReach(actor).filter(check => passesSettings(check) && (checkCondition(check) === null));
}

/* -------------------------------------------- */
/*  Applied copies                              */
/* -------------------------------------------- */

/**
 * @typedef PlanContext
 * Shared by the plans of one commit.
 * @property {Map<string, boolean>} answers     Conditions checked by players, by getCheckKey
 * @property {Set<string>} sync                 UUIDs of source auras which were edited: their copies are brought up to
 *                                              date completely, otherwise only what depends on the source actor's data
 * @property {Map<Document, object>} rollData   Roll data by the parent of a source aura; building it is expensive
 */

/**
 * @param {object} [data]
 * @returns {PlanContext}
 */
export function createContext({ answers = new Map(), sync = new Set() } = {}) {
  return { answers, sync, rollData: new Map() };
}

function getSourceRollData(source, context) {
  if (!context.rollData.has(source.parent)) context.rollData.set(source.parent, source.parent?.getRollData?.() ?? {});
  return context.rollData.get(source.parent);
}

function getBestValue(source, context) {
  const formula = source.system.bestFormula?.trim();
  return formula ? evaluateFormula(formula, getSourceRollData(source, context)) : 0;
}

function getAppliedName(source) {
  return source.system.overrideName?.trim() || source.name;
}

/**
 * The changes of an aura as they are applied, with values evaluated for the source if the aura says so
 * @param {ActiveEffect} source
 * @param {PlanContext} context
 * @returns {object[]}
 */
function getAppliedChanges(source, context) {
  const changes = foundry.utils.deepClone(source._source.system?.changes ?? []);
  const isDAE = game.modules.get("dae")?.active;
  if (!isDAE && !source.system.evaluatePreApply) return changes;
  for (const change of changes) {
    if (typeof change.value !== "string") continue;
    if (change.value.includes("@")) change.value = Roll.replaceFormulaData(change.value, getSourceRollData(source, context));
    if (isDAE) change.value = change.value.replaceAll("##", "@");
  }
  return changes;
}

/**
 * A short fingerprint of applied changes. It is stored on the copy, so that a copy is only updated when what its source
 * gives changed, not when another module or a user edited the copy.
 * @param {object[]} changes
 * @returns {string}
 */
function getChangesKey(changes) {
  const json = JSON.stringify(changes.map(c => {
    const value = (typeof c.value === "object") ? c.value : String(c.value);
    return [c.key, c.type, value, c.phase ?? null, c.priority ?? null];
  }));
  let hash = 0;
  for (let i = 0; i < json.length; i++) hash = ((hash * 31) + json.charCodeAt(i)) | 0;
  return (hash >>> 0).toString(36);
}

/**
 * Get the data for the copy of an aura effect which is applied to an actor
 * @param {ActiveEffect} source   The source aura effect
 * @param {Actor} actor           The actor receiving the copy
 * @param {PlanContext} context
 * @param {string[]} [partIds]    The parts the actor gets from this aura, if it is made up of parts (parts.mjs)
 * @returns {Object}              The applied effect's data
 */
function getCopyData(source, actor, context, partIds) {
  const data = foundry.utils.mergeObject(source.toObject(), {
    name: getAppliedName(source),
    origin: source.uuid,
    type: source.getFlag("auraeffects", "originalType") ?? "base",
    transfer: false,
    "flags.auraeffects.fromAura": source.uuid
  });
  data.system.changes = getAppliedChanges(source, context);
  const parts = partIds && getParts(source);
  if (parts) {
    // An actor may have copies from several sources, each with other parts
    data.name = `${data.name} (${source.actor.token?.name ?? source.actor.name})`;
    keepParts(data, parts, partIds, source._source.system.changes);
  }
  data.flags.auraeffects.changesKey = getChangesKey(data.system.changes);
  if (!source.system.canStack) data.flags.auraeffects.bestValue = getBestValue(source, context);
  delete data.flags.auraeffects.regionFlags;
  // Copies on the source's own actor stay hidden. Elsewhere, the default "if temporary" would hide the copy (auras have
  // no duration), so it becomes "always"; an explicit "never" or "always" on the source is kept.
  const { NEVER, CONDITIONAL, ALWAYS } = CONST.ACTIVE_EFFECT_SHOW_ICON;
  if (actor === source.actor) data.showIcon = NEVER;
  else if ((data.showIcon ?? CONDITIONAL) === CONDITIONAL) data.showIcon = ALWAYS;
  return data;
}

/**
 * The update an applied copy needs, if any
 * @param {ActiveEffect} copy
 * @param {ActiveEffect} source
 * @param {Actor} actor
 * @param {PlanContext} context
 * @param {string[]} [partIds]   The parts the actor gets from this aura, if it is made up of parts
 * @returns {object|null}
 */
function getCopyUpdate(copy, source, actor, context, partIds) {
  const flags = copy.flags.auraeffects;
  const partsDiffer = !!partIds && !foundry.utils.equals(partIds, flags.appliedParts);
  if (partsDiffer || context.sync.has(source.uuid)) {
    // Unchanged copies are dropped by the client before reaching the server
    const { _id, _stats, ...data } = getCopyData(source, actor, context, partIds);
    return { ...data, _id: copy.id };
  }
  const { changes } = partIds ? getCopyData(source, actor, context, partIds).system : { changes: getAppliedChanges(source, context) };
  const changesKey = getChangesKey(changes);
  // Copies from before 14.12.0 have no fingerprint
  const changesDiffer = changesKey !== (flags.changesKey ?? getChangesKey(copy._source.system?.changes ?? []));
  const bestValue = source.system.canStack ? undefined : getBestValue(source, context);
  const bestDiffers = (bestValue !== undefined) && (bestValue !== flags.bestValue);
  if (!changesDiffer && !bestDiffers) return null;
  const update = { _id: copy.id, flags: { auraeffects: { changesKey } } };
  if (changesDiffer) update.system = { changes };
  if (bestDiffers) update.flags.auraeffects.bestValue = bestValue;
  return update;
}

/**
 * @typedef AuraState
 * One source aura which reaches the actor, or whose copy the actor has
 * @property {ActiveEffect} source
 * @property {boolean|null} applies   null if nobody could check its conditional script: its copy stays as it is
 * @property {boolean} entered        The actor's token just entered it
 * @property {ActiveEffect} [copy]    The applied copy
 * @property {string[]} [partIds]     The parts the actor gets from it, if it is made up of parts
 */

/**
 * Pick which of several non-stacking auras of the same name applies: the best one. Ties go to the applied one, or with
 * "Prefer Most Recent Aura" to one whose area was just entered.
 * @param {AuraState[]} states
 * @param {PlanContext} context
 * @returns {AuraState}
 */
function pickBest(states, context) {
  const preferLatest = game.settings.get("auraeffects", "preferLatest");
  const rank = state => {
    if (state.copy) return 1;
    return (preferLatest && state.entered) ? 2 : 0;
  };
  return states
    .map(state => ({ state, best: getBestValue(state.source, context), rank: rank(state) }))
    .reduce((a, b) => ((b.best - a.best) || (b.rank - a.rank)) > 0 ? b : a).state;
}

/**
 * Compare the applied aura copies an actor has with the ones it should have. This is the only place which decides that.
 * @param {Actor} actor
 * @param {PlanContext} context
 * @param {Set<string>} [entered]   IDs of the regions the actor's token just entered
 * @returns {{remove: string[], create: object[], update: object[]}}
 */
export function planActor(actor, context, entered = new Set()) {
  const plan = { remove: [], create: [], update: [] };
  // Without any scene in play there's nothing to compare a world actor against
  if (!actor.isToken && !getLiveScenes().length) return plan;

  /** @type {Map<string, AuraState>} */
  const states = new Map();
  for (const check of getAurasInReach(actor)) {
    const applies = passesSettings(check) && (checkCondition(check) ?? context.answers.get(getCheckKey(check)) ?? null);
    const isEntered = entered.has(check.region.id);
    const state = states.get(check.source.uuid);
    if (!state) states.set(check.source.uuid, { source: check.source, applies, entered: isEntered });
    // Several tokens of the actor, or several tokens emitting the aura: one is enough
    else {
      state.applies = (state.applies || applies) ? true : ((state.applies === null) || (applies === null)) ? null : false;
      state.entered ||= isEntered;
    }
  }

  const tokens = getReceivingTokens(actor);
  for (const copy of actor.effects) {
    const uuid = getSourceUuid(copy);
    if (!uuid) continue;
    let state = states.get(uuid);
    if (!state) {
      // Region membership lags behind newly created or reshaped regions; the updateToken hook handles those
      const source = fromUuidSync(uuid, { strict: false });
      const isInside = (source?.type === "auraeffects.aura") && tokens.some(t => t.parent.regions.some(r => {
        return (r.getFlag("auraeffects", "origin") === uuid) && t.testInsideRegion(r);
      }));
      if (isInside) states.set(uuid, state = { source, applies: true, entered: false });
    }
    if (!state || state.copy) plan.remove.push(copy.id);
    else state.copy = copy;
  }

  const wanted = new Set();
  const byName = new Map();
  for (const state of states.values()) {
    if (!(state.applies ?? !!state.copy)) continue;
    if (state.source.system.canStack) {
      wanted.add(state);
      continue;
    }
    const name = getAppliedName(state.source);
    if (!byName.has(name)) byName.set(name, []);
    byName.get(name).push(state);
  }
  const partsByState = new Map();
  for (const group of byName.values()) {
    const base = group.flatMap(state => getParts(state.source) ?? []).find(p => p.base);
    if (!base) wanted.add(pickBest(group, context));
    // An ordinary aura of the same name (e.g. made by hand) competes for the base part
    else for (const state of group) partsByState.set(state, getParts(state.source) ?? [{ id: base.id, base: true }]);
  }
  const preferLatest = game.settings.get("auraeffects", "preferLatest");
  const assigned = assignParts(partsByState, actor, state => getBestValue(state.source, context), preferLatest);
  for (const [state, partIds] of assigned) {
    wanted.add(state);
    if (getParts(state.source)) state.partIds = partIds;
  }

  for (const state of states.values()) {
    if (!wanted.has(state)) {
      if (state.copy) plan.remove.push(state.copy.id);
    } else if (!state.copy) plan.create.push(getCopyData(state.source, actor, context, state.partIds));
    else {
      const update = getCopyUpdate(state.copy, state.source, actor, context, state.partIds);
      if (update) plan.update.push(update);
    }
  }
  return plan;
}
