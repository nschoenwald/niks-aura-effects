/*
 * Setting up the auras of items and keeping them up to date with the rules.
 */
import { DISPOSITIONS } from "../../constants.mjs";
import { getItemsData, hasAdditions, isSameChange, mergeProtectionData, stripSecrets, syncProtectionAura } from "./protection.mjs";
import { AURA_EXPANSION, AURA_OF_PROTECTION, AURA_SYSTEM_KEYS, AUTO_AURAS, EXPANDED_DISTANCE, getAutoAuraFeature, getEffectRule, PROTECTION } from "./rules.mjs";

/** @import { Actor, ActiveEffect, Item } from "@client/documents/_module.mjs" */
/** @import { AutoAuraEffectRule, AutoAuraRule } from "./rules.mjs" */

/* -------------------------------------------- */
/*  Setting up items                            */
/* -------------------------------------------- */

/**
 * The distance formulas this module writes for the Aura of Protection, so that distances a user typed in are left
 * alone when Aura Expansion is gained or lost
 * @returns {Set<string>}
 */
function getGeneratedDistances() {
  return new Set([EXPANDED_DISTANCE, getScaleDistance("aura"), getScaleDistance("aura-radius")]);
}

/**
 * A distance formula following the paladin class's aura scale value, 10 feet without one
 * @param {string} scaleId    Identifier of the class's scale value
 * @returns {string}
 */
function getScaleDistance(scaleId) {
  return `max(10, @scale.paladin.${scaleId})`;
}

/**
 * The Aura of Protection's distance formula for an actor: 30 feet with Aura Expansion, otherwise the paladin class's
 * aura scale value (`aura` in the 2024 class, `aura-radius` in the 2014 class), at least 10 feet
 * @param {Actor} actor
 * @returns {string}
 */
function getProtectionDistance(actor) {
  if (actor.items.some(i => (i.type === "feat") && (i.identifier === AURA_EXPANSION))) return EXPANDED_DISTANCE;
  const paladin = actor.items.find(i => (i.type === "class") && (i.identifier === "paladin"));
  const advancements = Object.values(paladin?._source.system.advancement ?? {});
  const hasLegacyScale = advancements.some(a => (a.type === "ScaleValue") && (a.configuration?.identifier === "aura-radius"));
  return getScaleDistance(hasLegacyScale ? "aura-radius" : "aura");
}

/**
 * The size of an item's area of effect, from its activities or (for spells) the item itself
 * @param {object} itemData
 * @returns {string|null}
 */
function getTemplateSize(itemData) {
  const sizes = [
    ...Object.values(itemData.system?.activities ?? {}).map(a => a.target?.template?.size),
    itemData.system?.target?.template?.size
  ];
  const size = sizes.find(s => Number(s) > 0);
  return size ? String(Number(size)) : null;
}

/**
 * Aura settings for an effect rule
 * @param {AutoAuraEffectRule} effectRule
 * @param {object} itemData   Source data of the item
 * @param {Actor} actor       The actor owning the item
 * @returns {object}          System data of the aura effect
 */
function getAuraSystem(effectRule, itemData, actor) {
  const distance = effectRule.distance === PROTECTION
    ? getProtectionDistance(actor)
    : getTemplateSize(itemData) ?? String(effectRule.distance ?? 0);
  return {
    applyToSelf: effectRule.applyToSelf ?? true,
    bestFormula: effectRule.bestFormula ?? "",
    disposition: effectRule.disposition ?? DISPOSITIONS.FRIENDLY,
    distanceFormula: distance,
    // Change values like the paladin's Charisma bonus refer to the source, not to the creature receiving the aura
    evaluatePreApply: true,
    overrideName: effectRule.nameAfterItem ? itemData.name : "",
    script: (effectRule.script ?? []).join(" && "),
    showRadius: game.settings.get("auraeffects", "defaultVisibility")
  };
}

/**
 * The activity casting a spell, to which its aura effect is linked: the one already applying a matching effect,
 * otherwise the main utility activity
 * @param {object} itemData
 * @param {Set<string>} effectIds   Ids of the effects the rule covers
 * @returns {string|null}           The activity's id
 */
