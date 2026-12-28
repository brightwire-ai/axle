"use strict";
/**
 * Card-first sub-agent spawn (runner card recovery plan, section 4.4).
 *
 * A persona that calls sessions_spawn with an inline task and no card is refused.
 * A channel-post spawn (channelPost: true and no task brief) stays allowed.
 * A task string on the tool is refused even when a card is also present: the
 * brief lives on the card and the Control API builds the child.
 *
 * A model tier is honored only on that card path (the Control API reads
 * `model_tier` from the card and the sidecar pins the child's model). The
 * gateway's spawn and send tools never read a tier, so a tier or an opt-in
 * model (`max` and its chain) passed to them is refused with the route instead
 * of running on the seat's chain or on max without a card.
 */

const CARD_ROUTE =
  'control_api_request POST /api/tenants/<slug>/runners {"cardId": "<id>"} (spoke) or POST /api/runners {"cardId": "<id>"} (hub agent) for a card with BUDGET runner: subagent and SCOPE agent: <seat>';

const OPT_IN_MODELS = new Set(["max", "gpt-6-astra-xhigh", "claude-fable-5", "claude-opus-5-max"]);

function taskText(params) {
  if (!params || typeof params !== "object") return "";
  for (const key of ["task", "brief", "message"]) {
    const value = params[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

function hasCard(params) {
  if (!params || typeof params !== "object") return false;
  if (typeof params.cardId === "string" && params.cardId.trim()) return true;
  if (typeof params.card === "string" && /\/cards\/\d+/.test(params.card)) return true;
  return false;
}

function namesTier(params) {
  if (!params || typeof params !== "object") return false;
  return ["model_tier", "modelTier"].some((key) => params[key] != null && params[key] !== "");
}

function isOptInModel(value) {
  if (typeof value !== "string") return false;
  const bare = value.trim().replace(/^litellm\//, "");
  return OPT_IN_MODELS.has(bare);
}

/**
 * @param {string} toolName
 * @param {object} [params]
 * @returns {{ allow: true, kind?: string } | { allow: false, reason: string }}
 */
function decideSubagentSpawn(toolName, params) {
  if (toolName !== "sessions_spawn" && toolName !== "sessions_send") return { allow: true };
  if (namesTier(params)) {
    return { allow: false, reason: `${toolName} does not read a model tier; write model_tier on the card's card-state.v1 block and dispatch it with ${CARD_ROUTE}` };
  }
  if (params && isOptInModel(params.model)) {
    return { allow: false, reason: `max is opt-in and runs only from a card that names it; write model_tier: max on the card and dispatch it with ${CARD_ROUTE}` };
  }
  if (toolName !== "sessions_spawn") return { allow: true };
  const task = taskText(params);
  const channelPost = params && params.channelPost === true;
  if (channelPost && !task) return { allow: true, kind: "channel-post" };
  if (task && !hasCard(params)) return { allow: false, reason: `dispatch requires a card; dispatch it with ${CARD_ROUTE}` };
  if (task && hasCard(params)) return { allow: false, reason: `a task sub-agent is dispatched from its card, not with an inline task; use ${CARD_ROUTE}` };
  return { allow: true };
}

module.exports = { decideSubagentSpawn, CARD_ROUTE };
