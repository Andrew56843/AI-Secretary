import { TranscriptChannel, TranscriptDeliveryStatus } from "@prisma/client";
import http from "node:http";
import https from "node:https";
import { randomBytes } from "node:crypto";
import { HttpsProxyAgent } from "https-proxy-agent";
import { SocksProxyAgent } from "socks-proxy-agent";
import { env } from "../config.js";
import { prisma } from "./prisma.js";

const TELEGRAM_API_URL = "https://api.telegram.org";
const MAX_TEXT_MESSAGE_LENGTH = 3900;
const MAX_CAPTION_LENGTH = 900;
const MAX_RESPONSE_BYTES = 256 * 1024;
export const TELEGRAM_DELIVERY_STALE_MS = 120_000;
const MAX_PRECONNECT_ATTEMPTS = 2;
const CONNECT_TIMEOUT_MS = 8_000;
const ATTEMPT_TIMEOUT_MS = 30_000;
const CONNECTOR_RETRY_CODES = new Set(["ECONNREFUSED", "ECONNRESET", "EHOSTUNREACH", "ENETUNREACH", "EAI_AGAIN", "ETIMEDOUT"]);
const SAFE_ERROR_CODES = new Set([...CONNECTOR_RETRY_CODES, "ENOTFOUND", "EPIPE", "EPROTO", "ECONNABORTED", "EACCES", "ABORT_ERR", "ERR_TLS_CERT_ALTNAME_INVALID", "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "DEPTH_ZERO_SELF_SIGNED_CERT", "ERR_STREAM_PREMATURE_CLOSE", "ERR_SOCKET_CLOSED"]);
const FAILURE_PHASES = new Set(["configuration", "connect", "request", "timeout", "response", "response_aborted", "response_error", "response_oversized", "response_json", "telegram", "send", "claim", "persistence"]);

type TelegramFailureDiagnostics = {
  phase: string;
  method?: string;
  httpStatus?: number;
  telegramErrorCode?: number;
  errorCode?: string;
  attempt?: number;
  socketAssigned?: boolean;
  requestFinished?: boolean;
  responseStarted?: boolean;
};

type TelegramSendReceipt = { messageId?: number };
type TelegramTranscriptSender = (chatId: string, callLogId: string, message: string) => Promise<TelegramSendReceipt | void>;

export class TelegramDeliveryError extends Error {
  constructor(
    readonly outcome: "FAILED" | "UNKNOWN",
    message: string,
    readonly diagnostics: TelegramFailureDiagnostics = { phase: "send" },
    readonly retryableBeforeSend = false
  ) {
    super(message);
  }
}

type TelegramApiResponse = {
  ok?: boolean;
  error_code?: number;
  result?: { message_id?: number };
};

type TelegramHttpResponse = {
  statusCode: number;
  payload: TelegramApiResponse;
  diagnostics: TelegramFailureDiagnostics;
};

function safeErrorCode(error: unknown) {
  const code = error && typeof error === "object" ? (error as { code?: unknown }).code : undefined;
  // The SOCKS connector's handshake timeout has no errno.
  if (code == null && error instanceof Error && error.message === "Proxy connection timed out") return "ETIMEDOUT";
  return typeof code === "string" && SAFE_ERROR_CODES.has(code) ? code : undefined;
}

function safeHttpCode(value: unknown) {
  return typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599 ? value : undefined;
}

function safeIdentifier(value: unknown) {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,120}$/.test(value) ? value : undefined;
}

function logTelegramFailure(error: unknown, context: { callLogId?: string; deliveryId?: string } = {}, retrying = false) {
  const details = error instanceof TelegramDeliveryError ? error.diagnostics : { phase: "send" };
  const diagnostic: Record<string, string | number | boolean> = {
    phase: FAILURE_PHASES.has(details.phase) ? details.phase : "send",
    outcome: error instanceof TelegramDeliveryError && error.outcome === "FAILED" ? "FAILED" : "UNKNOWN"
  };
  if (details.method === "sendMessage" || details.method === "sendDocument") diagnostic.method = details.method;
  for (const key of ["httpStatus", "telegramErrorCode"] as const) {
    const value = safeHttpCode(details[key]);
    if (value !== undefined) diagnostic[key] = value;
  }
  const errorCode = details.errorCode && SAFE_ERROR_CODES.has(details.errorCode) ? details.errorCode : safeErrorCode(error);
  if (errorCode) diagnostic.errorCode = errorCode;
  if (Number.isInteger(details.attempt) && details.attempt! >= 1 && details.attempt! <= MAX_PRECONNECT_ATTEMPTS) diagnostic.attempt = details.attempt!;
  for (const key of ["socketAssigned", "requestFinished", "responseStarted"] as const) {
    if (typeof details[key] === "boolean") diagnostic[key] = details[key]!;
  }
  for (const key of ["callLogId", "deliveryId"] as const) {
    const value = context[key] && safeIdentifier(context[key]!);
    if (value) diagnostic[key] = value;
  }
  console.warn(retrying ? "[TELEGRAM] retrying before send" : "[TELEGRAM] delivery failed", diagnostic);
}

type TelegramTargetInput = {
  chatId?: string | null;
  username?: string | null;
};

function buildTelegramTarget(account: TelegramTargetInput | null | undefined) {
  const chatId = String(account?.chatId ?? "").trim();
  return /^-?[1-9]\d{0,19}$/.test(chatId) ? chatId : null;
}

function normalizePhoneForTelegram(value: string | null | undefined) {
  const raw = String(value ?? "").trim();
  const digits = raw.replace(/\D/g, "");

  if (!digits) {
    return raw || "unknown";
  }
  if (digits.length === 11 && digits.startsWith("8")) {
    return `+7${digits.slice(1)}`;
  }
  if (digits.length === 10 && digits.startsWith("9")) {
    return `+7${digits}`;
  }
  if (raw.startsWith("+")) {
    return `+${digits}`;
  }

  return `+${digits}`;
}

function buildTranscriptHeader(input: { direction?: string | null; customerPhone?: string | null }) {
  const direction = String(input.direction ?? "").toUpperCase() === "OUTBOUND" ? "out" : "in";
  return `call ${direction} ${normalizePhoneForTelegram(input.customerPhone)} end`;
}

function stripLegacyTranscriptHeaders(value: string) {
  let transcript = value.trim();

  while (true) {
    const next = transcript
      .replace(/^call\s+(?:in|out)\s+\+?[0-9][0-9\s().-]*\s+end\s*/i, "")
      .replace(/^call\s+end\s*/i, "")
      .trimStart();

    if (next === transcript) {
      return transcript.trim();
    }

    transcript = next;
  }
}

function buildTranscriptMessage(input: { direction?: string | null; customerPhone?: string | null; transcript?: string | null }) {
  const header = buildTranscriptHeader(input);
  const transcript = stripLegacyTranscriptHeaders(String(input.transcript ?? ""));
  return [header, transcript].filter(Boolean).join("\n\n");
}

function createTelegramProxyAgent(proxyUrl: string) {
  if (proxyUrl.startsWith("socks://") || proxyUrl.startsWith("socks4://") || proxyUrl.startsWith("socks5://")) {
    return new SocksProxyAgent(proxyUrl) as unknown as http.Agent;
  }

  return new HttpsProxyAgent(proxyUrl) as unknown as http.Agent;
}

const telegramProxyAgent = env.TELEGRAM_PROXY_URL ? createTelegramProxyAgent(env.TELEGRAM_PROXY_URL) : undefined;

function requestTelegramAttempt(method: string, body: Buffer, contentType: string, attempt: number): Promise<TelegramHttpResponse> {
  if (!env.TELEGRAM_BOT_TOKEN) {
    return Promise.reject(new TelegramDeliveryError("FAILED", "Telegram bot is not configured", { phase: "configuration", method, attempt }));
  }

  const url = new URL(`${TELEGRAM_API_URL}/bot${env.TELEGRAM_BOT_TOKEN}/${method}`);

  return new Promise((resolve, reject) => {
    let settled = false;
    let socketAssigned = false;
    let requestFinished = false;
    let responseStarted = false;
    let httpStatus: number | undefined;
    let request: http.ClientRequest | undefined;
    let connectDeadline: ReturnType<typeof setTimeout> | undefined;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const diagnostics = (phase: string, error?: unknown): TelegramFailureDiagnostics => ({
      phase, method, attempt, socketAssigned, requestFinished, responseStarted,
      ...(httpStatus !== undefined ? { httpStatus } : {}),
      ...(safeErrorCode(error) ? { errorCode: safeErrorCode(error) } : {})
    });
    const fail = (phase: string, error?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(connectDeadline);
      clearTimeout(deadline);
      socketAssigned ||= Boolean(request?.socket);
      requestFinished ||= request?.writableFinished === true;
      const code = safeErrorCode(error);
      const beforeSend = !socketAssigned && !requestFinished && !responseStarted;
      const retryable = beforeSend && (phase === "timeout" || (phase === "connect" && Boolean(code && CONNECTOR_RETRY_CODES.has(code))));
      request?.destroy();
      reject(new TelegramDeliveryError("UNKNOWN", "Telegram delivery result is unknown; automatic resend is disabled", diagnostics(phase, error), retryable));
    };
    try {
      request = https.request(
      url,
      {
        method: "POST",
        agent: telegramProxyAgent,
        headers: {
          "Content-Type": contentType,
          "Content-Length": body.length
        },
        timeout: ATTEMPT_TIMEOUT_MS
      },
      (response) => {
        responseStarted = true;
        httpStatus = safeHttpCode(response.statusCode);
        const chunks: Buffer[] = [];
        let size = 0;
        response.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_RESPONSE_BYTES) {
            fail("response_oversized");
            response.destroy();
          } else chunks.push(chunk);
        });
        response.on("aborted", () => fail("response_aborted"));
        response.on("error", (error) => fail("response_error", error));
        response.on("end", () => {
          if (settled) return;
          const responseText = Buffer.concat(chunks).toString("utf8");
          let payload: TelegramApiResponse = {};
          try {
            payload = responseText ? (JSON.parse(responseText) as TelegramApiResponse) : {};
          } catch {
            fail("response_json");
            return;
          }
          settled = true;
          clearTimeout(connectDeadline);
          clearTimeout(deadline);
          resolve({ statusCode: response.statusCode ?? 0, payload, diagnostics: diagnostics("telegram") });
        });
      }
    );

      deadline = setTimeout(() => fail("timeout"), ATTEMPT_TIMEOUT_MS);
      connectDeadline = setTimeout(() => fail("timeout"), CONNECT_TIMEOUT_MS);
      // Do not queue a POST while an async proxy agent is negotiating a tunnel.
      // Even if it hands us a late socket after the deadline, no body can escape.
      request.once("socket", () => {
        if (settled || !request) return;
        socketAssigned = true;
        clearTimeout(connectDeadline);
        try {
          request.end(body);
        } catch (error) {
          fail("request", error);
        }
      });
      request.on("finish", () => { requestFinished = true; });
      request.on("timeout", () => fail("timeout"));
      request.on("error", (error) => fail(socketAssigned || requestFinished || responseStarted ? "request" : "connect", error));
    } catch (error) {
      fail(socketAssigned || requestFinished || responseStarted ? "request" : "connect", error);
    }
  });
}

