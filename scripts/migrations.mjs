import { REGION_DISPLAY_TWEAKS_ID } from "./constants.mjs";

export async function migrate() {
  const sortedMigrations = Object.entries(migrations).sort((a, b) => {
    return foundry.utils.isNewerVersion(b[0], a[0]) ? -1 : 1;
  });
  const migrationVersion = game.settings.get("auraeffects", "migrationVersion");
  let existingAlert;
  for (const [version, migration] of sortedMigrations) {
    if (!foundry.utils.isNewerVersion(version, migrationVersion)) continue;
    if (migration.alert && !existingAlert) existingAlert = ui.notifications.info("AURAEFFECTS.Migrations.Beginning", { permanent: true, localize: true });
    await migration.migrateFunction();
    await game.settings.set("auraeffects", "migrationVersion", version);
  }
  if (existingAlert) {
    existingAlert.remove();
    ui.notifications.success("AURAEFFECTS.Migrations.AllCompleted", { localize: true });
  }
}
const migrations = {
  "1.0.0": {
    alert: false,
    migrateFunction: async () => {
      ChatMessage.implementation.create({
        speaker: {
          alias: "Aura Effects"
        },
        whisper: [game.user],
        content: _loc("AURAEFFECTS.Migrations.ActiveAurasChatMessage")
      })
    }
  },
  "14.7.1": {
    alert: false,
    migrateFunction: showAppliedAuraIcons
  },
  "14.7.4": {
    alert: true,
    migrateFunction: setUpAutoAuras
  },
  // Again, for Aura of Warding copies without an effect, which 14.7.4 couldn't set up
  "14.7.5": {
    alert: true,
    migrateFunction: setUpAutoAuras
  },
  "14.12.0": {
    alert: false,
    migrateFunction: moveRegionDisplay
  }
}

/**
 * Run the automatic aura setup (D&D 5e) once for every world actor and unlinked token, as the "Set Up Automatic Auras"
 * macro does.
 * Items added since 14.5.0 are set up when they're created, but spells and features that actors already had stayed
 * plain effects until someone ran the macro. Respects the Automatic Auras setting. Also brings automatic auras set up
 * earlier up to date (see refreshAutoAuraEffect in systems/dnd5e/setup.mjs).
 */
async function setUpAutoAuras() {
  if (game.system.id !== "dnd5e") return;
  const { setUpWorldAutoAuras } = await import("./systems/dnd5e/setup.mjs");
  await setUpWorldAutoAuras();
}

/**
 * Applied aura copies used to keep the source's "if temporary" icon setting, which hides them. Show them always,
 * except copies on the source's own actor (hidden on purpose) and copies with a duration.
 */
async function showAppliedAuraIcons() {
  const { CONDITIONAL, ALWAYS } = CONST.ACTIVE_EFFECT_SHOW_ICON;
  const actors = new Set(game.actors);
  for (const scene of game.scenes) {
    for (const token of scene.tokens) if (!token.actorLink && token.actor) actors.add(token.actor);
  }
  for (const actor of actors) {
    const updates = actor.effects.filter(e => {
      const origin = e.getFlag("auraeffects", "fromAura");
      if ((typeof origin !== "string") || (e.showIcon !== CONDITIONAL) || e.isTemporary) return false;
      return fromUuidSync(origin, { strict: false })?.actor !== actor;
    }).map(e => ({ _id: e.id, showIcon: ALWAYS }));
    if (updates.length) await actor.updateEmbeddedDocuments("ActiveEffect", updates, { animate: false }).catch(err => console.error(err));
  }
}

/**
 * Move customized Region Display Tweaks settings from `system.regionDisplay` (14.10.0, 14.11.0) to the flags upstream
 * Aura Effects uses. Unlinked tokens and compendiums are left alone: writing to a token's inherited items would copy
 * them into the token, and getRegionFlags still reads the old place.
 */
async function moveRegionDisplay() {
  const migrateParent = async parent => {
    const updates = [];
    for (const effect of parent.effects) {
      const legacy = (effect.type === "auraeffects.aura") ? effect._source.system.regionDisplay : null;
      if (!legacy) continue;
      const fields = effect.system.schema.fields.regionDisplay.fields;
      if (Object.entries(legacy).every(([key, value]) => fields[key]?.initial === value)) continue;
      updates.push({
        _id: effect.id,
        flags: { auraeffects: { regionFlags: { [REGION_DISPLAY_TWEAKS_ID]: { ...legacy } } } },
        system: { regionDisplay: null }
      });
    }
    if (updates.length) await parent.updateEmbeddedDocuments("ActiveEffect", updates).catch(err => console.error(err));
  };
  for (const item of game.items) await migrateParent(item);
  for (const actor of game.actors) {
    await migrateParent(actor);
    for (const item of actor.items) await migrateParent(item);
  }
}
