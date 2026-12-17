import { createHash, randomBytes } from "node:crypto";
import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from "pdf-lib";
import type { CallStore } from "../store/types";
import type { Config } from "../config";
import { seal, unseal } from "../crypto/seal";
import { checkSteps } from "../shared/verify/engine";
import { cleanNote } from "./memory";
import { checkedPractice, mathsOf, type PracticeItem } from "./studyPack";
import { findPastPapers, type PaperQuestion } from "./pastPapers";
import { CALCULUS_KINDS, calculusKindIn, checkCalculus, derivativeOf, derivativeStepOk, makeCalculus, type CalculusKind } from "./calculus";

/**
 * Study packs as a PDF, reached by a private link texted to the learner.
 *
 * On a call a learner says what they're writing ("maths, calculus, focus on
 * the chain rule"), and the tutor writes key points, one worked example and
 * practice questions with answers. Before anything goes into the pack:
 *  - every practice answer is checked with the exact maths checker; a
 *    question that doesn't check out is left off;
 *  - the worked example's answer is checked the same way, and each of its
 *    working lines must follow from the problem (or, for differentiating,
 *    equal the function or its derivative); otherwise it is left off;
 *  - Kopallo's own questions are labelled as Kopallo's, never as exam
 *    questions; real past-paper questions come only from Kopallo's index of
 *    official papers, by sitting and question number, with the official link.
 *
 * The learner can refine it on the call or a later call ("more on the chain
 * rule", "harder", "fewer questions"): the tutor makes a new pack, which gets
 * a new link and a pack number one higher on the same topic.
 *
 * The pack holds maths only, with no name or phone number. Only a hash of the
 * link's token is kept with it, and it is kept for MEMORY_DAYS days (at least
 * one day). The PDF is drawn when the link is opened.
 */

export const PDF_TOKEN = /^[A-Za-z0-9_-]{22}$/;
export const MAX_PDF_QUESTIONS = 12;
export const MIN_PDF_QUESTIONS = 3;
export const MAX_NOTES = 6;
const MAX_NOTE_CHARS = 160;
const MAX_STEPS = 8;
const MAX_MATHS_CHARS = 80;
const MAX_TOPIC_CHARS = 40;
const MAX_FOCUS_CHARS = 60;
/** Packs a learner may make in a day. */
export const MAX_PACKS_PER_DAY = 8;
/** Packs remembered per learner for forget_me (more than a day's worth). */
const MAX_KEPT_HASHES = 40;
/** How long a made but not yet texted pack waits for the learner's yes. */
const PENDING_SECONDS = 2 * 3600;

export type Level = "easier" | "standard" | "harder";
const LEVELS: Level[] = ["easier", "standard", "harder"];

export interface WorkedExample {
  question: string;
  steps: string[];
  answer: string;
}

export interface PaperRef {
  label: string;
  what: string;
  tip: string;
  url: string;
}

export interface PdfPack {
  subject: string;
  topic: string;
  focus: string | null;
  level: Level;
  grade: number | null;
  notes: string[];
  example: WorkedExample | null;
  questions: PracticeItem[];
  papers: PaperRef[];
  /** 1 for the first pack on this topic, then 2, 3 as the learner refines it. */
  version: number;
  /** Epoch ms. */
  made: number;
  /** Epoch seconds. */
  keepUntil: number;
}

/** Printable ASCII only, so it can go into an SMS and a standard PDF font. */
function plain(value: unknown, max: number): string | null {
  const t = cleanNote(value, max);
  return t && /^[\x20-\x7E]+$/.test(t) ? t : null;
}

const field = (input: Record<string, unknown>, name: string) => input[name];

export interface PdfRequest {
  subject: string;
  topic: string;
  focus: string | null;
  level: Level;
  grade: number | null;
  notes: string[];
  example: WorkedExample | null;
  questions: PracticeItem[];
  /** Calculus questions for Kopallo to make itself, beside or instead of `questions`. */
  make: CalculusKind | null;
  /** How many questions the pack should have, when the learner said. */
  count: number | null;
}

