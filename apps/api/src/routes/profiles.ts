import { CallDirection, Prisma } from "@prisma/client";
import { Router } from "express";
import { z } from "zod";
import { env } from "../config.js";
import { createGreetingAudioCacheKey, generateGreetingAudioPcm24 } from "../lib/greeting-audio.js";
import { warmCalendarSchedulePolicy } from "../lib/google-calendar.js";
import { OpenAiRequestError, postOpenAiJson } from "../lib/openai.js";
import { prisma } from "../lib/prisma.js";
import { availableRealtimeModels, resolveSelectedVoiceModel, REALTIME_MODELS } from "../lib/realtime-models.js";
import { isKnownVoice, isVoiceSupported, resolveCompatibleVoice } from "../lib/voice-catalog.js";
import { requireAuth } from "../middleware/require-auth.js";

const profilesRouter = Router();

const modeParamSchema = z.enum(["inbound", "outbound"]).transform((value) =>
  value === "inbound" ? CallDirection.INBOUND : CallDirection.OUTBOUND
);

const realtimeModelSchema = z.enum(REALTIME_MODELS);
const voiceSchema = z.string().refine(isKnownVoice, "Unknown voice");

const updateProfileSchema = z.object({
  title: z.string().trim().min(2).max(100),
  businessName: z.string().trim().max(120).optional(),
  prompt: z.string().trim().min(20).max(6000),
  greetingText: z.string().trim().min(4).max(600),
  forwardingEnabled: z.boolean().optional(),
  forwardingOnComplete: z.boolean().optional(),
  forwardingOnStalemate: z.boolean().optional(),
  realtimeModel: realtimeModelSchema.optional(),
  voice: voiceSchema.optional(),
  maxDialogSeconds: z.number().int().min(1).max(600)
});

const updateForwardingSchema = z.object({
  forwardingEnabled: z.boolean()
});

const promptEditHistoryItemSchema = z.object({
  command: z.string().trim().min(1).max(1200),
  beforePrompt: z.string().trim().max(6000).optional(),
  afterPrompt: z.string().trim().min(1).max(6000)
});

const applyPromptEditSchema = z.object({
  mode: z.enum(["inbound", "outbound"]).transform((value) =>
    value === "inbound" ? CallDirection.INBOUND : CallDirection.OUTBOUND
  ),
  title: z.string().trim().max(100).optional(),
  businessName: z.string().trim().max(120).optional(),
  currentPrompt: z.string().trim().max(6000),
  command: z.string().trim().min(1).max(1200),
  history: z.array(promptEditHistoryItemSchema).max(12).default([])
});

const promptEditorResponseSchema = z.object({
  updatedPrompt: z.string().trim().min(20).max(6000)
});

const openAiChatCompletionSchema = z.object({
  choices: z
    .array(
      z.object({
        message: z.object({
          content: z.string().nullable().optional()
        })
      })
    )
    .min(1)
});

function includeProfileRelations() {
  return {
    reservedNumber: true,
    _count: {
      select: { callLogs: true }
    }
  } satisfies Prisma.AssistantProfileInclude;
}

function mapProfileForResponse<T extends { realtimeModel: string; voice: string }>(profile: T) {
  const realtimeModel = resolveSelectedVoiceModel(profile.realtimeModel, env.VOICE_PRIMARY_MODEL);
  return { ...profile, realtimeModel, voice: resolveCompatibleVoice(realtimeModel, profile.voice) };
}

function buildPromptEditorRequest(payload: z.infer<typeof applyPromptEditSchema>) {
  const history = payload.history.slice(-8).map((item) => ({
    command: item.command,
    beforePrompt: item.beforePrompt,
    afterPrompt: item.afterPrompt
  }));

  return {
    model: env.PROMPT_EDITOR_MODEL,
    temperature: 0.2,
    response_format: { type: "json_object" },
    messages: [
      {
        role: "system",
        content: [
          "Ты профессиональный редактор рабочих системных промптов для голосового AI-секретаря в телефонных звонках.",
          "Это не заметка и не черновик: результат будет напрямую использоваться как instructions для AI-телефонии в реальном разговоре с клиентом.",
          "На входе есть текущий телефонный промпт, режим звонков, название сценария, название бизнеса, новая команда пользователя и история прошлых команд этой страницы.",
          "Режим INBOUND означает входящие звонки: AI отвечает клиенту, ведёт разговор, собирает данные и при необходимости переводит на владельца.",
          "Режим OUTBOUND означает исходящие звонки: AI сам звонит клиенту, следует цели обзвона, фиксирует результат и завершает разговор корректно.",
          "Считай новую команду продолжением истории. Например, если раньше просили сделать тон мягче, команда 'ещё мягче' усиливает именно это изменение.",
          "Применяй команду именно к сценарию телефонного AI-секретаря: учитывай живую устную речь, короткие реплики, уточняющие вопросы, ошибки распознавания, паузы и перевод звонка.",
          "Не превращай промпт в текст для сайта, чат-бота, документа, блокнота, email или CRM, если пользователь явно не просит другое.",
          "Верни обновлённый рабочий промпт целиком, а не патч и не объяснение.",
          "Сохраняй важные факты, ограничения, цены, адреса, телефоны, правила, критерии завершения звонка и правила перевода на оператора, если новая команда явно не просит их изменить.",
          "Не добавляй markdown, комментарии, пояснения и служебные пометки.",
          "Ответь строго JSON-объектом вида {\"updatedPrompt\":\"...\"}."
        ].join("\n")
      },
      {
        role: "user",
        content: JSON.stringify({
          mode: payload.mode,
          title: payload.title ?? "",
          businessName: payload.businessName ?? "",
          currentPrompt: payload.currentPrompt,
          command: payload.command,
          history
        })
      }
    ]
  };
}