function getCastActivity(itemData, effectIds) {
  const activities = Object.entries(itemData.system?.activities ?? {});
  // The casting utility activity wins over a save activity which applies the effect to failed saves (e.g. the
  // Monster Manual's Spirit Guardians)
  const score = ([, a]) => ((a.type === "utility") ? 4 : 0) + (a.effects?.some(e => effectIds.has(e._id)) ? 3 : 0)
    + ((a.activation?.type === "action") ? 2 : 0) + ((a.type === "heal") ? 1 : 0);
  return activities.sort((a, b) => score(b) - score(a))[0]?.[0] ?? null;
}

/**
 * Set up an item's effects by its rule. Effects which already are auras keep their own settings, so that customized
 * auras survive being copied to another actor; only what this module generated and nobody edited is brought up to
 * date with the rules (refreshAutoAuraEffect).
 * @param {object} itemData   Source data of the item, modified in place
 * @param {string} feature    The item's identifier
 * @param {Actor} actor       The actor owning the item
 * @returns {{ converted: object[], created: object[], activities: Record<string, object[]> }|null}
 *   The changed and created effects and the changed effect lists of activities; null if nothing changed
 */
function configureAutoAuraData(itemData, feature, actor) {
  const rule = AUTO_AURAS[feature];
  const flagKey = rule.paladin ? "paladinAura" : "autoAura";
  const effects = itemData.effects ??= [];
  const activities = itemData.system?.activities ?? {};
  const converted = [];
  const created = [];
  const unlink = new Set();
  const link = {};
  // The feature's own effect isn't merged, only the one made for the allies
  const alliesOnly = rule.effects.some(r => r.alliesOnly);

  // 14.11.0 gave allies the Aura of Alacrity with an aura of its own: turn it into the effect which is merged
  for (const effect of effects) {
    if (!alliesOnly || (effect.type !== "auraeffects.aura") || !effect.flags?.auraeffects?.[flagKey]) continue;
    effect.type = effect.flags.auraeffects.originalType ?? "base";
    effect.transfer = false;
    for (const key of AURA_SYSTEM_KEYS) delete effect.system[key];
    const { originalType, linger, autoAuraState, ...flags } = effect.flags.auraeffects;
    effect.flags.auraeffects = { ...flags, alliesOnly: true };
    converted.push(effect);
  }

  for (const effectRule of rule.effects) {
    const { mode } = effectRule;
    const candidates = effects.filter(e => (e.type !== "auraeffects.aura") && (e.type !== "enchantment")
      && !e.flags?.auraeffects?.[flagKey]);
    let matched;
    let castActivity;
    if (effectRule.match) matched = candidates.filter(effectRule.match);
    else if (mode === "cast") {
      castActivity = getCastActivity(itemData, new Set());
      const linked = new Set((activities[castActivity]?.effects ?? []).map(e => e._id));
      matched = candidates.filter(e => !e.transfer && linked.has(e._id));
    } else matched = candidates;
    if (mode === "cast") castActivity ??= getCastActivity(itemData, new Set(matched.map(e => e._id)));

    // Effects of earlier runs (e.g. a carrier already set up) count as matching, so nothing is created twice
    const configured = effects.some(e => e.flags?.auraeffects?.[flagKey] && (!effectRule.match || effectRule.match(e)));
    // An aura someone made by hand stands in for the one the rule would create, so the item never gets a second one
    const ownAura = effects.some(e => (e.type === "auraeffects.aura") && !e.flags?.auraeffects?.paladinAura
      && !e.flags?.auraeffects?.autoAura);
    const isAura = mode !== "merge";
    const system = isAura ? getAuraSystem(effectRule, itemData, actor) : {};
    const transfer = (mode === "aura");

    for (const effect of matched) {
      const changes = (effect.system?.changes ?? []).filter(c => !effectRule.dropChanges?.test(c.key));
      const update = {
        transfer,
        system: { changes: (!changes.length && effectRule.fill) ? foundry.utils.deepClone(effectRule.fill) : changes },
        flags: { auraeffects: { [flagKey]: feature } }
      };
      if (effectRule.dropStatuses) update.statuses = [];
      if (isAura) {
        update.type = "auraeffects.aura";
        Object.assign(update.system, foundry.utils.deepClone(system));
        update.flags.auraeffects.originalType = effect.type ?? "base";
      }
      foundry.utils.mergeObject(effect, update);
      converted.push(effect);
    }

    if (!matched.length && !configured && !ownAura && effectRule.create) {
      const effect = {
        _id: foundry.utils.randomID(),
        name: itemData.name,
        img: itemData.img,
        type: isAura ? "auraeffects.aura" : "base",
        transfer,
        disabled: !!effectRule.create.disabled,
        description: effectRule.create.description ? stripSecrets(itemData.system?.description?.value) : "",
        statuses: [...(effectRule.create.statuses ?? [])],
        system: {
          ...foundry.utils.deepClone(effectRule.create.system ?? {}),
          ...foundry.utils.deepClone(system),
          changes: foundry.utils.deepClone(effectRule.create.changes ?? [])
        },
        flags: {
          ...foundry.utils.deepClone(effectRule.create.flags ?? {}),
          auraeffects: {
            [flagKey]: feature,
            ...(isAura ? { originalType: "base" } : {}),
            ...(effectRule.alliesOnly ? { alliesOnly: true } : {})
          }
        }
      };
      effects.push(effect);
      created.push(effect);
      matched = [effect];
    }

    // A spell's casting activity applies the aura to the caster; any other activity applying a feature's effect to
    // a target would duplicate what the aura gives, or make the target a second aura source
    for (const effect of matched) {
      if (!effect._id) continue;
      unlink.add(effect._id);
      if ((mode === "cast") && castActivity) (link[castActivity] ??= []).push(effect._id);
    }
  }
  // Automatic auras set up earlier (or just now): bring what this module generated up to date with the rules
  for (const effect of effects) {
    if (!effect.flags?.auraeffects?.[flagKey] || (effect.type === "enchantment")) continue;
    // Before 14.11.0, the Aura of Alacrity's own effect was merged. It becomes the feature's always-on effect again.
    if (alliesOnly && !effect.flags.auraeffects.alliesOnly) {
      effect.transfer = true;
      delete effect.flags.auraeffects[flagKey];
      delete effect.flags.auraeffects.autoAuraState;
      if (!converted.includes(effect)) converted.push(effect);
      continue;
    }
    if (refreshAutoAuraEffect(effect, rule, feature, itemData, actor) && !converted.includes(effect)
      && !created.includes(effect)) converted.push(effect);
  }
  if (!converted.length && !created.length) return null;

  const activityEffects = {};
  for (const [id, activity] of Object.entries(activities)) {
    const before = activity.effects ?? [];
    const kept = before.filter(e => !unlink.has(e._id) || link[id]?.includes(e._id));
    const added = (link[id] ?? []).filter(effectId => !kept.some(e => e._id === effectId)).map(_id => ({ _id }));
    // Drop links to effects which don't exist (some spells ship with one)
    const after = [...kept, ...added].filter(e => !e._id || effects.some(effect => effect._id === e._id));
    if (JSON.stringify(after) === JSON.stringify(before)) continue;
    activity.effects = after;
    activityEffects[id] = after;
  }
  return { converted, created, activities: activityEffects };
}

