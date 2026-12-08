BEGIN;

ALTER TABLE "AssistantProfile"
ALTER COLUMN "realtimeModel" SET DEFAULT 'gpt-live-1.1';

UPDATE "AssistantProfile"
SET "realtimeModel" = 'gpt-live-1.1'
WHERE "realtimeModel" = 'gpt-realtime-2';

COMMIT;
