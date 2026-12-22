import AuraActiveEffectDataMixin from "./AuraActiveEffectData.mjs";
import AuraActiveEffectSheetMixin from "./AuraActiveEffectSheet.mjs";
import { api } from "./api.mjs";
import { checkConditionsQuery } from "./conditions.mjs";
import { getFormSystemData } from "./helpers.mjs";
import { registerHooks } from "./hooks.mjs";
import { migrate } from "./migrations.mjs";
import { refreshLiveScenesQuery, scheduleLiveScenesRefresh, tokenArrivedQuery } from "./refresh.mjs";
import { registerSettings } from "./settings.mjs";
import { registerDnd5e } from "./systems/dnd5e/index.mjs";
import { refreshChangedAutoAuras } from "./systems/dnd5e/setup.mjs";

// Track whether to mix the base effect type
let mixBase = true;

/**
 * Injects a button to transform the effect into an "Aura Active Effect" when the AE Config sheet is rendered
 * @param {ActiveEffectConfig} app  The Active Effect Config sheet being rendered
 * @param {HTMLElement} html        The HTML Element
 */
function injectAuraButton(app, html) {
  const typesToInjectOn = ["base"];
  if (!app.isEditable || !typesToInjectOn.includes(app.document.type)) return;
  const details = html.querySelector(".tab[data-tab=details]");
  if (!details || details.querySelector("[data-auraeffects-convert]")) return;
  const template = document.createElement("template");
  template.innerHTML = `
    <div class="form-group">
      <label>Aura Effects</label>
      <div class="form-fields">
        <button type="button" data-auraeffects-convert data-tooltip="AURAEFFECTS.ConvertToAuraHint">
          <i class="fa-solid fa-person-rays"></i>
          ${_loc("AURAEFFECTS.ConvertToAura")}
        </button>
      </div>
    </div>
  `;
  const element = template.content.children[0];
  details.append(element);
  element.querySelector("button")?.addEventListener("click", () => {
    const currType = app.document.type;
    const updates = app._processFormData(null, app.form, new foundry.applications.ux.FormDataExtended(app.form));
    updates.type = "auraeffects.aura";
    foundry.utils.setProperty(updates, "flags.auraeffects.originalType", currType);
    // Keep any unsaved edits from the form on top of the stored system data
    updates.system = _replace(foundry.utils.mergeObject(app.document.toObject().system, {
      ...getFormSystemData(updates),
      showRadius: game.settings.get("auraeffects", "defaultVisibility")
    }, { inplace: false }));
    // Core validates `system` against the current type if it comes before `type` in the update, so put `type` first.
    // TODO: Simplify once https://github.com/foundryvtt/foundryvtt/issues/15036 is fixed
    return app.document.update({ type: updates.type, ...updates });
  });
}

function registerQueries() {
  // Sent by players to the active GM
  CONFIG.queries["auraeffects.refreshLiveScenes"] = refreshLiveScenesQuery;
  CONFIG.queries["auraeffects.tokenArrived"] = tokenArrivedQuery;
  // Sent by the active GM to players
  CONFIG.queries["auraeffects.checkConditions"] = checkConditionsQuery;
}

function registerAuraType() {
  const defaultClass = foundry.data.ActiveEffectTypeDataModel;
  const baseClass = CONFIG.ActiveEffect.dataModels.base;
  const acceptableOverlapKeys = Object.keys(defaultClass.defineSchema());
  const origSchemaKeys = Object.keys(baseClass.defineSchema());
  const auraSchemaKeys = Object.keys(AuraActiveEffectDataMixin(defaultClass).defineSchema());
  mixBase = !auraSchemaKeys.some(k => origSchemaKeys.includes(k) && !acceptableOverlapKeys.includes(k));
  Object.assign(CONFIG.ActiveEffect.dataModels, {
    "auraeffects.aura": AuraActiveEffectDataMixin(mixBase ? baseClass : defaultClass)
  });
}

function registerAuraSheet() {
  const defaultAESheet = Object.values(CONFIG.ActiveEffect.sheetClasses.base).find(d => d.default)?.cls;
  const sheetToMix = (mixBase && defaultAESheet) ? defaultAESheet : foundry.applications.sheets.ActiveEffectConfig;
  const AuraActiveEffectSheet = AuraActiveEffectSheetMixin(sheetToMix);
  foundry.applications.apps.DocumentSheetConfig.registerSheet(ActiveEffect, "auraeffects", AuraActiveEffectSheet, {
    label: "AURAEFFECTS.SHEETS.AuraActiveEffectSheet",
    types: ["auraeffects.aura"],
    makeDefault: true
  });
}

/**
 * Don't let aura regions trigger core's "deleting a Token that has a Region attached to it" warning on the Delete key.
 * Aura regions belong to the token's auras and are recreated whenever needed. Core still warns about any other attached
 * region and about combatants. Core's check runs synchronously before its dialog, so the aura regions are taken out of
 * the tokens' attachment sets for that call only and put back right after it.
 */
function patchTokenDeleteWarning() {
  const TokenLayer = foundry.canvas.layers.TokenLayer;
  const confirmDeleteKey = TokenLayer.prototype._confirmDeleteKey;
  TokenLayer.prototype._confirmDeleteKey = function(documents) {
    const hidden = [];
    for (const token of documents) {
      const regions = token.attachments?.regions;
      if (!regions) continue;
      for (const region of regions) {
        if (region.getFlag("auraeffects", "origin")) hidden.push([regions, region]);
      }
    }
    if (!hidden.length) return confirmDeleteKey.call(this, documents);
    for (const [regions, region] of hidden) regions.delete(region);
    try {
      return confirmDeleteKey.call(this, documents);
    } finally {
      for (const [regions, region] of hidden) regions.add(region);
    }
  };
}

Hooks.once("init", () => {
  patchTokenDeleteWarning();
  registerHooks();
  Hooks.on("renderActiveEffectConfig", injectAuraButton);
  if (game.system.id === "dnd5e") registerDnd5e();
  registerQueries();
  registerAuraType();
  registerSettings();
});

Hooks.once("ready", () => {
  registerAuraSheet();
  game.modules.get("auraeffects").api = api;
  if (game.user.isActiveGM) {
    if (!mixBase && !game.settings.get("auraeffects", "seenSystemWarning")) {
      ChatMessage.implementation.create({
        speaker: {
          alias: "Aura Effects"
        },
        whisper: [game.user],
        content: _loc("AURAEFFECTS.PotentialSystemIncompatibility")
      });
      game.settings.set("auraeffects", "seenSystemWarning", true);
    }
    // Then bring automatic auras (D&D 5e) up to date if their rules changed with this version
    migrate().then(() => refreshChangedAutoAuras()).catch(err => console.error(err));
    // Catch up on anything that changed while no GM was around to process it
    scheduleLiveScenesRefresh();
  }
});