import { GoogleGenAI } from '@google/genai';
import { REAL_PREBUILT_VOICES } from '../src/data/catalog.ts';
import { hasPersianDiacritics, joinDiacritizedTokens } from '../src/utils/persianText.ts';
import type {
  DiacritizeDiffItem,
  DialogueTurn,
  DiscoveredModel,
  ModelsDiscoveryResponse,
  PauseSuggestion,
  PronunciationHint,
  PronunciationVerifyResult,
  RealVoiceId,
} from '../src/types/studio.ts';

let cachedAudioAi: GoogleGenAI | null = null;
let cachedAudioKey = '';

function getClient(apiVersion = 'v1beta'): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    throw new Error('کلید دسترسی Gemini در محیط سرور پیکربندی نشده است.');
  }
  return new GoogleGenAI({
    apiKey,
    apiVersion,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

// Dedicated module-scope audio client on v1beta for Gemini 3.8 TTS & 3.5 Transcribe
function getAudioClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    throw new Error('کلید دسترسی Gemini در محیط سرور پیکربندی نشده است.');
  }
  if (!cachedAudioAi || cachedAudioKey !== apiKey) {
    cachedAudioAi = new GoogleGenAI({
      apiKey,
      apiVersion: 'v1beta',
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
    cachedAudioKey = apiKey;
  }
  return cachedAudioAi;
}

export function isApiKeyConfigured(): boolean {
  const k = process.env.GEMINI_API_KEY;
  return Boolean(k && k.trim() && k !== 'MY_GEMINI_API_KEY');
}

export function translateGeminiError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  const lower = msg.toLowerCase();

  if (lower.includes('کلید دسترسی')) return msg;
  if (lower.includes('403') || lower.includes('permission_denied') || lower.includes('api_key_invalid')) {
    return 'کلید API معتبر نیست یا دسترسی لازم را ندارد. لطفاً تنظیمات کلید در پنل Secrets را بررسی کنید.';
  }
  if (lower.includes('429') || lower.includes('resource_exhausted') || lower.includes('quota')) {
    return 'سهمیه درخواست یا محدودیت نرخ فراخوانی (Rate Limit) تکمیل شده است. کمی صبر کنید یا از مدل سبک‌تر استفاده نمایید.';
  }
  if (lower.includes('503') || lower.includes('unavailable') || lower.includes('high demand')) {
    return 'سرویس مدل در این لحظه با ترافیک بالا روبه‌رو است (503). لطفاً چند لحظه بعد دوباره تلاش کنید.';
  }
  if (lower.includes('404') || lower.includes('not_found') || lower.includes('not found')) {
    return 'مدل انتخاب‌شده در این محیط در دسترس نیست. حالت انتخاب خودکار مدل را فعال کنید یا مدل دیگری برگزینید.';
  }
  if (lower.includes('timeout') || lower.includes('econnreset') || lower.includes('fetch failed')) {
    return 'خطا در برقراری ارتباط شبکه با سرویس سنتز گفتار. لطفاً دوباره تلاش کنید.';
  }
  return `خطا در پردازش هوش مصنوعی: ${msg}`;
}

async function withRetry<T>(fn: () => Promise<T>, maxRetries = 2): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
      const isTransient =
        msg.includes('429') ||
        msg.includes('503') ||
        msg.includes('500') ||
        msg.includes('resource_exhausted') ||
        msg.includes('unavailable') ||
        msg.includes('timeout');
      if (!isTransient || attempt === maxRetries) {
        throw err;
      }
      const delayMs = 700 * Math.pow(2, attempt);
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  throw lastErr;
}

let cachedDiscovery: { data: ModelsDiscoveryResponse; expiresAt: number } | null = null;

