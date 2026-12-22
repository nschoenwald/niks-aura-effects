import { getSourceUuid } from "./helpers.mjs";

/** @import { ActiveEffect, Actor, Combat } from "@client/documents/_module.mjs" */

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
 * copy with the same part loses the lingering effect again, so the two never add up. The same goes for a copy which gains the part by an
 * update. Modifies the first two maps in place.
 * @param {Map<ClientDocument, Set<string>>} idsByParent  Deletions of the batch
 * @param {Map<Actor, Object[]>} createsByActor           Creations of the batch
 * @param {Map<Actor, Object[]>} updatesByActor           Updates of the batch
 */
export function addLingerOperations(idsByParent, createsByActor, updatesByActor) {
  const deleteFrom = (actor, effect) => {
    if (!idsByParent.has(actor)) idsByParent.set(actor, new Set());
    idsByParent.get(actor).add(effect.id);
  };

  // Copies being applied take over from lingering effects of the same parts
  for (const [actor, data] of [...createsByActor, ...updatesByActor]) {
    for (const id of new Set(data.flatMap(d => getLingerData(d).map(l => l.id)))) {
      for (const effect of getLingeringEffects(actor, id)) deleteFrom(actor, effect);
    }
  }

  // Copies being removed hand their parts over, unless the actor still has (or gains) a copy with the same part
  for (const [actor, ids] of Array.from(idsByParent)) {
    if (!(actor instanceof Actor)) continue;
    const removed = Array.from(ids, id => actor.effects.get(id)).filter(e => e && getSourceUuid(e));
    const parts = removed.flatMap(effect => {
      // The source's own copy: its own feature still gives it the benefit
      const sourceUuid = getSourceUuid(effect);
      const source = sourceUuid ? fromUuidSync(sourceUuid, { strict: false }) : null;
      if ((source?.actor === actor) || sourceUuid?.startsWith(`${actor.uuid}.`)) return [];
      return getLingerData(effect).map(l => ({ linger: l, copy: effect }));
    });
    if (!parts.length) continue;
    const combat = getActorCombat(actor);
    if (!combat) continue;
    const updates = new Map((updatesByActor.get(actor) ?? []).map(u => [u._id, u]));
    const kept = actor.effects.filter(e => getSourceUuid(e) && !ids.has(e.id)).map(e => {
      const update = updates.get(e.id);
      return update?.flags?.auraeffects?.linger ? update : e;
    });
    const covered = new Set([
      ...kept.flatMap(e => getLingerData(e).map(l => l.id)),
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
