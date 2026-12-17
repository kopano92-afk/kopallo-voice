declare const __KOPALLO_BUILT__: string | undefined;

/**
 * When this Lambda zip was built (UTC), set by build.mjs. It is logged in
 * call_started, so CloudWatch shows which zip answered a call. Tests and
 * local runs show "dev".
 */
export const BUILT: string = typeof __KOPALLO_BUILT__ === "string" ? __KOPALLO_BUILT__ : "dev";