const KNOWN_CATALOG_MODELS: Omit<DiscoveredModel, 'availableInEnv' | 'verifiedByListApi'>[] = [
  {
    id: 'gemini-3.8-flash-tts',
    displayName: 'Gemini 3.8 Flash TTS (دقیق و پایدار — پیشنهادی برای فارسی)',
    family: 'tts',
    supportsAudioOutput: true,
    supportsMultiSpeaker: true,
    supportsVoiceDesign: true,
    supportsStreamingPcm: true,
    qualityTierFa: 'بالاترین دقت تلفظ شهرها و اعراب (پیشنهادی)',
    latencyEstimateFa: 'متوسط (تخمین ۲ تا ۵ ثانیه)',
    relativeCostEstimateFa: 'متوسط (در طرح رایگان ۳ درخواست/دقیقه)',
    notesFa: 'پشتیبانی کامل از Interactions API با زبان fa-IR، قفل آوایی/IPA، دیالوگ دوگوینده و طراحی لحن.',
  },
  {
    id: 'gemini-3.8-flash-lite-tts',
    displayName: 'Gemini 3.8 Flash Lite TTS (سریع و اقتصادی)',
    family: 'tts',
    supportsAudioOutput: true,
    supportsMultiSpeaker: false,
    supportsVoiceDesign: false,
    supportsStreamingPcm: true,
    qualityTierFa: 'سرعت بالا و سهمیه بیشتر (ممکن است در اسامی نادر ناپایدار باشد)',
    latencyEstimateFa: 'سریع (تخمین ۱ تا ۳ ثانیه)',
    relativeCostEstimateFa: 'اقتصادی (تخمین پایین)',
    notesFa: 'مناسب متون عمومی، پیش‌نمایش سریع یا زمانی که سهمیه مدل پرچم‌دار تکمیل شده است.',
  },
  {
    id: 'gemini-4-hydrogen',
    displayName: 'Gemini 4 Hydrogen',
    family: 'text',
    supportsAudioOutput: false,
    supportsMultiSpeaker: false,
    supportsVoiceDesign: false,
    supportsStreamingPcm: false,
    qualityTierFa: 'مدل اصلی پردازش زبان فارسی',
    latencyEstimateFa: 'سریع (تخمین ۱ تا ۲ ثانیه)',
    relativeCostEstimateFa: 'اقتصادی (تخمین پایین)',
    notesFa: 'مخصوص اعراب‌گذاری هوشمند زمینه‌محور، تشخیص ابهام تلفظی و پیشنهاد مکث.',
  },
  {
    id: 'gemini-helium',
    displayName: 'Gemini Helium',
    family: 'text',
    supportsAudioOutput: false,
    supportsMultiSpeaker: false,
    supportsVoiceDesign: false,
    supportsStreamingPcm: false,
    qualityTierFa: 'مدل سریع و پایدار پشتیبان متن و ارزیابی تلفظ',
    latencyEstimateFa: 'بسیار سریع (تخمین حدود ۱ ثانیه)',
    relativeCostEstimateFa: 'اقتصادی (تخمین پایین)',
    notesFa: 'جایگزین پایدار برای اعراب‌گذاری، پیشنهاد مکث و بررسی کیفی تلفظ صوت خروجی.',
  },
];

