import type { Config } from "../config";

/** South African mobile numbers (Vodacom, MTN, Cell C, Telkom and others): 06x, 071-079, 081-084. */
const ZA_MOBILE = /^\+27(6[0-9]|7[1-9]|8[1-4])[0-9]{7}$/;
/** A US or Canadian number in the North American plan. */
const NANP = /^\+1([2-9][0-9]{2})[2-9][0-9]{6}$/;
/**
 * +1 area codes outside the US and Canada (Caribbean and Pacific islands)
 * and premium 900 numbers. Calls there cost far more and are a common
 * route for toll fraud, so Kopallo never rings them.
 */
const NANP_BLOCKED = new Set([
  "242", "246", "264", "268", "284", "345", "441", "473", "649", "658", "664", "670", "671", "684",
  "721", "758", "767", "784", "809", "829", "849", "868", "869", "876", "900",
]);

/**
 * True when Kopallo may ring or text this number: it is in one of the
 * allowed countries and is a kind of number that is cheap and safe to reach.
 */
export function reachable(number: string, countries: string[]): boolean {
  const n = number.trim();
  if (!/^\+[1-9][0-9]{6,14}$/.test(n)) return false;
  const prefix = countries.find((p) => n.startsWith(p));
  if (!prefix) return false;
  if (prefix === "+27") return ZA_MOBILE.test(n);
  if (prefix === "+1") {
    const m = NANP.exec(n);
    return Boolean(m && !NANP_BLOCKED.has(m[1]));
  }
  return true;
}

/** Callbacks of any kind are switched on. */
export function callbacksOn(cfg: Config): boolean {
  return cfg.callbackLines.length > 0 && Boolean(cfg.schedulerRoleArn && cfg.callbackTargetArn);
}

/** The number a callback rings from: the line the learner used, if it can call out. */
export function lineFor(cfg: Config, used: string | null): string {
  return used && cfg.callbackLines.includes(used) ? used : cfg.callbackLines[0];
}

export function timeZoneFor(cfg: Config, number: string): string {
  return (cfg.timeZones.find((t) => number.startsWith(t.prefix)) ?? cfg.timeZones[cfg.timeZones.length - 1]).zone;
}