/** Questions in a pack when the learner gives no number. */
export const DEFAULT_PDF_QUESTIONS = 6;

/** Reads the tool's input, or says what's wrong with it. */
export function readPdfInput(input: Record<string, unknown>): PdfRequest | string {
  const topic = plain(field(input, "topic"), MAX_TOPIC_CHARS);
  if (!topic) return `give topic as a few plain words under ${MAX_TOPIC_CHARS} characters, like "calculus"`;
  const subject = plain(field(input, "subject"), 30) ?? "Mathematics";
  const rawFocus = field(input, "focus");
  const focus = rawFocus === undefined || rawFocus === "" ? null : plain(rawFocus, MAX_FOCUS_CHARS);
  if (rawFocus !== undefined && rawFocus !== "" && !focus) return `give focus as plain words under ${MAX_FOCUS_CHARS} characters, or leave it out`;
  const rawLevel = field(input, "level");
  const level = LEVELS.includes(rawLevel as Level) ? (rawLevel as Level) : "standard";
  const g = field(input, "grade");
  const grade = typeof g === "number" && Number.isInteger(g) && g >= 8 && g <= 12 ? g : null;

  const notes: string[] = [];
  const rawNotes = field(input, "notes");
  if (rawNotes !== undefined) {
    if (!Array.isArray(rawNotes) || rawNotes.length > MAX_NOTES) return `give notes as up to ${MAX_NOTES} short plain sentences`;
    for (const n of rawNotes) {
      const t = plain(n, MAX_NOTE_CHARS);
      if (!t) return `each note must be plain text under ${MAX_NOTE_CHARS} characters`;
      notes.push(t);
    }
  }

  let example: WorkedExample | null = null;
  const ex = field(input, "example");
  if (ex && typeof ex === "object") {
    const e = ex as Record<string, unknown>;
    const question = plain(e.question ?? e.q, MAX_MATHS_CHARS);
    const answer = plain(e.answer ?? e.a, MAX_MATHS_CHARS);
    const rawSteps = Array.isArray(e.steps) ? e.steps : [];
    const steps = rawSteps.slice(0, MAX_STEPS).map((s) => plain(s, MAX_MATHS_CHARS));
    if (question && answer && steps.every((s): s is string => s !== null)) example = { question, steps, answer };
  }

  const rawMake = field(input, "make");
  const make = CALCULUS_KINDS.includes(rawMake as CalculusKind) ? (rawMake as CalculusKind) : null;
  const c = field(input, "count");
  const count = typeof c === "number" && Number.isInteger(c) ? Math.min(MAX_PDF_QUESTIONS, Math.max(MIN_PDF_QUESTIONS, c)) : null;

  const raw = field(input, "questions") ?? [];
  if (!Array.isArray(raw) || raw.length > MAX_PDF_QUESTIONS || (raw.length === 0 && !make)) {
    return `give questions as ${MIN_PDF_QUESTIONS} to ${MAX_PDF_QUESTIONS} items, each {"q": question, "a": answer}, or make (a calculus kind) for Kopallo to make them`;
  }
  const questions: PracticeItem[] = [];
  for (const p of raw) {
    const r = p && typeof p === "object" ? (p as Record<string, unknown>) : {};
    const q = plain(r.q ?? r.question, MAX_MATHS_CHARS);
    const a = plain(r.a ?? r.answer, MAX_MATHS_CHARS);
    if (!q || !a) return `each question needs q and a as plain maths under ${MAX_MATHS_CHARS} characters, like {"q":"Differentiate f(x) = 3x^2 - 4x","a":"f'(x) = 6x - 4"}`;
    questions.push({ question: q, answer: a });
  }
  return { subject, topic, focus, level, grade, notes, example, questions, make, count };
}

// ---------------------------------------------------------------- checking

/** True when the answer is checked correct: solving, simplifying, expanding, factorising, calculating, or calculus (see calculus.ts). */
export function checkPdfItem(item: PracticeItem): boolean {
  return checkedPractice([item]).kept.length === 1;
}