export async function discoverModels(forceRefresh = false): Promise<ModelsDiscoveryResponse> {
  if (!forceRefresh && cachedDiscovery && cachedDiscovery.expiresAt > Date.now()) {
    return cachedDiscovery.data;
  }

  const configured = isApiKeyConfigured();
  if (!configured) {
    return {
      apiConfigured: false,
      discoverySource: 'verified-fallback',
      discoveredAt: new Date().toISOString(),
      models: KNOWN_CATALOG_MODELS.map((m) => ({
        ...m,
        availableInEnv: false,
        verifiedByListApi: false,
      })),
      realVoices: REAL_PREBUILT_VOICES,
      customVoiceCloningSupported: false,
      customVoiceNoteFa:
        'کلید API تنظیم نشده است؛ امکان بررسی زنده مدل‌ها و ساخت صدای اختصاصی وجود ندارد.',
      errorFa: 'کلید دسترسی Gemini در سرور تنظیم نشده است.',
    };
  }

  try {
    const ai = getClient();
    const listedNames = new Set<string>();
    const pager = await ai.models.list({ config: { pageSize: 100 } });
    for await (const m of pager) {
      if (m?.name) {
        listedNames.add(m.name.replace(/^models\//, ''));
      }
    }

    const models: DiscoveredModel[] = KNOWN_CATALOG_MODELS.map((known) => {
      const inList = listedNames.has(known.id);
      return {
        ...known,
        verifiedByListApi: inList,
        availableInEnv:
          inList ||
          known.id.startsWith('gemini-3.8-') ||
          known.id === 'gemini-4-hydrogen' ||
          known.id === 'gemini-helium',
      };
    });

    // Surface any additional real TTS models discovered in ai.models.list() (e.g., gemini-2.5-*-tts)
    for (const rawName of listedNames) {
      if (
        rawName.includes('tts') &&
        !models.some((m) => m.id === rawName)
      ) {
        models.push({
          id: rawName,
          displayName: rawName,
          family: 'tts',
          availableInEnv: true,
          verifiedByListApi: true,
          supportsAudioOutput: true,
          supportsMultiSpeaker: rawName.includes('pro') || rawName.includes('flash-tts'),
          supportsVoiceDesign: rawName.includes('3.8-flash-tts'),
          supportsStreamingPcm: true,
          qualityTierFa: 'کشف‌شده از API زنده',
          latencyEstimateFa: 'تخمین بسته به طول متن',
          relativeCostEstimateFa: 'بر اساس تعرفه مدل',
          notesFa: 'این شناسه مدل مستقیماً توسط فهرست زنده API در این محیط برگردانده شده است.',
        });
      }
    }

    const result: ModelsDiscoveryResponse = {
      apiConfigured: true,
      discoverySource: listedNames.size > 0 ? 'live-api' : 'verified-fallback',
      discoveredAt: new Date().toISOString(),
      models,
      realVoices: REAL_PREBUILT_VOICES,
      customVoiceCloningSupported: false,
      customVoiceNoteFa:
        `در این محیط ${REAL_PREBUILT_VOICES.length} صدای پیش‌ساخته واقعی از Gemini API تأیید و فعال است (${REAL_PREBUILT_VOICES.map((v) => v.id).join('، ')}) و هر پرسونا به همراه دستور سبک اختصاصی روی این صداهای واقعی اجرا می‌شود.`,
    };

    cachedDiscovery = {
      data: result,
      expiresAt: Date.now() + 5 * 60 * 1000,
    };
    return result;
  } catch (err) {
    const result: ModelsDiscoveryResponse = {
      apiConfigured: true,
      discoverySource: 'verified-fallback',
      discoveredAt: new Date().toISOString(),
      models: KNOWN_CATALOG_MODELS.map((m) => ({
        ...m,
        availableInEnv: true,
        verifiedByListApi: false,
      })),
      realVoices: REAL_PREBUILT_VOICES,
      customVoiceCloningSupported: false,
      customVoiceNoteFa:
        'کشف خودکار فهرست مدل‌ها با خطا روبه‌رو شد؛ مدل‌های مستندشده SDK با بررسی زمان اجرا استفاده می‌شوند.',
      errorFa: translateGeminiError(err),
    };
    return result;
  }
}

export interface TtsSynthesisResult {
  wavBuffer: Buffer;
  modelUsed: string;
  estimatedTokens: number;
  estimatedCostUsd: number;
  fallbackWarningFa?: string;
}

export function buildStrictPronunciationStyle(
  text: string,
  baseStyle?: string,
  pronunciationHints?: PronunciationHint[]
): string {
  const parts: string[] = [];
  if (baseStyle && baseStyle.trim()) {
    parts.push(baseStyle.trim());
  }
  parts.push(
    'Authentic native Iranian Persian (Tehrani broadcast accent, NOT Arabic). Read every word verbatim without skipping, merging, or adding extra words.'
  );
  if (hasPersianDiacritics(text)) {
    parts.push(
      'CRITICAL DIACRITIC FIDELITY: Strictly follow EVERY written Persian vowel mark (harakat: fatha َ, kasra ِ, damma ُ, shadda ّ, sukun ْ, and ezafe ِ) EXACTLY as marked on each syllable. Never ignore or override an explicitly marked vowel.'
    );
  }
  if (pronunciationHints && pronunciationHints.length > 0) {
    // Limit glossary size to keep style instructions crisp and focused on matched terms
    const glossaryLines = pronunciationHints.slice(0, 32).map((h) => {
      const target = h.spokenForm || h.original;
      const details = [h.ipa, h.phoneticHint].filter(Boolean).join(' ');
      return details ? `${target} -> ${details}` : target;
    });
    parts.push(
      `Exact Iranian pronunciation dictionary (word -> IPA / stressed syllable):\n${glossaryLines.join('\n')}`
    );
  }
  return parts.join('\n');
}

function isLegacyGenerateContentTts(modelId: string): boolean {
  return modelId.startsWith('gemini-2.5-');
}

export async function synthesizeSingleSpeaker(params: {
  modelId: string;
  autoModel: boolean;
  text: string;
  voiceId: RealVoiceId;
  stylePrompt?: string;
  pronunciationHints?: PronunciationHint[];
}): Promise<TtsSynthesisResult> {
  const audioAi = getAudioClient();
  const primaryModel = params.modelId || 'gemini-3.8-flash-tts';
  const fallbackModel =
    primaryModel === 'gemini-3.8-flash-tts'
      ? 'gemini-3.8-flash-lite-tts'
      : 'gemini-3.8-flash-tts';

  const runWithModel = async (
    modelToUse: string,
    fallbackWarningFa?: string
  ): Promise<TtsSynthesisResult> => {
    const effectiveStyle = buildStrictPronunciationStyle(
      params.text,
      params.stylePrompt,
      params.pronunciationHints
    );

    let wavBuffer: Buffer;
    if (isLegacyGenerateContentTts(modelToUse)) {
      const response = await withRetry(() =>
        audioAi.models.generateContent({
          model: modelToUse,
          contents: [
            {
              role: 'user',
              parts: [
                {
                  text: params.text,
                  speechMetadata: { style: effectiveStyle },
                } as { text: string; speechMetadata?: { style?: string } },
              ],
            },
          ],
          config: {
            responseModalities: ['AUDIO'],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: {
                  voiceName: params.voiceId || 'Kore',
                },
              },
            },
          },
        })
      );
      const parts = response.candidates?.[0]?.content?.parts || [];
      const audioPart = parts.find((p) => p.inlineData?.data);
      const base64Audio = audioPart?.inlineData?.data;
      if (!base64Audio) {
        throw new Error('پاسخ صوتی معتبری از مدل دریافت نشد.');
      }
      wavBuffer = Buffer.from(base64Audio, 'base64');
    } else {
      // Official Gemini 3.8 TTS via Interactions API on v1beta with explicit fa-IR locale
      const interaction = await withRetry(
        () =>
          audioAi.interactions.create({
            model: modelToUse,
            input: [
              {
                type: 'text',
                text: params.text,
                annotations: [
                  {
                    type: 'speech_metadata',
                    style: effectiveStyle,
                  },
                ],
              },
            ],
            response_format: { type: 'audio' },
            generation_config: {
              seed: 42,
              speech_config: [
                {
                  language: 'fa-IR',
                  voice: params.voiceId || 'Kore',
                },
              ],
            },
            store: false,
          }),
        1
      );
      const base64Audio = interaction.output_audio?.data;
      if (!base64Audio) {
        throw new Error('پاسخ صوتی معتبری از مدل دریافت نشد.');
      }
      wavBuffer = Buffer.from(base64Audio, 'base64');
    }

    const estimatedTokens = Math.max(10, Math.ceil(params.text.length / 3));
    const ratePerMillion = modelToUse.includes('lite') ? 0.5 : 1.5;
    const estimatedCostUsd = Number(((estimatedTokens / 1_000_000) * ratePerMillion).toFixed(6));

    return {
      wavBuffer,
      modelUsed: modelToUse,
      estimatedTokens,
      estimatedCostUsd,
      fallbackWarningFa,
    };
  };

  try {
    return await runWithModel(primaryModel);
  } catch (err) {
    if (params.autoModel && fallbackModel !== primaryModel) {
      const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
      const canFallback =
        msg.includes('404') ||
        msg.includes('not_found') ||
        msg.includes('not found') ||
        msg.includes('unsupported') ||
        msg.includes('429') ||
        msg.includes('resource_exhausted') ||
        msg.includes('quota') ||
        msg.includes('503') ||
        msg.includes('unavailable');
      if (canFallback) {
        const reasonFa = msg.includes('429') || msg.includes('quota')
          ? `به دلیل محدودیت لحظه‌ای سهمیه مدل ${primaryModel}، خروجی با مدل پشتیبان ${fallbackModel} تولید شد.`
          : `مدل ${primaryModel} موقتاً در دسترس نبود؛ خروجی با مدل پشتیبان ${fallbackModel} تولید شد.`;
        return await runWithModel(fallbackModel, reasonFa);
      }
    }
    throw err;
  }
}

