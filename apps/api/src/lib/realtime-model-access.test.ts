import assert from "node:assert/strict";
import test from "node:test";
import { CallDirection, ProfileStatus, type Prisma } from "@prisma/client";
import express from "express";
import { env } from "../config.js";
import { profilesRouter } from "../routes/profiles.js";
import { voiceInternalRouter } from "../routes/voice-internal.js";
import { createToken } from "./auth.js";
import { createGreetingAudioCacheKey } from "./greeting-audio.js";
import { prisma } from "./prisma.js";
import { availableRealtimeModels, canUseRealtimeModel } from "./realtime-models.js";

const BASE_MODELS = ["gpt-realtime-mini", "gpt-realtime-2"];

test("Live is disabled without an exact allowlisted user ID while established models stay available", () => {
  for (const allowlist of [undefined, "", "  ,  ", "other-user", "live-user-extra", "prefix-live-user", "LIVE-USER", "*", "+79990000001", "admin"]) {
    assert.equal(canUseRealtimeModel("gpt-live-1.1", "live-user", allowlist), false, String(allowlist));
    assert.deepEqual(availableRealtimeModels("live-user", allowlist), BASE_MODELS);
    for (const model of BASE_MODELS) assert.equal(canUseRealtimeModel(model, "live-user", allowlist), true);
  }
  assert.equal(canUseRealtimeModel("gpt-live-1.1", "", " , "), false);
  assert.equal(canUseRealtimeModel("gpt-live-1.1", "live-user", "other-user, live-user ,last-user"), true);
  assert.equal(canUseRealtimeModel("gpt-live-1.1", "live-user", "live-user,live-user"), true);
  assert.deepEqual(availableRealtimeModels("live-user", "other-user, live-user "), [...BASE_MODELS, "gpt-live-1.1"]);
});

