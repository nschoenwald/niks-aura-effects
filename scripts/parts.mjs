/*
 * Auras made up of several parts, such as a paladin's Aura of Protection with the features working inside it. Each part
 * counts once per creature, from the best source, so that a creature inside several such auras gets every benefit and
 * none of them twice.
 *
 * The aura lists its parts in `flags.auraeffects.parts`. A part doesn't replace anything in the effect: it says which of
 * the effect's changes, statuses and description belong to it. Everything else is the first ("base") part.
 */

/** @import { ActiveEffect, Actor } from "@client/documents/_module.mjs" */
/** @import { AuraState } from "./plan.mjs" */

/**
 * @typedef AuraPart
 * @property {string} id              Parts of the same id don't add up
 * @property {boolean} [base]         The part which holds everything no other part claims; its best source is decided by
 *                                    the aura's "best" formula
 * @property {string} [name]
 * @property {string} [img]
 * @property {object[]} [changes]
 * @property {string[]} [statuses]
 * @property {string} [description]   The section of the effect's description about this part
 * @property {boolean} [alliesOnly]   Not for creatures whose own aura has this part: their own feature gives it to them
 * @property {{duration: object}} [linger]   The part stays for a while after the aura is lost in combat, see linger.mjs
 */

/**
 * The parts of a source aura
 * @param {ActiveEffect} source
 * @returns {AuraPart[]|null}   null for an ordinary aura
 */
export function getParts(source) {
  const parts = source.flags?.auraeffects?.parts;
  return (!source.system.canStack && Array.isArray(parts) && parts.some(p => p.base)) ? parts : null;
}

const isSameChange = (a, b) => {
  return (a.key === b.key) && (String(a.value) === String(b.value)) && ((a.type ?? "add") === (b.type ?? "add"));
};

/**
 * Decide which part each source gives an actor
 * @param {Map<AuraState, AuraPart[]>} partsByState   The auras which apply to the actor
 * @param {Actor} actor
 * @param {(state: AuraState) => number} getBest      The value of an aura's "best" formula
 * @param {boolean} preferLatest                      The "Prefer Most Recent Aura" setting
 * @returns {Map<AuraState, string[]>}                Ids of the parts, only for auras which give any
 */
export function assignParts(partsByState, actor, getBest, preferLatest) {
  const assigned = new Map();
  const assign = (state, id) => assigned.set(state, [...(assigned.get(state) ?? []), id]);
  const byId = new Map();
  for (const [state, parts] of partsByState) {
    for (const part of parts) {
      if (!byId.has(part.id)) byId.set(part.id, []);
      byId.get(part.id).push({ state, part });
    }
  }

  // Copies from before parts existed have all of them
  const hasPart = (state, id) => !!state.copy && (state.copy.flags.auraeffects.appliedParts?.includes(id) ?? true);
  const pick = (candidates, rank) => candidates
    .map(({ state }) => ({ state, rank: rank(state) }))
    .reduce((a, b) => {
      const i = a.rank.findIndex((value, index) => value !== b.rank[index]);
      return ((i >= 0) && (b.rank[i] > a.rank[i])) ? b : a;
    }).state;

  for (const [id, candidates] of byId) {
    if (!candidates.some(c => c.part.base)) continue;
    assign(pick(candidates, state => [
      getBest(state), (preferLatest && state.entered && !state.copy) ? 2 : hasPart(state, id) ? 1 : 0
    ]), id);
  }

  // The other parts come from an aura already used for a base part if possible, so that there are as few effects as
  // possible, and otherwise stay with the aura they come from now
  const ownParts = new Set();
  for (const effect of actor.allApplicableEffects()) {
    if (effect.type !== "auraeffects.aura") continue;
    for (const part of getParts(effect) ?? []) if (part.alliesOnly) ownParts.add(part.id);
  }
  const used = new Set(assigned.keys());
  for (const [id, candidates] of byId) {
    if (candidates.some(c => c.part.base) || ownParts.has(id)) continue;
    assign(pick(candidates, state => [used.has(state) ? 1 : 0, hasPart(state, id) ? 1 : 0]), id);
  }
  return assigned;
}

/**
 * Reduce the data of an applied copy to the parts its source gives the actor
 * @param {object} data        The copy's data with everything the source has, modified in place
 * @param {AuraPart[]} parts   The source's parts
 * @param {string[]} ids       The ids of the parts to keep
 * @param {object[]} sourceChanges   The source's changes, in the same order as the copy's but with their original values
 */
export function keepParts(data, parts, ids, sourceChanges) {
  const base = parts.find(p => p.base);
  const owners = sourceChanges.map(() => base);
  const statusOwners = new Map(data.statuses.map(s => [s, new Set()]));
  for (const part of parts) {
    if (part === base) continue;
    for (const change of part.changes ?? []) {
      const index = sourceChanges.findIndex((c, i) => (owners[i] === base) && isSameChange(c, change));
      if (index >= 0) owners[index] = part;
    }
    for (const status of part.statuses ?? []) statusOwners.get(status)?.add(part);
  }
  const isKept = part => ids.includes(part.id);
  const changes = data.system.changes;
  data.system.changes = changes.filter((c, i) => isKept(owners[i]));
  data.statuses = data.statuses.filter(s => {
    const claimed = statusOwners.get(s);
    return claimed.size ? Array.from(claimed).some(isKept) : isKept(base);
  });
  for (const part of parts) {
    if (part.description && !isKept(part)) data.description = data.description.replace(part.description, "");
  }
  data.flags.auraeffects.linger = parts.filter(p => p.linger && isKept(p)).map(part => ({
    ...foundry.utils.deepClone(part.linger),
    id: part.id,
    name: part.name,
    img: part.img,
    description: part.description ?? "",
    statuses: [...(part.statuses ?? [])],
    changes: foundry.utils.deepClone(changes.filter((c, i) => owners[i] === part))
  }));
  data.flags.auraeffects.appliedParts = ids;
  delete data.flags.auraeffects.parts;
}
