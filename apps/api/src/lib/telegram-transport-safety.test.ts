import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import https from "node:https";
import test, { type TestContext } from "node:test";
import { TranscriptDeliveryStatus, type Prisma } from "@prisma/client";
import { env } from "../config.js";
import { prisma } from "./prisma.js";
import { deliverTelegramTranscript, TelegramDeliveryError } from "./telegram.js";

const PRIVATE_TOKEN = "private-test-bot-token-transport-123";
const PRIVATE_PROXY = "socks5://private-user:private-password@private-proxy:1080";
const PRIVATE_BODY = "private transcript content that must not appear in failure logs";
const PRIVATE_ERROR = `private socket error ${PRIVATE_TOKEN} ${PRIVATE_PROXY}`;
const RETRYABLE_CODES = ["ECONNREFUSED", "ECONNRESET", "EHOSTUNREACH", "ENETUNREACH", "EAI_AGAIN", "ETIMEDOUT"];

type DeliveryRow = {
  id: string;
  status: TranscriptDeliveryStatus;
  claimedAt: Date | null;
  claimToken: string | null;
  payloadPreview?: string | null;
};

type TransportStep = {
  event: "error" | "timeout" | "response" | "aborted" | "silent";
  code?: string;
  message?: string;
  socket?: boolean;
  finished?: boolean;
  responseStarted?: boolean;
  httpStatus?: number;
  responseBody?: string;
};

function fixture(t: TestContext, transcript = PRIVATE_BODY) {
  const row: DeliveryRow = {
    id: "transport-delivery", status: TranscriptDeliveryStatus.PENDING, claimedAt: null, claimToken: null
  };
  const warnings: unknown[][] = [];
  const log = () => ({
    id: "transport-call", direction: "INBOUND", customerPhone: "+79990000001", transcript,
    transcriptDeliveries: [structuredClone(row)],
    assistantProfile: { user: { telegramAccount: { status: "CONNECTED", chatId: "12345" } } }
  });
  type Update = {
    where: { id: string; status: TranscriptDeliveryStatus; claimToken?: string };
    data: Partial<DeliveryRow>;
  };
  const updateMany = async ({ where, data }: Update) => {
    if (where.id !== row.id || where.status !== row.status ||
        (where.claimToken !== undefined && where.claimToken !== row.claimToken)) return { count: 0 };
    Object.assign(row, data);
    return { count: 1 };
  };
  const original = {
    transaction: prisma.$transaction,
    findLog: prisma.callLog.findUnique,
    updateDelivery: prisma.transcriptDelivery.updateMany,
    token: env.TELEGRAM_BOT_TOKEN
  };
  const tx = {
    $executeRaw: async () => 1,
    callLog: { findUnique: async () => log() },
    transcriptDelivery: { updateMany }
  } as unknown as Prisma.TransactionClient;
  prisma.$transaction = (async (run: (client: Prisma.TransactionClient) => Promise<unknown>) => run(tx)) as unknown as typeof original.transaction;
  prisma.callLog.findUnique = (async () => log()) as unknown as typeof original.findLog;
  prisma.transcriptDelivery.updateMany = updateMany as unknown as typeof original.updateDelivery;
  env.TELEGRAM_BOT_TOKEN = PRIVATE_TOKEN;
  t.mock.method(console, "warn", (...args: unknown[]) => { warnings.push(args); });
  t.after(() => {
    prisma.$transaction = original.transaction;
    prisma.callLog.findUnique = original.findLog;
    prisma.transcriptDelivery.updateMany = original.updateDelivery;
    env.TELEGRAM_BOT_TOKEN = original.token;
  });
  return { row, warnings };
}