/** Checks a worked example: its answer, and that each working line follows. */
export function checkExample(ex: WorkedExample): boolean {
  if (!checkPdfItem({ question: ex.question, answer: ex.answer })) return false;
  const diff = derivativeOf(ex.question);
  try {
    if (diff) return ex.steps.every((s) => derivativeStepOk(s, diff));
    if (ex.steps.length === 0) return true;
    if (checkCalculus({ question: ex.question, answer: ex.answer }) !== null) {
      // Tangent, turning point or optimisation: the answer is checked; the steps are shown as written.
      return true;
    }
    return checkSteps([mathsOf(ex.question), ...ex.steps]).allVerified;
  } catch {
    return false;
  }
}

/** Real past-paper questions from Kopallo's index, for a Grade 12 calculus pack. */
export function papersFor(req: Pick<PdfRequest, "topic" | "focus" | "grade">): PaperRef[] {
  const found = findPastPapers({ grade: req.grade, topic: `${req.topic} ${req.focus ?? ""}`, term: null });
  if (found.kind !== "found") return [];
  return found.questions.slice(0, 4).map((q: PaperQuestion) => ({
    label: `Grade 12 Mathematics Paper ${q.paper}, ${q.sitting}, question ${q.question}`,
    what: q.what,
    tip: q.tip,
    url: q.paperUrl,
  }));
}

export interface BuiltPack {
  pack: PdfPack | null;
  dropped: number;
  exampleDropped: boolean;
}

/** Checks everything and builds the pack. `pack` is null when too few questions checked out. */
export function buildPack(req: PdfRequest, version: number, nowMs: number, keepUntil: number, rand: () => number = Math.random): BuiltPack {
  // A calculus topic gets Kopallo's own questions even when the AI forgot to ask for them.
  const make = req.make ?? calculusKindIn(`${req.topic} ${req.focus ?? ""}`);
  const target = req.count ?? (make ? DEFAULT_PDF_QUESTIONS : MAX_PDF_QUESTIONS);
  let questions = req.questions.filter(checkPdfItem).slice(0, target);
  const dropped = req.questions.length - req.questions.filter(checkPdfItem).length;
  if (make && questions.length < target) {
    // Kopallo's own calculus questions fill the pack, each checked as it is made.
    const have = new Set(questions.map((q) => q.question));
    const made = makeCalculus(make, target - questions.length + 2, req.level, rand).filter((q) => !have.has(q.question));
    questions = questions.concat(made).slice(0, target);
  }
  const example = req.example && checkExample(req.example) ? req.example : null;
  const exampleDropped = Boolean(req.example) && !example;
  if (questions.length < MIN_PDF_QUESTIONS) return { pack: null, dropped, exampleDropped };
  return {
    pack: {
      subject: req.subject,
      topic: req.topic,
      focus: req.focus,
      level: req.level,
      grade: req.grade,
      notes: req.notes,
      example,
      questions,
      papers: papersFor(req),
      version,
      made: nowMs,
      keepUntil,
    },
    dropped,
    exampleDropped,
  };
}

// ---------------------------------------------------------------- storage

const hashOf = (token: string) => createHash("sha256").update(token).digest("hex");
const packKey = (hash: string) => `studypdf#${hash}`;
const pendingKey = (owner: string) => `pdfnext#${owner}`;
const lastKey = (owner: string) => `pdflast#${owner}`;

export interface PdfDeps {
  cfg: Config;
  store: CallStore;
  now: () => number;
}

/** Days a pack's link works: MEMORY_DAYS, at least one. */
export function keepDays(cfg: Config): number {
  return Math.max(1, cfg.memoryDays);
}

export interface LastPack {
  topic: string;
  focus: string | null;
  level: Level;
  questions: number;
  version: number;
}

