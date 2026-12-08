import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { TranscriptChannel, TranscriptDeliveryStatus, type TranscriptDelivery } from "@prisma/client";
import { env } from "../config.js";
import { prisma } from "./prisma.js";
import { deliverTelegramTranscript, retryUnknownTelegramTranscript, TelegramDeliveryError, TELEGRAM_DELIVERY_STALE_MS } from "./telegram.js";

const MANUAL_PREFIX = "telegram-manual-";
const request = {
  callLogId: "call-1", previousDeliveryId: "delivery-unknown-1", expectedUserId: "user-1", ackPossibleDuplicate: true
} as const;

function unknownDelivery(overrides: Partial<TranscriptDelivery> = {}): TranscriptDelivery {
  return {
    id: request.previousDeliveryId, userId: request.expectedUserId, callLogId: request.callLogId,
    channel: TranscriptChannel.TELEGRAM, status: TranscriptDeliveryStatus.UNKNOWN, target: "12345",
    payloadPreview: "Original delivery has an unknown outcome", claimToken: null,
    claimedAt: new Date("2026-12-01T10:00:00Z"), createdAt: new Date("2026-12-01T09:59:00Z"), ...overrides
  };
}

function fixture(t: TestContext, input: {
  rows?: TranscriptDelivery[];
  telegram?: { status: string; chatId?: string | null; username?: string | null } | null;
  ownerUserId?: string;
  transcript?: string | null;
  missingLog?: boolean;
  missingBot?: boolean;
  failCompletion?: boolean;
  loseCompletionClaim?: boolean;
  failClaim?: "lock" | "create";
} = {}) {
  const rows = structuredClone(input.rows ?? [unknownDelivery()]);
  const created: TranscriptDelivery[] = [];
  const updates: { inTransaction: boolean; where: unknown; data: unknown }[] = [];
  let tail = Promise.resolve();
  let inTransaction = false;
  let locks = 0;
  const state = {
    telegram: input.telegram === undefined ? { status: "CONNECTED", chatId: "12345" } : input.telegram,
    ownerUserId: input.ownerUserId ?? request.expectedUserId,
    transcript: input.transcript === undefined ? "User: Private call transcript.\nAssi: Hello." : input.transcript
  };
  const storedLog = () => input.missingLog ? null : ({
    id: request.callLogId, direction: "INBOUND", customerPhone: "+79990000001", transcript: state.transcript,
    transcriptDeliveries: structuredClone(rows.filter((row) => row.callLogId === request.callLogId && row.channel === TranscriptChannel.TELEGRAM))
      .sort((left, right) => right.createdAt.getTime() - left.createdAt.getTime() || right.id.localeCompare(left.id)),
    assistantProfile: { userId: state.ownerUserId, user: { id: state.ownerUserId, telegramAccount: state.telegram } }
  });
  type Update = {
    where: {
      id?: string | { in: string[] }; status?: TranscriptDeliveryStatus; claimToken?: string;
      userId?: string; callLogId?: string; channel?: TranscriptChannel;
    };
    data: Partial<TranscriptDelivery>;
  };
  const updateMany = async ({ where, data }: Update) => {
    updates.push({ inTransaction, where: structuredClone(where), data: structuredClone(data) });
    if (!inTransaction && input.failCompletion) throw new Error("Database unavailable with sensitive connection details");
    if (!inTransaction && input.loseCompletionClaim) return { count: 0 };
    let count = 0;
    for (const row of rows) {
      if (where.id !== undefined && (typeof where.id === "string" ? row.id !== where.id : !where.id.in.includes(row.id))) continue;
      if (where.status !== undefined && row.status !== where.status) continue;
      if (where.claimToken !== undefined && row.claimToken !== where.claimToken) continue;
      if (where.userId !== undefined && row.userId !== where.userId) continue;
      if (where.callLogId !== undefined && row.callLogId !== where.callLogId) continue;
      if (where.channel !== undefined && row.channel !== where.channel) continue;
      Object.assign(row, data);
      count += 1;
    }
    return { count };
  };
  const transaction = async (run: (tx: unknown) => Promise<unknown>) => {
    const previous = tail;
    let release!: () => void;
    tail = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    inTransaction = true;
    const before = structuredClone(rows);
    try {
      return await run({
        $executeRaw: async (parts: TemplateStringsArray, callLogId: string) => {
          assert.match(parts.join(""), /pg_advisory_xact_lock/);
          assert.match(parts.join(""), /callsec:telegram-transcript/);
          assert.equal(callLogId, request.callLogId);
          if (input.failClaim === "lock") throw new Error("Private database claim failure details");
          locks += 1;
          return 1;
        },
        callLog: { findUnique: async () => storedLog() },
        transcriptDelivery: {
          create: async ({ data }: { data: TranscriptDelivery }) => {
            assert.equal(inTransaction, true);
            if (input.failClaim === "create") throw new Error("Private database create failure details");
            if (rows.some((row) => row.id === data.id)) throw new Error("DUPLICATE_TEST_DELIVERY");
            const row: TranscriptDelivery = {
              id: data.id, userId: data.userId, callLogId: data.callLogId, channel: data.channel,
              status: data.status ?? TranscriptDeliveryStatus.PENDING, target: data.target ?? null,
              payloadPreview: data.payloadPreview ?? null, claimToken: data.claimToken ?? null,
              claimedAt: data.claimedAt ?? null, createdAt: new Date()
            };
            created.push(structuredClone(row));
            rows.push(row);
            return structuredClone(row);
          },
          updateMany
        }
      });
    } catch (error) {
      rows.splice(0, rows.length, ...before);
      throw error;
    } finally { inTransaction = false; release(); }
  };
  const original = {
    transaction: prisma.$transaction,
    findLog: prisma.callLog.findUnique,
    updateMany: prisma.transcriptDelivery.updateMany,
    botToken: env.TELEGRAM_BOT_TOKEN
  };
  prisma.$transaction = transaction as unknown as typeof original.transaction;
  prisma.callLog.findUnique = (async () => storedLog()) as unknown as typeof original.findLog;
  prisma.transcriptDelivery.updateMany = updateMany as unknown as typeof original.updateMany;
  env.TELEGRAM_BOT_TOKEN = input.missingBot ? undefined : "test-only-not-a-real-bot-token";
  t.after(() => {
    prisma.$transaction = original.transaction;
    prisma.callLog.findUnique = original.findLog;
    prisma.transcriptDelivery.updateMany = original.updateMany;
    env.TELEGRAM_BOT_TOKEN = original.botToken;
  });
  return { rows, created, updates, state, isInTransaction: () => inTransaction, lockCount: () => locks };
}

