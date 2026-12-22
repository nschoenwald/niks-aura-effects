/** @import { ActiveEffect, TokenDocument, User } from "@client/documents/_module.mjs" */

/**
 * @typedef ConditionCheck
 * @property {ActiveEffect} source          The source aura effect
 * @property {TokenDocument} sourceToken    The token emitting it
 * @property {TokenDocument} token          The token which may receive it
 */

// Compiled conditional scripts, keyed by script source. A script which doesn't compile is kept as its error.
const compiledScripts = new Map();

// Conditional scripts this module writes itself (automatic auras), which any client may run
const trustedScripts = new Set();

// How long the GM waits for a player's client to check conditions, in milliseconds
const PLAYER_TIMEOUT = 3000;

/**
 * Mark conditional scripts as safe to run on every client, e.g. the ones generated for automatic auras
 * @param {Iterable<string>} scripts
 */
export function registerTrustedScripts(scripts) {
  for (const script of scripts) if (script?.trim()) trustedScripts.add(script.trim());
}

/**
 * Whether this client may run an aura's conditional script. A script is code: run on someone else's client it would
 * run with that user's rights (on the active GM's, with full rights). So a script runs everywhere only if this module
 * wrote it or no player can edit the effect (then a GM wrote it); otherwise only on the clients of its players, which
 * the GM asks for the result (see askPlayers).
 * @param {ActiveEffect} effect   The source aura effect
 * @param {string} script         The trimmed script
 * @returns {boolean}
 */
function canRunScript(effect, script) {
  if (trustedScripts.has(script)) return true;
  const editableByPlayer = game.users.some(u => !u.isGM && effect.testUserPermission(u, "OWNER"));
  if (!editableByPlayer) return true;
  return !game.user.isGM && effect.isOwner;
}

/**
 * Compile a conditional script, once
 * @param {string} script
 * @returns {{fn: Function, usesRollData: boolean}}
 * @throws {Error} If the script has a syntax error
 */
function compile(script) {
  let compiled = compiledScripts.get(script);
  if (!compiled) {
    try {
      compiled = {
        // The line break ends a trailing line comment
        fn: Function("actor", "token", "sourceToken", "rollData", `return Boolean(${script.replace(/;+$/, "")}\n);`),
        // Roll data is a deep copy of the actor's data; only build it for scripts which use it
        usesRollData: /\brollData\b|\barguments\b/.test(script)
      };
    } catch (error) {
      compiled = { error };
    }
    compiledScripts.set(script, compiled);
  }
  if (compiled.error) throw compiled.error;
  return compiled;
}

/**
 * Check an aura's conditional script for a token
 * @param {ConditionCheck} check
 * @returns {boolean|null}    true if the aura may apply, false if not (including if the script errors), null if this
 *                            client may not run the script (see canRunScript)
 */
export function checkCondition({ source, sourceToken, token }) {
  const script = (source.system.script ?? "").trim();
  if (!script.length) return true;
  if (!canRunScript(source, script)) return null;
  const actor = token.actor;
  try {
    const { fn, usesRollData } = compile(script);
    // Placeables only exist for the scene this client is viewing; fall back to the documents otherwise
    return fn(actor, token.object ?? token, sourceToken.object ?? sourceToken, usesRollData ? actor.getRollData() : undefined);
  } catch (error) {
    console.error(_loc("AURAEFFECTS.Errors.ScriptError", {
      actor: sourceToken.actor?.name,
      effect: source.name,
      error
    }));
    return false;
  }
}

/**
 * The key a player's answer to a check is stored by
 * @param {ConditionCheck} check
 * @returns {string}
 */
export function getCheckKey({ source, sourceToken, token }) {
  return `${source.uuid}|${sourceToken.uuid}|${token.uuid}`;
}

/**
 * Ask connected players to run the conditional scripts this client may not run, each on the client of a player who
 * owns the effect. Checks nobody can answer (no such player connected, no answer in time) are left out.
 * @param {ConditionCheck[]} checks
 * @returns {Promise<Map<string, boolean>>}   The answers by getCheckKey
 */
export async function askPlayers(checks) {
  const answers = new Map();
  const byUser = new Map();
  for (const check of checks) {
    const user = game.users.find(u => u.active && !u.isGM && check.source.testUserPermission(u, "OWNER"));
    if (!user) continue;
    if (!byUser.has(user)) byUser.set(user, []);
    byUser.get(user).push(check);
  }
  await Promise.all(Array.from(byUser, async ([user, userChecks]) => {
    const data = userChecks.map(c => ({ source: c.source.uuid, sourceToken: c.sourceToken.uuid, token: c.token.uuid }));
    try {
      const results = await user.query("auraeffects.checkConditions", { checks: data }, { timeout: PLAYER_TIMEOUT });
      userChecks.forEach((check, i) => {
        if (typeof results?.[i] === "boolean") answers.set(getCheckKey(check), results[i]);
      });
    } catch (err) {
      console.warn(`Aura Effects | ${user.name}'s client didn't check its aura conditions`, err);
    }
  }));
  return answers;
}

/**
 * Query handler: check conditions on this client for the GM. Only runs scripts this client may run anyway.
 * @param {{checks: {source: string, sourceToken: string, token: string}[]}} data   UUIDs of the documents to check
 * @returns {(boolean|null)[]}    One result per check, null if it couldn't be checked
 */
export function checkConditionsQuery({ checks } = {}) {
  if (!Array.isArray(checks)) return [];
  return checks.map(data => {
    const [source, sourceToken, token] = [data?.source, data?.sourceToken, data?.token]
      .map(uuid => (typeof uuid === "string") ? fromUuidSync(uuid, { strict: false }) : null);
    if ((source?.type !== "auraeffects.aura") || !sourceToken?.actor || !token?.actor) return null;
    return checkCondition({ source, sourceToken, token });
  });
}