/** The learner's newest pack, for refining it. */
export async function lastPack(deps: PdfDeps, owner: string): Promise<LastPack | null> {
  const rec = await deps.store.getRecord(lastKey(owner), Math.floor(deps.now() / 1000));
  if (!rec || typeof rec.topic !== "string" || typeof rec.version !== "number" || typeof rec.questions !== "number") return null;
  return {
    topic: rec.topic,
    focus: typeof rec.focus === "string" && rec.focus ? rec.focus : null,
    level: LEVELS.includes(rec.level as Level) ? (rec.level as Level) : "standard",
    questions: rec.questions,
    version: rec.version,
  };
}

/** The pack number for a new pack: one more than the last pack on the same topic. */
export function nextVersion(last: LastPack | null, topic: string): number {
  return last && last.topic.toLowerCase() === topic.toLowerCase() ? last.version + 1 : 1;
}

/** Saves a pack and returns its link. The link waits, sealed, until it's texted. */
export async function savePack(deps: PdfDeps, owner: string, pack: PdfPack): Promise<string> {
  const { cfg, store } = deps;
  const token = randomBytes(16).toString("base64url");
  await store.putRecord(packKey(hashOf(token)), { pack: JSON.stringify(pack) }, pack.keepUntil);
  const link = `${cfg.publicBaseUrl}/s/${token}`;
  const nowSec = Math.floor(deps.now() / 1000);
  await store.putRecord(
    pendingKey(owner),
    { link: seal(cfg.callerHashSecret, link), topic: pack.topic, questions: pack.questions.length },
    nowSec + PENDING_SECONDS,
  );
  // The newest pack, and the hashes of this learner's packs, so forget_me can remove them all.
  const before = await store.getRecord(lastKey(owner), nowSec);
  const hashes = (Array.isArray(before?.hashes) ? before.hashes : [])
    .filter((h): h is string => typeof h === "string" && /^[0-9a-f]{64}$/.test(h))
    .concat(hashOf(token))
    .slice(-MAX_KEPT_HASHES);
  await store.putRecord(
    lastKey(owner),
    { topic: pack.topic, focus: pack.focus ?? "", level: pack.level, questions: pack.questions.length, version: pack.version, hashes },
    pack.keepUntil,
  );
  return link;
}

/** The newest pack's link that hasn't been texted yet, and takes it off the waiting list. */
export async function takePendingLink(deps: PdfDeps, owner: string): Promise<{ link: string; topic: string; questions: number } | null> {
  const rec = await deps.store.takeRecord(pendingKey(owner), Math.floor(deps.now() / 1000));
  if (!rec || typeof rec.link !== "string" || typeof rec.topic !== "string") return null;
  const link = unseal(deps.cfg.callerHashSecret, rec.link);
  return link ? { link, topic: rec.topic, questions: typeof rec.questions === "number" ? rec.questions : 0 } : null;
}

/** Puts a link back on the waiting list when the text didn't send. */
export async function restorePendingLink(deps: PdfDeps, owner: string, p: { link: string; topic: string; questions: number }): Promise<void> {
  await deps.store.putRecord(
    pendingKey(owner),
    { link: seal(deps.cfg.callerHashSecret, p.link), topic: p.topic, questions: p.questions },
    Math.floor(deps.now() / 1000) + PENDING_SECONDS,
  );
}

/** The pack a token opens, or null for a wrong or expired token. */
export async function readPack(deps: Pick<PdfDeps, "store" | "now">, token: string): Promise<PdfPack | null> {
  if (!PDF_TOKEN.test(token)) return null;
  const rec = await deps.store.getRecord(packKey(hashOf(token)), Math.floor(deps.now() / 1000));
  if (!rec || typeof rec.pack !== "string") return null;
  try {
    const p = JSON.parse(rec.pack) as PdfPack;
    return p && typeof p.topic === "string" && Array.isArray(p.questions) ? p : null;
  } catch {
    return null;
  }
}

