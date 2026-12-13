/**
 * Emergency and help lines Kopallo gives a learner who is unsafe, hurt or
 * thinking about suicide, by the country of the number they call from.
 * Checked in December 2026:
 *   South Africa  police 10111, any emergency 112 from a cellphone,
 *                 Childline 116 (free, 24 hours, under-18s),
 *                 SADAG Suicide Crisis Line 0800 567 567.
 *   US and Canada 911; the 988 Suicide and Crisis Lifeline (call or text);
 *                 Childhelp National Child Abuse Hotline 1 800 422 4453
 *                 (call or text, 24 hours, serves both countries).
 */
export interface HelpLines {
  /** Where the learner is, in words. */
  where: string;
  emergency: string;
  child: string;
  crisis: string;
}

const LINES: Record<string, HelpLines> = {
  "+27": {
    where: "South Africa",
    emergency: "the police on one zero one one one, or one one two from a cellphone",
    child: "Childline on one one six, which is free and open day and night",
    crisis: "the SADAG suicide crisis line on oh eight hundred, five six seven, five six seven",
  },
  "+1": {
    where: "the United States or Canada",
    emergency: "nine one one",
    child: "Childhelp on one eight hundred, four two two, four four five three, by call or text, day and night",
    crisis: "nine eight eight, by call or text",
  },
};

/** The lines for this number's country, or null when Kopallo doesn't know it (website calls, other countries). */
export function helpLinesFor(number: string): HelpLines | null {
  const n = number.trim();
  for (const [prefix, lines] of Object.entries(LINES)) if (n.startsWith(prefix)) return lines;
  return null;
}

/** One sentence the tutor reads with the first words, so it has the right numbers on hand. */
export function helpLinesNote(number: string): string {
  const h = helpLinesFor(number);
  if (!h) {
    return "the learner's country is not known. If they are unsafe, hurt or thinking about suicide, ask which country they're in. In South Africa: police 10111, or 112 from a cellphone, Childline 116, SADAG suicide crisis line 0800 567 567. In the US or Canada: 911, the 988 crisis line, Childhelp 1 800 422 4453.";
  }
  return `the learner is calling from ${h.where}. If they are in danger right now, the emergency number is ${h.emergency}. For help as a young person: ${h.child}. If suicide or hurting themselves comes up: ${h.crisis}. Say numbers digit by digit, slowly, and offer to repeat them.`;
}
