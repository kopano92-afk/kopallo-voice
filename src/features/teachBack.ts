import type { Config } from "../config";
import type { CallStore } from "../store/types";
import { checkSteps } from "../shared/verify/engine";
import { MAX_LOG_PART, addLogEntry, fitNote, getMemory } from "./memory";

/**
 * Teach-back: the learner explains a method out loud, step by step, as if
 * teaching Kopallo. The tutor writes each step down as maths and calls the
 * teach_back tool, which checks every step against the one before with the
 * same exact checker as check_working. Kopallo then names the exact step
 * that went wrong and asks the learner to redo just that step, instead of
 * marking the whole answer wrong.
 *
 * Explaining a method is one of the strongest ways to learn it, and it is
 * something a voice call does better than a worksheet. When the learner
 * already keeps a study log, the result goes in it as one line; Kopallo
 * never starts a log without their yes.
 */

export const MAX_STEPS = 20;
const MAX_STEP_LENGTH = 200;

export interface TeachBackDeps {
  cfg: Config;
  store: CallStore;
  now(): number;
  log(event: string, detail?: Record<string, unknown>): void;
}

export interface TeachBackAnswer {
  content: string;
  isError?: boolean;
}

function readSteps(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length < 2 || value.length > MAX_STEPS) return null;
  const out: string[] = [];
  for (const v of value) {
    if (typeof v !== "string") return null;
    const t = v.replace(/\s+/g, " ").trim();
    if (!t || t.length > MAX_STEP_LENGTH) return null;
    out.push(t);
  }
  return out;
}

/** "the second step", counting the question as the starting line, not a step. */
function stepWords(n: number): string {
  const names = ["first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth"];
  return n >= 1 && n <= names.length ? `the ${names[n - 1]} step` : `step ${n}`;
}

export async function teachBack(
  deps: TeachBackDeps,
  call: { callerKey: string | null; zone: string },
  rawTopic: unknown,
  rawSteps: unknown,
): Promise<TeachBackAnswer> {
  const steps = readSteps(rawSteps);
  const topic = fitNote(rawTopic, MAX_LOG_PART);
  if (!steps || !topic) {
    return {
      content: `INVALID_INPUT: give topic as a few maths words, and steps as 2 to ${MAX_STEPS} lines of maths in the order they said them, starting with the question, like "3x - 5 = 10", "3x = 15", "x = 5".`,
      isError: true,
    };
  }
  const result = checkSteps(steps);
  const wrong = result.firstError;
  const unclear = result.steps.filter((s) => s.status === "unverifiable" || s.status === "unreadable").map((s) => s.index);
  let content: string;
  let logResult: string;
  if (wrong !== null) {
    const step = result.steps[wrong];
    const right = wrong - 1;
    const praise = right >= 1 ? ` ${right === 1 ? "Their first step is" : `Their first ${right} steps are`} right: say so first.` : "";
    content = `${stepWords(wrong)} ("${step.input}") is where it goes wrong. Checker: ${step.message}${praise} Then tell them, in words, which step it was, like "when you moved the 5 over", and ask them to try just that step again. Don't give the right step yet; give one small hint only if they're stuck. Never read this note out.`;
    logResult = `explained it; went wrong at ${stepWords(wrong)}: ${step.input}`;
  } else if (result.allVerified) {
    content = "Every step checks out. Tell them warmly that they explained it all correctly, name one step they explained well, and ask them one short why question about it, like why that step is allowed.";
    logResult = "explained every step correctly";
  } else {
    const which = unclear.map((i) => stepWords(i)).join(" and ");
    content = `No step is wrong, but the checker couldn't check ${which}. Ask them to say that step again more exactly, then check it.`;
    logResult = "explained it; some steps unclear";
  }
  let logged = false;
  if (deps.cfg.memoryDays > 0 && call.callerKey) {
    // Only for a learner who already said yes to a study log.
    const memory = await getMemory(deps.store, call.callerKey, deps.now());
    if (memory) {
      await addLogEntry(deps.cfg, deps.store, call.callerKey, `teach-back: ${topic}`.slice(0, MAX_LOG_PART), logResult.slice(0, MAX_LOG_PART), deps.now(), call.zone);
      logged = true;
      content += " It's in their study log.";
    }
  }
  deps.log("teach_back", { steps: steps.length, firstWrongStep: wrong, allVerified: result.allVerified, logged });
  return { content };
}
