/*
 * Spells whose aura starts with the casting and ends with Concentration.
 */
import { getActorTokens } from "../../helpers.mjs";
import { AURA_SYSTEM_KEYS, AUTO_AURAS, getAutoAuraFeature } from "./rules.mjs";

/** @import { Actor, ActiveEffect, Item } from "@client/documents/_module.mjs" */
/** @import { AutoAuraEffectRule } from "./rules.mjs" */

/**
 * A spell's aura applied from the chat card makes the caster the source. Applied to anyone else, it becomes a plain
 * effect instead, so that the target doesn't emit a second aura.
 * @param {ActiveEffect} effect   The effect being created
 * @param {object} data           The initial creation data
 * @param {object} options        Additional options
 * @param {string} userId         The initiating User's ID
 * @returns {boolean|void}
 */
export function onPreCreateCastAura(effect, data, options, userId) {
  if ((game.user.id !== userId) || (effect.type !== "auraeffects.aura")) return;
  const actor = effect.parent;
  if (!(actor instanceof Actor) || !effect.getFlag("auraeffects", "autoAura")) return;
  const originUuid = effect.system.origin?.activity || effect.origin || "";
  const itemUuid = originUuid.split(".Activity.")[0].split(".ActiveEffect.")[0];
  const caster = itemUuid ? fromUuidSync(itemUuid, { strict: false })?.actor : null;
  if (!caster || (caster.uuid === actor.uuid)) return;
  // A creature inside the caster's aura already gets the aura's copy (e.g. applied to every target from the chat card)
  if (isInCastAura(actor, caster, effect)) return false;
  const effectData = effect.toObject();
  effectData.type = effectData.flags.auraeffects.originalType ?? "base";
  for (const key of AURA_SYSTEM_KEYS) delete effectData.system[key];
  delete effectData.flags.auraeffects;
  ActiveEffect.implementation.create(effectData, { parent: actor }).catch(err => console.error(err));
  return false;
}

/**
 * Whether one of an actor's tokens is inside the aura a caster emits for the same spell effect
 * @param {Actor} actor           The actor receiving the effect
 * @param {Actor} caster          The caster
 * @param {ActiveEffect} effect   The effect being created on the actor
 * @returns {boolean}
 */
function isInCastAura(actor, caster, effect) {
  const source = effect._stats?.duplicateSource ?? effect._stats?.compendiumSource;
  const feature = effect.getFlag("auraeffects", "autoAura");
  const casterAuras = caster.effects.filter(e => (e.type === "auraeffects.aura") && !e.disabled
    && ((source && (e._stats?.duplicateSource === source)) || (e.getFlag("auraeffects", "autoAura") === feature)));
  if (!casterAuras.length) return false;
  const origins = new Set(casterAuras.map(e => e.uuid));
  return getActorTokens(actor).some(t => Array.from(t.regions).some(r => origins.has(r.flags?.auraeffects?.origin)));
}

/**
 * Whether midi-qol applies item effects itself; it then targets and applies as it does for any spell
 * @returns {boolean}
 */
function midiAppliesItemEffects() {
  if (!game.modules.get("midi-qol")?.active) return false;
  let value;
  try {
    value = (globalThis.MidiQOL?.configSettings?.() ?? game.settings.get("midi-qol", "ConfigSettings"))?.autoItemEffects;
  } catch {
    return false;
  }
  return Boolean(value) && (value !== "off") && (value !== "none");
}

/**
 * The aura effects a spell's activity applies to its caster (rules in `cast` mode), with their rules
 * @param {Activity} activity
 * @returns {{ effect: ActiveEffect, rule: AutoAuraEffectRule }[]}
 */
function getCastAuras(activity) {
  const item = activity?.item;
  if (!item?.actor || !game.settings.get("auraeffects", "paladinAuras")) return [];
  const rule = AUTO_AURAS[getAutoAuraFeature(item)];
  const castRule = rule?.effects.find(r => r.mode === "cast");
  if (!castRule) return [];
  const linked = new Set((activity.effects ?? []).map(e => e._id ?? e.effect?.id));
  return item.effects
    .filter(e => (e.type === "auraeffects.aura") && e.getFlag("auraeffects", "autoAura") && linked.has(e.id))
    .map(effect => ({ effect, rule: castRule }));
}

/**
 * The spell's area is still placed as configured (the "place measured template" checkbox is left alone), since
 * animation modules such as Automated Animations or BLFX may hang their effects on it. Removed when Concentration ends
 * (see onConcentrationEnd); Nik's DnD5e Tweaks' area targeting only targets the caster (onTemplateTargetFilter).
 * dnd5e records the user's current targets on the usage card (e.g. the enemy of the last attack, or everyone in an
 * earlier area), and the card's effect tray applies to those in "Targeted" mode. The aura reaches everyone in range by
 * itself, so the card records only the caster, like Nik's DnD5e Tweaks does for activities that affect "Self". The
 * user's own targets are left alone.
 * @param {Activity} activity
 * @param {object} usageConfig
 * @param {object} dialogConfig
 * @param {object} messageConfig
 */
export function onPreUseCastAura(activity, usageConfig, dialogConfig, messageConfig) {
  if (midiAppliesItemEffects()) return;
  const auras = getCastAuras(activity);
  if (!auras.length || auras.some(a => a.rule.keepArea)) return;
  const system = messageConfig?.data?.system;
  if (!Array.isArray(system?.targets)) return;
  const token = activity.getUsageToken?.() ?? activity.item.actor.getActiveTokens()[0]?.document;
  const TargetsField = dnd5e.dataModels?.chatMessage?.fields?.TargetsField;
  system.targets = (token && TargetsField?.getDescriptors) ? TargetsField.getDescriptors([token]) : [];
}

