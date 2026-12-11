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
import { availableRealtimeModels, DEFAULT_PRIMARY_MODEL, resolveSelectedVoiceModel } from "./realtime-models.js";

const PRIMARY_MODELS = ["gpt-live-1.1", "gpt-realtime-2"] as const;

test("Live is the default primary model and either primary alias resolves to the configured choice", () => {
  assert.equal(DEFAULT_PRIMARY_MODEL, "gpt-live-1.1");
  assert.equal(resolveSelectedVoiceModel(undefined), "gpt-live-1.1");
  assert.deepEqual(availableRealtimeModels(), ["gpt-realtime-mini", "gpt-live-1.1"]);
  for (const primary of PRIMARY_MODELS) {
    assert.deepEqual(availableRealtimeModels(primary), ["gpt-realtime-mini", primary]);
    for (const selected of [undefined, null, "gpt-realtime-2", "gpt-live-1.1"]) {
      assert.equal(resolveSelectedVoiceModel(selected, primary), primary);
    }
    assert.equal(resolveSelectedVoiceModel("gpt-realtime-mini", primary), "gpt-realtime-mini");
    for (const unknown of ["", "unknown-model", "gpt-live-1.1 ", "GPT-LIVE-1.1", "constructor", "toString"]) {
      assert.throws(() => resolveSelectedVoiceModel(unknown, primary), /UNSUPPORTED_REALTIME_MODEL/);
    }
  }
});