function resolveForwardingRules(
  payload: {
    forwardingEnabled?: boolean;
    forwardingOnComplete?: boolean;
    forwardingOnStalemate?: boolean;
  },
  existing?: {
    forwardingEnabled: boolean;
    forwardingOnComplete: boolean;
    forwardingOnStalemate: boolean;
  }
) {
  const fallbackEnabled = payload.forwardingEnabled ?? existing?.forwardingEnabled ?? true;
  const forwardingOnComplete = payload.forwardingOnComplete ?? existing?.forwardingOnComplete ?? fallbackEnabled;
  const forwardingOnStalemate = payload.forwardingOnStalemate ?? existing?.forwardingOnStalemate ?? fallbackEnabled;

  return {
    forwardingEnabled: forwardingOnComplete || forwardingOnStalemate,
    forwardingOnComplete,
    forwardingOnStalemate
  };
}

profilesRouter.post("/prompt/apply", requireAuth, async (req, res) => {
  const parsed = applyPromptEditSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ message: "Invalid payload", errors: parsed.error.flatten() });
    return;
  }

  try {
    const completion = await postOpenAiJson("/chat/completions", buildPromptEditorRequest(parsed.data));
    const parsedCompletion = openAiChatCompletionSchema.safeParse(completion);
    const content = parsedCompletion.success ? parsedCompletion.data.choices[0]?.message.content : null;

    if (!content) {
      res.status(502).json({ message: "OpenAI не вернул обновлённый промпт" });
      return;
    }

    const result = promptEditorResponseSchema.safeParse(JSON.parse(content));
    if (!result.success) {
      res.status(502).json({ message: "OpenAI вернул некорректный промпт" });
      return;
    }

    res.json({ updatedPrompt: result.data.updatedPrompt });
  } catch (error) {
    if (error instanceof SyntaxError) {
      res.status(502).json({ message: "OpenAI вернул некорректный JSON" });
      return;
    }

    if (error instanceof OpenAiRequestError) {
      if (error.status === 503) {
        res.status(503).json({ message: "OPENAI_API_KEY не настроен для API сайта" });
        return;
      }

      console.error("Prompt editor OpenAI error", {
        status: error.status,
        error: error.payload?.error
      });
      res.status(502).json({ message: "Не удалось применить команду к промпту" });
      return;
    }

    throw error;
  }
});

profilesRouter.get("/me", requireAuth, async (req, res) => {
  const storedProfiles = await prisma.assistantProfile.findMany({
    where: { userId: req.user!.userId },
    include: includeProfileRelations(),
    orderBy: { mode: "asc" }
  });
  const profiles = storedProfiles.map(mapProfileForResponse);

  res.json({
    primaryRealtimeModel: env.VOICE_PRIMARY_MODEL,
    availableRealtimeModels: availableRealtimeModels(env.VOICE_PRIMARY_MODEL),
    profiles: {
      inbound: profiles.find((profile) => profile.mode === CallDirection.INBOUND) ?? null,
      outbound: profiles.find((profile) => profile.mode === CallDirection.OUTBOUND) ?? null
    }
  });
});

profilesRouter.put("/:mode/forwarding", requireAuth, async (req, res) => {
  const parsedMode = modeParamSchema.safeParse(req.params.mode);
  if (!parsedMode.success) {
    res.status(404).json({ message: "Profile mode not found" });
    return;
  }

  const parsed = updateForwardingSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ message: "Invalid payload", errors: parsed.error.flatten() });
    return;
  }

  const profile = await prisma.assistantProfile.update({
    where: {
      userId_mode: {
        userId: req.user!.userId,
        mode: parsedMode.data
      }
    },
    data: {
      forwardingEnabled: parsed.data.forwardingEnabled,
      forwardingOnComplete: parsed.data.forwardingEnabled,
      forwardingOnStalemate: parsed.data.forwardingEnabled,
      forwardingPhone: req.user!.phone
    },
    include: includeProfileRelations()
  });

  res.json({ profile: mapProfileForResponse(profile), primaryRealtimeModel: env.VOICE_PRIMARY_MODEL });
});