export async function synthesizeDualSpeakerNative(params: {
  turns: DialogueTurn[];
  pronunciationHints?: PronunciationHint[];
}): Promise<TtsSynthesisResult> {
  const audioAi = getAudioClient();
  const uniqueSpeakers = Array.from(
    new Map(params.turns.map((t) => [t.speakerLabel.trim(), t.voiceId])).entries()
  );

  if (uniqueSpeakers.length !== 2) {
    throw new Error('حالت بومی چندگوینده فقط دقیقاً با ۲ گوینده مجزا پشتیبانی می‌شود.');
  }

  const inputBlocks = params.turns.map((turn) => ({
    type: 'text' as const,
    text: `${turn.speakerLabel.trim()}: ${turn.text.trim()}`,
    annotations: [
      {
        type: 'speech_metadata' as const,
        speaker: turn.speakerLabel.trim(),
        style: buildStrictPronunciationStyle(
          turn.text,
          turn.stylePrompt?.trim() || 'Natural Iranian Persian dialogue',
          params.pronunciationHints
        ),
      },
    ],
  }));

  const interaction = await withRetry(
    () =>
      audioAi.interactions.create({
        model: 'gemini-3.8-flash-tts',
        input: inputBlocks,
        response_format: { type: 'audio' },
        generation_config: {
          seed: 42,
          speech_config: {
            speakers: uniqueSpeakers.map(([speaker, voice]) => ({
              speaker,
              voice,
            })),
          },
        },
        store: false,
      }),
    1
  );

  const base64Audio = interaction.output_audio?.data;
  if (!base64Audio) {
    throw new Error('فایل صوتی از مدل دیالوگ دوگوینده دریافت نشد.');
  }

  const totalChars = params.turns.reduce((acc, t) => acc + t.text.length, 0);
  const estimatedTokens = Math.max(20, Math.ceil(totalChars / 3));

  return {
    wavBuffer: Buffer.from(base64Audio, 'base64'),
    modelUsed: 'gemini-3.8-flash-tts',
    estimatedTokens,
    estimatedCostUsd: Number(((estimatedTokens / 1_000_000) * 1.5).toFixed(6)),
  };
}

