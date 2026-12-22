/*
 * D&D 5e: hooks and settings of the automatic auras.
 */
import { registerTrustedScripts } from "../../conditions.mjs";
import { onConcentrationEnd, onPostUseCastAura, onPreCreateCastAura, onPreCreateCircleRegion, onPreUseCastAura, onTemplateTargetFilter } from "./casting.mjs";
import { onAdditionEffectChange } from "./protection.mjs";
import { AUTO_AURAS } from "./rules.mjs";
import { onAutoAuraItemChange, onPreCreateActor, onPreCreateItem, refreshChangedAutoAuras } from "./setup.mjs";

export function registerDnd5e() {
  registerDnd5eHooks();
  registerDnd5eSettings();
}

function registerDnd5eHooks() {
  // The conditions this module writes into automatic auras may run on every client, including the GM's
  registerTrustedScripts(Object.values(AUTO_AURAS).flatMap(rule => rule.effects.map(r => (r.script ?? []).join(" && "))));
  Hooks.on("preCreateItem", onPreCreateItem);
  Hooks.on("preCreateActor", onPreCreateActor);
  Hooks.on("createItem", onAutoAuraItemChange);
  Hooks.on("updateItem", onAutoAuraItemChange);
  Hooks.on("deleteItem", onAutoAuraItemChange);
  Hooks.on("preCreateActiveEffect", onPreCreateCastAura);
  Hooks.on("dnd5e.preUseActivity", onPreUseCastAura);
  Hooks.on("dnd5e.postUseActivity", onPostUseCastAura);
  Hooks.on("niks-dnd5e-tweaks.templateTargetFilter", onTemplateTargetFilter);
  Hooks.on("preCreateRegion", onPreCreateCircleRegion);
  Hooks.on("deleteActiveEffect", onConcentrationEnd);
  Hooks.on("createActiveEffect", onAdditionEffectChange);
  Hooks.on("updateActiveEffect", onAdditionEffectChange);
  Hooks.on("deleteActiveEffect", onAdditionEffectChange);
  // In "ready", so activity types added by other modules are covered too
  Hooks.once("ready", allowAurasAsAppliedEffects);
}

/**
 * Let aura effects be picked as "Applied Effects" of every activity type that accepts normal effects. dnd5e only
 * offers effect types listed in the activity's `effects.element.supportedTypes`, which is `base` by default.
 */
function allowAurasAsAppliedEffects() {
  for (const activityType of Object.values(CONFIG.DND5E.activityTypes)) {
    const elementField = activityType.documentClass?.schema.getField("effects.element");
    if (elementField?.supportedTypes?.has("base")) elementField.supportedTypes.add("auraeffects.aura");
  }
}

function registerDnd5eSettings() {
  // The key predates the spells and creature traits
  game.settings.register("auraeffects", "paladinAuras", {
    name: "AURAEFFECTS.SETTINGS.PaladinAuras.Name",
    hint: "AURAEFFECTS.SETTINGS.PaladinAuras.Hint",
    scope: "world",
    config: true,
    type: Boolean,
    default: true,
    onChange: () => refreshChangedAutoAuras()
  });
  // Fingerprint of the automatic aura rules the world's auras were last brought up to date with
  game.settings.register("auraeffects", "autoAuraRevision", {
    scope: "world",
    config: false,
    type: String,
    default: ""
  });
}