test("profile discovery and updates use the global primary without changing other settings", async (t) => {
  const original = {
    findUser: prisma.user.findUnique,
    findProfile: prisma.assistantProfile.findUnique,
    listProfiles: prisma.assistantProfile.findMany,
    transaction: prisma.$transaction,
    primaryModel: env.VOICE_PRIMARY_MODEL,
    openAiKey: env.OPENAI_API_KEY,
    openAiBaseUrl: env.OPENAI_BASE_URL,
    openAiProxy: env.OPENAI_PROXY_URL,
    socksProxy: env.SOCKS_PROXY_URL
  };
  env.VOICE_PRIMARY_MODEL = "gpt-live-1.1";
  env.OPENAI_API_KEY = "local-test-key";
  env.OPENAI_PROXY_URL = undefined;
  env.SOCKS_PROXY_URL = undefined;
  const user = { id: "primary-user", phone: "+79990000001", authVersion: 0 };
  const payload = {
    title: "Primary model test",
    businessName: "Test business",
    prompt: "Answer service questions briefly and politely.",
    greetingText: "Hello, how can I help?",
    voice: "marin",
    forwardingEnabled: true,
    forwardingOnComplete: false,
    forwardingOnStalemate: true,
    maxDialogSeconds: 600
  };
  const storedProfile = (realtimeModel: string, mode: CallDirection = CallDirection.INBOUND) => ({
    id: "primary-profile", userId: user.id, mode,
    status: ProfileStatus.ACTIVE, forwardingPhone: user.phone,
    realtimeModel, reservedNumberId: "reserved-number", reservedNumber: {
      id: "reserved-number", number: "+79952225213", assigned: true
    },
    _count: { callLogs: 7 }, ...payload,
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
      upsert: async () => { greetingWrites += 1; return {}; },
      deleteMany: async () => ({ count: 0 })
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
    env.VOICE_PRIMARY_MODEL = original.primaryModel;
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
    return await response.json() as {
      primaryRealtimeModel: string;
      availableRealtimeModels: string[];
      profiles: { inbound: StoredProfile | null };
    };
  };
  const save = (realtimeModel?: string, voice = payload.voice, mode = "inbound") => fetch(`${baseUrl}/profiles/${mode}`, {
    method: "PUT", headers,
    body: JSON.stringify({ ...payload, voice, ...(realtimeModel !== undefined ? { realtimeModel } : {}) })
  });
  const readSavedProfile = async (response: Response) => {
    const body = await response.json() as { profile: StoredProfile; primaryRealtimeModel: string };
    assert.equal(body.primaryRealtimeModel, env.VOICE_PRIMARY_MODEL);
    return body.profile;
  };

  await t.test("GET exposes exactly two choices and normalizes primary aliases without writing", async () => {
    for (const primary of PRIMARY_MODELS) {
      env.VOICE_PRIMARY_MODEL = primary;
      for (const stored of ["gpt-realtime-2", "gpt-live-1.1", "gpt-realtime-mini"]) {
        profile = storedProfile(stored);
        const before = structuredClone(profile);
        const result = await discover();
        const expected = stored === "gpt-realtime-mini" ? stored : primary;
        assert.equal(result.primaryRealtimeModel, primary);
        assert.deepEqual(result.availableRealtimeModels, ["gpt-realtime-mini", primary]);
        assert.deepEqual(result.profiles.inbound, { ...before, realtimeModel: expected });
        assert.deepEqual(profile, before);
      }
    }
    assert.equal(writes, 0);
    assert.equal(speechRequests, 0);
  });

  await t.test("PUT canonicalizes either primary alias and omitted models while preserving all settings", async () => {
    for (const primary of PRIMARY_MODELS) {
      env.VOICE_PRIMARY_MODEL = primary;
      for (const stored of PRIMARY_MODELS) {
        for (const selected of [undefined, ...PRIMARY_MODELS]) {
          profile = storedProfile(stored);
          const before = structuredClone(profile);
          const response = await save(selected);
          assert.equal(response.status, 200);
          const expected = { ...before, realtimeModel: primary };
          assert.deepEqual(await readSavedProfile(response), expected);
          assert.deepEqual(profile, expected);
        }
      }
    }
    assert.equal(writes, 12);
    assert.equal(greetingWrites, 0);
    assert.equal(speechRequests, 0);
  });

  await t.test("an omitted model uses the transactional profile rather than a stale read", async () => {
    env.VOICE_PRIMARY_MODEL = "gpt-live-1.1";
    profile = storedProfile("gpt-realtime-2");
    transactionalProfile = storedProfile("gpt-realtime-mini");
    const response = await save();
    assert.equal(response.status, 200);
    assert.equal((await readSavedProfile(response)).realtimeModel, "gpt-realtime-mini");
    transactionalProfile = undefined;
  });

  await t.test("mini remains selectable and retained under either primary", async () => {
    for (const primary of PRIMARY_MODELS) {
      env.VOICE_PRIMARY_MODEL = primary;
      for (const selected of [undefined, "gpt-realtime-mini"]) {
        profile = storedProfile("gpt-realtime-mini");
        const before = structuredClone(profile);
        const response = await save(selected);
        assert.equal(response.status, 200);
        assert.deepEqual(await readSavedProfile(response), before);
        assert.deepEqual(profile, before);
      }
    }
  });

  await t.test("unknown model selections fail validation before TTS or writes", async () => {
    const beforeWrites = writes;
    for (const primary of PRIMARY_MODELS) {
      env.VOICE_PRIMARY_MODEL = primary;
      for (const selected of ["", "unknown-model", "gpt-live-1.1 ", "constructor"]) {
        assert.equal((await save(selected)).status, 400);
      }
    }
    assert.equal(writes, beforeWrites);
    assert.equal(greetingWrites, 0);
    assert.equal(speechRequests, 0);
  });

  await t.test("new profiles default to the configured primary without changing supplied settings", async () => {
    const beforeSpeech = speechRequests;
    const beforeGreetingWrites = greetingWrites;
    for (const primary of PRIMARY_MODELS) {
      env.VOICE_PRIMARY_MODEL = primary;
      for (const selected of [undefined, ...PRIMARY_MODELS, "gpt-realtime-mini"]) {
        profile = null;
        const response = await save(selected);
        assert.equal(response.status, 200);
        const created = await readSavedProfile(response);
        assert.equal(created.realtimeModel, selected === "gpt-realtime-mini" ? selected : primary);
        for (const key of Object.keys(payload) as (keyof typeof payload)[]) assert.equal(created[key], payload[key]);
        assert.equal(created.forwardingPhone, user.phone);
        assert.equal(created.userId, user.id);
        assert.equal(created.mode, CallDirection.INBOUND);
      }
    }
    assert.equal(speechRequests - beforeSpeech, 5);
    assert.equal(greetingWrites - beforeGreetingWrites, 5);
  });

  await t.test("a saved Live-only voice survives reading the Realtime rollback profile", async () => {
    profile = { ...storedProfile("gpt-live-1.1"), voice: "pearl" };
    const before = structuredClone(profile);
    const beforeWrites = writes;
    env.VOICE_PRIMARY_MODEL = "gpt-realtime-2";
    assert.deepEqual((await discover()).profiles.inbound, { ...before, realtimeModel: "gpt-realtime-2", voice: "marin" });
    env.VOICE_PRIMARY_MODEL = "gpt-live-1.1";
    assert.deepEqual((await discover()).profiles.inbound, before);
    assert.deepEqual(profile, before);
    assert.equal(writes, beforeWrites);
  });

  await t.test("both directions accept Live-only voices only when the effective model is Live", async () => {
    for (const mode of ["inbound", "outbound"] as const) {
      profile = storedProfile("gpt-live-1.1", mode === "inbound" ? CallDirection.INBOUND : CallDirection.OUTBOUND);
      env.VOICE_PRIMARY_MODEL = "gpt-live-1.1";
      const stored = await save("gpt-live-1.1", "pearl", mode);
      assert.equal(stored.status, 200);
      assert.equal((await readSavedProfile(stored)).voice, "pearl");
      const beforeWrites = writes;
      const beforeSpeech = speechRequests;
      assert.equal((await save("gpt-realtime-mini", "pearl", mode)).status, 400);
      env.VOICE_PRIMARY_MODEL = "gpt-realtime-2";
      assert.equal((await save("gpt-live-1.1", "pearl", mode)).status, 400);
      assert.equal(writes, beforeWrites);
      assert.equal(speechRequests, beforeSpeech);
    }
  });

  await t.test("a concurrent model switch cannot save a voice incompatible with the transactional model", async () => {
    env.VOICE_PRIMARY_MODEL = "gpt-live-1.1";
    profile = storedProfile("gpt-live-1.1");
    transactionalProfile = storedProfile("gpt-realtime-mini");
    const beforeWrites = writes;
    const beforeSpeech = speechRequests;
    assert.equal((await save(undefined, "pearl")).status, 409);
    assert.equal(writes, beforeWrites);
    assert.equal(speechRequests, beforeSpeech);
    transactionalProfile = undefined;
  });
});

test("outbound jobs normalize either primary alias globally without releasing or billing the job", async (t) => {
  const original = {
    findProfile: prisma.assistantProfile.findUnique,
    findContactName: prisma.phoneContactName.findUnique,
    findContact: prisma.outboundContact.findUnique,
    updateContact: prisma.outboundContact.update,
    transaction: prisma.$transaction,
    primaryModel: env.VOICE_PRIMARY_MODEL,
    voiceToken: env.VOICE_SERVICE_TOKEN,
    testCallerId: env.TEST_CALLER_ID
  };
  env.VOICE_PRIMARY_MODEL = "gpt-live-1.1";
  env.VOICE_SERVICE_TOKEN = "test-primary-outbound-token-00000000000000";
  env.TEST_CALLER_ID = undefined;
  const number = {
    id: "reserved-number", providerDid: "did_79952225213", number: "+79952225213", assigned: true,
    sipLine: {
      enabled: true, asteriskEndpoint: "callsec-sip-79952225213", server: "sip.novofon.ru",
      port: 5061, transport: "tls", updatedAt: new Date()
    }
  };
  const candidate = {
    id: "primary-contact", userId: "primary-user", phone: "+79990000002", attempts: 2,
    callMode: CallDirection.OUTBOUND, nextAttemptAt: null,
    user: {
      phone: "+79990000001", numberRentExpiresAt: new Date(Date.now() + 86400_000),
      profiles: [{ reservedNumber: number }]
    }
  };
  const profile = {
    id: "primary-profile", userId: candidate.userId, mode: CallDirection.OUTBOUND, status: ProfileStatus.ACTIVE,
    realtimeModel: "gpt-realtime-2", title: "Primary outbound", businessName: "Test business",
    prompt: "Answer service questions briefly and politely.", greetingText: "Hello, how can I help?",
    voice: "marin", maxDialogSeconds: 600, greetingAudioCache: null, reservedNumber: number,
    forwardingEnabled: true, forwardingOnComplete: false, forwardingOnStalemate: true, forwardingPhone: candidate.user.phone,
    user: {
      id: candidate.userId, ...candidate.user, timeZone: "Europe/Moscow", rubleBalanceKopecks: 10000,
      googleAccount: null, telegramAccount: null
    }
  };
  const releaseWrites: Record<string, unknown>[] = [];
  const claimWrites: Record<string, unknown>[] = [];
  prisma.assistantProfile.findUnique = (async ({ include }: { include?: unknown }) => include
    ? profile : { reservedNumber: number }) as unknown as typeof original.findProfile;
  prisma.phoneContactName.findUnique = (async () => ({ name: "Test customer" })) as unknown as typeof original.findContactName;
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
    env.VOICE_PRIMARY_MODEL = original.primaryModel;
    env.VOICE_SERVICE_TOKEN = original.voiceToken;
    env.TEST_CALLER_ID = original.testCallerId;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  for (const primary of PRIMARY_MODELS) {
    env.VOICE_PRIMARY_MODEL = primary;
    for (const stored of [...PRIMARY_MODELS, "gpt-realtime-mini"]) {
      profile.realtimeModel = stored;
      const response: Response = await fetch(`http://127.0.0.1:${address.port}/internal/voice/outbound/next`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-voice-service-token": env.VOICE_SERVICE_TOKEN! },
        body: "{}"
      });
      assert.equal(response.status, 200);
      const result = await response.json() as { ok: boolean; job: { id: string; attempts: number }; profile: Record<string, unknown> };
      assert.equal(result.ok, true);
      assert.equal(result.job.id, candidate.id);
      assert.equal(result.job.attempts, candidate.attempts);
      assert.equal(result.profile.realtimeModel, stored === "gpt-realtime-mini" ? stored : primary);
      assert.equal(result.profile.voice, profile.voice);
      assert.equal(result.profile.instructions, profile.prompt);
      assert.equal(result.profile.greetingText, profile.greetingText);
      assert.equal(result.profile.maxDialogSeconds, profile.maxDialogSeconds);
      assert.equal(result.profile.forwardingOnComplete, false);
      assert.equal(result.profile.forwardingOnStalemate, true);
      assert.equal(result.profile.forwardPhone, profile.forwardingPhone);
      assert.equal(result.profile.outboundCallerId, number.number);
      assert.equal(profile.realtimeModel, stored, "dispatch normalization must not rewrite profile settings");
    }
  }
  assert.equal(claimWrites.length, 6);
  for (const claim of claimWrites) {
    assert.deepEqual(claim, { queuedForCall: true, activeCallUuid: null, activeCallStartedAt: null });
    assert.equal(Object.hasOwn(claim, "attempts"), false);
  }
  assert.equal(releaseWrites.length, 0);
});
