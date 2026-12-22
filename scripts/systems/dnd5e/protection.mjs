/*
 * Merging the always-on features which work inside the Aura of Protection into its aura effect.
 */
import { AURA_OF_PROTECTION, AUTO_AURAS, getAutoAuraFeature, getEffectRule } from "./rules.mjs";

/** @import { Actor, ActiveEffect, Item } from "@client/documents/_module.mjs" */
/** @import { AuraPart } from "../../parts.mjs" */
/** @import { AutoAuraEffectRule } from "./rules.mjs" */

/**
 * @typedef PaladinAuraAddition
 * @property {string} feature       The item's identifier
 * @property {string} name          Name of the item
 * @property {string} img
 * @property {AutoAuraEffectRule} rule
 * @property {string} description   The item's description (HTML), empty if it shouldn't be used
 * @property {object[]} effects     Source data of the item's enabled carrier effects
 */

/**
 * Whether dnd5e suppresses the effects of an item, from its source data (Item5e#areEffectsSuppressed)
 * @param {object} itemData
 * @returns {boolean}
 */
function areEffectsSuppressed(itemData) {
  const system = itemData.system ?? {};
  const requireEquipped = (itemData.type !== "consumable") || ["rod", "trinket", "wand"].includes(system.type?.value);
  if (requireEquipped && (system.equipped === false)) return true;
  return !system.attuned && (system.attunement === "required");
}

/**
 * The additions to merge into the Aura of Protection, from item source data
 * @param {object[]} itemsData    Source data of the actor's items
 * @returns {PaladinAuraAddition[]}
 */
function getAdditions(itemsData) {
  const additions = [];
  for (const itemData of itemsData) {
    if (areEffectsSuppressed(itemData)) continue;
    // Only effects a merge rule covers: carriers left from older rules aren't
    const effects = (itemData.effects ?? []).filter(e => (e.type !== "auraeffects.aura") && !e.transfer && !e.disabled
      && e.flags?.auraeffects?.paladinAura && (getEffectRule(AUTO_AURAS[e.flags.auraeffects.paladinAura] ?? { effects: [] }, e)?.mode === "merge"));
    if (!effects.length) continue;
    const feature = effects[0].flags.auraeffects.paladinAura;
    const rule = AUTO_AURAS[feature];
    const description = (rule?.itemText === false) ? "" : (itemData.system?.description?.value ?? "");
    additions.push({ feature, name: itemData.name, img: itemData.img, rule: getEffectRule(rule, effects[0]), description, effects });
  }
  return additions;
}

/**
 * Source data of an actor's items, each marked with the automatic aura it represents
 * @param {Iterable<Item>} items
 * @returns {object[]}
 */
export function getItemsData(items) {
  return Array.from(items, item => {
    const itemData = item.toObject();
    foundry.utils.setProperty(itemData, "flags.auraeffects.autoAuraFeature", getAutoAuraFeature(item));
    return itemData;
  });
}

/**
 * A feature's description for the merged aura: a heading with its name and its rules text, without secret
 * sections (e.g. "Foundry Note")
 * @param {string} name
 * @param {string} description
 * @returns {string}
 */
function getDescriptionSection(name, description) {
  return `<h4>${foundry.utils.escapeHTML(name)}</h4>${stripSecrets(description)}`;
}

/**
 * Rules text without secret sections (e.g. "Foundry Note")
 * @param {string} [description]
 * @returns {string}
 */
export function stripSecrets(description) {
  return (description ?? "").replace(/<section[^>]*class="[^"]*\bsecret\b[^"]*"[^>]*>[\s\S]*?<\/section>/g, "").trim();
}

/**
 * Whether two changes are the same by key, type and value
 * @param {object} a
 * @param {object} b
 * @returns {boolean}
 */
export function isSameChange(a, b) {
  return (a.key === b.key) && (String(a.value) === String(b.value)) && ((a.type ?? "add") === (b.type ?? "add"));
}

/**
 * Compute the Aura of Protection effect with the additions merged in. What was merged before is taken out first, so
 * that edits a user made to the effect itself are kept.
 * @param {object} effectData             Source data of the Aura of Protection's aura effect
 * @param {object} protectionData         Source data of the Aura of Protection item
 * @param {PaladinAuraAddition[]} additions
 * @returns {object|null}                 Update data for the effect; null if nothing changes
 */