async function requestTelegram(method: string, body: Buffer, contentType: string) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await requestTelegramAttempt(method, body, contentType, attempt);
    } catch (error) {
      if (attempt >= MAX_PRECONNECT_ATTEMPTS || !(error instanceof TelegramDeliveryError) || !error.retryableBeforeSend) throw error;
      logTelegramFailure(error, {}, true);
    }
  }
}

function requireTelegramSuccess({ statusCode, payload, diagnostics }: TelegramHttpResponse): TelegramSendReceipt {
  if (statusCode >= 200 && statusCode < 300 && payload?.ok === true) {
    const messageId = payload.result?.message_id;
    return Number.isSafeInteger(messageId) && messageId! > 0 ? { messageId } : {};
  }
  const rejected = payload?.ok === false && statusCode >= 200 && statusCode < 500;
  throw new TelegramDeliveryError(rejected ? "FAILED" : "UNKNOWN", rejected
    ? "Telegram rejected the delivery"
    : "Telegram delivery result is unknown; automatic resend is disabled", {
    ...diagnostics, httpStatus: statusCode, telegramErrorCode: safeHttpCode(payload?.error_code)
  });
}

function multipartTextField(boundary: string, name: string, value: string) {
  return Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="${name}"\r\n\r\n` +
      `${value}\r\n`,
    "utf8"
  );
}

async function postTelegramJson(method: string, body: Record<string, unknown>) {
  const requestBody = Buffer.from(JSON.stringify(body), "utf8");
  return requireTelegramSuccess(await requestTelegram(method, requestBody, "application/json"));
}

async function postTelegramDocument(chatId: string, message: string, fileName: string) {
  const captionHeader = message.split(/\r?\n/, 1)[0] || "call end";
  const safeFileName = fileName.replace(/[^a-zA-Z0-9._-]/g, "_");
  const boundary = `----callsec-${randomBytes(12).toString("hex")}`;
  const documentHeader = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="document"; filename="${safeFileName}"\r\n` +
      "Content-Type: text/plain; charset=utf-8\r\n\r\n",
    "utf8"
  );
  const requestBody = Buffer.concat([
    multipartTextField(boundary, "chat_id", chatId),
    multipartTextField(
      boundary,
      "caption",
      `${captionHeader}\nТранскрипт во вложении.`.slice(0, MAX_CAPTION_LENGTH)
    ),
    documentHeader,
    Buffer.from(message, "utf8"),
    Buffer.from(`\r\n--${boundary}--\r\n`, "utf8")
  ]);
  return requireTelegramSuccess(await requestTelegram(
    "sendDocument",
    requestBody,
    `multipart/form-data; boundary=${boundary}`
  ));
}