/* -------------------------------------------- */
/*  Keeping automatic auras up to date          */
/* -------------------------------------------- */

/**
 * Raise to refresh every world's automatic auras on the next GM login after a change the rules in AUTO_AURAS don't
 * show (e.g. in getAuraSystem). Changes to AUTO_AURAS are picked up by themselves.
 */
const AUTO_AURA_CODE_REVISION = 1;

/**
 * @typedef AutoAuraState
 * What this module generated for an automatic aura effect, stored in `flags.auraeffects.autoAuraState`.
 * @property {"create"|"fill"|"convert"} source   Whether the effect was created by the rule, had its empty changes
 *                                                 filled in, or was an existing effect converted as it was
 * @property {object} values                       The generated values (nested like the effect's data) the effect
 *                                                 still has
 * @property {string[]} edited                     Paths of generated values someone changed, which are left alone
 */

/**
 * A fingerprint of the automatic aura rules, so that a GM's login can tell whether they changed since the last
 * refresh
 * @returns {string}
 */
function getAutoAuraRevision() {
  const json = JSON.stringify(AUTO_AURAS, (key, value) => {
    return ((typeof value === "function") || (value instanceof RegExp)) ? String(value) : value;
  });
  let hash = 0;
  for (let i = 0; i < json.length; i++) hash = ((hash * 31) + json.charCodeAt(i)) | 0;
  return `${AUTO_AURA_CODE_REVISION}.${(hash >>> 0).toString(36)}`;
}