function mockTransport(t: TestContext, steps: TransportStep[]) {
  let requests = 0;
  const bodies: Buffer[] = [];
  const requestStates: Array<EventEmitter & { destroyed: boolean }> = [];
  const agents: unknown[] = [];
  t.mock.method(https, "request", ((_url: unknown, options: {
    timeout: number; headers: Record<string, unknown>; agent?: unknown;
  }, callback: (response: unknown) => void) => {
    if (requests > 0) {
      assert.equal(requestStates[requests - 1]?.destroyed, true, "discard the previous request before retrying");
    }
    const step = steps[requests];
    requests += 1;
    agents.push(options.agent);
    assert.ok(step, "transport must not make an unplanned additional attempt");
    assert.equal(options.timeout, 30_000);
    const request = Object.assign(new EventEmitter(), {
      socket: undefined as EventEmitter | undefined,
      writableFinished: false,
      destroyed: false,
      destroy() { request.destroyed = true; return request; },
      end(body: Buffer) {
        assert.ok(Buffer.isBuffer(body));
        assert.equal(options.headers["Content-Length"], body.length);
        bodies.push(body);
      }
    });
    requestStates.push(request);
    queueMicrotask(() => {
      if (step.socket) {
        request.socket = new EventEmitter();
        request.emit("socket", request.socket);
      }
      if (step.finished) {
        request.writableFinished = true;
        request.emit("finish");
      }
      if (step.event === "silent") return;
      const response = Object.assign(new EventEmitter(), {
        statusCode: step.httpStatus ?? 200,
        destroy() { response.emit("aborted"); return response; }
      });
      if (step.responseStarted) callback(response);
      if (step.event === "error") {
        request.emit("error", Object.assign(new Error(step.message ?? PRIVATE_ERROR), { code: step.code }));
        return;
      }
      if (step.event === "timeout") { request.emit("timeout"); return; }
      if (!step.responseStarted) callback(response);
      if (step.event === "aborted") { response.emit("aborted"); return; }
      response.emit("data", Buffer.from(step.responseBody ?? '{"ok":true}', "utf8"));
      response.emit("end");
    });
    return request;
  }) as unknown as typeof https.request);
  return { get requests() { return requests; }, bodies, agents, requestStates };
}

function assertSafeWarnings(warnings: unknown[][]) {
  const encoded = JSON.stringify(warnings);
  for (const secret of [PRIVATE_TOKEN, PRIVATE_PROXY, PRIVATE_BODY, PRIVATE_ERROR]) {
    assert.equal(encoded.includes(secret), false, "diagnostics must not expose secrets or transcript content");
  }
  const allowedFields = new Set([
    "phase", "method", "httpStatus", "telegramErrorCode", "errorCode", "attempt",
    "socketAssigned", "requestFinished", "responseStarted", "outcome", "callLogId", "deliveryId", "retryableBeforeSend"
  ]);
  for (const warning of warnings) {
    assert.equal(typeof warning[0], "string");
    assert.ok(warning[0] === "[TELEGRAM] delivery failed" || warning[0] === "[TELEGRAM] retrying before send");
    assert.equal(warning.length, 2);
    const details = warning[1];
    assert.ok(details && typeof details === "object" && !Array.isArray(details) && !(details instanceof Error));
    for (const field of Object.keys(details)) assert.ok(allowedFields.has(field), `unsafe diagnostic field: ${field}`);
  }
}

function finalDiagnostics(warnings: unknown[][]) {
  assertSafeWarnings(warnings);
  const failures = warnings.filter(([prefix]) => prefix === "[TELEGRAM] delivery failed");
  assert.equal(failures.length, 1);
  const details = failures[0]![1] as Record<string, unknown>;
  assert.equal(typeof details.phase, "string");
  assert.ok(["sendMessage", "sendDocument"].includes(String(details.method)));
  assert.equal(typeof details.socketAssigned, "boolean");
  assert.equal(typeof details.requestFinished, "boolean");
  assert.equal(typeof details.responseStarted, "boolean");
  return details;
}

test("an allowlisted connector failure retries once only before any socket, finish or response", async (t) => {
  for (const code of RETRYABLE_CODES) {
    await t.test(code, async (t) => {
      const f = fixture(t);
      const transport = mockTransport(t, [
        { event: "error", code },
        { event: "response", socket: true, finished: true }
      ]);
      await deliverTelegramTranscript("transport-call");
      assert.equal(transport.requests, 2);
      assert.equal(f.row.status, TranscriptDeliveryStatus.SENT);
      assert.equal(f.row.claimToken, null);
      assert.equal(transport.bodies.length, 1);
      assert.ok(transport.bodies[0]?.includes(PRIVATE_BODY));
      assertSafeWarnings(f.warnings);
      assert.equal(f.warnings.filter(([prefix]) => prefix === "[TELEGRAM] delivery failed").length, 0);
      await deliverTelegramTranscript("transport-call");
      assert.equal(transport.requests, 2, "successful delivery must not replay");
    });
  }
});

test("repeated pre-socket connector failures stop at two attempts and never retry terminal UNKNOWN", async (t) => {
  for (const code of RETRYABLE_CODES) {
    await t.test(code, async (t) => {
      const f = fixture(t);
      const transport = mockTransport(t, [{ event: "error", code }, { event: "error", code }]);
      await deliverTelegramTranscript("transport-call");
      assert.equal(transport.requests, 2);
      assert.equal(f.row.status, TranscriptDeliveryStatus.UNKNOWN);
      assert.equal(f.row.claimToken, null);
      const details = finalDiagnostics(f.warnings);
      assert.equal(details.attempt, 2);
      assert.equal(details.errorCode, code);
      assert.equal(details.socketAssigned, false);
      assert.equal(details.requestFinished, false);
      assert.equal(details.responseStarted, false);
      assert.equal(details.outcome, "UNKNOWN");
      await deliverTelegramTranscript("transport-call");
      assert.equal(transport.requests, 2);
      assert.doesNotMatch(f.row.payloadPreview ?? "", /private/);
    });
  }
});

