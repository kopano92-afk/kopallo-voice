import type { MessageParam } from "@anthropic-ai/sdk/resources/messages";

/** What we keep about one live call. It is deleted when the call ends. */
export interface CallState {
  connectionId: string;
  callSid: string | null;
  /** HMAC of the caller's number (or browser identity); never the number itself. */
  callerKey: string | null;
  startedAt: number;
  /** The conversation so far, exactly as Claude returned it (append-only). */
  history: MessageParam[];
  /** Words for the next turn about a turn that was cut short. */
  carry: string;
  /** What the caller had heard when they last cut the tutor off. */
  heardNote: string;
  /** Things said (or notes) that no turn has answered yet, oldest first. */
  pending: string[];
  /** The Kopallo number this call is on (E.164), or null for a website call. */
  line: string | null;
  /** The learner's number, sealed (encrypted), for a callback or recap text. Null on website calls. */
  learnerSealed: string | null;
  /** The recap the learner agreed to get by SMS when the call ends. */
  recap: string | null;
  /** The learner's time zone (IANA name), for dates in the study log. Null before setup. */
  zone: string | null;
  /** The turn that should be speaking ("" before the learner first speaks). Anything the learner says changes it. */
  activeTurn: string;
}

/** What the WebSocket setup message tells us about a call. */
export interface CallSetup {
  callSid: string;
  callerKey: string;
  /** A note for the first turn: photo route, time, callbacks, memory, recap. */
  firstNote: string;
  line: string | null;
  learnerSealed: string | null;
  zone: string;
}

/** A small stored record outside a call (a booked callback, notes for next time). */
export type RecordData = Record<string, string | number | string[]>;

export type AcquireResult =
  | { status: "acquired"; state: CallState }
  | { status: "superseded" }
  | { status: "busy" }
  | { status: "gone" };

/**
 * Live call state with the locking a voice turn needs: one turn speaks at a
 * time, a newer prompt or an interruption cancels the turn in progress, and
 * nothing the caller said is lost when a turn is cancelled.
 */
export interface CallStore {
  createCall(connectionId: string, now: number): Promise<void>;
  /** Records who is calling and sets a note for the first turn. */
  setupCall(connectionId: string, setup: CallSetup): Promise<void>;
  /** Keeps the recap to text when the call ends (replaces any earlier one). */
  setRecap(connectionId: string, recap: string): Promise<void>;
  getCall(connectionId: string): Promise<CallState | null>;
  /** Adds text for the next turn and makes `turnId` the one that should answer. */
  enqueue(connectionId: string, text: string, turnId: string): Promise<boolean>;
  /**
   * Like enqueue, but only while `expectedActive` is still the active turn
   * (nothing new from the learner since). False if the call has gone or moved on.
   */
  enqueueIfActive(connectionId: string, text: string, turnId: string, expectedActive: string): Promise<boolean>;
  /** Cancels whatever turn is speaking and remembers what the caller heard. */
  markInterrupted(connectionId: string, heard: string, marker: string): Promise<void>;
  acquire(connectionId: string, turnId: string, now: number): Promise<AcquireResult>;
  /** True while `turnId` is still the turn that should be speaking. */
  isActive(connectionId: string, turnId: string): Promise<boolean>;
  release(connectionId: string, turnId: string, update: { history?: MessageParam[]; carry?: string }): Promise<void>;
  deleteCall(connectionId: string): Promise<void>;

  linkCaller(callerKey: string, connectionId: string, expiresAt: number): Promise<void>;
  findConnectionForCaller(callerKey: string): Promise<string | null>;
  unlinkCaller(callerKey: string, connectionId: string): Promise<void>;

  /** Adds one to a counter and says whether it is still within `limit`. */
  countWithin(key: string, limit: number, expiresAt: number): Promise<boolean>;

  /** Records that expire on their own (`expiresAt` in epoch seconds). */
  putRecord(key: string, data: RecordData, expiresAt: number): Promise<void>;
  /** Null when missing or past its expiry. */
  getRecord(key: string, nowSeconds: number): Promise<RecordData | null>;
  /** Deletes and returns a record, so only one caller ever gets it. */
  takeRecord(key: string, nowSeconds: number): Promise<RecordData | null>;
  deleteRecord(key: string): Promise<void>;
  /** Stores a record only if no record has that key yet; false if one does. */
  createRecord(key: string, data: RecordData, expiresAt: number): Promise<boolean>;
  /** Live records whose key starts with `prefix`, at most `limit` of them, in no set order. */
  listRecords(prefix: string, nowSeconds: number, limit: number): Promise<{ key: string; data: RecordData }[]>;

  /**
   * Adds one to a counter kept on the live call itself (so it is deleted with
   * the call and never outlives it) and says whether it is still within `limit`.
   * `name` is lower-case letters only.
   */
  countOnCall(connectionId: string, name: string, limit: number): Promise<boolean>;
}

/** A turn's lock is treated as abandoned after this long (a crashed run). */
export const LOCK_STALE_MS = 45_000;
