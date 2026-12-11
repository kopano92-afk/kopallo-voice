import type { Tool } from "@anthropic-ai/sdk/resources/messages";
import { unseal } from "../crypto/seal";
import type { CallState } from "../store/types";
import { bookCallback, cancelCallback, type BookFailure, type CallbackDeps } from "./callbacks";
import { localToMs, sayWhen } from "./localTime";
import { addNote, cleanNote, forgetNotes } from "./memory";
import { lineFor, reachable, timeZoneFor } from "./reach";
import { zoneLabel } from "./words";

export const BOOK_TOOL = "book_callback";
export const CANCEL_TOOL = "cancel_callback";
export const REMEMBER_TOOL = "remember_for_next_time";
export const FORGET_TOOL = "forget_me";
export const RECAP_TOOL = "text_recap";

/**
 * Tools beside check_working. They are listed on every call, so the
 * request's prefix never changes; a tool that the call can't use answers
 * that it isn't available.
 */
export const FEATURE_TOOLS: Tool[] = [
  {
    name: BOOK_TOOL,
    description:
      "Books Kopallo to phone the learner back at a day and time they chose, in their own time zone. Use only after reading the day and time back to the learner and hearing them agree. Replaces any callback they booked before.",
    input_schema: {
      type: "object",
      properties: {
        date: { type: "string", description: "The day, as YYYY-MM-DD, worked out from today's date in the first Kopallo note." },
        time: { type: "string", description: "The time on a 24-hour clock, as HH:MM, for example 16:30." },
      },
      required: ["date", "time"],
      additionalProperties: false,
    },
  },
  {
    name: CANCEL_TOOL,
    description: "Cancels the callback the learner booked. Use when the learner asks to cancel it.",
    input_schema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: REMEMBER_TOOL,
    description:
      "Saves one short maths note so you can help the learner practise it on their next call. Use only after asking the learner and hearing a clear yes. Write maths only: no names or personal details.",
    input_schema: {
      type: "object",
      properties: {
        mistake: { type: "string", description: 'The mistake, in a few words, for example "forgot to change the sign when moving a term".' },
        practise: { type: "string", description: 'What to practise next time, for example "solve 3x - 5 = 10".' },
      },
      required: ["mistake", "practise"],
      additionalProperties: false,
    },
  },
  {
    name: FORGET_TOOL,
    description: "Deletes everything Kopallo keeps about this learner: the notes for next time and any booked callback. Use when the learner asks you to forget them.",
    input_schema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: RECAP_TOOL,
    description:
      "Texts the learner a short recap when the call ends: the mistake to watch and one practice question. Use only after asking the learner and hearing a clear yes. Plain English letters, digits and maths symbols only.",
    input_schema: {
      type: "object",
      properties: {
        mistake: { type: "string", description: "The mistake to watch, in one short sentence." },
        practice_question: { type: "string", description: 'One practice question written as text, for example "Solve 2x + 5 = 17".' },
      },
      required: ["mistake", "practice_question"],
      additionalProperties: false,
    },
  },
];

export const FEATURE_TOOL_NAMES = new Set(FEATURE_TOOLS.map((t) => t.name));

export interface ToolAnswer {
  content: string;
  isError?: boolean;
}

/** Runs a feature tool for the call `state` belongs to. */
export type ToolRunner = (connectionId: string, state: CallState, name: string, input: unknown) => Promise<ToolAnswer>;

const NOT_AVAILABLE: ToolAnswer = { content: "Not available on this call. Tell the learner this isn't possible here.", isError: true };
const MAX_RECAP_PART = 120;

function field(input: unknown, name: string): unknown {
  return input && typeof input === "object" ? (input as Record<string, unknown>)[name] : undefined;
}

function plainText(value: unknown, max: number): string | null {
  const t = cleanNote(value, max);
  return t && /^[\x20-\x7E]+$/.test(t) ? t : null;
}

export function recapBody(mistake: string, question: string): string {
  return `Kopallo recap: ${mistake.replace(/[.!]?$/, ".")} Try this: ${question}`;
}

