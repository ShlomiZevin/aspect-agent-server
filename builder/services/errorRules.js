/**
 * Error center — the handling rules (task #903, step 7), per kind of error.
 *
 * Since #1046 every kind is written down once, in builder/services/errorRegistry.js
 * (its retry, the sentence a customer sees, its severity). This module keeps the
 * shape its readers have always used:
 *
 *   retry        services/llm.js — a model call that hit this kind is tried
 *                again `times` more, waiting `waitMs[i]` before try i+1.
 *                A streamed reply is retried only if nothing reached the
 *                user yet. Every try that failed is still recorded.
 *   userMessage  builder/routes/runtimeRoute.js — what a CUSTOMER (the
 *                outside chat) sees instead of a broken reply. The Builder
 *                test chat and simulations keep the technical message.
 *   alert        the DEFAULT alerting: the kind's severity is high or above,
 *                where customers are. Who actually gets an email, and from
 *                which severity, is a setting per kind
 *                (errorAlertSettings.js, read by errorAlerts.js).
 *   alertAnySource  the default alerting also covers the Builder's test chat
 *                and simulations (out of credit stops everything).
 *   fallback     not yet: switching to a backup model is task #574.
 *
 * Ignoring a known, harmless group is done per group in Admin → Errors
 * (status "Ignored"), not per kind.
 */

const registry = require('./errorRegistry');

const { DEFAULT_USER_MESSAGE } = registry;

/** The default alert threshold — what the platform did before alert settings existed. */
const DEFAULT_MIN_SEVERITY = 'high';

function ruleOf(k) {
  const rule = {};
  if (k.retry) rule.retry = k.retry;
  rule.alert = registry.atLeast(k.severity, DEFAULT_MIN_SEVERITY);
  if (registry.atLeast(k.severityInTests || 'low', DEFAULT_MIN_SEVERITY)) rule.alertAnySource = true;
  if (k.userMessage) rule.userMessage = k.userMessage;
  return rule;
}

const RULES = Object.fromEntries(registry.KIND_IDS.map(id => [id, ruleOf(registry.KINDS[id])]));

function ruleFor(kind) {
  return RULES[kind] || {};
}

/** What a customer sees when a turn fails with this kind of error. */
function userMessageFor(kind) {
  return ruleFor(kind).userMessage || DEFAULT_USER_MESSAGE;
}

module.exports = { RULES, ruleFor, userMessageFor, DEFAULT_USER_MESSAGE, DEFAULT_MIN_SEVERITY };
