import { DISPOSITIONS } from "./constants.mjs";
import { evaluateFormula, getActorTokens, isInCombat } from "./helpers.mjs";

const { BooleanField, ColorField, JavaScriptField, NumberField, SchemaField, StringField } = foundry.data.fields;

export default function AuraActiveEffectDataMixin(ActiveEffectClass) {
  return class AuraActiveEffectData extends ActiveEffectClass {
    static LOCALIZATION_PREFIXES = [...super.LOCALIZATION_PREFIXES, "AURAEFFECTS.ACTIVEEFFECT.Aura"];
    static defineSchema() {
      const schema = super.defineSchema();
      return {
        ...schema,
        applyToSelf: new BooleanField({ initial: true }),
        bestFormula: new StringField({ initial: "" }),
        canStack: new BooleanField({ initial: false }),
        collisionType: new StringField({
          choices: {
            "": "COMMON.None",
            light: "WALL.FIELDS.light.label",
            move: "WALL.FIELDS.move.label",
            sight: "WALL.FIELDS.sight.label",
            sound: "WALL.FIELDS.sound.label"
          },
          required: true,
          blank: true,
          initial: "move"
        }),
        color: new ColorField(),
        combatOnly: new BooleanField({ initial: false }),
        disableOnHidden: new BooleanField({ initial: true }),
        distanceFormula: new StringField({ initial: "0" }),
        disposition: new NumberField({
          initial: DISPOSITIONS.ANY,
          choices: {
            [DISPOSITIONS.HOSTILE]: "AURAEFFECTS.ACTIVEEFFECT.Aura.FIELDS.disposition.Choices.Hostile",
            [DISPOSITIONS.ANY]: "AURAEFFECTS.ACTIVEEFFECT.Aura.FIELDS.disposition.Choices.Any",
            [DISPOSITIONS.FRIENDLY]: "AURAEFFECTS.ACTIVEEFFECT.Aura.FIELDS.disposition.Choices.Friendly"
          }
        }),
        evaluatePreApply: new BooleanField({ initial: false }),
        overrideName: new StringField({ initial: '' }),
        // Deprecated: 14.10.0 and 14.11.0 kept the settings of Region Display Tweaks here. They now are in
        // `flags.auraeffects.regionFlags`, as in upstream Aura Effects; see getRegionFlags in plan.mjs.
        regionDisplay: new SchemaField({
          alpha: new NumberField({ required: true, nullable: false, initial: 0.5, min: 0, max: 1, step: 0.05 }),
          enableEdge: new BooleanField({ initial: false }),
          hideFill: new BooleanField({ initial: true }),
          band: new NumberField({ required: true, nullable: false, initial: 15, min: 0, step: 1 })
        }, { required: false, nullable: true, initial: null }),
        script: new JavaScriptField(),
        showRadius: new BooleanField({ initial: false })
      }
    }
  
    get isSuppressed() {
      return this.isSuppressedFor(getActorTokens(this.parent.actor)[0]);
    }

    /**
     * Whether this aura is suppressed when emitted by a specific token
     * @param {TokenDocument} [token]   The emitting token
     * @returns {boolean}
     */
    isSuppressedFor(token) {
      // Core only checks the duration if a type doesn't decide on its own, which this one does
      if (super.isSuppressed ?? this.parent.duration?.expired) return true;
      // System suppression of the item carrying the aura (dnd5e: not equipped, or not attuned when required).
      // ActiveEffect5e#isSuppressed checks this on the document, which the per-token check here doesn't reach.
      const item = this.parent.parent;
      if ((item instanceof Item) && (item.areEffectsSuppressed || (this.parent.dependentOrigin?.active === false))) return true;
      // Also from there: magical effects end within an antimagic field
      if (this.magical && this.parent.actor?.statuses.has("antimagic")) return true;
      if (this.combatOnly && !isInCombat(token, this.parent.actor)) return true;
      if (this.disableOnHidden && token?.hidden) return true;
      return false;
    }
  
    get distance() {
      // A formula that can't be evaluated counts as 0 instead of throwing (which stopped every aura refresh)
      // Nor may it be negative, which regions don't accept
      return Math.max(0, evaluateFormula(this.distanceFormula || "0", this.parent.parent?.getRollData?.()));
    }

    static migrateData(source, options, state) {
      if (!("collisionType" in source) && source.collisionTypes?.length) {
        source.collisionType = source.collisionTypes[0];
        delete source.collisionTypes;
      }
      return super.migrateData(source, options, state);
    }

    prepareDerivedData() {
      super.prepareDerivedData?.();
      // Source auras never modify their own actor; only the applied copies do
      this.changes = [];
      this.parent.statuses = new Set();
    }
  }
}