profilesRouter.put("/:mode", requireAuth, async (req, res) => {
  const parsedMode = modeParamSchema.safeParse(req.params.mode);
  if (!parsedMode.success) {
    res.status(404).json({ message: "Profile mode not found" });
    return;
  }

  const parsed = updateProfileSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ message: "Invalid payload", errors: parsed.error.flatten() });
    return;
  }

  const mode = parsedMode.data;
  const payload = parsed.data;
  const userId = req.user!.userId;
  const existingAudio = await prisma.assistantProfile.findUnique({
    where: { userId_mode: { userId, mode } },
    select: {
      realtimeModel: true,
      voice: true,
      greetingAudioCache: {
        select: { cacheKey: true }
      }
    }
  });
  const effectiveModel = resolveSelectedVoiceModel(payload.realtimeModel ?? existingAudio?.realtimeModel, env.VOICE_PRIMARY_MODEL);
  if (payload.voice && !isVoiceSupported(effectiveModel, payload.voice)) {
    res.status(400).json({ message: "Этот голос доступен только для GPT-Live-1.1. Выберите другой голос или модель GPT-Live-1.1." });
    return;
  }
  const effectiveVoice = payload.voice ?? resolveCompatibleVoice(effectiveModel, existingAudio?.voice ?? "alloy");
  const effectiveCacheKey = createGreetingAudioCacheKey(payload.greetingText, effectiveVoice);
  let generatedGreetingAudio: Awaited<ReturnType<typeof generateGreetingAudioPcm24>> | null = null;

  if (effectiveModel !== "gpt-live-1.1" && existingAudio?.greetingAudioCache?.cacheKey !== effectiveCacheKey) {
    try {
      generatedGreetingAudio = await generateGreetingAudioPcm24(payload.greetingText, effectiveVoice);
    } catch (error) {
      if (error instanceof OpenAiRequestError && error.status === 503) {
        res.status(503).json({ message: "OPENAI_API_KEY не настроен для создания приветствия" });
        return;
      }
      console.error("Greeting audio generation failed", {
        userId,
        mode,
        status: error instanceof OpenAiRequestError ? error.status : undefined,
        message: error instanceof Error ? error.message : String(error)
      });
      res.status(502).json({ message: "Не удалось создать аудиодорожку приветствия. Повторите сохранение." });
      return;
    }
  }

  const profile = await prisma.$transaction(
    async (tx) => {
      const user = await tx.user.findUniqueOrThrow({ where: { id: userId } });
      const existing = await tx.assistantProfile.findUnique({
        where: { userId_mode: { userId, mode } },
        include: { greetingAudioCache: { select: { cacheKey: true } } }
      });
      const realtimeModel = resolveSelectedVoiceModel(payload.realtimeModel ?? existing?.realtimeModel, env.VOICE_PRIMARY_MODEL);
      const voice = payload.voice ?? resolveCompatibleVoice(realtimeModel, existing?.voice ?? "alloy");
      if (voice !== effectiveVoice || !isVoiceSupported(realtimeModel, voice)) {
        return null;
      }
      if (realtimeModel !== "gpt-live-1.1" && !generatedGreetingAudio && existing?.greetingAudioCache?.cacheKey !== effectiveCacheKey) {
        return null;
      }

      if (!existing) {
        const forwardingRules = resolveForwardingRules(payload);

        const created = await tx.assistantProfile.create({
          data: {
            userId,
            mode,
            title: payload.title,
            businessName: payload.businessName,
            prompt: payload.prompt,
            greetingText: payload.greetingText,
            forwardingPhone: user.phone,
            ...forwardingRules,
            realtimeModel,
            voice,
            maxDialogSeconds: payload.maxDialogSeconds
          },
          include: includeProfileRelations()
        });

        if (generatedGreetingAudio && realtimeModel !== "gpt-live-1.1") {
          await tx.greetingAudioCache.create({
            data: {
              assistantProfileId: created.id,
              ...generatedGreetingAudio
            }
          });
        }
        return created;
      }

      const forwardingRules = resolveForwardingRules(payload, existing);

      const updated = await tx.assistantProfile.update({
        where: { id: existing.id },
        data: {
          title: payload.title,
          businessName: payload.businessName,
          prompt: payload.prompt,
          greetingText: payload.greetingText,
          forwardingPhone: user.phone,
          ...forwardingRules,
          realtimeModel,
          voice,
          maxDialogSeconds: payload.maxDialogSeconds
        },
        include: includeProfileRelations()
      });

      if (realtimeModel === "gpt-live-1.1" && existing.greetingAudioCache?.cacheKey && existing.greetingAudioCache.cacheKey !== effectiveCacheKey) {
        await tx.greetingAudioCache.deleteMany({
          where: { assistantProfileId: updated.id, cacheKey: { not: effectiveCacheKey } }
        });
      } else if (generatedGreetingAudio && realtimeModel !== "gpt-live-1.1") {
        await tx.greetingAudioCache.upsert({
          where: { assistantProfileId: updated.id },
          create: {
            assistantProfileId: updated.id,
            ...generatedGreetingAudio
          },
          update: generatedGreetingAudio
        });
      }
      return updated;
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }
  );

  if (!profile) {
    res.status(409).json({ message: "Настройки сценария изменились. Повторите сохранение." });
    return;
  }

  warmCalendarSchedulePolicy(profile.prompt);

  res.json({ profile, primaryRealtimeModel: env.VOICE_PRIMARY_MODEL });
});

export { profilesRouter };