/**
 * Whether two values of an effect's data are the same, comparing changes by key, type and value, and statuses in
 * any order
 * @param {string} path
 * @param {*} a
 * @param {*} b
 * @returns {boolean}
 */
function isSameGeneratedValue(path, a, b) {
  if (path === "system.changes") {
    return Array.isArray(a) && Array.isArray(b) && (a.length === b.length) && a.every((c, i) => isSameChange(c, b[i]));
  }
  if (path === "statuses") {
    return Array.isArray(a) && Array.isArray(b) && (JSON.stringify([...a].sort()) === JSON.stringify([...b].sort()));
  }
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

/**
 * How an effect set up before 14.9.0 came to be, judged by whether it still looks like what the rule creates
 * @param {object} effect                 Source data of the effect
 * @param {AutoAuraEffectRule} effectRule
 * @returns {"create"|"fill"|"convert"}
 */
function guessAutoAuraSource(effect, effectRule) {
  const changes = effect.system?.changes ?? [];
  const { create, fill } = effectRule;
  if (create && isSameGeneratedValue("system.changes", changes, create.changes ?? [])
    && isSameGeneratedValue("statuses", effect.statuses ?? [], create.statuses ?? [])) return "create";
  if (fill && isSameGeneratedValue("system.changes", changes, fill)) return "fill";
  return "convert";
}

/**
 * The values this module generates for an automatic aura effect by the current rules, flattened. Not included:
 * whether the aura shows its radius (the user's default when it was set up), the Aura of Protection family's distance
 * (follows Aura Expansion, see onAutoAuraItemChange) and what the Aura of Protection's own effect shows (merged by
 * syncProtectionAura). Name, image, description and whether it's switched on are never touched.
 * @param {AutoAuraEffectRule} effectRule
 * @param {string} feature                The item's identifier
 * @param {object} itemData               Source data of the item
 * @param {Actor} actor                   The actor owning the item
 * @param {"create"|"fill"|"convert"} source
 * @returns {Record<string, *>}
 */
function getGeneratedValues(effectRule, feature, itemData, actor, source) {
  const values = {};
  if (effectRule.mode !== "merge") {
    const { showRadius, distanceFormula, ...system } = getAuraSystem(effectRule, itemData, actor);
    values.system = (effectRule.distance === PROTECTION) ? system : { ...system, distanceFormula };
  }
  if (feature !== AURA_OF_PROTECTION) {
    if ((source === "create") && effectRule.create) {
      const { create } = effectRule;
      values.system = {
        ...values.system,
        ...foundry.utils.deepClone(create.system ?? {}),
        changes: foundry.utils.deepClone(create.changes ?? [])
      };
      values.statuses = [...(create.statuses ?? [])];
      if (create.flags) values.flags = foundry.utils.deepClone(create.flags);
    } else if ((source === "fill") && effectRule.fill) {
      values.system = { ...values.system, changes: foundry.utils.deepClone(effectRule.fill) };
    }
    if (effectRule.dropStatuses) values.statuses = [];
  }
  return foundry.utils.flattenObject(values);
}

/**
 * Bring an automatic aura effect up to date with its rule, modifying its source data in place. Every value this
 * module generated is recorded on the effect (AutoAuraState); a value which still is what was recorded gets the
 * rule's current value, one someone changed is left alone. Effects from before 14.9.0 have no record: their values
 * which match the current rules are recorded, the others count as changed.
 * @param {object} effect       Source data of the effect, flagged as an automatic aura
 * @param {AutoAuraRule} rule
 * @param {string} feature      The item's identifier
 * @param {object} itemData     Source data of the item
 * @param {Actor} actor         The actor owning the item
 * @returns {boolean}           Whether the effect changed
 */
function refreshAutoAuraEffect(effect, rule, feature, itemData, actor) {
  const effectRule = getEffectRule(rule, effect);
  if (!effectRule) return false;
  const state = effect.flags.auraeffects.autoAuraState;
  const source = state?.source ?? guessAutoAuraSource(effect, effectRule);
  const target = getGeneratedValues(effectRule, feature, itemData, actor, source);
  const recorded = state ? foundry.utils.flattenObject(state.values ?? {}) : null;
  const edited = new Set(state?.edited ?? []);
  const values = {};
  let changed = false;
  for (const [path, value] of Object.entries(target)) {
    const current = foundry.utils.getProperty(effect, path);
    if (isSameGeneratedValue(path, current, value)) {
      values[path] = value;
      continue;
    }
    let unedited = false;
    if (recorded && Object.hasOwn(recorded, path)) unedited = isSameGeneratedValue(path, current, recorded[path]);
    // Something the rules newly generate, which the effect doesn't have yet
    else if (recorded) unedited = !edited.has(path) && (current === undefined);
    if (!unedited) continue;
    foundry.utils.setProperty(effect, path, foundry.utils.deepClone(value));
    values[path] = value;
    changed = true;
  }
  const newState = {
    source,
    values: foundry.utils.expandObject(foundry.utils.deepClone(values)),
    edited: Object.keys(target).filter(path => !Object.hasOwn(values, path)).sort()
  };
  if (JSON.stringify(newState) !== JSON.stringify(state ?? null)) {
    effect.flags.auraeffects.autoAuraState = newState;
    changed = true;
  }
  return changed;
}

/**
 * Set up the automatic auras of every world actor and unlinked token, and bring those set up earlier up to date
 * @returns {Promise<number>}   The number of items changed
 */
export async function setUpWorldAutoAuras() {
  if ((game.system.id !== "dnd5e") || !game.settings.get("auraeffects", "paladinAuras")) return 0;
  const actors = new Set(game.actors);
  for (const scene of game.scenes) {
    for (const token of scene.tokens) if (!token.actorLink && token.actor) actors.add(token.actor);
  }
  let count = 0;
  for (const actor of actors) {
    try {
      count += (await configureAutoAuras(actor)).length;
    } catch(err) {
      console.error(`Aura Effects | Setting up automatic auras for ${actor.name} failed`, err);
    }
  }
  return count;
}

/**
 * When the automatic aura rules changed since the last time (a module update), bring every world's automatic auras up
 * to date. Runs on the active GM's login; with Automatic Auras off it waits until they're switched on.
 */
export async function refreshChangedAutoAuras() {
  if ((game.system.id !== "dnd5e") || !game.user.isActiveGM) return;
  if (!game.settings.get("auraeffects", "paladinAuras")) return;
  const revision = getAutoAuraRevision();
  if (game.settings.get("auraeffects", "autoAuraRevision") === revision) return;
  const count = await setUpWorldAutoAuras();
  if (count) console.log(`Aura Effects | Brought the automatic auras of ${count} items up to date`);
  await game.settings.set("auraeffects", "autoAuraRevision", revision);
}

/* -------------------------------------------- */
/*  Hooks                                       */
/* -------------------------------------------- */

/**
 * The update data for an item set up by configureAutoAuraData
 * @param {object} itemData
 * @param {Record<string, object[]>} activities
 * @returns {object}
 */
function getItemUpdate(itemData, activities) {
  const update = { effects: itemData.effects };
  for (const [id, effects] of Object.entries(activities ?? {})) update[`system.activities.${id}.effects`] = effects;
  return update;
}

/**
 * When an item with an automatic aura is added to an actor, set up its effects. Aura of Protection takes in the
 * additions the actor already has; additions gained later are merged in by onAutoAuraItemChange.
 * @param {Item} item         The item being created
 * @param {object} data       The initial creation data
 * @param {object} options    Additional options
 * @param {string} userId     The initiating User's ID
 */
export function onPreCreateItem(item, data, options, userId) {
  if ((game.user.id !== userId) || !(item.parent instanceof Actor)) return;
  if (!game.settings.get("auraeffects", "paladinAuras")) return;
  const feature = getAutoAuraFeature(item);
  if (!feature) return;
  const [itemData] = getItemsData([item]);
  const result = configureAutoAuraData(itemData, feature, item.parent);
  let merged = false;
  if (feature === AURA_OF_PROTECTION) merged = mergeProtectionData([itemData, ...getItemsData(item.parent.items)]);
  if (!result && !merged) return;
  item.updateSource(getItemUpdate(itemData, result?.activities));
}

/**
 * When an actor is created with automatic auras (e.g. imported from a compendium), set up their effects
 * @param {Actor} actor       The actor being created
 * @param {object} data       The initial creation data
 * @param {object} options    Additional options
 * @param {string} userId     The initiating User's ID
 */
export function onPreCreateActor(actor, data, options, userId) {
  if (game.user.id !== userId) return;
  if (!game.settings.get("auraeffects", "paladinAuras")) return;
  const itemsData = getItemsData(actor.items);
  let changed = false;
  for (const itemData of itemsData) {
    const feature = itemData.flags.auraeffects.autoAuraFeature;
    if (feature && configureAutoAuraData(itemData, feature, actor)) changed = true;
  }
  if (mergeProtectionData(itemsData)) changed = true;
  if (!changed) return;
  for (const itemData of itemsData) delete itemData.flags.auraeffects.autoAuraFeature;
  actor.updateSource({ items: itemsData });
}

/**
 * When an actor gains, loses, equips or attunes an item carrying additions, update the Aura of Protection. When it
 * gains or loses Aura Expansion, resize the paladin auras whose distance this module set.
 * @param {Item} item         The item which was created, updated or deleted
 * @param {...*} args         The hook's remaining arguments, ending with the initiating User's ID
 */
export async function onAutoAuraItemChange(item, ...args) {
  if ((game.user.id !== args.at(-1)) || !(item.parent instanceof Actor)) return;
  const actor = item.parent;
  if (hasAdditions(item)) {
    await syncProtectionAura(actor);
    return;
  }
  // Only creation and deletion change Aura Expansion
  if ((args.length > 2) || (item.type !== "feat") || (item.identifier !== AURA_EXPANSION)) return;
  const distanceFormula = getProtectionDistance(actor);
  const generated = getGeneratedDistances();
  for (const owner of actor.items) {
    const updates = owner.effects
      .filter(e => (e.type === "auraeffects.aura") && e.getFlag("auraeffects", "paladinAura")
        && generated.has(e.system.distanceFormula) && (e.system.distanceFormula !== distanceFormula))
      .map(e => ({ _id: e.id, "system.distanceFormula": distanceFormula }));
    if (updates.length) await owner.updateEmbeddedDocuments("ActiveEffect", updates);
  }
}

/* -------------------------------------------- */
/*  API                                         */
/* -------------------------------------------- */

/**
 * Set up the automatic auras an existing actor already has (paladin features, creature traits, spells), as if they
 * had just been added. Effects which already are auras are left alone.
 * @param {Actor} actor
 * @returns {Promise<Item[]>}   The items which were changed
 */
export async function configureAutoAuras(actor) {
  if (game.system.id !== "dnd5e") return [];
  const changedItems = [];
  for (const item of actor.items) {
    const feature = getAutoAuraFeature(item);
    if (!feature) continue;
    const itemData = item.toObject();
    const result = configureAutoAuraData(itemData, feature, actor);
    if (!result) continue;
    // Keep the hooks from merging half-configured additions; the actor is synced once at the end
    const options = { auraeffectsSkipSync: true };
    if (result.converted.length) await item.updateEmbeddedDocuments("ActiveEffect", result.converted.map(e => ({
      _id: e._id,
      type: e.type,
      transfer: e.transfer,
      statuses: e.statuses,
      system: _replace(e.system),
      flags: { ...e.flags, auraeffects: _replace(e.flags.auraeffects) }
    })), options);
    if (result.created.length) await item.createEmbeddedDocuments("ActiveEffect", result.created, { ...options, keepId: true });
    const activityUpdate = getItemUpdate(itemData, result.activities);
    delete activityUpdate.effects;
    if (!foundry.utils.isEmpty(activityUpdate)) await item.update(activityUpdate);
    changedItems.push(item);
  }
  await syncProtectionAura(actor);
  return changedItems;
}

/** @deprecated The name from before spells and creature traits were added (14.5.0); same function */
export const configurePaladinAuras = configureAutoAuras;