function failureWords(deps: CallbackDeps, reason: BookFailure): string {
  const { cfg } = deps;
  switch (reason) {
    case "too-soon":
      return "That time has passed or is less than a minute away. Ask for another time.";
    case "outside-hours":
      return `Kopallo only calls between ${cfg.callbackFirstHour}:00 and ${cfg.callbackLastHour}:00 the learner's time. Ask for another time.`;
    case "too-far":
      return `Kopallo can book up to ${cfg.callbackMaxDaysAhead} days ahead. Ask for a sooner day.`;
    case "limit":
      return "The learner has booked the most callbacks for today. They can book again tomorrow.";
    case "bad-time":
      return 'INVALID_INPUT: give date as YYYY-MM-DD and time as HH:MM on a 24-hour clock.';
    case "failed":
      return "Booking didn't work just now. Say sorry and suggest trying again later.";
    default:
      return "Callbacks aren't available for this number. Tell the learner this isn't possible here.";
  }
}

export function makeToolRunner(deps: CallbackDeps): ToolRunner {
  const { cfg, store } = deps;
  const learnerOf = (state: CallState) => (state.learnerSealed ? unseal(cfg.callerHashSecret, state.learnerSealed) : null);
  const onPhone = (state: CallState) => state.line !== null && Boolean(state.callerKey);

  return async (connectionId, state, name, input) => {
    switch (name) {
      case BOOK_TOOL: {
        const learner = learnerOf(state);
        if (!learner || !state.callerKey) return NOT_AVAILABLE;
        const date = field(input, "date");
        const time = field(input, "time");
        const zone = timeZoneFor(cfg, learner);
        const dueAt = typeof date === "string" && typeof time === "string" ? localToMs(date, time, zone) : null;
        if (dueAt === null) return { content: failureWords(deps, "bad-time"), isError: true };
        const r = await bookCallback(deps, { callerKey: state.callerKey, learner, line: lineFor(cfg, state.line), dueAt, kind: "booked" });
        if (!r.ok) return { content: failureWords(deps, r.reason), isError: true };
        return {
          content: `Booked. Kopallo will phone the learner on ${sayWhen(r.dueAt, zone)}, ${zoneLabel(r.dueAt, zone)}. Tell them, and that they can ask Kopallo to cancel it.`,
        };
      }
      case CANCEL_TOOL: {
        if (!state.callerKey || !onPhone(state)) return NOT_AVAILABLE;
        const had = await cancelCallback(deps, state.callerKey, "booked");
        return { content: had ? "Cancelled the booked callback." : "There was no booked callback to cancel." };
      }
      case REMEMBER_TOOL: {
        if (cfg.memoryDays === 0 || !state.callerKey || !onPhone(state)) return NOT_AVAILABLE;
        const mistake = cleanNote(field(input, "mistake"), 100);
        const practise = cleanNote(field(input, "practise"), 100);
        if (!mistake || !practise) {
          return {
            content: "INVALID_INPUT: give mistake and practise as short maths notes, each under 100 characters, with no names, addresses or long numbers.",
            isError: true,
          };
        }
        await addNote(cfg, store, state.callerKey, `${mistake} Practise: ${practise}`, deps.now());
        return { content: `Saved for ${cfg.memoryDays} days. Tell the learner, and that they can ask you to forget them any time.` };
      }
      case FORGET_TOOL: {
        if (!state.callerKey || !onPhone(state)) return NOT_AVAILABLE;
        await forgetNotes(store, state.callerKey);
        await cancelCallback(deps, state.callerKey, "booked");
        await cancelCallback(deps, state.callerKey, "missed");
        deps.log("learner_forgotten", { connectionId });
        return { content: "Done. Kopallo no longer keeps any notes or callbacks for this learner. Confirm that to them." };
      }
      case RECAP_TOOL: {
        const learner = learnerOf(state);
        if (!cfg.recapFrom || !learner || !reachable(learner, cfg.recapCountries)) return NOT_AVAILABLE;
        const mistake = plainText(field(input, "mistake"), MAX_RECAP_PART);
        const question = plainText(field(input, "practice_question"), MAX_RECAP_PART);
        if (!mistake || !question) {
          return {
            content: `INVALID_INPUT: give mistake and practice_question in plain English letters, digits and maths symbols, each under ${MAX_RECAP_PART} characters, with no names or long numbers.`,
            isError: true,
          };
        }
        await store.setRecap(connectionId, recapBody(mistake, question));
        return { content: "Saved. The recap will be texted when the call ends. Tell the learner." };
      }
      default:
        return { content: `Unknown tool ${name}.`, isError: true };
    }
  };
}
