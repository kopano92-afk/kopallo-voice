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
}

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
  /** Records who is calling and sets a note for the first turn (how photos can be sent). */
  setupCall(connectionId: string, callSid: string, callerKey: string, firstNote: string): Promise<void>;
  getCall(connectionId: string): Promise<CallState | null>;
  /** Adds text for the next turn and makes `turnId` the one that should answer. */
  enqueue(connectionId: string, text: string, turnId: string): Promise<boolean>;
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
}

/** A turn's lock is treated as abandoned after this long (a crashed run). */
export const LOCK_STALE_MS = 45_000;