function safeGuardError(expected: string | string[]) {
  return (error: unknown) => {
    assert.ok(error instanceof Error);
    const allowed = Array.isArray(expected) ? expected : [expected];
    assert.ok(allowed.some((code) => error.message === `TELEGRAM_MANUAL_RETRY_${code}`), error.message);
    return true;
  };
}

test("manual retry guards reject unsafe scope and target changes without writes or sends", async (t) => {
  type Input = Parameters<typeof fixture>[1];
  const cases: { name: string; input?: Input; patch?: Record<string, unknown>; code: string | string[] }[] = [
    { name: "acknowledgement missing", patch: { ackPossibleDuplicate: undefined }, code: "ACK_REQUIRED" },
    { name: "acknowledgement false", patch: { ackPossibleDuplicate: false }, code: "ACK_REQUIRED" },
    { name: "truthy acknowledgement is not consent", patch: { ackPossibleDuplicate: "true" }, code: "ACK_REQUIRED" },
    { name: "missing call scope", patch: { callLogId: "" }, code: "INVALID_SCOPE" },
    { name: "missing previous delivery scope", patch: { previousDeliveryId: "" }, code: "INVALID_SCOPE" },
    { name: "missing expected owner scope", patch: { expectedUserId: "" }, code: "INVALID_SCOPE" },
    { name: "missing call", input: { missingLog: true }, code: "CALL_NOT_FOUND" },
    { name: "different expected owner", patch: { expectedUserId: "other-user" }, code: "OWNER_MISMATCH" },
    { name: "different profile owner", input: { ownerUserId: "other-user" }, code: "OWNER_MISMATCH" },
    { name: "different prior delivery owner", input: { rows: [unknownDelivery({ userId: "other-user" })] }, code: ["OWNER_MISMATCH", "PREVIOUS_DELIVERY_MISMATCH"] },
    { name: "unknown prior delivery ID", patch: { previousDeliveryId: "not-this-delivery" }, code: "PREVIOUS_DELIVERY_MISMATCH" },
    { name: "prior delivery from another call", input: { rows: [unknownDelivery({ callLogId: "other-call" })] }, code: "PREVIOUS_DELIVERY_MISMATCH" },
    { name: "prior delivery is pending", input: { rows: [unknownDelivery({ status: TranscriptDeliveryStatus.PENDING })] }, code: "PREVIOUS_DELIVERY_MISMATCH" },
    { name: "prior delivery is failed", input: { rows: [unknownDelivery({ status: TranscriptDeliveryStatus.FAILED })] }, code: "PREVIOUS_DELIVERY_MISMATCH" },
    { name: "prior delivery is not latest", input: { rows: [unknownDelivery(), unknownDelivery({ id: "newer-unknown", createdAt: new Date("2026-12-02T00:00:00Z") })] }, code: "PREVIOUS_DELIVERY_MISMATCH" },
    { name: "manual UNKNOWN is not a new retry source", patch: { previousDeliveryId: `${MANUAL_PREFIX}${request.previousDeliveryId}` }, input: { rows: [unknownDelivery({ id: `${MANUAL_PREFIX}${request.previousDeliveryId}` })] }, code: ["ATTEMPT_ALREADY_EXISTS", "PREVIOUS_DELIVERY_MISMATCH"] },
    { name: "disconnected Telegram", input: { telegram: { status: "DISCONNECTED", chatId: "12345" } }, code: "TARGET_CHANGED" },
    { name: "missing Telegram account", input: { telegram: null }, code: "TARGET_CHANGED" },
    { name: "username is not a verified target", input: { telegram: { status: "CONNECTED", username: "some_username" } }, code: "TARGET_CHANGED" },
    { name: "nonnumeric current chat", input: { telegram: { status: "CONNECTED", chatId: "not-a-chat" } }, code: "TARGET_CHANGED" },
    { name: "zero chat is invalid", input: { telegram: { status: "CONNECTED", chatId: "0" } }, code: "TARGET_CHANGED" },
    { name: "linked chat changed", input: { telegram: { status: "CONNECTED", chatId: "67890" } }, code: "TARGET_CHANGED" },
    { name: "missing old target", input: { rows: [unknownDelivery({ target: null })] }, code: "TARGET_CHANGED" },
    { name: "null transcript", input: { transcript: null }, code: "TRANSCRIPT_EMPTY" },
    { name: "blank transcript", input: { transcript: "  \r\n  " }, code: "TRANSCRIPT_EMPTY" },
    { name: "unconfigured bot", input: { missingBot: true }, code: "BOT_NOT_CONFIGURED" }
  ];
  for (const current of cases) {
    await t.test(current.name, async (t) => {
      const f = fixture(t, current.input);
      const before = structuredClone(f.rows);
      let sends = 0;
      const input = { ...request, ...current.patch } as Parameters<typeof retryUnknownTelegramTranscript>[0];
      await assert.rejects(retryUnknownTelegramTranscript(input, async () => { sends += 1; }), safeGuardError(current.code));
      assert.equal(sends, 0);
      assert.equal(f.created.length, 0);
      assert.equal(f.updates.length, 0);
      assert.deepEqual(f.rows, before);
    });
  }
});