/** Removes the learner's waiting link and newest-pack record (when they ask to be forgotten). */
export async function forgetPacks(deps: PdfDeps, owner: string): Promise<void> {
  const last = await deps.store.getRecord(lastKey(owner), Math.floor(deps.now() / 1000));
  for (const h of Array.isArray(last?.hashes) ? last.hashes : []) {
    if (typeof h === "string" && /^[0-9a-f]{64}$/.test(h)) await deps.store.deleteRecord(packKey(h));
  }
  await deps.store.deleteRecord(pendingKey(owner));
  await deps.store.deleteRecord(lastKey(owner));
}

/** The text with the link. */
export function packText(topic: string, link: string, days: number): string {
  return `Kopallo study pack: ${topic}. Your PDF (works for ${days} day${days === 1 ? "" : "s"}): ${link}`;
}

// ---------------------------------------------------------------- the PDF

/** Maths as typed, made a little easier to read: powers 2 and 3 raised, * as a times sign. */
export function prettyMaths(text: string): string {
  return text
    .replace(/\^\(?2\)?(?![\d.])/g, "\u00B2")
    .replace(/\^\(?3\)?(?![\d.])/g, "\u00B3")
    .replace(/\s*\*\s*/g, " \u00D7 ");
}

const A4: [number, number] = [595.28, 841.89];
const MARGIN = 50;
const INK = rgb(0.1, 0.1, 0.12);
const SOFT = rgb(0.35, 0.37, 0.42);
const ACCENT = rgb(0.06, 0.37, 0.6);

class Writer {
  page: PDFPage;
  y: number;
  constructor(
    private doc: PDFDocument,
    private font: PDFFont,
    private bold: PDFFont,
    private footer: string,
  ) {
    this.page = this.newPage();
    this.y = A4[1] - MARGIN;
  }

  private newPage(): PDFPage {
    const page = this.doc.addPage(A4);
    page.drawText(this.footer, { x: MARGIN, y: 28, size: 8, font: this.font, color: SOFT });
    return page;
  }

  ensure(height: number) {
    if (this.y - height < MARGIN) {
      this.page = this.newPage();
      this.y = A4[1] - MARGIN;
    }
  }

  breakPage() {
    this.page = this.newPage();
    this.y = A4[1] - MARGIN;
  }

  /** Splits text into lines that fit `width` at `size`. */
  wrap(text: string, size: number, width: number, font = this.font): string[] {
    const lines: string[] = [];
    let line = "";
    for (const word of text.split(/\s+/).filter(Boolean)) {
      const next = line ? `${line} ${word}` : word;
      if (font.widthOfTextAtSize(next, size) <= width) {
        line = next;
        continue;
      }
      if (line) lines.push(line);
      // A single word longer than the line (a long link) is cut into pieces.
      let rest = word;
      while (font.widthOfTextAtSize(rest, size) > width) {
        let n = rest.length - 1;
        while (n > 1 && font.widthOfTextAtSize(rest.slice(0, n), size) > width) n--;
        lines.push(rest.slice(0, n));
        rest = rest.slice(n);
      }
      line = rest;
    }
    if (line) lines.push(line);
    return lines;
  }

  text(text: string, opts: { size?: number; bold?: boolean; color?: ReturnType<typeof rgb>; indent?: number; after?: number } = {}) {
    const size = opts.size ?? 11;
    const font = opts.bold ? this.bold : this.font;
    const indent = opts.indent ?? 0;
    const lead = size * 1.35;
    for (const line of this.wrap(text, size, A4[0] - 2 * MARGIN - indent, font)) {
      this.ensure(lead);
      this.page.drawText(line, { x: MARGIN + indent, y: this.y - size, size, font, color: opts.color ?? INK });
      this.y -= lead;
    }
    this.y -= opts.after ?? 0;
  }

  heading(text: string) {
    this.ensure(40);
    this.y -= 8;
    this.text(text, { size: 14, bold: true, color: ACCENT, after: 4 });
  }

  space(h: number) {
    this.y -= h;
  }

