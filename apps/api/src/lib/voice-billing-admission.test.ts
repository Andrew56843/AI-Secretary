import assert from "node:assert/strict";
import test from "node:test";
import { CallDirection, ProfileStatus, type CallBillingSnapshot, type Prisma } from "@prisma/client";
import express from "express";
import { env } from "../config.js";
import { voiceInternalRouter } from "../routes/voice-internal.js";
import { prisma } from "./prisma.js";

test("new calls resolve the primary model in both directions while admitted UUIDs keep exact models and rates", async (t) => {
  const original = {
    voiceToken: env.VOICE_SERVICE_TOKEN, testCaller: env.TEST_CALLER_ID, primaryModel: env.VOICE_PRIMARY_MODEL,
    findProfile: prisma.assistantProfile.findFirst,
    findInbound: prisma.assistantProfile.findUnique,
    findOutbound: prisma.outboundContact.findFirst,
    findContactName: prisma.phoneContactName.findUnique,
    transaction: prisma.$transaction
  };
  env.VOICE_SERVICE_TOKEN = "test-billing-admission-token-00000000000000";
  env.TEST_CALLER_ID = undefined;
  let currentModel = "gpt-realtime-2";
  let direction: CallDirection = CallDirection.INBOUND;
  let callUuid = "primary-call-0";
  let snapshot: CallBillingSnapshot | null = null;
  const events: string[] = [];
  const number = {
    id: "number-1", number: "+79952225213", providerDid: "did_79952225213", assigned: true,
    sipLine: {
      enabled: true, asteriskEndpoint: "callsec-sip-79952225213", server: "sip.novofon.ru",
      port: 5061, transport: "tls", updatedAt: new Date()
    }
  };
  const profile = {
    id: "profile-1", userId: "user-1", status: ProfileStatus.ACTIVE,
    title: "Test profile", businessName: null, prompt: "", greetingText: "Test greeting",
    voice: "pearl", maxDialogSeconds: 1,
    greetingAudioCache: { voice: "pearl", model: "gpt-4o-mini-tts", pcm24: Buffer.from([0, 0]) }, reservedNumber: number,
    forwardingEnabled: true, forwardingOnComplete: true, forwardingOnStalemate: true, forwardingPhone: "+79990000001",
    user: {
      id: "user-1", phone: "+79990000001", timeZone: "Europe/Moscow", rubleBalanceKopecks: 10000,
      numberRentExpiresAt: new Date(Date.now() + 86400_000), googleAccount: null, telegramAccount: null
    }
  };
  prisma.assistantProfile.findFirst = (async () => ({ ...profile, mode: direction, realtimeModel: currentModel })) as unknown as typeof original.findProfile;
  prisma.assistantProfile.findUnique = (async () => ({ reservedNumber: number })) as unknown as typeof original.findInbound;
  prisma.outboundContact.findFirst = (async () => ({
    id: "contact-1", userId: profile.userId, phone: "+79990000002", attempts: 0,
    queuedForCall: true, callMode: direction, activeCallUuid: null
  })) as unknown as typeof original.findOutbound;
  prisma.phoneContactName.findUnique = (async () => null) as unknown as typeof original.findContactName;
  const tx = {
    $executeRaw: async () => { events.push("lock"); return 1; },
    callBillingSnapshot: {
      findUnique: async () => { events.push("snapshot-read"); return snapshot; },
      create: async ({ data }: { data: Omit<CallBillingSnapshot, "createdAt"> }) => {
        events.push("snapshot-create");
        snapshot = { ...data, createdAt: new Date() };
        return snapshot;
      }
    },
    outboundContact: { updateMany: async () => { events.push("queued-call"); return { count: 1 }; } },
    activeCall: { upsert: async () => { events.push("active-call"); return {}; } }
  } as unknown as Prisma.TransactionClient;
  prisma.$transaction = (async (callback: (client: Prisma.TransactionClient) => Promise<unknown>) => callback(tx)) as unknown as typeof original.transaction;

  const app = express();
  app.use(express.json());
  app.use("/internal/voice", voiceInternalRouter);
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  t.after(async () => {
    env.VOICE_SERVICE_TOKEN = original.voiceToken;
    env.TEST_CALLER_ID = original.testCaller;
    env.VOICE_PRIMARY_MODEL = original.primaryModel;
    prisma.assistantProfile.findFirst = original.findProfile;
    prisma.assistantProfile.findUnique = original.findInbound;
    prisma.outboundContact.findFirst = original.findOutbound;
    prisma.phoneContactName.findUnique = original.findContactName;
    prisma.$transaction = original.transaction;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const send = () => fetch(`http://127.0.0.1:${address.port}/internal/voice/call/resolve`, {
    method: "POST", headers: {
      "content-type": "application/json", "x-voice-service-token": env.VOICE_SERVICE_TOKEN!
    },
    body: JSON.stringify({
      uuid: callUuid, did: number.number, callerId: "+79990000002", assistantProfileId: profile.id, direction,
      ...(direction === CallDirection.OUTBOUND ? { outboundContactId: "contact-1" } : {})
    })
  });
  type VoiceProfile = { realtimeModel: string; voice: string; greetingAudio: unknown; maxDialogSeconds: number; forwardAfterMs: number };

  let sequence = 0;
  for (const callDirection of [CallDirection.INBOUND, CallDirection.OUTBOUND]) {
    direction = callDirection;
    for (const primaryModel of ["gpt-live-1.1", "gpt-realtime-2"] as const) {
      for (const storedModel of ["gpt-realtime-2", "gpt-live-1.1", "gpt-realtime-mini"]) {
        env.VOICE_PRIMARY_MODEL = primaryModel;
        currentModel = storedModel;
        callUuid = `primary-call-${++sequence}`;
        snapshot = null;
        events.length = 0;
        const expectedModel = storedModel === "gpt-realtime-mini" ? storedModel : primaryModel;
        const expectedRate = storedModel === "gpt-realtime-mini"
          ? direction === CallDirection.INBOUND ? 500 : 700
          : direction === CallDirection.INBOUND ? 1000 : 1200;
        const first = await send();
        assert.equal(first.status, 200);
        const firstProfile = ((await first.json()) as { profile: VoiceProfile }).profile;
        assert.equal(firstProfile.realtimeModel, expectedModel);
        assert.equal(firstProfile.voice, expectedModel === "gpt-live-1.1" ? "pearl" : "marin");
        assert.equal(firstProfile.greetingAudio, null);
        assert.equal(firstProfile.maxDialogSeconds, 1);
        assert.equal(firstProfile.forwardAfterMs, 1000);
        assert.equal((snapshot as CallBillingSnapshot | null)?.rateKopecksPerMinute, expectedRate);
        assert.deepEqual(events, ["lock", "snapshot-read", "snapshot-create", ...(direction === CallDirection.OUTBOUND ? ["queued-call"] : []), "active-call"]);

        env.VOICE_PRIMARY_MODEL = primaryModel === "gpt-live-1.1" ? "gpt-realtime-2" : "gpt-live-1.1";
        currentModel = "unknown-after-profile-edit";
        const frozen = snapshot as CallBillingSnapshot | null;
        assert.ok(frozen);
        frozen.rateKopecksPerMinute = expectedRate - 1;
        events.length = 0;
        const repeated = await send();
        assert.equal(repeated.status, 200);
        const repeatedProfile = ((await repeated.json()) as { profile: VoiceProfile }).profile;
        assert.equal(repeatedProfile.realtimeModel, expectedModel);
        assert.equal(repeatedProfile.voice, expectedModel === "gpt-live-1.1" ? "pearl" : "marin");
        assert.equal(repeatedProfile.greetingAudio, null);
        assert.equal((snapshot as CallBillingSnapshot | null)?.rateKopecksPerMinute, expectedRate - 1);
        assert.deepEqual(events, ["lock", "snapshot-read", ...(direction === CallDirection.OUTBOUND ? ["queued-call"] : []), "active-call"]);
      }
    }
  }

  currentModel = "unknown-model";
  snapshot = null;
  events.length = 0;
  assert.equal((await send()).status, 409);
  assert.deepEqual(events, ["lock", "snapshot-read"], "an unsupported new selection must not freeze billing or activate calls");
  assert.equal(profile.voice, "pearl", "runtime fallback must not change the saved voice");
});