test("profile discovery and updates enforce Live access without changing the new-profile default", async (t) => {
  const original = {
    findUser: prisma.user.findUnique,
    findProfile: prisma.assistantProfile.findUnique,
    listProfiles: prisma.assistantProfile.findMany,
    transaction: prisma.$transaction,
    allowlist: env.OPENAI_LIVE_ALLOWED_USER_IDS,
    openAiKey: env.OPENAI_API_KEY,
    openAiBaseUrl: env.OPENAI_BASE_URL,
    openAiProxy: env.OPENAI_PROXY_URL,
    socksProxy: env.SOCKS_PROXY_URL
  };
  env.OPENAI_LIVE_ALLOWED_USER_IDS = undefined;
  env.OPENAI_API_KEY = "local-test-key";
  env.OPENAI_PROXY_URL = undefined;
  env.SOCKS_PROXY_URL = undefined;
  const user = { id: "live-user", phone: "+79990000001", authVersion: 0 };
  const payload = {
    title: "Live access test",
    businessName: "Test business",
    prompt: "Answer service questions briefly and politely.",
    greetingText: "Hello, how can I help?",
    voice: "alloy",
    forwardingEnabled: true,
    maxDialogSeconds: 120
  };
  const storedProfile = (realtimeModel: string) => ({
    id: "live-profile", userId: user.id, mode: CallDirection.INBOUND,
    status: ProfileStatus.ACTIVE, forwardingPhone: user.phone,
    forwardingOnComplete: true, forwardingOnStalemate: true,
    realtimeModel, reservedNumber: null, _count: { callLogs: 0 }, ...payload,
    greetingAudioCache: { cacheKey: createGreetingAudioCacheKey(payload.greetingText, payload.voice) }
  });
  type StoredProfile = ReturnType<typeof storedProfile>;
  let profile: StoredProfile | null = storedProfile("gpt-realtime-2");
  let writes = 0;
  let greetingWrites = 0;
  let speechRequests = 0;
  let transactionalProfile: StoredProfile | null | undefined;
  prisma.user.findUnique = (async () => user) as unknown as typeof original.findUser;
  prisma.assistantProfile.findUnique = (async () => profile) as unknown as typeof original.findProfile;
  prisma.assistantProfile.findMany = (async () => profile ? [profile] : []) as unknown as typeof original.listProfiles;
  const tx = {
    user: { findUniqueOrThrow: async () => user },
    assistantProfile: {
      findUnique: async () => transactionalProfile === undefined ? profile : transactionalProfile,
      create: async ({ data }: { data: Partial<StoredProfile> }) => {
        writes += 1;
        profile = { ...storedProfile("gpt-realtime-2"), ...data };
        return profile;
      },
      update: async ({ data }: { data: Partial<StoredProfile> }) => {
        assert.ok(profile);
        writes += 1;
        profile = { ...profile, ...data };
        return profile;
      }
    },
    greetingAudioCache: {
      create: async () => { greetingWrites += 1; return {}; },
      upsert: async () => { greetingWrites += 1; return {}; }
    }
  } as unknown as Prisma.TransactionClient;
  prisma.$transaction = (async (callback: (client: Prisma.TransactionClient) => Promise<unknown>) => callback(tx)) as unknown as typeof original.transaction;

  const app = express();
  app.use(express.json());
  app.post("/v1/audio/speech", (_req, res) => {
    speechRequests += 1;
    res.type("application/octet-stream").send(Buffer.from([0, 0]));
  });
  app.post("/v1/chat/completions", (_req, res) => {
    res.json({ choices: [{ message: { content: JSON.stringify({ gapMinutes: 0, workingHours: [], breaks: [] }) } }] });
  });
  app.use("/profiles", profilesRouter);
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  t.after(async () => {
    prisma.user.findUnique = original.findUser;
    prisma.assistantProfile.findUnique = original.findProfile;
    prisma.assistantProfile.findMany = original.listProfiles;
    prisma.$transaction = original.transaction;
    env.OPENAI_LIVE_ALLOWED_USER_IDS = original.allowlist;
    env.OPENAI_API_KEY = original.openAiKey;
    env.OPENAI_BASE_URL = original.openAiBaseUrl;
    env.OPENAI_PROXY_URL = original.openAiProxy;
    env.SOCKS_PROXY_URL = original.socksProxy;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}`;
  env.OPENAI_BASE_URL = `${baseUrl}/v1`;
  const token = createToken({ userId: user.id, phone: user.phone, authVersion: user.authVersion });
  const headers = { "content-type": "application/json", authorization: `Bearer ${token}` };
  const discover = async () => {
    const response = await fetch(`${baseUrl}/profiles/me`, { headers });
    assert.equal(response.status, 200);
    return await response.json() as { availableRealtimeModels: string[] };
  };
  const save = (realtimeModel?: string) => fetch(`${baseUrl}/profiles/inbound`, {
    method: "PUT", headers, body: JSON.stringify({ ...payload, ...(realtimeModel ? { realtimeModel } : {}) })
  });

  await t.test("GET includes Live only for an exact allowed ID", async () => {
    assert.deepEqual((await discover()).availableRealtimeModels, BASE_MODELS);
    env.OPENAI_LIVE_ALLOWED_USER_IDS = "live-user-extra";
    assert.deepEqual((await discover()).availableRealtimeModels, BASE_MODELS);
    env.OPENAI_LIVE_ALLOWED_USER_IDS = "other-user, live-user ";
    assert.deepEqual((await discover()).availableRealtimeModels, [...BASE_MODELS, "gpt-live-1.1"]);
    env.OPENAI_LIVE_ALLOWED_USER_IDS = "";
  });

  await t.test("disabled Live selection and retained Live profiles fail before TTS or writes", async () => {
    for (const existing of [null, storedProfile("gpt-realtime-2"), storedProfile("gpt-live-1.1")]) {
      profile = existing;
      assert.equal((await save("gpt-live-1.1")).status, 403);
    }
    profile = storedProfile("gpt-live-1.1");
    assert.equal((await save()).status, 403);
    assert.equal(writes, 0);
    assert.equal(greetingWrites, 0);
    assert.equal(speechRequests, 0);
  });

  await t.test("transactional re-read also rejects an omitted model that changed to Live", async () => {
    profile = storedProfile("gpt-realtime-2");
    transactionalProfile = storedProfile("gpt-live-1.1");
    assert.equal((await save()).status, 403);
    assert.equal(writes, 0);
    transactionalProfile = undefined;
  });

  await t.test("revoked accounts can switch back to either established model", async () => {
    for (const model of BASE_MODELS) {
      profile = storedProfile("gpt-live-1.1");
      const response = await save(model);
      assert.equal(response.status, 200);
      assert.equal(((await response.json()) as { profile: { realtimeModel: string } }).profile.realtimeModel, model);
    }
    assert.equal(writes, 2);
    assert.equal(speechRequests, 0);
  });

  await t.test("an allowed account can save Live and retain it when the model is omitted", async () => {
    env.OPENAI_LIVE_ALLOWED_USER_IDS = "other-user, live-user ";
    profile = storedProfile("gpt-realtime-2");
    for (const model of ["gpt-live-1.1", undefined]) {
      const response = await save(model);
      assert.equal(response.status, 200);
      assert.equal(((await response.json()) as { profile: { realtimeModel: string } }).profile.realtimeModel, "gpt-live-1.1");
    }
    assert.equal(writes, 4);
    assert.equal(speechRequests, 0);
  });

  await t.test("new profiles keep gpt-realtime-2 by default and create Live only when allowed", async () => {
    env.OPENAI_LIVE_ALLOWED_USER_IDS = "";
    profile = null;
    const defaultResponse = await save();
    assert.equal(defaultResponse.status, 200);
    assert.equal(((await defaultResponse.json()) as { profile: { realtimeModel: string } }).profile.realtimeModel, "gpt-realtime-2");
    env.OPENAI_LIVE_ALLOWED_USER_IDS = user.id;
    profile = null;
    const liveResponse = await save("gpt-live-1.1");
    assert.equal(liveResponse.status, 200);
    assert.equal(((await liveResponse.json()) as { profile: { realtimeModel: string } }).profile.realtimeModel, "gpt-live-1.1");
    assert.equal(writes, 6);
    assert.equal(greetingWrites, 2);
    assert.equal(speechRequests, 2);
  });
});

test("disabled Live outbound jobs are released without attempts, model configuration or billing admission", async (t) => {
  const original = {
    findProfile: prisma.assistantProfile.findUnique,
    findContactName: prisma.phoneContactName.findUnique,
    findContact: prisma.outboundContact.findUnique,
    updateContact: prisma.outboundContact.update,
    transaction: prisma.$transaction,
    allowlist: env.OPENAI_LIVE_ALLOWED_USER_IDS,
    voiceToken: env.VOICE_SERVICE_TOKEN,
    testCallerId: env.TEST_CALLER_ID
  };
  env.OPENAI_LIVE_ALLOWED_USER_IDS = undefined;
  env.VOICE_SERVICE_TOKEN = "test-live-outbound-token-00000000000000";
  env.TEST_CALLER_ID = undefined;
  const number = {
    number: "+79952225213", assigned: true,
    sipLine: {
      enabled: true, asteriskEndpoint: "callsec-sip-79952225213", server: "sip.novofon.ru",
      port: 5061, transport: "tls", updatedAt: new Date()
    }
  };
  const candidate = {
    id: "live-contact", userId: "live-user", phone: "+79990000002", attempts: 2,
    callMode: CallDirection.OUTBOUND, nextAttemptAt: null,
    user: {
      phone: "+79990000001", numberRentExpiresAt: new Date(Date.now() + 86400_000),
      profiles: [{ reservedNumber: number }]
    }
  };
  const releaseWrites: Record<string, unknown>[] = [];
  const claimWrites: Record<string, unknown>[] = [];
  prisma.assistantProfile.findUnique = (async ({ include }: { include?: unknown }) => include
    ? { id: "live-profile", userId: candidate.userId, realtimeModel: "gpt-live-1.1", status: ProfileStatus.ACTIVE }
    : { reservedNumber: number }) as unknown as typeof original.findProfile;
  prisma.phoneContactName.findUnique = (async () => null) as unknown as typeof original.findContactName;
  prisma.outboundContact.findUnique = (async () => ({ id: candidate.id, attempts: candidate.attempts })) as unknown as typeof original.findContact;
  prisma.outboundContact.update = (async ({ data }: { data: Record<string, unknown> }) => {
    releaseWrites.push(data);
    return {};
  }) as unknown as typeof original.updateContact;
  const tx = {
    outboundContact: {
      findMany: async ({ where }: { where: { queuedForCall?: boolean } }) => where.queuedForCall ? [] : [candidate],
      updateMany: async ({ data }: { data: Record<string, unknown> }) => {
        claimWrites.push(data);
        return { count: 1 };
      }
    }
  } as unknown as Prisma.TransactionClient;
  prisma.$transaction = (async (callback: (client: Prisma.TransactionClient) => Promise<unknown>) => callback(tx)) as unknown as typeof original.transaction;

  const app = express();
  app.use(express.json());
  app.use("/internal/voice", voiceInternalRouter);
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  t.after(async () => {
    prisma.assistantProfile.findUnique = original.findProfile;
    prisma.phoneContactName.findUnique = original.findContactName;
    prisma.outboundContact.findUnique = original.findContact;
    prisma.outboundContact.update = original.updateContact;
    prisma.$transaction = original.transaction;
    env.OPENAI_LIVE_ALLOWED_USER_IDS = original.allowlist;
    env.VOICE_SERVICE_TOKEN = original.voiceToken;
    env.TEST_CALLER_ID = original.testCallerId;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const response = await fetch(`http://127.0.0.1:${address.port}/internal/voice/outbound/next`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-voice-service-token": env.VOICE_SERVICE_TOKEN! },
    body: "{}"
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, job: null });
  assert.equal(claimWrites.length, 1);
  assert.equal(claimWrites[0]?.queuedForCall, true);
  assert.equal(releaseWrites.length, 1);
  assert.equal(releaseWrites[0]?.queuedForCall, false);
  assert.equal(releaseWrites[0]?.activeCallUuid, null);
  assert.equal(releaseWrites[0]?.activeCallStartedAt, null);
  assert.equal(Object.hasOwn(releaseWrites[0]!, "attempts"), false);
  assert.ok(releaseWrites[0]?.nextAttemptAt instanceof Date);
});