async function sendTelegramTranscript(chatId: string, callLogId: string, message: string) {
  if (message.length <= MAX_TEXT_MESSAGE_LENGTH) {
    return postTelegramJson("sendMessage", {
      chat_id: chatId,
      text: message,
      disable_web_page_preview: true
    });
  }

  return postTelegramDocument(chatId, message, `call-${callLogId}.txt`);
}

type TelegramClaim = { deliveryId: string; claimToken: string; target: string; message: string };

async function completeTelegramClaim(callLogId: string, claim: TelegramClaim, send: TelegramTranscriptSender, manual = false) {
  let status: TranscriptDeliveryStatus = TranscriptDeliveryStatus.SENT;
  let payloadPreview = manual ? "Manual retry acknowledged; Telegram accepted this attempt" : claim.message.slice(0, 700);
  let messageId: number | undefined;
  try {
    const receipt = await send(claim.target, callLogId, claim.message);
    if (receipt && Number.isSafeInteger(receipt.messageId) && receipt.messageId! > 0) messageId = receipt.messageId;
  } catch (error) {
    status = error instanceof TelegramDeliveryError && error.outcome === "FAILED"
      ? TranscriptDeliveryStatus.FAILED : TranscriptDeliveryStatus.UNKNOWN;
    payloadPreview = status === TranscriptDeliveryStatus.FAILED ? "Telegram rejected the delivery"
      : "Telegram delivery result is unknown; automatic resend is disabled";
    logTelegramFailure(error, { callLogId, deliveryId: claim.deliveryId });
  }
  try {
    const completed = await prisma.transcriptDelivery.updateMany({
      where: { id: claim.deliveryId, claimToken: claim.claimToken, status: TranscriptDeliveryStatus.SENDING },
      data: { status, claimToken: null, payloadPreview }
    });
    if (completed.count !== 1) throw new Error("Unconfirmed delivery claim");
  } catch {
    logTelegramFailure(new TelegramDeliveryError("UNKNOWN", "Delivery completion was not confirmed", { phase: "persistence" }), {
      callLogId, deliveryId: claim.deliveryId
    });
    throw new Error("TELEGRAM_DELIVERY_COMPLETION_NOT_CONFIRMED");
  }
  return { deliveryId: claim.deliveryId, status, ...(messageId !== undefined ? { messageId } : {}) };
}