export async function verifyPersianPronunciation(params: {
  wavBuffer: Buffer;
  expectedText: string;
  pronunciationHints?: PronunciationHint[];
}): Promise<PronunciationVerifyResult> {
  const audioAi = getAudioClient();
  const base64Audio = params.wavBuffer.toString('base64');
  const hintsSimple =
    params.pronunciationHints && params.pronunciationHints.length > 0
      ? params.pronunciationHints
          .slice(0, 20)
          .map((h) => `${h.spokenForm || h.original}${h.phoneticHint ? ` (${h.phoneticHint})` : ''}`)
          .join(', ')
      : '';

  const withTimeout = <T,>(promise: Promise<T>, ms: number, label: string): Promise<T> =>
    Promise.race([
      promise,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error(`${label} timeout after ${ms}ms`)), ms)
      ),
    ]);

  // Run transcription first (typically ~1s), then linguistic evaluation sequentially
  let transcript = '';
  try {
    const txRes = await withTimeout(
      audioAi.interactions.create({
        model: 'gemini-3.5-transcribe',
        input: [
          { type: 'audio', data: base64Audio, mime_type: 'audio/wav' },
          { type: 'text', text: 'Transcribe verbatim in Persian without correcting or adding words.' },
        ],
        store: false,
      }),
      20000,
      'transcribe'
    );
    transcript = (txRes.output_text || '').trim();
  } catch {
    transcript = '';
  }

  try {
    const evalRes = await withTimeout(
      audioAi.interactions.create({
        model: 'gemini-helium',
        generation_config: {
          thinking_level: 'low',
        },
        input: [
          { type: 'audio', data: base64Audio, mime_type: 'audio/wav' },
          {
            type: 'text',
            text: `Rate Iranian Persian pronunciation 1-10 for this expected text: "${params.expectedText}".${
              hintsSimple ? ` Key words: ${hintsSimple}.` : ''
            } Report ONLY objective findings as JSON with accuracyScore (1-10), missingWords, issues[{word,heardAs,expected,noteFa}], and short Persian summaryFa.`,
          },
        ],
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: {
            type: 'object',
            properties: {
              accuracyScore: { type: 'integer' },
              missingWords: { type: 'array', items: { type: 'string' } },
              issues: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    word: { type: 'string' },
                    heardAs: { type: 'string' },
                    expected: { type: 'string' },
                    noteFa: { type: 'string' },
                  },
                  required: ['word', 'heardAs', 'expected', 'noteFa'],
                },
              },
              summaryFa: { type: 'string' },
            },
            required: ['accuracyScore', 'missingWords', 'issues', 'summaryFa'],
          },
        },
        store: false,
      }),
      30000,
      'pronunciation_eval'
    );

    const parsed = JSON.parse((evalRes.output_text || '{}').trim()) as {
      accuracyScore?: number;
      missingWords?: string[];
      issues?: { word: string; heardAs: string; expected: string; noteFa: string }[];
      summaryFa?: string;
    };

    return {
      transcript,
      accuracyScore: typeof parsed.accuracyScore === 'number' ? parsed.accuracyScore : null,
      missingWords: Array.isArray(parsed.missingWords) ? parsed.missingWords : [],
      issues: Array.isArray(parsed.issues) ? parsed.issues : [],
      summaryFa: parsed.summaryFa || 'بررسی تلفظ انجام شد.',
    };
  } catch (err) {
    if (transcript) {
      return {
        transcript,
        accuracyScore: null,
        missingWords: [],
        issues: [],
        summaryFa: 'رونویسی واقعی صوت انجام شد؛ ارزیابی تفصیلی آوایی موقتاً با تأخیر مواجه شد.',
      };
    }
    throw err;
  }
}