  /** Ruled lines for working. */
  working(lines: number) {
    for (let i = 0; i < lines; i++) {
      this.ensure(20);
      this.y -= 20;
      this.page.drawLine({ start: { x: MARGIN + 18, y: this.y }, end: { x: A4[0] - MARGIN, y: this.y }, thickness: 0.4, color: rgb(0.8, 0.82, 0.86) });
    }
    this.y -= 6;
  }
}

const LEVEL_WORDS: Record<Level, string> = { easier: "Easier", standard: "Standard", harder: "Harder" };

function madeOn(ms: number): string {
  return new Date(ms).toLocaleDateString("en-ZA", { day: "numeric", month: "long", year: "numeric", timeZone: "Africa/Johannesburg" });
}

/** Draws the pack as a PDF. */
export async function renderPack(pack: PdfPack): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.setTitle(`Kopallo study pack: ${pack.topic}`);
  doc.setAuthor("Kopallo");
  doc.setCreator("Kopallo");
  doc.setProducer("Kopallo");
  doc.setCreationDate(new Date(pack.made));
  doc.setModificationDate(new Date(pack.made));
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const w = new Writer(
    doc,
    font,
    bold,
    "Made by Kopallo, an AI maths tutor. Kopallo's questions are its own, not from an exam. Every answer was checked by Kopallo's maths checker.",
  );

  w.text("Kopallo study pack", { size: 22, bold: true, color: ACCENT, after: 2 });
  w.text(`${pack.subject}: ${pack.topic}${pack.focus ? `, focus on ${pack.focus}` : ""}`, { size: 14, bold: true, after: 2 });
  const facts = [pack.grade ? `Grade ${pack.grade}` : null, `${LEVEL_WORDS[pack.level]} level`, `Pack ${pack.version}`, `Made ${madeOn(pack.made)}`].filter(Boolean);
  w.text(facts.join("   |   "), { size: 10, color: SOFT, after: 10 });

  if (pack.notes.length) {
    w.heading("Key points");
    for (const n of pack.notes) w.text(`\u2022  ${prettyMaths(n)}`, { indent: 6, after: 3 });
  }

  if (pack.example) {
    w.heading("Worked example");
    w.text(prettyMaths(pack.example.question), { bold: true, after: 4 });
    pack.example.steps.forEach((s, i) => w.text(`${i + 1}.  ${prettyMaths(s)}`, { indent: 12, after: 2 }));
    w.text(`Answer: ${prettyMaths(pack.example.answer)}`, { bold: true, indent: 12, after: 2 });
  }

  w.heading("Practice questions");
  w.text("Kopallo's own questions, not from an exam. Show your working, then check the memo at the end.", { size: 10, color: SOFT, after: 6 });
  pack.questions.forEach((q, i) => {
    w.ensure(90);
    w.text(`${i + 1}.  ${prettyMaths(q.question)}`, { after: 0 });
    w.working(3);
  });

  if (pack.papers.length) {
    w.heading("Real past-paper questions to try");
    w.text("From the official papers. Open the paper at the link and find the question by its number.", { size: 10, color: SOFT, after: 6 });
    for (const p of pack.papers) {
      w.text(p.label, { bold: true, after: 1 });
      w.text(`What it asks: ${p.what}`, { indent: 12, after: 1 });
      w.text(`Markers' tip: ${p.tip}`, { indent: 12, after: 1 });
      w.text(p.url, { indent: 12, size: 9, color: ACCENT, after: 6 });
    }
  }

  w.breakPage();
  w.heading("Memo");
  w.text("Answers to Kopallo's practice questions, each checked by Kopallo's maths checker. Try the questions first.", { size: 10, color: SOFT, after: 6 });
  pack.questions.forEach((q, i) => w.text(`${i + 1}.  ${prettyMaths(q.answer)}`, { after: 3 }));
  w.space(14);
  w.text("Want it changed? Call Kopallo and ask: more on one part, harder, easier, or fewer questions. You'll get a new pack.", { size: 10, color: SOFT });

  return doc.save({ useObjectStreams: true });
}
