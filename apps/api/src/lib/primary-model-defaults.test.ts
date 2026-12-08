import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { CallDirection, type Prisma } from "@prisma/client";
import { env } from "../config.js";
import { createDefaultProfiles } from "./account-provisioning.js";
import { DEFAULT_PRIMARY_MODEL } from "./realtime-models.js";

test("account provisioning uses the configured primary for both directions and preserves all other defaults", async (t) => {
  const originalPrimaryModel = env.VOICE_PRIMARY_MODEL;
  t.after(() => { env.VOICE_PRIMARY_MODEL = originalPrimaryModel; });
  assert.equal(DEFAULT_PRIMARY_MODEL, "gpt-live-1.1");
  const userId = "new-primary-user";
  const phone = "+79990000001";

  for (const primary of [DEFAULT_PRIMARY_MODEL, "gpt-realtime-2"] as const) {
    env.VOICE_PRIMARY_MODEL = primary;
    const calls: Prisma.AssistantProfileCreateManyArgs[] = [];
    const tx = {
      assistantProfile: {
        createMany: async (args: Prisma.AssistantProfileCreateManyArgs) => {
          calls.push(args);
          return { count: 2 };
        }
      }
    } as unknown as Prisma.TransactionClient;
    await createDefaultProfiles(tx, userId, phone);
    const shared = {
      userId,
      businessName: "Мой бизнес",
      prompt: "",
      greetingText: "",
      forwardingPhone: phone,
      forwardingEnabled: true,
      forwardingOnComplete: true,
      forwardingOnStalemate: true,
      realtimeModel: primary,
      voice: "alloy"
    };
    assert.deepEqual(calls, [{ data: [
      { ...shared, mode: CallDirection.INBOUND, title: "Входящие звонки", maxDialogSeconds: 120 },
      { ...shared, mode: CallDirection.OUTBOUND, title: "Исходящие звонки", maxDialogSeconds: 90 }
    ] }]);
  }
});

test("primary-model migration atomically changes only the profile default and old primary selections", () => {
  const migration = readFileSync(new URL("../../prisma/migrations/20261208120000_primary_live_voice/migration.sql", import.meta.url), "utf8");
  assert.equal(migration.replace(/\s+/gu, " ").trim(), [
    "BEGIN;",
    'ALTER TABLE "AssistantProfile" ALTER COLUMN "realtimeModel" SET DEFAULT \'gpt-live-1.1\';',
    'UPDATE "AssistantProfile" SET "realtimeModel" = \'gpt-live-1.1\' WHERE "realtimeModel" = \'gpt-realtime-2\';',
    "COMMIT;"
  ].join(" "));
  assert.doesNotMatch(migration, /CallBillingSnapshot|CallLog|BillingTransaction|BalanceLedger|gpt-realtime-mini/u);
});

test("Prisma schema defaults new profiles to Live without adding a default to historical billing models", () => {
  const schema = readFileSync(new URL("../../prisma/schema.prisma", import.meta.url), "utf8");
  const profile = schema.match(/^model AssistantProfile \{([\s\S]*?)^\}/mu)?.[1];
  const billingSnapshot = schema.match(/^model CallBillingSnapshot \{([\s\S]*?)^\}/mu)?.[1];
  assert.ok(profile);
  assert.ok(billingSnapshot);
  assert.match(profile, /^\s*realtimeModel\s+String\s+@default\("gpt-live-1\.1"\)\s*$/mu);
  assert.match(billingSnapshot, /^\s*realtimeModel\s+String\s*$/mu);
});

test("development seed derives both profile model values from the validated primary configuration", () => {
  const seed = readFileSync(new URL("../../prisma/seed.ts", import.meta.url), "utf8");
  assert.match(seed, /import \{ DEFAULT_PRIMARY_MODEL, PRIMARY_REALTIME_MODELS \} from "\.\.\/src\/lib\/realtime-models\.js"/u);
  assert.match(seed, /const primaryModel = process\.env\.VOICE_PRIMARY_MODEL \?\? DEFAULT_PRIMARY_MODEL/u);
  assert.match(seed, /PRIMARY_REALTIME_MODELS\.some\(\(model\) => model === primaryModel\)/u);
  assert.match(seed, /throw new Error\("Invalid VOICE_PRIMARY_MODEL"\)/u);
  assert.equal(seed.match(/realtimeModel:\s*primaryModel\b/gu)?.length, 2);
});