test("sent, sending and every manual-attempt sibling block a retry", async (t) => {
  for (const status of [TranscriptDeliveryStatus.SENT, TranscriptDeliveryStatus.SENDING, TranscriptDeliveryStatus.UNKNOWN,
    TranscriptDeliveryStatus.FAILED, TranscriptDeliveryStatus.PENDING]) {
    for (const manual of [true, false]) {
      if (!manual && status !== TranscriptDeliveryStatus.SENT && status !== TranscriptDeliveryStatus.SENDING) continue;
      await t.test(`${manual ? "manual" : "regular"} ${status}`, async (t) => {
        const sibling = unknownDelivery({
          id: manual ? `${MANUAL_PREFIX}older-delivery` : "older-delivery", status,
          claimedAt: status === TranscriptDeliveryStatus.SENDING ? new Date() : null,
          createdAt: new Date("2026-11-30T00:00:00Z")
        });
        const f = fixture(t, { rows: [unknownDelivery(), sibling] });
        const before = structuredClone(f.rows);
        await assert.rejects(retryUnknownTelegramTranscript(request, async () => { assert.fail("Blocked sibling must not send"); }),
          safeGuardError("ATTEMPT_ALREADY_EXISTS"));
        assert.equal(f.created.length, 0);
        assert.equal(f.updates.length, 0);
        assert.deepEqual(f.rows, before);
      });
    }
  }
});