test("socket assignment, request finish, response start and unrecognized failures prevent retry", async (t) => {
  for (const input of [
    { name: "assigned socket", step: { event: "error", code: "ECONNRESET", socket: true }, expected: [true, false, false] },
    { name: "finished request", step: { event: "error", code: "ECONNRESET", finished: true }, expected: [false, true, false] },
    { name: "started response", step: { event: "error", code: "ECONNRESET", responseStarted: true }, expected: [false, false, true] },
    { name: "generic error", step: { event: "error" }, expected: [false, false, false] },
    { name: "unrecognized errno", step: { event: "error", code: "EPROTO" }, expected: [false, false, false] },
    { name: "unsafe errno", step: { event: "error", code: PRIVATE_PROXY }, expected: [false, false, false] },
    { name: "timeout after finish", step: { event: "timeout", finished: true }, expected: [false, true, false] },
    { name: "timeout after response", step: { event: "timeout", responseStarted: true }, expected: [false, false, true] },
    { name: "timeout after socket", step: { event: "timeout", socket: true }, expected: [true, false, false] }
  ] as const) {
    await t.test(input.name, async (t) => {
      const f = fixture(t);
      const transport = mockTransport(t, [input.step]);
      await deliverTelegramTranscript("transport-call");
      assert.equal(transport.requests, 1);
      assert.equal(f.row.status, TranscriptDeliveryStatus.UNKNOWN);
      const details = finalDiagnostics(f.warnings);
      assert.equal(details.attempt, 1);
      assert.deepEqual([details.socketAssigned, details.requestFinished, details.responseStarted], input.expected);
      await deliverTelegramTranscript("transport-call");
      assert.equal(transport.requests, 1);
    });
  }
});

test("HTTP rejections and ambiguous response failures log safe status codes without retrying", async (t) => {
  for (const input of [
    { name: "400", httpStatus: 400, telegramErrorCode: 400, status: TranscriptDeliveryStatus.FAILED },
    { name: "429", httpStatus: 429, telegramErrorCode: 429, status: TranscriptDeliveryStatus.FAILED },
    { name: "502", httpStatus: 502, telegramErrorCode: 502, status: TranscriptDeliveryStatus.UNKNOWN },
    { name: "malformed JSON", httpStatus: 200, malformed: true, status: TranscriptDeliveryStatus.UNKNOWN },
    { name: "aborted response", httpStatus: 200, aborted: true, status: TranscriptDeliveryStatus.UNKNOWN }
  ]) {
    await t.test(input.name, async (t) => {
      const f = fixture(t);
      const responseBody = input.malformed ? PRIVATE_ERROR : JSON.stringify({
        ok: false, error_code: input.telegramErrorCode, description: `${PRIVATE_ERROR} ${PRIVATE_BODY}`
      });
      const transport = mockTransport(t, [{
        event: input.aborted ? "aborted" : "response", socket: true, finished: true,
        httpStatus: input.httpStatus, responseBody
      }]);
      await deliverTelegramTranscript("transport-call");
      assert.equal(transport.requests, 1);
      assert.equal(f.row.status, input.status);
      const details = finalDiagnostics(f.warnings);
      assert.equal(details.method, "sendMessage");
      assert.equal(details.httpStatus, input.httpStatus);
      assert.equal(details.attempt, 1);
      assert.equal(details.responseStarted, true);
      assert.equal(details.outcome, input.status);
      if (input.telegramErrorCode !== undefined) assert.equal(details.telegramErrorCode, input.telegramErrorCode);
      await deliverTelegramTranscript("transport-call");
      assert.equal(transport.requests, 1);
    });
  }
});

test("long UTF-8 documents receive the same safe diagnostic and no-retry guarantees", async (t) => {
  const transcript = `${PRIVATE_BODY}\n${"\u041f\u0440\u0438\u0432\u0435\u0442 ".repeat(900)}`;
  const f = fixture(t, transcript);
  const transport = mockTransport(t, [{
    event: "response", socket: true, finished: true, httpStatus: 429,
    responseBody: JSON.stringify({ ok: false, error_code: 429, description: PRIVATE_ERROR })
  }]);
  await deliverTelegramTranscript("transport-call");
  assert.equal(transport.requests, 1);
  assert.equal(f.row.status, TranscriptDeliveryStatus.FAILED);
  const details = finalDiagnostics(f.warnings);
  assert.equal(details.method, "sendDocument");
  assert.equal(details.httpStatus, 429);
  assert.equal(details.telegramErrorCode, 429);
  assert.ok(transport.bodies[0]?.includes(Buffer.from(transcript.trim(), "utf8")));
  await deliverTelegramTranscript("transport-call");
  assert.equal(transport.requests, 1);
});