function getMergedProtectionUpdate(effectData, protectionData, additions) {
  const previous = effectData.flags?.auraeffects?.paladinAuraMerged ?? {};
  const currentChanges = effectData.system?.changes ?? [];
  const currentStatuses = effectData.statuses ?? [];
  const currentDescription = effectData.description ?? "";

  // The effect without the previous additions
  const changes = [...currentChanges];
  for (const merged of previous.changes ?? []) {
    const index = changes.findIndex(c => isSameChange(c, merged));
    if (index >= 0) changes.splice(index, 1);
  }
  const statuses = currentStatuses.filter(s => !previous.statuses?.includes(s));
  let description = currentDescription;
  if (previous.description && description.includes(previous.description)) {
    description = description.replace(previous.description, "");
  }

  // The current additions
  const merged = { changes: [], statuses: [], description: "" };
  for (const { effects } of additions) {
    for (const effect of effects) {
      merged.changes.push(...foundry.utils.deepClone(effect.system?.changes ?? []));
      for (const status of effect.statuses ?? []) {
        if (!statuses.includes(status) && !merged.statuses.includes(status)) merged.statuses.push(status);
      }
    }
  }
  /** @type {AuraPart[]} */
  const parts = [{ id: AURA_OF_PROTECTION, base: true }];
  if (additions.length) {
    const sections = [getDescriptionSection(protectionData.name, protectionData.system?.description?.value)];
    parts[0].description = sections[0];
    for (const addition of additions) {
      const ownText = addition.effects.map(e => e.description ?? "").filter(d => d.trim()).join("");
      const names = addition.effects.map(e => `<p>${foundry.utils.escapeHTML(e.name)}</p>`).join("");
      const section = getDescriptionSection(addition.name, ownText || addition.description || names);
      sections.push(section);
      const { feature, name, img, rule, effects } = addition;
      parts.push({
        id: feature, name, img, description: section,
        changes: effects.flatMap(e => foundry.utils.deepClone(e.system?.changes ?? [])),
        statuses: Array.from(new Set(effects.flatMap(e => e.statuses ?? []))),
        ...(rule.alliesOnly ? { alliesOnly: true } : {}),
        ...(rule.linger ? { linger: { duration: { ...rule.linger } } } : {})
      });
    }
    merged.description = sections.join("");
  }

  const update = {
    "system.changes": [...changes, ...merged.changes],
    statuses: [...statuses, ...merged.statuses],
    description: description + merged.description,
    "flags.auraeffects.paladinAuraMerged": merged,
    // Which paladin gives which of these is decided per creature, see parts.mjs
    "flags.auraeffects.parts": parts
  };
  const unchanged = (JSON.stringify(update["system.changes"]) === JSON.stringify(currentChanges))
    && (JSON.stringify(update.statuses) === JSON.stringify(currentStatuses))
    && (update.description === currentDescription)
    && (JSON.stringify(merged) === JSON.stringify(previous))
    && (JSON.stringify(parts) === JSON.stringify(effectData.flags?.auraeffects?.parts));
  return unchanged ? null : update;
}

/**
 * Find the Aura of Protection's aura effect among item source data
 * @param {object[]} itemsData
 * @returns {{ itemData: object, effectData: object }|null}
 */
function findProtectionAura(itemsData) {
  for (const itemData of itemsData) {
    if (itemData.flags?.auraeffects?.autoAuraFeature !== AURA_OF_PROTECTION) continue;
    const effectData = itemData.effects?.find(e => (e.type === "auraeffects.aura")
      && (e.flags?.auraeffects?.paladinAura === AURA_OF_PROTECTION));
    if (effectData) return { itemData, effectData };
  }
  return null;
}

/**
 * Merge the additions into the Aura of Protection within item source data, modifying it in place
 * @param {object[]} itemsData    Source data of all the actor's items, marked by getItemsData
 * @returns {boolean}             Whether anything changed
 */
export function mergeProtectionData(itemsData) {
  const protection = findProtectionAura(itemsData);
  if (!protection) return false;
  const update = getMergedProtectionUpdate(protection.effectData, protection.itemData, getAdditions(itemsData));
  if (!update) return false;
  for (const [key, value] of Object.entries(update)) foundry.utils.setProperty(protection.effectData, key, value);
  return true;
}

/**
 * Bring an actor's Aura of Protection effect up to date with the additions the actor has
 * @param {Actor} actor
 */
export async function syncProtectionAura(actor) {
  const itemsData = getItemsData(actor.items);
  const protection = findProtectionAura(itemsData);
  if (!protection) return;
  const update = getMergedProtectionUpdate(protection.effectData, protection.itemData, getAdditions(itemsData));
  if (!update) return;
  update["flags.auraeffects.paladinAuraMerged"] = _replace(update["flags.auraeffects.paladinAuraMerged"]);
  const effect = actor.items.get(protection.itemData._id)?.effects.get(protection.effectData._id);
  await effect?.update(update);
}

/**
 * Whether an item carries additions to the Aura of Protection
 * @param {Item} item
 * @returns {boolean}
 */
export function hasAdditions(item) {
  return AUTO_AURAS[getAutoAuraFeature(item)]?.effects.some(r => r.mode === "merge") ?? false;
}

/**
 * When the effect of an addition is created, edited, toggled or deleted, update the Aura of Protection
 * @param {ActiveEffect} effect   The effect
 * @param {...*} args             The hook's remaining arguments, ending with the initiating User's ID
 */
export async function onAdditionEffectChange(effect, ...args) {
  const userId = args.at(-1);
  const options = args.at(-2);
  if ((game.user.id !== userId) || options?.auraeffectsSkipSync) return;
  if ((effect.type === "auraeffects.aura") || !effect.getFlag("auraeffects", "paladinAura")) return;
  const item = effect.parent;
  if (!(item instanceof Item) || !(item.parent instanceof Actor)) return;
  await syncProtectionAura(item.parent);
}
