import { gunzipSync, gzipSync } from "node:zlib";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DeleteCommand, DynamoDBDocumentClient, GetCommand, PutCommand, ScanCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import type { MessageParam } from "@anthropic-ai/sdk/resources/messages";
import { LOCK_STALE_MS, type AcquireResult, type CallSetup, type CallState, type CallStore, type RecordData } from "./types";

/**
 * One DynamoDB table, partition key "pk" (String), TTL attribute "expiresAt".
 *   call#<connectionId>    live call state (deleted when the call ends)
 *   caller#<callerKey>     which live call a caller is on, for photos sent by text
 *   count#<name>#<day>     counters for daily limits
 *   rec#<key>              small records that expire on their own:
 *     rec#callback#<id>, rec#cbnext#<kind>#<callerKey>   booked callbacks
 *     rec#memory#<callerKey>                             study log and notes, with the learner's yes
 *     rec#report#<reference>                             anonymous reports: no caller key, number or call ID
 */

/** DynamoDB items stop at 400 KB; we end the call politely well before that. */
export const MAX_HISTORY_BYTES = 300_000;

export class HistoryTooLargeError extends Error {
  constructor() {
    super("Conversation history is too large to store");
  }
}

const CALL_TTL_SECONDS = 3 * 60 * 60;

function isConditionFailure(err: unknown): boolean {
  return Boolean(err && typeof err === "object" && (err as { name?: string }).name === "ConditionalCheckFailedException");
}

export function packHistory(history: MessageParam[]): Uint8Array {
  const packed = gzipSync(Buffer.from(JSON.stringify(history), "utf8"));
  if (packed.byteLength > MAX_HISTORY_BYTES) throw new HistoryTooLargeError();
  return new Uint8Array(packed);
}

export function unpackHistory(value: unknown): MessageParam[] {
  if (!(value instanceof Uint8Array) || value.byteLength === 0) return [];
  const parsed: unknown = JSON.parse(gunzipSync(value).toString("utf8"));
  return Array.isArray(parsed) ? (parsed as MessageParam[]) : [];
}

export class DynamoCallStore implements CallStore {
  private readonly db: DynamoDBDocumentClient;

  constructor(private readonly table: string, client?: DynamoDBClient) {
    this.db = DynamoDBDocumentClient.from(client ?? new DynamoDBClient({}), {
      marshallOptions: { removeUndefinedValues: true },
    });
  }

  private callKey(connectionId: string) {
    return { pk: `call#${connectionId}` };
  }

  async createCall(connectionId: string, now: number): Promise<void> {
    await this.db.send(
      new PutCommand({
        TableName: this.table,
        Item: {
          ...this.callKey(connectionId),
          startedAt: now,
          activeTurn: "",
          lockTurn: "",
          lockAt: 0,
          pending: [],
          carry: "",
          heardNote: "",
          expiresAt: Math.floor(now / 1000) + CALL_TTL_SECONDS,
        },
      }),
    );
  }

  async setupCall(connectionId: string, setup: CallSetup): Promise<void> {
    await this.db.send(
      new UpdateCommand({
        TableName: this.table,
        Key: this.callKey(connectionId),
        UpdateExpression: "SET callSid = :c, callerKey = :k, carry = :n, line = :l, learnerSealed = :s, #z = :z",
        ConditionExpression: "attribute_exists(pk)",
        ExpressionAttributeNames: { "#z": "zone" },
        ExpressionAttributeValues: {
          ":c": setup.callSid,
          ":k": setup.callerKey,
          ":n": setup.firstNote.slice(0, 8000),
          ":l": setup.line ?? "",
          ":s": setup.learnerSealed ?? "",
          ":z": setup.zone,
        },
      }),
    );
  }