export async function deliverTelegramTranscript(callLogId: string, send: TelegramTranscriptSender = sendTelegramTranscript) {
  // Serialize every historical delivery row for this call; never keep the transaction open during HTTP.
  const claim = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('callsec:telegram-transcript'), hashtext(${callLogId}))`;
    const log = await tx.callLog.findUnique({
      where: { id: callLogId },
      include: {
        transcriptDeliveries: {
          where: { channel: TranscriptChannel.TELEGRAM },
          orderBy: [{ createdAt: "desc" }, { id: "desc" }]
        },
        assistantProfile: {
          select: {
            user: {
              select: {
                telegramAccount: {
                  select: {
                    status: true,
                    chatId: true,
                    username: true
                  }
                }
              }
            }
          }
        }
      }
    });
    if (!log) return null;
    const deliveries = log.transcriptDeliveries;
    const staleAt = new Date(Date.now() - TELEGRAM_DELIVERY_STALE_MS);
    const stale = deliveries.filter((delivery) => delivery.status === TranscriptDeliveryStatus.SENDING &&
      (!delivery.claimedAt || delivery.claimedAt <= staleAt));
    if (stale.length) {
      await tx.transcriptDelivery.updateMany({
        where: { id: { in: stale.map((delivery) => delivery.id) }, status: TranscriptDeliveryStatus.SENDING },
        data: {
          status: TranscriptDeliveryStatus.UNKNOWN,
          claimToken: null,
          payloadPreview: "Interrupted Telegram delivery has an unknown result; automatic resend is disabled"
        }
      });
    }
    if (deliveries.some((delivery) => delivery.status === TranscriptDeliveryStatus.SENT ||
        delivery.status === TranscriptDeliveryStatus.SENDING || delivery.status === TranscriptDeliveryStatus.UNKNOWN ||
        delivery.status === TranscriptDeliveryStatus.FAILED)) return null;
    const delivery = deliveries.find((row) => row.status === TranscriptDeliveryStatus.PENDING);
    if (!delivery) return null;
    const telegram = log.assistantProfile.user.telegramAccount;
    const target = buildTelegramTarget(telegram);
    const message = buildTranscriptMessage(log);
    let failure: string | null = null;
    if (telegram?.status !== "CONNECTED" || !target) {
      failure = "Telegram account is not connected to a valid chat";
    } else if (!log.transcript?.trim()) {
      failure = "Call transcript is empty";
    } else if (!env.TELEGRAM_BOT_TOKEN) {
      failure = "Telegram bot is not configured";
    }
    if (failure) {
      logTelegramFailure(new TelegramDeliveryError("FAILED", failure, { phase: "configuration" }), { callLogId, deliveryId: delivery.id });
      await tx.transcriptDelivery.updateMany({
        where: { id: delivery.id, status: TranscriptDeliveryStatus.PENDING },
        data: { status: TranscriptDeliveryStatus.FAILED, target, payloadPreview: failure }
      });
      return null;
    }
    const claimToken = randomBytes(24).toString("hex");
    const claimed = await tx.transcriptDelivery.updateMany({
      where: { id: delivery.id, status: TranscriptDeliveryStatus.PENDING },
      data: {
        status: TranscriptDeliveryStatus.SENDING,
        claimToken,
        claimedAt: new Date(),
        target,
        payloadPreview: message.slice(0, 700)
      }
    });
    return claimed.count === 1 ? { deliveryId: delivery.id, claimToken, target: target!, message } : null;
  });

  if (claim) await completeTelegramClaim(callLogId, claim, send);

  return prisma.callLog.findUnique({
    where: { id: callLogId },
    include: { transcriptDeliveries: true }
  });
}

class TelegramManualRetryGuardError extends Error {}

function rejectManualRetry(reason: string): never {
  throw new TelegramManualRetryGuardError(`TELEGRAM_MANUAL_RETRY_${reason}`);
}

export async function retryUnknownTelegramTranscript(input: {
  callLogId: string;
  previousDeliveryId: string;
  expectedUserId: string;
  ackPossibleDuplicate: true;
}, send: TelegramTranscriptSender = sendTelegramTranscript) {
  if (!input || input.ackPossibleDuplicate !== true) rejectManualRetry("ACK_REQUIRED");
  if (!safeIdentifier(input.callLogId) || !safeIdentifier(input.previousDeliveryId) || !safeIdentifier(input.expectedUserId)) rejectManualRetry("INVALID_SCOPE");
  let claim: TelegramClaim;
  try {
    claim = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('callsec:telegram-transcript'), hashtext(${input.callLogId}))`;
      const log = await tx.callLog.findUnique({
        where: { id: input.callLogId },
        include: {
          transcriptDeliveries: {
            where: { channel: TranscriptChannel.TELEGRAM },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }]
          },
          assistantProfile: {
            select: {
              userId: true,
              user: { select: { telegramAccount: { select: { status: true, chatId: true } } } }
            }
          }
        }
      });
      if (!log) rejectManualRetry("CALL_NOT_FOUND");
      const previous = log.transcriptDeliveries.find((row) => row.id === input.previousDeliveryId);
      if (log.assistantProfile.userId !== input.expectedUserId || (previous && previous.userId !== input.expectedUserId)) rejectManualRetry("OWNER_MISMATCH");
      if (log.transcriptDeliveries.some((row) => row.id.startsWith("telegram-manual-") || row.status === TranscriptDeliveryStatus.SENDING || row.status === TranscriptDeliveryStatus.SENT)) {
        rejectManualRetry("ATTEMPT_ALREADY_EXISTS");
      }
      if (!previous || previous.callLogId !== input.callLogId || previous.id !== log.transcriptDeliveries[0]?.id || previous.status !== TranscriptDeliveryStatus.UNKNOWN || previous.channel !== TranscriptChannel.TELEGRAM) {
        rejectManualRetry("PREVIOUS_DELIVERY_MISMATCH");
      }
      const telegram = log.assistantProfile.user.telegramAccount;
      const target = buildTelegramTarget(telegram);
      if (telegram?.status !== "CONNECTED" || !target || target !== previous.target) rejectManualRetry("TARGET_CHANGED");
      if (!log.transcript?.trim()) rejectManualRetry("TRANSCRIPT_EMPTY");
      if (!env.TELEGRAM_BOT_TOKEN) rejectManualRetry("BOT_NOT_CONFIGURED");
      const deliveryId = `telegram-manual-${previous.id}`;
      const claimToken = randomBytes(24).toString("hex");
      await tx.transcriptDelivery.create({
        data: {
          id: deliveryId,
          userId: input.expectedUserId,
          callLogId: input.callLogId,
          channel: TranscriptChannel.TELEGRAM,
          status: TranscriptDeliveryStatus.SENDING,
          target,
          claimToken,
          claimedAt: new Date(),
          payloadPreview: `Manual retry acknowledged for previous delivery ${previous.id}`
        }
      });
      return { deliveryId, claimToken, target, message: buildTranscriptMessage(log) };
    });
  } catch (error) {
    if (error instanceof TelegramManualRetryGuardError) throw error;
    logTelegramFailure(new TelegramDeliveryError("UNKNOWN", "Manual retry claim failed", { phase: "claim", errorCode: safeErrorCode(error) }), { callLogId: input.callLogId });
    throw new Error("TELEGRAM_MANUAL_RETRY_CLAIM_FAILED");
  }
  return completeTelegramClaim(input.callLogId, claim, send, true);
}
