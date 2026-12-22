/*
 * Which D&D 5e features, creature traits and spells are set up as auras, and how.
 */
import { DISPOSITIONS } from "../../constants.mjs";

/** @import { Actor, ActiveEffect, Item } from "@client/documents/_module.mjs" */

/** Conditions which switch an aura off: Incapacitated, every condition which includes it, and Dead */
const INACTIVE_STATUSES = '["dead", "incapacitated", "paralyzed", "petrified", "stunned", "unconscious"]';

/** Conditional script: the aura's source can act */
const SOURCE_ACTIVE = `!${INACTIVE_STATUSES}.some(status => sourceToken.actor.statuses.has(status))`;

/** Conditional script: the creature receiving the aura can act */
const TARGET_ACTIVE = `!${INACTIVE_STATUSES}.some(status => actor.statuses.has(status))`;

/** Conditional script: the creature receiving the aura is an Undead */
const TARGET_UNDEAD = 'actor.system.details?.type?.value === "undead"';

/** Conditional script: the creature receiving the aura is a Beast */
const TARGET_BEAST = 'actor.system.details?.type?.value === "beast"';

/** Conditional script: the source has an Aura of Protection */
const SOURCE_HAS_PROTECTION = 'sourceToken.actor.items.some(i => i.identifier === "aura-of-protection")';

/** Identifier of the feature which widens the Aura of Protection to 30 feet */
export const AURA_EXPANSION = "aura-expansion";

/** Distance once the paladin has Aura Expansion */
export const EXPANDED_DISTANCE = "30";

/** Identifier of the Aura of Protection feature, whose aura effect carries the additions */
export const AURA_OF_PROTECTION = "aura-of-protection";

/** Distance marker: the Aura of Protection's area */
export const PROTECTION = "protection";

/** Keys the aura effect type adds to the system data */
export const AURA_SYSTEM_KEYS = ["applyToSelf", "bestFormula", "canStack", "collisionType", "color", "combatOnly",
  "disableOnHidden", "distanceFormula", "disposition", "evaluatePreApply", "overrideName", "regionDisplay", "script",
  "showRadius"];

const advantage = key => ({ key, type: "dnd5e.advantage", value: 1 });
const add = (key, value) => ({ key, type: "add", value });
const hasChange = (effect, pattern) => (effect.system?.changes ?? []).some(c => pattern.test(c.key));

/**
 * @typedef AutoAuraEffectRule
 * How one kind of effect of a feature or spell is set up.
 * @property {"aura"|"merge"|"cast"} mode
 *   - `aura`: the effect becomes an aura emitted by the actor owning the item.
 *   - `merge`: an always-on addition to the Aura of Protection. The effect stays on the item as the source of the
 *     changes but no longer applies itself; its changes, statuses and description are added to the Aura of
 *     Protection's aura effect.
 *   - `cast`: a spell's effect becomes an aura template. Applying it to the caster from the chat card (which ends
 *     with Concentration) makes the caster the source.
 * @property {(effect: object) => boolean} [match]   Which existing effects this rule covers. Default: every effect
 *                                                   for `aura`/`merge`, the effects of the casting activity for
 *                                                   `cast`.
 * @property {{ changes?: object[], statuses?: string[], system?: object, flags?: object, description?: boolean,
 *   disabled?: boolean }} [create]
 *   Effect to create when the item has none matching (named after the item). `description` copies the item's rules
 *   text; `disabled` creates it switched off, for effects switched on by hand.
 * @property {object[]} [fill]                       Changes for matching effects which come without any.
 * @property {boolean} [dropStatuses]                Remove statuses from matching effects (they would be applied).
 * @property {RegExp} [dropChanges]                  Remove changes whose key matches.
 * @property {{ expiry: string }} [linger]           `merge` only: a creature which loses the aura in combat keeps this
 *                                                   feature's benefits as an effect of its own until this expiry event
 *                                                   (e.g. dnd5e's `targetEnd`); see addLingerOperations in linger.mjs
 * @property {boolean} [alliesOnly]                  `merge` only: the feature's own effect stays as it is, for the
 *                                                   paladin, and the rule creates another one for the allies (flag
 *                                                   `alliesOnly`). Paladins with the feature don't get it from others.
 * @property {string|number} [distance]              `PROTECTION`, or the distance used when the item has no area
 * @property {number} [disposition]                  DISPOSITIONS value, default FRIENDLY
 * @property {boolean} [applyToSelf]                 Default true
 * @property {string[]} [script]                     Conditions, all of which must hold
 * @property {string} [bestFormula]
 * @property {boolean} [nameAfterItem]               Applied copies are named after the item, not the effect
 * @property {boolean} [keepArea]                    `cast` only: the spell's area does more than the aura (Spirit
 *                                                   Guardians' damage through Nik's DnD5e Tweaks), so targeting stays
 *                                                   as usual. By default only the caster is targeted.
 */