  async setRecap(connectionId: string, recap: string): Promise<void> {
    try {
      await this.db.send(
        new UpdateCommand({
          TableName: this.table,
          Key: this.callKey(connectionId),
          UpdateExpression: "SET recap = :r",
          ConditionExpression: "attribute_exists(pk)",
          ExpressionAttributeValues: { ":r": recap.slice(0, 1000) },
        }),
      );
    } catch (err) {
      if (!isConditionFailure(err)) throw err;
    }
  }

  async getCall(connectionId: string): Promise<CallState | null> {
    const out = await this.db.send(new GetCommand({ TableName: this.table, Key: this.callKey(connectionId), ConsistentRead: true }));
    return out.Item ? toState(connectionId, out.Item) : null;
  }

  async enqueue(connectionId: string, text: string, turnId: string): Promise<boolean> {
    try {
      await this.db.send(
        new UpdateCommand({
          TableName: this.table,
          Key: this.callKey(connectionId),
          UpdateExpression: "SET pending = list_append(if_not_exists(pending, :empty), :p), activeTurn = :t",
          ConditionExpression: "attribute_exists(pk)",
          ExpressionAttributeValues: { ":empty": [], ":p": [text], ":t": turnId },
        }),
      );
      return true;
    } catch (err) {
      if (isConditionFailure(err)) return false;
      throw err;
    }
  }

  async enqueueIfActive(connectionId: string, text: string, turnId: string, expectedActive: string): Promise<boolean> {
    try {
      await this.db.send(
        new UpdateCommand({
          TableName: this.table,
          Key: this.callKey(connectionId),
          UpdateExpression: "SET pending = list_append(if_not_exists(pending, :empty), :p), activeTurn = :t",
          // An empty marker (the greeting) also matches a call whose activeTurn was never set.
          ConditionExpression: expectedActive
            ? "attribute_exists(pk) AND activeTurn = :e"
            : "attribute_exists(pk) AND (attribute_not_exists(activeTurn) OR activeTurn = :e)",
          ExpressionAttributeValues: { ":empty": [], ":p": [text], ":t": turnId, ":e": expectedActive },
        }),
      );
      return true;
    } catch (err) {
      if (isConditionFailure(err)) return false;
      throw err;
    }
  }

  async markInterrupted(connectionId: string, heard: string, marker: string): Promise<void> {
    try {
      await this.db.send(
        new UpdateCommand({
          TableName: this.table,
          Key: this.callKey(connectionId),
          UpdateExpression: "SET activeTurn = :m, heardNote = :h",
          ConditionExpression: "attribute_exists(pk)",
          ExpressionAttributeValues: { ":m": marker, ":h": heard },
        }),
      );
    } catch (err) {
      if (!isConditionFailure(err)) throw err;
    }
  }

  async acquire(connectionId: string, turnId: string, now: number): Promise<AcquireResult> {
    try {
      const out = await this.db.send(
        new UpdateCommand({
          TableName: this.table,
          Key: this.callKey(connectionId),
          UpdateExpression: "SET lockTurn = :t, lockAt = :now, pending = :empty, carry = :blank, heardNote = :blank",
          ConditionExpression: "activeTurn = :t AND (attribute_not_exists(lockTurn) OR lockTurn = :blank OR lockAt < :stale)",
          ExpressionAttributeValues: {
            ":t": turnId,
            ":now": now,
            ":empty": [],
            ":blank": "",
            ":stale": now - LOCK_STALE_MS,
          },
          ReturnValues: "ALL_OLD",
        }),
      );
      return { status: "acquired", state: toState(connectionId, out.Attributes ?? {}) };
    } catch (err) {
      if (!isConditionFailure(err)) throw err;
    }
    const check = await this.db.send(
      new GetCommand({
        TableName: this.table,
        Key: this.callKey(connectionId),
        ConsistentRead: true,
        ProjectionExpression: "activeTurn",
      }),
    );
    if (!check.Item) return { status: "gone" };
    return check.Item.activeTurn === turnId ? { status: "busy" } : { status: "superseded" };
  }

