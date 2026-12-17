/**
 * What to log when Twilio refuses or accepts a text, without the phone number.
 *
 * Twilio's API refuses some texts before they reach Messaging logs (live test
 * 4: Kopallo said it was texting, and the logs were empty). The error code
 * says why, for example:
 *   21408  the country isn't on in Messaging > Settings > Geo permissions
 *   21610  the number replied STOP
 *   21614  the number can't get texts (a landline)
 *   21211  the number isn't a valid phone number
 * Twilio's messages can contain the number, so digits runs are blanked.
 */

export type SmsFailure = {
  code: number | null;
  httpStatus: number | null;
  moreInfo: string | null;
  error: string;
};

const NUMBERS = /\+?\d[\d\s-]{6,}\d/g;

export function smsFailure(err: unknown): SmsFailure {
  const e = (err ?? {}) as { code?: unknown; status?: unknown; moreInfo?: unknown; message?: unknown; name?: unknown };
  const message = typeof e.message === "string" ? e.message : typeof e.name === "string" ? e.name : "unknown";
  return {
    code: typeof e.code === "number" ? e.code : typeof e.code === "string" && /^\d+$/.test(e.code) ? Number(e.code) : null,
    httpStatus: typeof e.status === "number" ? e.status : null,
    moreInfo: typeof e.moreInfo === "string" ? e.moreInfo.slice(0, 120) : null,
    error: message.replace(NUMBERS, "[number]").slice(0, 160),
  };
}

/** The country code part of a number for logs ("+27"), never the whole number. */
export function countryPart(to: string): string {
  const m = /^\+(1|2[0-9]|3[0-9]|4[0-9]|5[0-9]|6[0-9]|7|8[0-9]|9[0-9])/.exec(to);
  return m ? `+${m[1]}` : "unknown";
}