/**
 * @typedef AutoAuraRule
 * @property {string[]} [types]                      Item types, default ["feat"]
 * @property {boolean} [paladin]                     Part of the Aura of Protection family (flag `paladinAura`,
 *                                                   resized by Aura Expansion); others are flagged `autoAura`
 * @property {boolean} [itemText]                    Whether merged additions describe themselves with the item's
 *                                                   description (default true)
 * @property {AutoAuraEffectRule[]} effects
 */

/** Settings shared by the Aura of Protection family */
const PALADIN_AURA = { mode: "aura", distance: PROTECTION, script: [SOURCE_ACTIVE] };

/**
 * Features, traits and spells set up as auras automatically, by item identifier.
 * @type {Record<string, AutoAuraRule>}
 */
export const AUTO_AURAS = {
  // Paladin
  [AURA_OF_PROTECTION]: {
    paladin: true,
    effects: [{
      ...PALADIN_AURA,
      bestFormula: "max(1, @abilities.cha.mod)",
      // 2014 SRD class feature, which comes without an effect
      create: { changes: [add("system.bonuses.abilities.save", "max(1, @abilities.cha.mod)")] }
    }]
  },
  "aura-of-courage": { paladin: true, effects: [{ mode: "merge", create: { changes: [add("system.traits.ci.value", "frightened")] } }] },
  "aura-of-devotion": { paladin: true, effects: [{ mode: "merge", create: { changes: [add("system.traits.ci.value", "charmed")] } }] },
  // Player's Handbook, Oath of Glory. The paladin's own +10 feet stays the feature's own effect, which works while the
  // aura is inactive too; allies get theirs with the Aura of Protection. The rules keep it until the end of their next
  // turn once they enter or start their turn there: the aura gives it while they are inside, and an ally who loses the
  // aura in combat keeps it until the end of their next turn (dnd5e's "end of target's turn" skips the turn the effect
  // starts on), which is the same turn the rules arrive at.
  "aura-of-alacrity": {
    paladin: true,
    effects: [{
      mode: "merge",
      alliesOnly: true,
      match: e => !!e.flags?.auraeffects?.alliesOnly,
      linger: { expiry: "targetEnd" },
      create: { changes: [add("system.attributes.movement.bonus", "10")] }
    }]
  },
  // Player's Handbook, Oath of the Ancients
  "aura-of-warding": {
    paladin: true,
    // The PHB effect; added for copies of the feature which lost it or never had one
    effects: [{ mode: "merge", create: { changes: ["necrotic", "psychic", "radiant"].map(t => add("system.traits.dr.value", t)) } }]
  },
  // World of Warcraft, Oath of the Ebon Blade
  "aura-of-deathly-endurance": {
    paladin: true,
    effects: [{ mode: "merge", create: { changes: ["cold", "necrotic", "psychic"].map(t => add("system.traits.dr.value", t)) } }]
  },
  // Player's Handbook, Oath of Glory capstone: a toggled effect granting Half Cover, kept as its own aura so it can
  // be switched on from the actor
  "smite-of-protection": { paladin: true, effects: [{ ...PALADIN_AURA, create: { statuses: ["coverHalf"], disabled: true } }] },
  // Heroes of Faerûn, Oath of the Noble Genies: one toggled effect per damage type, kept as auras for the same reason
  "aura-of-elemental-shielding": { paladin: true, effects: [PALADIN_AURA] },
  // World of Warcraft: Twisted Aura of a paladin attuned to the weapon
  frostmourne: {
    paladin: true,
    types: ["weapon"],
    itemText: false,
    effects: [
      // Numb to Cold: allies in the Aura of Protection are immune to Cold damage
      { mode: "merge", match: e => !e.transfer && hasChange(e, /^system\.traits\.di\.value$/) },
      // Marshal Undead: Undead of your choice (excluding you) have Advantage on attack rolls and saving throws
      {
        ...PALADIN_AURA,
        match: e => hasChange(e, /^system\.rolls\.attack\.mode$/),
        applyToSelf: false,
        script: [SOURCE_ACTIVE, SOURCE_HAS_PROTECTION, TARGET_UNDEAD]
      }
    ]
  },

  // Creature traits
  // Monster Manual: Questing Knight. The effect lists the conditions it grants immunity to as statuses too, and is
  // named after them; allies receive it under the trait's name instead.
  "aura-of-bravery": { effects: [{ mode: "aura", distance: 30, dropStatuses: true, nameAfterItem: true }] },
  // Monster Manual: Hobgoblin Captain, Hobgoblin Warlord; Forge of the Artificer: Emerald Claw Commander
  "aura-of-authority": {
    effects: [{ mode: "aura", distance: 10, script: [SOURCE_ACTIVE], create: { changes: [advantage("attack"), advantage("save")] } }]
  },
  // Monster Manual: Death Knight; Ravenloft: Lord Soth; Arcana Unleashed: Necromancer Archmage
  "marshal-undead": {
    effects: [{
      mode: "aura",
      distance: 60,
      applyToSelf: false,
      script: [SOURCE_ACTIVE, TARGET_UNDEAD],
      fill: [advantage("attack"), advantage("save")],
      create: { changes: [advantage("attack"), advantage("save")] }
    }]
  },
  // World of Warcraft: Houndmaster Loksey
  "aura-of-loyalty": { effects: [{ mode: "aura", distance: 30, disposition: DISPOSITIONS.ANY, script: [SOURCE_ACTIVE, TARGET_BEAST] }] },
  // Dungeon Master's Guide
  "gloom-shroud": {
    effects: [{
      mode: "aura",
      distance: 20,
      disposition: DISPOSITIONS.ANY,
      applyToSelf: false,
      create: { changes: [add("system.abilities.cha.check.roll.mode", -1), add("system.abilities.cha.save.roll.mode", -1)] }
    }]
  },
  // Ravenloft, Bard: Half Cover within Spirit Guardians, switched on by hand
  "empowered-channeling": { effects: [{ mode: "aura", distance: 15, match: e => e.statuses?.includes("coverHalf") }] },

  // Spells
  "pass-without-trace": { types: ["spell"], effects: [{ mode: "cast", distance: 30 }] },
  "holy-aura": {
    types: ["spell"],
    effects: [{ mode: "cast", distance: 30, match: e => !e.transfer && hasChange(e, /save\.roll\.mode$/), dropChanges: /^token\./ }]
  },
  "aura-of-life": { types: ["spell"], effects: [{ mode: "cast", distance: 30, create: { changes: [add("system.traits.dr.value", "necrotic")] } }] },
  "aura-of-purity": { types: ["spell"], effects: [{ mode: "cast", distance: 30, create: { changes: [add("system.traits.dr.value", "poison")] } }] },
  "crusaders-mantle": {
    types: ["spell"],
    effects: [{
      mode: "cast",
      distance: 30,
      create: { changes: [add("system.rolls.damage.mwak.bonus", "1d4[radiant]"), add("system.rolls.damage.rwak.bonus", "1d4[radiant]")] }
    }]
  },
  "spirit-guardians": {
    types: ["spell"],
    effects: [{
      mode: "cast",
      distance: 15,
      keepArea: true,
      disposition: DISPOSITIONS.HOSTILE,
      applyToSelf: false,
      match: e => !e.transfer && hasChange(e, /^system\.attributes\.movement\./),
      create: {
        changes: ["walk", "burrow", "climb", "fly", "swim"]
          .map(m => ({ key: `system.attributes.movement.${m}`, type: "multiply", value: 0.5 }))
      }
    }]
  },
  // The effect has no changes: Nik's DnD5e Tweaks recognizes it by this flag and handles the saves and damage
  "circle-of-power": {
    types: ["spell"],
    effects: [{
      mode: "cast",
      distance: 30,
      create: { description: true, system: { magical: true }, flags: { "niks-dnd5e-tweaks": { circleOfPower: true } } }
    }]
  },
  // Arcana Unleashed: no benefit for an Incapacitated creature
  "aura-of-evasion": { types: ["spell"], effects: [{ mode: "cast", distance: 30, script: [TARGET_ACTIVE] }] },
  // World of Warcraft
  tranquility: { types: ["spell"], effects: [{ mode: "cast", distance: 60 }] },
  // Heroes of Faerûn: Alustriel's Mooncloak
  mooncloak: {
    types: ["spell"],
    effects: [{
      mode: "cast",
      distance: 20,
      create: { statuses: ["coverHalf"], changes: ["cold", "lightning", "radiant"].map(t => add("system.traits.dr.value", t)) }
    }]
  }
};

/**
 * The automatic aura an item represents, if any
 * @param {Item} item
 * @returns {string|null}   The item's identifier
 */
export function getAutoAuraFeature(item) {
  const identifier = item.identifier;
  const rule = Object.hasOwn(AUTO_AURAS, identifier) ? AUTO_AURAS[identifier] : null;
  if (!rule || !(rule.types ?? ["feat"]).includes(item.type)) return null;
  return identifier;
}

/**
 * The rule an automatic aura effect was set up by
 * @param {AutoAuraRule} rule
 * @param {object} effect   Source data of the effect
 * @returns {AutoAuraEffectRule|undefined}
 */
export function getEffectRule(rule, effect) {
  const isAura = effect.type === "auraeffects.aura";
  return rule.effects.find(r => ((r.mode !== "merge") === isAura) && (!r.match || r.match(effect)));
}
