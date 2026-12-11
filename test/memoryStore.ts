import type { MessageParam } from "@anthropic-ai/sdk/resources/messages";
import { packHistory } from "../src/store/dynamo";
import { LOCK_STALE_MS, type AcquireResult, type CallState, type CallStore } from "../src/store/types";

interface Item extends CallState {
  activeTurn: string;
  lockTurn: string;
  lockAt: number;
}

/** Same rules as DynamoCallStore, kept in memory for tests. */
export class MemoryStore implements CallStore {
  calls = new Map<string, Item>();
  callers = new Map<string, { connectionId: string; expiresAt: number }>();
  counts = new Map<string, number>();

  async createCall(connectionId: string, now: number) {
    this.calls.set(connectionId, {
      connectionId,
      callSid: null,
      callerKey: null,
      startedAt: now,
      history: [],
      carry: "",
      heardNote: "",
      pending: [],
      activeTurn: "",
      lockTurn: "",
      lockAt: 0,
    });
  }
  async setupCall(connectionId: string, callSid: string, callerKey: string, firstNote: string) {
    const c = this.calls.get(connectionId);
    if (!c) throw Object.assign(new Error("no call"), { name: "ConditionalCheckFailedException" });
    c.callSid = callSid;
    c.callerKey = callerKey;
    c.carry = firstNote;
  }
  async getCall(connectionId: string) {
    const c = this.calls.get(connectionId);
    return c ? structuredClone(c) : null;
  }
  async enqueue(connectionId: string, text: string, turnId: string) {
    const c = this.calls.get(connectionId);
    if (!c) return false;
    c.pending.push(text);
    c.activeTurn = turnId;
    return true;
  }
  async markInterrupted(connectionId: string, heard: string, marker: string) {
    const c = this.calls.get(connectionId);
    if (!c) return;
    c.activeTurn = marker;
    c.heardNote = heard;
  }
  async acquire(connectionId: string, turnId: string, now: number): Promise<AcquireResult> {
    const c = this.calls.get(connectionId);
    if (!c) return { status: "gone" };
    if (c.activeTurn !== turnId) return { status: "superseded" };
    if (c.lockTurn && c.lockAt >= now - LOCK_STALE_MS) return { status: "busy" };
    const old = structuredClone(c);
    c.lockTurn = turnId;
    c.lockAt = now;
    c.pending = [];
    c.carry = "";
    c.heardNote = "";
    return { status: "acquired", state: old };
  }
  async isActive(connectionId: string, turnId: string) {
    return this.calls.get(connectionId)?.activeTurn === turnId;
  }
  async release(connectionId: string, turnId: string, update: { history?: MessageParam[]; carry?: string }) {
    if (update.history) packHistory(update.history); // same size limit as DynamoDB
    const c = this.calls.get(connectionId);
    if (!c || c.lockTurn !== turnId) return;
    c.lockTurn = "";
    if (update.history) c.history = structuredClone(update.history);
    if (update.carry !== undefined) c.carry = update.carry;
  }
  async deleteCall(connectionId: string) {
    this.calls.delete(connectionId);
  }
  async linkCaller(callerKey: string, connectionId: string, expiresAt: number) {
    this.callers.set(callerKey, { connectionId, expiresAt });
  }
  async findConnectionForCaller(callerKey: string) {
    const c = this.callers.get(callerKey);
    return c && c.expiresAt * 1000 >= Date.now() ? c.connectionId : null;
  }
  async unlinkCaller(callerKey: string, connectionId: string) {
    if (this.callers.get(callerKey)?.connectionId === connectionId) this.callers.delete(callerKey);
  }
  async countWithin(key: string, limit: number) {
    const n = this.counts.get(key) ?? 0;
    if (n >= limit) return false;
    this.counts.set(key, n + 1);
    return true;
  }
}