test("timeouts before socket assignment retry once, including a SOCKS timeout without errno", async (t) => {
  for (const step of [
    { event: "timeout" },
    { event: "error", message: "Proxy connection timed out" }
  ] as const) {
    await t.test(step.event, async (t) => {
      const f = fixture(t);
      const transport = mockTransport(t, [step, { event: "response", socket: true, finished: true }]);
      await deliverTelegramTranscript("transport-call");
      assert.equal(transport.requests, 2);
      assert.equal(transport.bodies.length, 1);
      assert.equal(f.row.status, TranscriptDeliveryStatus.SENT);
      assert.equal(f.warnings.length, 1);
      assert.equal(f.warnings[0]?.[0], "[TELEGRAM] retrying before send");
      assertSafeWarnings(f.warnings);
    });
  }
});

test("a stalled proxy cannot send a late duplicate after a successful retry", async (t) => {
  const f = fixture(t, PRIVATE_BODY.repeat(80));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const transport = mockTransport(t, [
    { event: "silent" },
    { event: "response", socket: true, finished: true }
  ]);
  const delivery = deliverTelegramTranscript("transport-call");
  await new Promise(setImmediate);
  t.mock.timers.tick(7_999);
  assert.equal(transport.requests, 1);
  assert.equal(transport.bodies.length, 0);
  t.mock.timers.tick(1);
  await delivery;
  assert.equal(transport.requests, 2);
  assert.equal(transport.agents[0], transport.agents[1]);
  assert.equal(transport.requestStates[0]!.destroyed, true);
  transport.requestStates[0]!.emit("socket", new EventEmitter());
  transport.requestStates[0]!.emit("error", new Error(PRIVATE_ERROR));
  assert.equal(transport.bodies.length, 1);
  assert.ok(transport.bodies[0]?.includes(PRIVATE_BODY));
  assert.equal(f.row.status, TranscriptDeliveryStatus.SENT);
  assert.equal(f.warnings.length, 1);
  assertSafeWarnings(f.warnings);
  await deliverTelegramTranscript("transport-call");
  assert.equal(transport.requests, 2);
});

test("two stalled attempts terminate the claim without sending a body or replaying it later", async (t) => {
  const f = fixture(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const transport = mockTransport(t, [{ event: "silent" }, { event: "silent" }]);
  const delivery = deliverTelegramTranscript("transport-call");
  await new Promise(setImmediate);
  t.mock.timers.tick(8_000);
  await new Promise(setImmediate);
  assert.equal(transport.requests, 2);
  t.mock.timers.tick(8_000);
  await delivery;
  assert.ok(transport.requestStates.every((request) => request.destroyed));
  for (const request of transport.requestStates) request.emit("socket", new EventEmitter());
  assert.equal(transport.bodies.length, 0);
  assert.equal(f.row.status, TranscriptDeliveryStatus.UNKNOWN);
  assert.equal(f.row.claimToken, null);
  const details = finalDiagnostics(f.warnings);
  assert.equal(details.phase, "timeout");
  assert.equal(details.attempt, 2);
  assert.equal(details.socketAssigned, false);
  assert.equal(details.requestFinished, false);
  assert.equal(details.responseStarted, false);
  await deliverTelegramTranscript("transport-call");
  assert.equal(transport.requests, 2);
});

test("delivery errors expose structured diagnostics without logging their private message", async (t) => {
  const f = fixture(t);
  const diagnostics = {
    phase: "request", method: "sendMessage", attempt: 1,
    socketAssigned: true, requestFinished: false, responseStarted: false, errorCode: "ECONNRESET"
  } as const;
  const error = new TelegramDeliveryError("UNKNOWN", PRIVATE_ERROR, diagnostics);
  assert.deepEqual(error.diagnostics, diagnostics);
  await deliverTelegramTranscript("transport-call", async () => { throw error; });
  assert.equal(f.row.status, TranscriptDeliveryStatus.UNKNOWN);
  const details = finalDiagnostics(f.warnings);
  assert.equal(details.errorCode, "ECONNRESET");
  assert.equal(details.outcome, "UNKNOWN");
});