/**
 * When the area of a spell whose aura replaces it is placed anyway (checkbox in the casting dialog), Nik's DnD5e Tweaks
 * would target everyone in it and record them on the chat card. The aura reaches them by itself, so only the caster is
 * targeted, as without the area. Hook of Tweaks' Auto-Target Tokens in Spell Templates (14.117.0).
 * @param {Activity|null} activity
 * @param {{selfOnly: boolean}} filter
 */
export function onTemplateTargetFilter(activity, filter) {
  if (!activity || midiAppliesItemEffects()) return;
  const auras = getCastAuras(activity);
  if (auras.length && !auras.some(a => a.rule.keepArea)) filter.selfOnly = true;
}

/**
 * Apply a spell's aura to its caster as soon as it is cast, as dnd5e's chat card would
 * (EffectApplicationElement#_prepareEffectData, same in 6.0 and 6.1): tied to Concentration, with the spell level
 * and scaling of the cast. Applying it from the chat card again only enables the existing effect.
 * @param {Activity} activity
 * @param {object} usageConfig
 * @param {object} results
 */
export async function onPostUseCastAura(activity, usageConfig, results) {
  try {
    if (midiAppliesItemEffects()) return;
    const auras = getCastAuras(activity);
    if (!auras.length) return;
    const actor = activity.item.actor;
    if (!actor.isOwner) return;
    const message = results?.message;
    const scaledActivity = message?.getAssociatedActivity?.({ scaled: true }) ?? activity;
    const concentration = actor.effects.get(message?.system?.concentration);
    for (const { effect } of auras) {
      const sourceKey = effect.inCompendium ? "compendiumSource" : "duplicateSource";
      const changes = scaledActivity.getAppliedEffectChanges?.(effect, { chatMessage: message, target: actor }) ?? {};
      foundry.utils.mergeObject(changes, {
        flags: { dnd5e: { dependentOn: concentration?.uuid, scaling: message?.system?.scaling, spellLevel: message?.system?.level } },
        system: {
          origin: {
            activity: scaledActivity.uuid,
            effect: concentration?.uuid,
            message: message?.uuid,
            profile: scaledActivity.effects?.find(e => (e._id === effect.id))?._id
          }
        }
      });
      const existing = actor.effects.find(e => e._stats?.[sourceKey] === effect.uuid);
      if (existing) {
        await existing.update(foundry.utils.mergeObject({
          disabled: false,
          duration: { expired: false },
          start: effect.constructor.getEffectStart()
        }, changes));
        continue;
      }
      const effectData = foundry.utils.mergeObject({
        ...effect.toObject(),
        disabled: false,
        transfer: false,
        _stats: { [sourceKey]: effect.uuid, [effect.inCompendium ? "duplicateSource" : "compendiumSource"]: null }
      }, changes);
      effectData.system.changes = await ActiveEffect.implementation.forApplication(effectData.system.changes,
        scaledActivity, actor);
      await ActiveEffect.implementation.create(effectData, { parent: actor });
    }
  } catch (err) {
    console.error("Aura Effects | Applying the spell's aura to its caster failed", err);
  }
}

/**
 * Circle of Power's area would apply the effect through a region behavior (dnd5e's, or Nik's DnD5e Tweaks' for other
 * versions of the spell). Once the spell carries the aura, the area stays as a marker without behaviors, so that
 * creatures don't receive the effect twice. Both modules skip the behaviors on this option.
 * @param {RegionDocument} region   The region being created
 * @param {object} data             The initial creation data
 * @param {object} options          Additional options, passed on to the creation operation
 */
export function onPreCreateCircleRegion(region, data, options) {
  const itemUuid = region.getFlag("dnd5e", "item");
  if (!itemUuid) return;
  const item = fromUuidSync(itemUuid, { strict: false });
  if (!item?.effects?.some(e => (e.type === "auraeffects.aura") && (e.getFlag("auraeffects", "autoAura") === "circle-of-power"))) return;
  options.dnd5e = { ...options.dnd5e, createActivityBehaviors: false };
  // dnd5e doesn't tie placed areas to concentration; mark it so that onConcentrationEnd can remove it
  region.updateSource({ "flags.auraeffects.castTemplate": true });
}

/**
 * When concentration on a spell ends, remove the areas marked by onPreCreateCircleRegion which were placed for it.
 * dnd5e leaves placed areas behind; for Circle of Power the aura has taken over, so the area would only linger.
 * @param {ActiveEffect} effect   The effect being deleted
 */
export function onConcentrationEnd(effect) {
  if (!game.user.isActiveGM || !(effect.parent instanceof Actor)) return;
  if ((effect.system?.type !== "concentrating") && !effect.statuses?.has(CONFIG.specialStatusEffects.CONCENTRATING)) return;
  const itemUuid = effect.flags?.dnd5e?.item?.uuid;
  if (!itemUuid) return;
  for (const scene of game.scenes) {
    const ids = scene.regions
      .filter(r => r.flags?.auraeffects?.castTemplate && (r.flags.dnd5e?.item === itemUuid))
      .map(r => r.id);
    if (ids.length) scene.deleteEmbeddedDocuments("Region", ids).catch(err => console.error(err));
  }
}
