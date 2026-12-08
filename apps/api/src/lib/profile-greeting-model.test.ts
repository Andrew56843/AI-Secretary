import assert from "node:assert/strict";
import test from "node:test";
import { CallDirection, ProfileStatus, type Prisma } from "@prisma/client";
import express from "express";
import { env } from "../config.js";
import { profilesRouter } from "../routes/profiles.js";
import { createToken } from "./auth.js";
import { createGreetingAudioCacheKey } from "./greeting-audio.js";
import { prisma } from "./prisma.js";

type CachedGreeting = {
  cacheKey: string;
  model: string;
  voice: string;
  pcm24: Uint8Array;
};

test("profile greeting caches follow the selected voice transport", async (t) => {
  const original = {
    findUser: prisma.user.findUnique,
    findProfile: prisma.assistantProfile.findUnique,
    transaction: prisma.$transaction,
    primaryModel: env.VOICE_PRIMARY_MODEL,
    openAiKey: env.OPENAI_API_KEY,
    openAiBaseUrl: env.OPENAI_BASE_URL,
    openAiProxy: env.OPENAI_PROXY_URL,
    socksProxy: env.SOCKS_PROXY_URL
  };
  env.OPENAI_PROXY_URL = undefined;
  env.SOCKS_PROXY_URL = undefined;
  const user = { id: "greeting-user", phone: "+79990000001", authVersion: 0 };
  const payload = {
    title: "Greeting transport test",
    businessName: "Test business",
    prompt: "Answer service questions briefly and politely.",
    greetingText: "Hello, how can I help?",
    voice: "alloy",
    forwardingEnabled: true,
    forwardingOnComplete: false,
    forwardingOnStalemate: true,
    maxDialogSeconds: 120
  };
  const cachedGreeting = (text: string, voice: string): CachedGreeting => ({
    cacheKey: createGreetingAudioCacheKey(text, voice),
    model: env.OPENAI_TTS_MODEL,
    voice,
    pcm24: Uint8Array.from([1, 0])
  });
  const storedProfile = (realtimeModel: string, withCache = true) => ({
    id: "greeting-profile", userId: user.id, mode: CallDirection.INBOUND, status: ProfileStatus.ACTIVE,
    ...payload, realtimeModel, forwardingPhone: user.phone, reservedNumber: null, _count: { callLogs: 0 },
    greetingAudioCache: withCache ? cachedGreeting(payload.greetingText, payload.voice) : null
  });
  type StoredProfile = ReturnType<typeof storedProfile>;
  type CacheWrite = CachedGreeting & { assistantProfileId: string };
  let profile: StoredProfile | null = storedProfile("gpt-realtime-2");
  let preflightProfile: StoredProfile | null | undefined;
  let inTransaction = false;
  let profileCreates = 0;
  let profileUpdates = 0;
  const audioRequests: Record<string, unknown>[] = [];
  const cacheWrites: CacheWrite[] = [];
  type CacheDelete = { where: { assistantProfileId: string; cacheKey: { not: string } } };
  const cacheDeletes: CacheDelete[] = [];
  prisma.user.findUnique = (async () => user) as unknown as typeof original.findUser;
  prisma.assistantProfile.findUnique = (async () => preflightProfile === undefined ? profile : preflightProfile) as unknown as typeof original.findProfile;
  const tx = {
    user: { findUniqueOrThrow: async () => user },
    assistantProfile: {
      findUnique: async () => profile,
      create: async ({ data }: { data: Partial<StoredProfile> }) => {
        assert.equal(inTransaction, true);
        profileCreates += 1;
        profile = { ...storedProfile("gpt-live-1.1", false), ...data };
        return profile;
      },
      update: async ({ data }: { data: Partial<StoredProfile> }) => {
        assert.equal(inTransaction, true);
        assert.ok(profile);
        profileUpdates += 1;
        profile = { ...profile, ...data };
        return profile;
      }
    },
    greetingAudioCache: {
      create: async ({ data }: { data: CacheWrite }) => {
        assert.equal(inTransaction, true);
        assert.ok(profile);
        cacheWrites.push(data);
        profile.greetingAudioCache = data;
        return data;
      },
      upsert: async ({ create }: { create: CacheWrite }) => {
        assert.equal(inTransaction, true);
        assert.ok(profile);
        cacheWrites.push(create);
        profile.greetingAudioCache = create;
        return create;
      },
      deleteMany: async (args: CacheDelete) => {
        assert.equal(inTransaction, true, "cache invalidation must be in the profile transaction");
        assert.ok(profile);
        assert.equal(args.where.assistantProfileId, profile.id);
        assert.equal(args.where.cacheKey.not, createGreetingAudioCacheKey(profile.greetingText, profile.voice));
        cacheDeletes.push(args);
        profile.greetingAudioCache = null;
        return { count: 1 };
      }
    }
  } as unknown as Prisma.TransactionClient;
  prisma.$transaction = (async (callback: (client: Prisma.TransactionClient) => Promise<unknown>) => {
    inTransaction = true;
    try { return await callback(tx); } finally { inTransaction = false; }
  }) as unknown as typeof original.transaction;

  const app = express();
  app.use(express.json());
  app.post("/v1/audio/speech", (req, res) => {
    audioRequests.push(req.body as Record<string, unknown>);
    res.type("application/octet-stream").send(Buffer.from([2, 0]));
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
  const requestSave = (overrides: Partial<typeof payload> & { realtimeModel?: string } = {}) => fetch(`${baseUrl}/profiles/inbound`, {
    method: "PUT",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ ...payload, ...overrides })
  });
  const save = async (overrides: Partial<typeof payload> & { realtimeModel?: string } = {}) => {
    const response: Response = await requestSave(overrides);
    assert.equal(response.status, 200);
    const body = await response.json() as { profile: StoredProfile; primaryRealtimeModel: string };
    assert.equal(body.primaryRealtimeModel, env.VOICE_PRIMARY_MODEL);
    return body.profile;
  };
  const reset = (nextProfile: StoredProfile | null) => {
    profile = nextProfile;
    preflightProfile = undefined;
    profileCreates = 0;
    profileUpdates = 0;
    audioRequests.length = 0;
    cacheWrites.length = 0;
    cacheDeletes.length = 0;
  };

  await t.test("rollback primary generates changed greetings and reuses the matching cache", async () => {
    env.VOICE_PRIMARY_MODEL = "gpt-realtime-2";
    env.OPENAI_API_KEY = "local-test-key";
    reset(storedProfile("gpt-live-1.1"));
    const changed = { realtimeModel: "gpt-live-1.1", greetingText: "Good afternoon, how can I help?", voice: "marin" };
    assert.equal((await save(changed)).realtimeModel, "gpt-realtime-2");
    assert.equal(audioRequests.length, 1);
    assert.equal(audioRequests[0]?.input, changed.greetingText);
    assert.equal(audioRequests[0]?.voice, changed.voice);
    assert.equal(audioRequests[0]?.model, env.OPENAI_TTS_MODEL);
    assert.equal(cacheWrites.length, 1);
    assert.equal(cacheWrites[0]?.cacheKey, createGreetingAudioCacheKey(changed.greetingText, changed.voice));
    assert.deepEqual(cacheWrites[0]?.pcm24, Uint8Array.from([2, 0]));
    assert.equal(cacheDeletes.length, 0);
    env.OPENAI_API_KEY = undefined;
    const cached = structuredClone(profile?.greetingAudioCache);
    await save(changed);
    assert.equal(audioRequests.length, 1);
    assert.equal(cacheWrites.length, 1);
    assert.equal(cacheDeletes.length, 0);
    assert.deepEqual(profile?.greetingAudioCache, cached);
  });

  await t.test("Live creates and saves without an OpenAI key or legacy TTS", async () => {
    env.VOICE_PRIMARY_MODEL = "gpt-live-1.1";
    env.OPENAI_API_KEY = undefined;
    for (const existing of [null, storedProfile("gpt-realtime-2", false), storedProfile("gpt-live-1.1", false)]) {
      for (const selected of [undefined, "gpt-realtime-2", "gpt-live-1.1"]) {
        reset(existing ? structuredClone(existing) : null);
        const saved = await save({ ...(selected ? { realtimeModel: selected } : {}), greetingText: "A new Live greeting", voice: "marin" });
        assert.equal(saved.realtimeModel, "gpt-live-1.1");
        assert.equal(saved.greetingText, "A new Live greeting");
        assert.equal(saved.voice, "marin");
        assert.equal(profileCreates, existing ? 0 : 1);
        assert.equal(profileUpdates, existing ? 1 : 0);
        assert.equal(audioRequests.length, 0);
        assert.equal(cacheWrites.length, 0);
        assert.equal(cacheDeletes.length, 0);
      }
    }
  });

  await t.test("Live retains an exact matching cache for later legacy reuse", async () => {
    env.VOICE_PRIMARY_MODEL = "gpt-live-1.1";
    env.OPENAI_API_KEY = undefined;
    reset(storedProfile("gpt-realtime-2"));
    const before = structuredClone(profile?.greetingAudioCache);
    assert.equal((await save()).realtimeModel, "gpt-live-1.1");
    assert.deepEqual(profile?.greetingAudioCache, before);
    assert.equal(audioRequests.length, 0);
    assert.equal(cacheWrites.length, 0);
    assert.equal(cacheDeletes.length, 0);
  });

  await t.test("Live invalidates stale greeting or voice caches inside the profile transaction", async () => {
    env.VOICE_PRIMARY_MODEL = "gpt-live-1.1";
    env.OPENAI_API_KEY = undefined;
    for (const change of [{ greetingText: "A different greeting" }, { voice: "marin" }]) {
      reset(storedProfile("gpt-live-1.1"));
      await save(change);
      assert.equal(profile?.greetingAudioCache, null);
      assert.deepEqual(cacheDeletes, [{ where: {
        assistantProfileId: "greeting-profile",
        cacheKey: { not: createGreetingAudioCacheKey(change.greetingText ?? payload.greetingText, change.voice ?? payload.voice) }
      } }]);
      assert.equal(audioRequests.length, 0);
      assert.equal(cacheWrites.length, 0);
      assert.equal(profileUpdates, 1);
    }
  });

  await t.test("Live cache invalidation uses the transactional cache rather than the preflight read", async () => {
    env.VOICE_PRIMARY_MODEL = "gpt-live-1.1";
    env.OPENAI_API_KEY = undefined;
    reset(storedProfile("gpt-live-1.1"));
    const changedGreeting = "A greeting changed during another save";
    preflightProfile = { ...storedProfile("gpt-live-1.1"), greetingAudioCache: cachedGreeting(changedGreeting, payload.voice) };
    await save({ greetingText: changedGreeting });
    assert.equal(cacheDeletes.length, 1);
    assert.equal(profile?.greetingAudioCache, null);
    assert.equal(audioRequests.length, 0);
    assert.equal(cacheWrites.length, 0);
  });

  await t.test("a concurrent switch from Live to mini without a matching cache fails closed", async () => {
    env.VOICE_PRIMARY_MODEL = "gpt-live-1.1";
    env.OPENAI_API_KEY = undefined;
    reset(storedProfile("gpt-realtime-mini", false));
    preflightProfile = storedProfile("gpt-live-1.1", false);
    const response: Response = await requestSave();
    assert.equal(response.status, 409);
    assert.equal(typeof ((await response.json()) as { message?: unknown }).message, "string");
    assert.equal(profile?.realtimeModel, "gpt-realtime-mini");
    assert.equal(profileCreates, 0);
    assert.equal(profileUpdates, 0);
    assert.equal(cacheDeletes.length, 0);
    assert.equal(cacheWrites.length, 0);
    assert.equal(audioRequests.length, 0);
  });

  await t.test("mini still generates and reuses its legacy greeting independently of the primary", async () => {
    env.VOICE_PRIMARY_MODEL = "gpt-live-1.1";
    env.OPENAI_API_KEY = "local-test-key";
    reset(storedProfile("gpt-realtime-mini"));
    const changed = { realtimeModel: "gpt-realtime-mini", greetingText: "A changed mini greeting", voice: "marin" };
    assert.equal((await save(changed)).realtimeModel, "gpt-realtime-mini");
    assert.equal(audioRequests.length, 1);
    assert.equal(audioRequests[0]?.input, changed.greetingText);
    assert.equal(audioRequests[0]?.voice, changed.voice);
    assert.equal(cacheWrites.length, 1);
    assert.equal(cacheWrites[0]?.cacheKey, createGreetingAudioCacheKey(changed.greetingText, changed.voice));
    assert.equal(cacheDeletes.length, 0);
    env.OPENAI_API_KEY = undefined;
    const cached = structuredClone(profile?.greetingAudioCache);
    assert.equal((await save(changed)).realtimeModel, "gpt-realtime-mini");
    assert.deepEqual(profile?.greetingAudioCache, cached);
    assert.equal(audioRequests.length, 1);
    assert.equal(cacheWrites.length, 1);
    assert.equal(cacheDeletes.length, 0);
  });
});