test("two concurrent manual retries create one audited claim and send outside the transaction once", { timeout: 5000 }, async (t) => {
  const f = fixture(t);
  const before = structuredClone(f.rows[0]);
  let sends = 0;
  let started!: () => void;
  const sending = new Promise<void>((resolve) => { started = resolve; });
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  const send = async (chatId: string, callLogId: string, message: string) => {
    assert.equal(f.isInTransaction(), false);
    assert.equal(chatId, "12345");
    assert.equal(callLogId, request.callLogId);
    assert.match(message, /Private call transcript/);
    sends += 1;
    started();
    await blocked;
    return { messageId: 123 };
  };
  const first = retryUnknownTelegramTranscript(request, send);
  await sending;
  try {
    await assert.rejects(retryUnknownTelegramTranscript(request, send), safeGuardError(["ATTEMPT_ALREADY_EXISTS", "PREVIOUS_DELIVERY_MISMATCH"]));
    assert.equal(sends, 1);
    assert.equal(f.created.length, 1);
    const claim = f.created[0]!;
    assert.equal(claim.id, `${MANUAL_PREFIX}${request.previousDeliveryId}`);
    assert.equal(claim.userId, request.expectedUserId);
    assert.equal(claim.callLogId, request.callLogId);
    assert.equal(claim.channel, TranscriptChannel.TELEGRAM);
    assert.equal(claim.status, TranscriptDeliveryStatus.SENDING);
    assert.equal(claim.target, "12345");
    assert.ok(claim.claimToken);
    assert.ok(claim.claimedAt instanceof Date);
    assert.equal(claim.payloadPreview, `Manual retry acknowledged for previous delivery ${request.previousDeliveryId}`);
    assert.equal(f.rows.find((row) => row.id === claim.id)?.status, TranscriptDeliveryStatus.SENDING);
  } finally { release(); }
  const result = await first;
  assert.equal(result.deliveryId, `${MANUAL_PREFIX}${request.previousDeliveryId}`);
  assert.equal(result.status, TranscriptDeliveryStatus.SENT);
  assert.equal(result.messageId, 123);
  assert.equal(f.rows.length, 2);
  assert.deepEqual(f.rows.find((row) => row.id === request.previousDeliveryId), before);
  const sent = f.rows.find((row) => row.id === result.deliveryId)!;
  assert.equal(sent.status, TranscriptDeliveryStatus.SENT);
  assert.equal(sent.claimToken, null);
  assert.equal(f.lockCount(), 2);
  assert.equal(f.updates.length, 1);
  assert.equal(f.updates[0]?.inTransaction, false);
  assert.deepEqual(f.updates[0]?.where, { id: result.deliveryId, claimToken: f.created[0]!.claimToken, status: TranscriptDeliveryStatus.SENDING });
});

test("manual success accepts a void sender result and a verified negative group target", async (t) => {
  const target = "-1001234567890";
  const f = fixture(t, { rows: [unknownDelivery({ target })], telegram: { status: "CONNECTED", chatId: target } });
  const before = structuredClone(f.rows[0]);
  let sends = 0;
  const result = await retryUnknownTelegramTranscript(request, async (chatId) => { assert.equal(chatId, target); sends += 1; });
  assert.equal(sends, 1);
  assert.equal(result.status, TranscriptDeliveryStatus.SENT);
  assert.equal(result.messageId, undefined);
  assert.deepEqual(f.rows.find((row) => row.id === request.previousDeliveryId), before);
});