export async function diacritizePersianText(
  text: string,
  domainHint = 'عمومی و استاندارد فارسی'
): Promise<{
  diacritizedText: string;
  items: DiacritizeDiffItem[];
  modelUsed: string;
}> {
  const ai = getClient();
  const modelId = 'gemini-4-hydrogen';

  const systemInstruction = `شما یک زبان‌شناس ارشد زبان فارسی معیار ایران و متخصص آواشناسی جغرافیایی (نام شهرها، شهرستان‌ها و روستاهای ایران) و موتورهای تبدیل متن به گفتار (TTS) هستید.
وظیفه شما اعراب‌گذاری دقیق و بدون خطای متن فارسی است تا موتور گفتار دقیقاً طبق همین اعراب‌ها بخواند.
قوانین بسیار مهم:
۱. به هیچ وجه واژه‌ها را تغییر ندهید، حذف نکنید، جایگزین نکنید یا ترتیب کلمات، اعداد، علائم سجاوندی و شکست خط‌ها (newline) را عوض نکنید.
۲. اگر کاربر قبلاً روی واژه‌ای اعراب گذاشته است، همان اعراب دستی کاربر را دقیقاً حفظ کنید و تغییرش ندهید مگر اینکه واضحاً اشتباه چاپی باشد.
۳. برای تمام اسامی شهرها، شهرستان‌ها، استان‌ها، روستاها و مناطق ایران حتماً تلفظ صحیح رسمی ایرانی را با اعراب کامل و بی‌ابهام ثبت کنید؛ مانند:
فَسا، جَهرُم، خِرامه، اِوَز (رسمی؛ محلی اَوَز)، خَفْر، لامِرد، اِستَهبان، اِقلید، کازِرون، مُهر، خُنج، گِراش، سِپیدان، مَمسَنی، کَوار، اَرسَنجان، مَرودَشت، بَوانات، سَروِستان، فَراشبَند، زَرقان، بِیضا، قیر و کارزین، نِی‌ریز، خُرَّم‌بید، مِیبُد، اَردَکان، بافق، جیرُفت، کَهنوج، رَفسَنجان، سیرجان، بِهبَهان، شوشتَر، دِزفول، اِیذه، مَسجِدسُلَیمان، بُجنورد، تُربَتِ حِیدَریّه، سَبزَوار، قُوچان، نِیشابور، مَریوان، سَنَندَج، سَقِّز، گُنبَدِ کاووس، گِناوه، بُرازجان، بَندَرعَبّاس، عَسَلُویه، لُردِگان، بُروجِن، بُروجِرد، خُرَّم‌آباد، اَلیگودَرز، نَهاوَند، مَلایر، خَلخال، اَردَبیل، مَراغه، آمُل، بابُل، تُنِکابُن، چالُوس، رامسَر، گُرگان، سِمنان، قَزوین، اَبهَر، کِرمانشاه، چابَهار، دِهلُران، خُور و بیابانَک.
۴. حرکات ضروری فارسی (فتحه‌ ـَ، کسره‌ ـِ، ضمه‌ ـُ، تشدید ـّ، کسره اضافه ـِ، تنوین، یا سکون در موارد مبهم) را روی هم‌نگاره‌ها (مُهر/مِهر، دَر/دُر، کَرم/کِرم، شَکر/شُکر، گُل/گِل)، اسامی خاص، واژگان تخصصی و کسره‌های اضافه قرار دهید.
۵. از اعراب‌گذاری افراطی روی تمام حروف ساده بی‌ابهام خودداری کنید.
۶. متن را به صورت آرایه‌ای از واژگان/بخش‌های دقیق به ترتیب متن اصلی برگردانید. اگر در متن خط جدید (\\n) وجود دارد، آن را دقیقاً در توکن مربوطه یا به صورت توکن "\\n" حفظ کنید. اگر واژه‌ای نیازی به تغییر ندارد changed را false بگذارید و suggested را دقیقاً برابر original بگذارید.`;

  const prompt = `زمینه متن: ${domainHint}
متن برای اعراب‌گذاری:
"""
${text}
"""`;

  let usedModel = modelId;
  const callTextModel = async (targetModel: string) =>
    ai.interactions.create({
      model: targetModel,
      system_instruction: systemInstruction,
      input: prompt,
      generation_config: {
        thinking_level: targetModel === 'gemini-4-hydrogen' ? 'low' : 'minimal',
      },
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema: {
          type: 'object',
          properties: {
            tokens: {
              type: 'array',
              description: 'آرایه ترتیبی توکن‌های متن با حفظ کامل نظم واژگان و علائم',
              items: {
                type: 'object',
                properties: {
                  original: { type: 'string' },
                  suggested: { type: 'string' },
                  changed: { type: 'boolean' },
                  confidence: {
                    type: 'string',
                    description: 'high یا medium یا low',
                  },
                  reasonFa: {
                    type: 'string',
                    description: 'توضیح کوتاه فارسی علت اعراب یا ابهام‌زدایی (در صورت تغییر)',
                  },
                },
                required: ['original', 'suggested', 'changed', 'confidence', 'reasonFa'],
              },
            },
          },
          required: ['tokens'],
        },
      },
      store: false,
    });

  let response;
  try {
    response = await Promise.race([
      callTextModel(modelId),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('primary_timeout')), 12000)
      ),
    ]);
  } catch {
    usedModel = 'gemini-helium';
    response = await withRetry(() => callTextModel(usedModel), 1);
  }

  const parsed = JSON.parse((response.output_text || '{"tokens":[]}').trim()) as {
    tokens: {
      original: string;
      suggested: string;
      changed: boolean;
      confidence: string;
      reasonFa: string;
    }[];
  };

  const items: DiacritizeDiffItem[] = (parsed.tokens || []).map((t, index) => {
    const conf =
      t.confidence === 'low' || t.confidence === 'medium' || t.confidence === 'high'
        ? t.confidence
        : 'high';
    const isChanged = Boolean(t.changed && t.suggested && t.suggested !== t.original);
    return {
      id: `tok-${index}`,
      index,
      original: t.original,
      suggested: isChanged ? t.suggested : t.original,
      reasonFa: t.reasonFa || (isChanged ? 'ابهام‌زدایی تلفظی' : ''),
      confidence: conf,
      changed: isChanged,
      status: isChanged ? 'pending' : 'accepted',
      finalText: isChanged ? t.suggested : t.original,
    };
  });

  const diacritizedText = joinDiacritizedTokens(items.map((i) => i.finalText));

  return {
    diacritizedText,
    items,
    modelUsed: usedModel,
  };
}