  async isActive(connectionId: string, turnId: string): Promise<boolean> {
    const out = await this.db.send(
      new GetCommand({
        TableName: this.table,
        Key: this.callKey(connectionId),
        ConsistentRead: true,
        ProjectionExpression: "activeTurn",
      }),
    );
    return out.Item?.activeTurn === turnId;
  }

  async release(connectionId: string, turnId: string, update: { history?: MessageParam[]; carry?: string }): Promise<void> {
    const sets = ["lockTurn = :blank"];
    const values: Record<string, unknown> = { ":blank": "", ":t": turnId };
    if (update.history) {
      sets.push("history = :h");
      values[":h"] = packHistory(update.history);
    }
    if (update.carry !== undefined) {
      sets.push("carry = :c");
      values[":c"] = update.carry.slice(0, 4000);
    }
    try {
      await this.db.send(
        new UpdateCommand({
          TableName: this.table,
          Key: this.callKey(connectionId),
          UpdateExpression: `SET ${sets.join(", ")}`,
          ConditionExpression: "lockTurn = :t",
          ExpressionAttributeValues: values,
        }),
      );
    } catch (err) {
      // The call ended, or a stale lock was taken over: nothing to keep.
      if (!isConditionFailure(err)) throw err;
    }
  }

  async deleteCall(connectionId: string): Promise<void> {
    await this.db.send(new DeleteCommand({ TableName: this.table, Key: this.callKey(connectionId) }));
  }

  async linkCaller(callerKey: string, connectionId: string, expiresAt: number): Promise<void> {
    await this.db.send(
      new PutCommand({
        TableName: this.table,
        Item: { pk: `caller#${callerKey}`, connectionId, expiresAt },
      }),
    );
  }

  async findConnectionForCaller(callerKey: string): Promise<string | null> {
    const out = await this.db.send(
      new GetCommand({ TableName: this.table, Key: { pk: `caller#${callerKey}` }, ConsistentRead: true }),
    );
    const item = out.Item;
    if (!item || typeof item.connectionId !== "string") return null;
    // TTL deletion can lag by hours, so check the time ourselves.
    if (typeof item.expiresAt === "number" && item.expiresAt * 1000 < Date.now()) return null;
    return item.connectionId;
  }

  async unlinkCaller(callerKey: string, connectionId: string): Promise<void> {
    try {
      await this.db.send(
        new DeleteCommand({
          TableName: this.table,
          Key: { pk: `caller#${callerKey}` },
          ConditionExpression: "connectionId = :c",
          ExpressionAttributeValues: { ":c": connectionId },
        }),
      );
    } catch (err) {
      if (!isConditionFailure(err)) throw err;
    }
  }

  async countWithin(key: string, limit: number, expiresAt: number): Promise<boolean> {
    try {
      await this.db.send(
        new UpdateCommand({
          TableName: this.table,
          Key: { pk: `count#${key}` },
          UpdateExpression: "ADD n :one SET expiresAt = if_not_exists(expiresAt, :exp)",
          ConditionExpression: "attribute_not_exists(n) OR n < :limit",
          ExpressionAttributeValues: { ":one": 1, ":exp": expiresAt, ":limit": limit },
        }),
      );
      return true;
    } catch (err) {
      if (isConditionFailure(err)) return false;
      throw err;
    }
  }

  async putRecord(key: string, data: RecordData, expiresAt: number): Promise<void> {
    await this.db.send(new PutCommand({ TableName: this.table, Item: { pk: `rec#${key}`, data, expiresAt } }));
  }

  async getRecord(key: string, nowSeconds: number): Promise<RecordData | null> {
    const out = await this.db.send(new GetCommand({ TableName: this.table, Key: { pk: `rec#${key}` }, ConsistentRead: true }));
    return liveRecord(out.Item, nowSeconds);
  }