test("manual failures are sanitized, leave the original UNKNOWN untouched and cannot be retried", async (t) => {
  for (const outcome of ["FAILED", "UNKNOWN", "transport"] as const) {
    await t.test(outcome, async (t) => {
      const f = fixture(t);
      const before = structuredClone(f.rows[0]);
      let sends = 0;
      const send = async () => {
        sends += 1;
        if (outcome === "transport") throw new Error("private transport details and bot credentials");
        throw new TelegramDeliveryError(outcome, "private upstream rejection payload");
      };
      const result = await retryUnknownTelegramTranscript(request, send);
      assert.equal(result.status, outcome === "FAILED" ? TranscriptDeliveryStatus.FAILED : TranscriptDeliveryStatus.UNKNOWN);
      assert.equal(result.messageId, undefined);
      assert.equal(sends, 1);
      const manual = f.rows.find((row) => row.id === result.deliveryId)!;
      assert.equal(manual.status, result.status);
      assert.equal(manual.claimToken, null);
      assert.doesNotMatch(manual.payloadPreview!, /private|credentials|upstream|Private call transcript/u);
      assert.deepEqual(f.rows.find((row) => row.id === request.previousDeliveryId), before);
      await assert.rejects(retryUnknownTelegramTranscript(request, send), safeGuardError(["ATTEMPT_ALREADY_EXISTS", "PREVIOUS_DELIVERY_MISMATCH"]));
      await deliverTelegramTranscript(request.callLogId, send);
      assert.equal(sends, 1);
      assert.equal(f.created.length, 1);
      assert.equal(f.rows.length, 2);
    });
  }
});

test("post-send persistence errors retain SENDING and prohibit manual or automatic replay", async (t) => {
  for (const failure of ["throw", "lost claim"] as const) {
    await t.test(failure, async (t) => {
      const f = fixture(t, { failCompletion: failure === "throw", loseCompletionClaim: failure === "lost claim" });
      const before = structuredClone(f.rows[0]);
      let sends = 0;
      const send = async () => { sends += 1; return { messageId: 321 }; };
      await assert.rejects(retryUnknownTelegramTranscript(request, send), (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal(error.message, "TELEGRAM_DELIVERY_COMPLETION_NOT_CONFIRMED");
        return true;
      });
      assert.equal(sends, 1);
      const manual = f.rows.find((row) => row.id.startsWith(MANUAL_PREFIX))!;
      assert.equal(manual.status, TranscriptDeliveryStatus.SENDING);
      assert.ok(manual.claimToken);
      await assert.rejects(retryUnknownTelegramTranscript(request, send), safeGuardError(["ATTEMPT_ALREADY_EXISTS", "PREVIOUS_DELIVERY_MISMATCH"]));
      await deliverTelegramTranscript(request.callLogId, send);
      assert.equal(sends, 1);
      assert.equal(manual.status, TranscriptDeliveryStatus.SENDING);
      f.rows.find((row) => row.id === manual.id)!.claimedAt = new Date(Date.now() - TELEGRAM_DELIVERY_STALE_MS - 1);
      await deliverTelegramTranscript(request.callLogId, send);
      assert.equal(f.rows.find((row) => row.id === manual.id)!.status, TranscriptDeliveryStatus.UNKNOWN);
      assert.equal(sends, 1);
      assert.equal(f.rows.length, 2);
      assert.deepEqual(f.rows.find((row) => row.id === request.previousDeliveryId), before);
    });
  }
});

test("claim persistence failures are sanitized before any manual send", async (t) => {
  for (const failClaim of ["lock", "create"] as const) {
    await t.test(failClaim, async (t) => {
      const f = fixture(t, { failClaim });
      const before = structuredClone(f.rows);
      await assert.rejects(retryUnknownTelegramTranscript(request, async () => { assert.fail("An unclaimed retry must not send"); }),
        safeGuardError("CLAIM_FAILED"));
      assert.deepEqual(f.rows, before);
      assert.equal(f.created.length, 0);
      assert.equal(f.updates.length, 0);
    });
  }
});

test("normal transcript delivery never resends regular or manual UNKNOWN rows", async (t) => {
  for (const rows of [
    [unknownDelivery()],
    [unknownDelivery({ id: `${MANUAL_PREFIX}${request.previousDeliveryId}` })],
    [unknownDelivery(), unknownDelivery({ id: `${MANUAL_PREFIX}${request.previousDeliveryId}`, createdAt: new Date("2026-12-02T00:00:00Z") })],
    [unknownDelivery({ status: TranscriptDeliveryStatus.PENDING }), unknownDelivery({ id: `${MANUAL_PREFIX}older`, createdAt: new Date("2026-11-30T00:00:00Z") })]
  ]) {
    await t.test(rows.map((row) => row.id).join(", "), async (t) => {
      const f = fixture(t, { rows });
      const before = structuredClone(f.rows);
      await deliverTelegramTranscript(request.callLogId, async () => { assert.fail("UNKNOWN must never automatically resend"); });
      assert.deepEqual(f.rows, before);
      assert.equal(f.created.length, 0);
      assert.equal(f.updates.length, 0);
    });
  }
});