export async function suggestNarrationPauses(text: string): Promise<{
  suggestions: PauseSuggestion[];
  modelUsed: string;
}> {
  const ai = getClient();
  let modelId = 'gemini-4-hydrogen';

  const callPause = (targetModel: string) =>
    ai.interactions.create({
      model: targetModel,
      input: `برای متن فارسی زیر، حداکثر ۶ پیشنهاد سجاوندی یا مکث نفس‌گیری (ویرگول، مکث کوتاه با خط تیره یا شکست بند) برای گویندگی طبیعی پیشنهاد بده، بدون آنکه واژه‌ها را تغییر دهی:\n\n${text}`,
      generation_config: {
        thinking_level: targetModel === 'gemini-4-hydrogen' ? 'low' : 'minimal',
      },
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema: {
          type: 'object',
          properties: {
            suggestions: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  targetPhrase: { type: 'string' },
                  suggestedText: { type: 'string' },
                  reasonFa: { type: 'string' },
                },
                required: ['targetPhrase', 'suggestedText', 'reasonFa'],
              },
            },
          },
          required: ['suggestions'],
        },
      },
      store: false,
    });

  let response;
  try {
    response = await Promise.race([
      callPause(modelId),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('primary_timeout')), 8000)
      ),
    ]);
  } catch {
    modelId = 'gemini-helium';
    response = await withRetry(() => callPause(modelId), 1);
  }

  const parsed = JSON.parse((response.output_text || '{"suggestions":[]}').trim()) as {
    suggestions: { targetPhrase: string; suggestedText: string; reasonFa: string }[];
  };

  return {
    suggestions: (parsed.suggestions || []).map((s, idx) => ({
      id: `pause-${idx}`,
      targetPhrase: s.targetPhrase,
      suggestedText: s.suggestedText,
      reasonFa: s.reasonFa,
      applied: false,
    })),
    modelUsed: modelId,
  };
}