  async takeRecord(key: string, nowSeconds: number): Promise<RecordData | null> {
    const out = await this.db.send(
      new DeleteCommand({ TableName: this.table, Key: { pk: `rec#${key}` }, ReturnValues: "ALL_OLD" }),
    );
    return liveRecord(out.Attributes, nowSeconds);
  }

  async deleteRecord(key: string): Promise<void> {
    await this.db.send(new DeleteCommand({ TableName: this.table, Key: { pk: `rec#${key}` } }));
  }

  async createRecord(key: string, data: RecordData, expiresAt: number): Promise<boolean> {
    try {
      await this.db.send(
        new PutCommand({
          TableName: this.table,
          Item: { pk: `rec#${key}`, data, expiresAt },
          ConditionExpression: "attribute_not_exists(pk)",
        }),
      );
      return true;
    } catch (err) {
      if (isConditionFailure(err)) return false;
      throw err;
    }
  }

  async listRecords(prefix: string, nowSeconds: number, limit: number): Promise<{ key: string; data: RecordData }[]> {
    const out: { key: string; data: RecordData }[] = [];
    let start: Record<string, unknown> | undefined;
    // A scan reads the whole table; the table is small (live calls and short-lived records).
    for (let page = 0; page < 20 && out.length < limit; page++) {
      const res = await this.db.send(
        new ScanCommand({
          TableName: this.table,
          FilterExpression: "begins_with(pk, :p) AND expiresAt > :now",
          ExpressionAttributeValues: { ":p": `rec#${prefix}`, ":now": nowSeconds },
          ExclusiveStartKey: start,
        }),
      );
      for (const item of res.Items ?? []) {
        const data = liveRecord(item, nowSeconds);
        if (data && typeof item.pk === "string") out.push({ key: item.pk.slice(4), data });
        if (out.length >= limit) break;
      }
      start = res.LastEvaluatedKey;
      if (!start) break;
    }
    return out;
  }

  async countOnCall(connectionId: string, name: string, limit: number): Promise<boolean> {
    if (!/^[a-z]{1,20}$/.test(name)) throw new Error("Counter names are lower-case letters");
    try {
      await this.db.send(
        new UpdateCommand({
          TableName: this.table,
          Key: this.callKey(connectionId),
          UpdateExpression: "ADD #f :one",
          ConditionExpression: "attribute_exists(pk) AND (attribute_not_exists(#f) OR #f < :limit)",
          ExpressionAttributeNames: { "#f": `use_${name}` },
          ExpressionAttributeValues: { ":one": 1, ":limit": limit },
        }),
      );
      return true;
    } catch (err) {
      if (isConditionFailure(err)) return false;
      throw err;
    }
  }
}

/** DynamoDB's TTL deletes late, so an expired record is treated as gone. */
function liveRecord(item: Record<string, unknown> | undefined, nowSeconds: number): RecordData | null {
  if (!item || typeof item.expiresAt !== "number" || item.expiresAt <= nowSeconds) return null;
  return item.data && typeof item.data === "object" ? (item.data as RecordData) : null;
}

function nonEmpty(v: unknown): string | null {
  return typeof v === "string" && v ? v : null;
}

function toState(connectionId: string, item: Record<string, unknown>): CallState {
  return {
    connectionId,
    callSid: typeof item.callSid === "string" ? item.callSid : null,
    callerKey: typeof item.callerKey === "string" ? item.callerKey : null,
    startedAt: typeof item.startedAt === "number" ? item.startedAt : Date.now(),
    history: unpackHistory(item.history),
    carry: typeof item.carry === "string" ? item.carry : "",
    heardNote: typeof item.heardNote === "string" ? item.heardNote : "",
    pending: Array.isArray(item.pending) ? item.pending.filter((p): p is string => typeof p === "string") : [],
    line: nonEmpty(item.line),
    learnerSealed: nonEmpty(item.learnerSealed),
    recap: nonEmpty(item.recap),
    zone: nonEmpty(item.zone),
    activeTurn: typeof item.activeTurn === "string" ? item.activeTurn : "",
  };
}
