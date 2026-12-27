import fs from 'fs';
import path from 'path';
import express from 'express';
import multer from 'multer';
import { REAL_PREBUILT_VOICES, SPEAKING_STYLES, VOICE_PERSONAS } from '../src/data/catalog.ts';
import type {
  AudioArtifact,
  AudioEditOperations,
  DictionaryEntry,
  DialogueTurn,
  ExportOptions,
  RealVoiceId,
  SegmentMarker,
  SentenceDirection,
  SpeechControlsConfig,
  StudioProject,
  SubtitleExportOptions,
  VoiceTemplate,
} from '../src/types/studio.ts';
import { applyPronunciationDictionary } from '../src/utils/persianText.ts';
import {
  buildCuesFromArtifact,
  formatCuesToSrt,
  formatCuesToVtt,
} from '../src/utils/subtitles.ts';
import {
  buildSubtitleMarkersFromAudio,
  checkFfmpegAvailable,
  exportAudio,
  getWaveformPeaks,
  measureLoudness,
  probeAudio,
  processAudioEdit,
  rescaleSegmentMarkers,
  spliceReplacementAudio,
  stitchAudioFiles,
} from './audio.ts';
import { parseUploadedDocument } from './documents.ts';
import {
  diacritizePersianText,
  discoverModels,
  isApiKeyConfigured,
  suggestNarrationPauses,
  synthesizeDualSpeakerNative,
  synthesizeSingleSpeaker,
  translateGeminiError,
  verifyPersianPronunciation,
} from './gemini.ts';
import {
  buildEffectiveStylePrompt,
  buildSentenceStylePrompt,
  cancelJob,
  createAndStartJob,
  getJob,
  listAllJobs,
  resumeJob,
} from './jobs.ts';
import {
  TMP_DIR,
  appendHistory,
  ensureStorageDirs,
  getArtifactMeta,
  getAudioPath,
  getPreviewAudioPath,
  listArtifacts,
  listDictionary,
  listHistory,
  listProjects,
  listTemplates,
  newId,
  sanitizeId,
  saveArtifactMeta,
  saveDictionary,
  saveProjects,
  saveTemplates,
} from './storage.ts';

const ALLOWED_DOC_EXTS = new Set(['.txt', '.md', '.srt', '.docx', '.pdf']);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (!ALLOWED_DOC_EXTS.has(ext)) {
      cb(new Error('فرمت فایل مجاز نیست. فرمت‌های پشتیبانی‌شده: TXT، MD، SRT، DOCX، PDF'));
      return;
    }
    cb(null, true);
  },
});

export function createApiRouter() {
  ensureStorageDirs();
  const router = express.Router();

  router.get('/health', async (_req, res) => {
    const ffmpegOk = await checkFfmpegAvailable();
    res.json({
      ok: true,
      apiKeyConfigured: isApiKeyConfigured(),
      ffmpegAvailable: ffmpegOk,
      timestamp: new Date().toISOString(),
    });
  });

  router.get('/models', async (req, res) => {
    const force = req.query.refresh === '1';
    const data = await discoverModels(force);
    res.json(data);
  });

  // Linguistic Diacritization
  router.post('/linguistic/diacritize', async (req, res) => {
    try {
      const text = String(req.body?.text || '').trim();
      const domainHint = String(req.body?.domainHint || 'عمومی و استاندارد فارسی');
      if (!text) {
        res.status(400).json({ errorFa: 'متن برای اعراب‌گذاری خالی است.' });
        return;
      }
      if (text.length > 6000) {
        res.status(400).json({
          errorFa: 'طول متن ارسالی برای یک مرحله اعراب‌گذاری بیش از ۶۰۰۰ نویسه است. لطفاً متن را بخش‌بخش یا به صورت متن انتخاب‌شده پردازش کنید.',
        });
        return;
      }
      const result = await diacritizePersianText(text, domainHint);
      res.json(result);
    } catch (err) {
      res.status(500).json({ errorFa: translateGeminiError(err) });
    }
  });

  router.post('/linguistic/pause-suggestions', async (req, res) => {
    try {
      const text = String(req.body?.text || '').trim();
      if (!text) {
        res.status(400).json({ errorFa: 'متن برای تحلیل مکث خالی است.' });
        return;
      }
      const result = await suggestNarrationPauses(text.slice(0, 4000));
      res.json(result);
    } catch (err) {
      res.status(500).json({ errorFa: translateGeminiError(err) });
    }
  });

  // Document Import
  router.post('/documents/import', (req, res) => {
    upload.single('file')(req, res, async (uploadErr) => {
      if (uploadErr) {
        res.status(400).json({ errorFa: uploadErr.message || 'خطا در بارگذاری فایل.' });
        return;
      }
      if (!req.file) {
        res.status(400).json({ errorFa: 'فایلی انتخاب نشده است.' });
        return;
      }
      try {
        const parsed = await parseUploadedDocument(req.file.buffer, req.file.originalname);
        res.json(parsed);
      } catch (err) {
        res.status(400).json({
          errorFa: err instanceof Error ? err.message : 'خطا در خواندن محتوای فایل.',
        });
      }
    });
  });

  // Real Voice Preview (cached on disk once generated)
  router.post('/tts/preview-voice', async (req, res) => {
    try {
      const voiceId = String(req.body?.voiceId || 'Kore') as RealVoiceId;
      const validVoices = REAL_PREBUILT_VOICES.map((v) => v.id);
      if (!validVoices.includes(voiceId)) {
        res.status(400).json({ errorFa: 'شناسه صدای انتخاب‌شده معتبر نیست.' });
        return;
      }
      const sampleText = String(
        req.body?.sampleText ||
          'سلام، این یک نمونه واقعی از صدای آوا استودیو برای آزمایش کیفیت و لحن گویندگی به زبان فارسی است.'
      ).trim();
      const stylePrompt = String(
        req.body?.stylePrompt || 'Clear, natural Iranian Persian voice sample.'
      ).trim();

      const customPreview = Boolean(req.body?.sampleText || req.body?.stylePrompt);
      const previewPath = getPreviewAudioPath(voiceId);

      if (!customPreview && fs.existsSync(previewPath)) {
        const probe = await probeAudio(previewPath);
        const peaks = await getWaveformPeaks(previewPath, 64);
        res.json({
          audioUrl: `/api/audio/preview/${voiceId}`,
          voiceId,
          durationSec: probe.durationSec,
          waveformPeaks: peaks,
          cached: true,
        });
        return;
      }

      const requestedModel = req.body?.modelId ? String(req.body.modelId) : undefined;
      const pronunciationHints = Array.isArray(req.body?.pronunciationHints)
        ? req.body.pronunciationHints
        : undefined;
      const previewModel =
        requestedModel || (pronunciationHints?.length ? 'gemini-3.8-flash-tts' : 'gemini-3.8-flash-lite-tts');

      const synth = await synthesizeSingleSpeaker({
        modelId: previewModel,
        autoModel: true,
        text: sampleText.slice(0, 400),
        voiceId,
        stylePrompt,
        pronunciationHints,
      });

      if (!customPreview) {
        fs.writeFileSync(previewPath, synth.wavBuffer);
        const probe = await probeAudio(previewPath);
        const peaks = await getWaveformPeaks(previewPath, 64);
        res.json({
          audioUrl: `/api/audio/preview/${voiceId}`,
          voiceId,
          durationSec: probe.durationSec,
          waveformPeaks: peaks,
          cached: false,
        });
        return;
      }

      const tempAudioId = newId('prev');
      const tempAudioPath = getAudioPath(tempAudioId);
      fs.writeFileSync(tempAudioPath, synth.wavBuffer);
      const probe = await probeAudio(tempAudioPath);
      const peaks = await getWaveformPeaks(tempAudioPath, 64);
      res.json({
        audioUrl: `/api/audio/${tempAudioId}`,
        voiceId,
        durationSec: probe.durationSec,
        waveformPeaks: peaks,
        cached: false,
      });
    } catch (err) {
      res.status(500).json({ errorFa: translateGeminiError(err) });
    }
  });

  // Single-speaker synthesis (supports fast single-shot OR per-sentence cached tone-directed mode)
  router.post('/tts/generate', async (req, res) => {
    try {
      const text = String(req.body?.text || '').trim();
      const title = String(req.body?.title || 'خروجی استودیو').trim();
      const controls = req.body?.controls as SpeechControlsConfig;
      const applyDictionary = req.body?.applyDictionary !== false;
      const requestedSegmentMode = Boolean(req.body?.segmentMode);
      const rawSentenceDirections = Array.isArray(req.body?.sentenceDirections)
        ? (req.body.sentenceDirections as SentenceDirection[])
            .map((s) => ({
              text: String(s?.text || '').trim(),
              tonePrompt: String(s?.tonePrompt || '').trim() || undefined,
            }))
            .filter((s) => s.text.length > 0)
        : [];

      if (!text && rawSentenceDirections.length === 0) {
        res.status(400).json({ errorFa: 'متن برای تولید گفتار نمی‌تواند خالی باشد.' });
        return;
      }
      if (!controls || !controls.voiceId) {
        res.status(400).json({ errorFa: 'تنظیمات گوینده ارسال نشده است.' });
        return;
      }

      const dict = applyDictionary ? listDictionary() : [];
      const hasCustomSentenceTone = rawSentenceDirections.some((s) => Boolean(s.tonePrompt));
      const useSegmentMode = requestedSegmentMode || hasCustomSentenceTone;

      const persona = VOICE_PERSONAS.find((p) => p.id === controls.personaId);
      const style = SPEAKING_STYLES.find((s) => s.id === controls.styleId);
      const speedFactor = Math.max(0.65, Math.min(1.5, controls.speedMultiplier || 1.0));
      const sentencePauseMs = Math.max(0, Math.min(2000, controls.sentencePauseMs ?? 280));

      if (useSegmentMode) {
        const sentences: SentenceDirection[] =
          rawSentenceDirections.length > 0
            ? rawSentenceDirections
            : text
                .split(/(?<=[.!?؟؛])\s+|\n+/)
                .map((s) => s.trim())
                .filter(Boolean)
                .map((s) => ({ text: s }));

        if (sentences.length === 0) {
          res.status(400).json({ errorFa: 'هیچ جمله‌ای برای تولید یافت نشد.' });
          return;
        }

        const audioId = newId('audio');
        const finalPath = getAudioPath(audioId);
        const stitchedRaw = path.join(TMP_DIR, `${audioId}-stitched.wav`);
        const segPaths: string[] = [];
        const segmentMarkers: SegmentMarker[] = [];
        const allAppliedRules: { original: string; spokenForm: string; count: number }[] = [];
        let totalHintsCount = 0;
        let totalTokens = 0;
        let totalCostUsd = 0;
        let modelUsed = controls.modelId || 'gemini-3.8-flash-tts';
        let fallbackWarningFa: string | undefined;
        let cursor = 0;
        const pauseSecRaw = sentencePauseMs / 1000;

        for (let i = 0; i < sentences.length; i++) {
          const item = sentences[i];
          const applied = applyDictionary
            ? applyPronunciationDictionary(item.text, dict)
            : { speechReadyText: item.text, appliedRules: [], pronunciationHints: [] };
          allAppliedRules.push(...applied.appliedRules);
          totalHintsCount += applied.pronunciationHints.length;

          const effectiveStyle = buildSentenceStylePrompt(controls, item.tonePrompt);
          const synth = await synthesizeSingleSpeaker({
            modelId: controls.modelId || 'gemini-3.8-flash-tts',
            autoModel: controls.autoModel !== false,
            text: applied.speechReadyText,
            voiceId: controls.voiceId,
            stylePrompt: effectiveStyle,
            pronunciationHints: applied.pronunciationHints,
          });

          const segId = newId('seg');
          const segPath = getAudioPath(segId);
          fs.writeFileSync(segPath, synth.wavBuffer);
          const segProbe = await probeAudio(segPath);
          const segDurAdjusted = segProbe.durationSec / speedFactor;
          const startSec = Number(cursor.toFixed(2));
          const endSec = Number((cursor + segDurAdjusted).toFixed(2));
          cursor = endSec + (i < sentences.length - 1 ? pauseSecRaw / speedFactor : 0);

          segPaths.push(segPath);
          segmentMarkers.push({
            id: segId,
            label: `جمله ${i + 1}`,
            text: item.text,
            tonePrompt: item.tonePrompt,
            segmentAudioId: segId,
            startSec,
            endSec,
            timingSource: 'sentence-probed',
          });

          modelUsed = synth.modelUsed;
          totalTokens += synth.estimatedTokens;
          totalCostUsd += synth.estimatedCostUsd;
          if (synth.fallbackWarningFa) fallbackWarningFa = synth.fallbackWarningFa;
        }

        await stitchAudioFiles(
          segPaths,
          stitchedRaw,
          sentencePauseMs,
          20,
          Boolean(controls.normalizeLoudness)
        );

        const needsPost =
          Math.abs(speedFactor - 1) >= 0.01 ||
          Math.abs(controls.outputGainDb || 0) >= 0.1 ||
          Boolean(controls.normalizeLoudness);

        if (needsPost) {
          await processAudioEdit(stitchedRaw, finalPath, {
            speed: speedFactor,
            volumeDb: controls.outputGainDb || 0,
            normalizeLufs: controls.normalizeLoudness ? (controls.targetLufs || -16) : null,
            peakLimitDb: -1.0,
          });
          if (fs.existsSync(stitchedRaw)) fs.unlinkSync(stitchedRaw);
        } else {
          fs.renameSync(stitchedRaw, finalPath);
        }

        const probe = await probeAudio(finalPath);
        const loudness = await measureLoudness(finalPath);
        const waveformPeaks = await getWaveformPeaks(finalPath, 160);
        const fullText = sentences.map((s) => s.text).join('\n');

        const artifact: AudioArtifact = {
          id: audioId,
          title,
          modelUsed,
          voiceId: controls.voiceId,
          personaNameFa: persona?.displayNameFa || controls.voiceId,
          styleNameFa: style?.nameFa || 'سفارشی',
          durationSec: probe.durationSec,
          sampleRate: probe.sampleRate,
          channels: probe.channels,
          sizeBytes: probe.sizeBytes,
          waveformPeaks,
          loudness,
          createdAt: new Date().toISOString(),
          textPreview: fullText.slice(0, 140),
          fullText,
          segmentMarkers,
          controlsSnapshot: controls,
          appliedSpeedFactor: speedFactor,
          sentencePauseMs,
          estimatedTokens: totalTokens,
          estimatedCostUsd: Number(totalCostUsd.toFixed(6)),
          fallbackWarningFa,
        };

        saveArtifactMeta(artifact);
        appendHistory({
          id: newId('hist'),
          audioId,
          projectTitle: title,
          modelUsed,
          voiceId: controls.voiceId,
          personaNameFa: artifact.personaNameFa,
          styleNameFa: artifact.styleNameFa,
          durationSec: probe.durationSec,
          charCount: fullText.length,
          estimatedCostUsd: artifact.estimatedCostUsd || 0,
          createdAt: artifact.createdAt,
          textSnippet: artifact.textPreview,
        });

        res.json({
          artifact,
          speechReadyText: fullText,
          appliedRules: allAppliedRules,
          pronunciationHintsCount: totalHintsCount,
          segmentModeUsed: true,
        });
        return;
      }

      // Fast single-shot path
      let speechText = text;
      let appliedRules: { original: string; spokenForm: string; count: number }[] = [];
      let pronunciationHints: ReturnType<typeof applyPronunciationDictionary>['pronunciationHints'] = [];
      if (applyDictionary) {
        const applied = applyPronunciationDictionary(text, dict);
        speechText = applied.speechReadyText;
        appliedRules = applied.appliedRules;
        pronunciationHints = applied.pronunciationHints;
      }

      const stylePrompt = buildEffectiveStylePrompt(controls);
      const synth = await synthesizeSingleSpeaker({
        modelId: controls.modelId || 'gemini-3.8-flash-tts',
        autoModel: controls.autoModel !== false,
        text: speechText,
        voiceId: controls.voiceId,
        stylePrompt,
        pronunciationHints,
      });

      const audioId = newId('audio');
      const rawTmp = path.join(TMP_DIR, `${audioId}-raw.wav`);
      const finalPath = getAudioPath(audioId);
      fs.writeFileSync(rawTmp, synth.wavBuffer);

      const needsPost =
        Math.abs(speedFactor - 1) >= 0.01 ||
        Math.abs(controls.outputGainDb || 0) >= 0.1 ||
        Boolean(controls.normalizeLoudness);

      if (needsPost) {
        await processAudioEdit(rawTmp, finalPath, {
          speed: speedFactor,
          volumeDb: controls.outputGainDb || 0,
          normalizeLufs: controls.normalizeLoudness ? (controls.targetLufs || -16) : null,
          peakLimitDb: -1.0,
        });
        if (fs.existsSync(rawTmp)) fs.unlinkSync(rawTmp);
      } else {
        fs.renameSync(rawTmp, finalPath);
      }

      const probe = await probeAudio(finalPath);
      const loudness = await measureLoudness(finalPath);
      const waveformPeaks = await getWaveformPeaks(finalPath, 160);
      const segmentMarkers = await buildSubtitleMarkersFromAudio(finalPath, text, probe.durationSec);

      const artifact: AudioArtifact = {
        id: audioId,
        title,
        modelUsed: synth.modelUsed,
        voiceId: controls.voiceId,
        personaNameFa: persona?.displayNameFa || controls.voiceId,
        styleNameFa: style?.nameFa || 'سفارشی',
        durationSec: probe.durationSec,
        sampleRate: probe.sampleRate,
        channels: probe.channels,
        sizeBytes: probe.sizeBytes,
        waveformPeaks,
        loudness,
        createdAt: new Date().toISOString(),
        textPreview: text.slice(0, 140),
        fullText: text,
        segmentMarkers: segmentMarkers.length > 0 ? segmentMarkers : undefined,
        controlsSnapshot: controls,
        appliedSpeedFactor: speedFactor,
        sentencePauseMs,
        estimatedTokens: synth.estimatedTokens,
        estimatedCostUsd: synth.estimatedCostUsd,
        fallbackWarningFa: synth.fallbackWarningFa,
      };

      saveArtifactMeta(artifact);
      appendHistory({
        id: newId('hist'),
        audioId,
        projectTitle: title,
        modelUsed: synth.modelUsed,
        voiceId: controls.voiceId,
        personaNameFa: artifact.personaNameFa,
        styleNameFa: artifact.styleNameFa,
        durationSec: probe.durationSec,
        charCount: text.length,
        estimatedCostUsd: synth.estimatedCostUsd,
        createdAt: artifact.createdAt,
        textSnippet: artifact.textPreview,
      });

      res.json({
        artifact,
        speechReadyText: speechText,
        appliedRules,
        pronunciationHintsCount: pronunciationHints.length,
        segmentModeUsed: false,
      });
    } catch (err) {
      res.status(500).json({ errorFa: translateGeminiError(err) });
    }
  });

  // Surgical Post-Generation Patching (replace a single sentence or time range / 1-2 words, or change its tone)
  router.post('/audio/:id/patch-segment', async (req, res) => {
    const tempFiles: string[] = [];
    try {
      const sourceId = sanitizeId(req.params.id);
      const sourcePath = getAudioPath(sourceId);
      const parentMeta = getArtifactMeta(sourceId);
      if (!fs.existsSync(sourcePath) || !parentMeta) {
        res.status(404).json({ errorFa: 'فایل صوتی مبدأ یافت نشد.' });
        return;
      }

      const mode = req.body?.mode === 'timerange' ? 'timerange' : 'sentence';
      const newText = String(req.body?.newText || '').trim();
      const tonePrompt = String(req.body?.tonePrompt || '').trim() || undefined;
      const applyDictionary = req.body?.applyDictionary !== false;
      const speedOverride =
        typeof req.body?.speedOverride === 'number' && Number.isFinite(req.body.speedOverride)
          ? Math.max(0.65, Math.min(1.5, req.body.speedOverride))
          : null;

      if (!newText) {
        res.status(400).json({ errorFa: 'متن جایگزین نمی‌تواند خالی باشد.' });
        return;
      }

      const baseControls: SpeechControlsConfig = parentMeta.controlsSnapshot || {
        modelId:
          parentMeta.modelUsed && parentMeta.modelUsed.startsWith('gemini-')
            ? parentMeta.modelUsed
            : 'gemini-3.8-flash-tts',
        autoModel: true,
        voiceId: parentMeta.voiceId || 'Orus',
        personaId:
          VOICE_PERSONAS.find((p) => p.displayNameFa === parentMeta.personaNameFa)?.id || 'nima',
        styleId:
          SPEAKING_STYLES.find((s) => s.nameFa === parentMeta.styleNameFa)?.id || 'daily-weather-tv',
        customStylePrompt: '',
        speedMultiplier: parentMeta.appliedSpeedFactor || 1.0,
        sentencePauseMs: parentMeta.sentencePauseMs ?? 300,
        paragraphPauseMs: 450,
        emotionalIntensity: 'medium',
        expressiveness: 'balanced',
        outputGainDb: 0,
        normalizeLoudness: true,
        targetLufs: parentMeta.loudness?.integratedLufs ?? -16,
        punctuationSensitivity: 'natural',
      };

      const baseSpeed = parentMeta.appliedSpeedFactor || baseControls.speedMultiplier || 1.0;
      const targetSpeed = speedOverride ?? baseSpeed;
      const targetLufs = parentMeta.loudness?.integratedLufs ?? baseControls.targetLufs ?? -16;
      const sentencePauseMs = Math.max(0, Math.min(2000, parentMeta.sentencePauseMs ?? baseControls.sentencePauseMs ?? 300));

      const dict = applyDictionary ? listDictionary() : [];
      const applied = applyDictionary
        ? applyPronunciationDictionary(newText, dict)
        : { speechReadyText: newText, appliedRules: [], pronunciationHints: [] };

      const effectiveStyle = buildSentenceStylePrompt(baseControls, tonePrompt);
      const synth = await synthesizeSingleSpeaker({
        modelId: baseControls.modelId || 'gemini-3.8-flash-tts',
        autoModel: baseControls.autoModel !== false,
        text: applied.speechReadyText,
        voiceId: parentMeta.voiceId || baseControls.voiceId,
        stylePrompt: effectiveStyle,
        pronunciationHints: applied.pronunciationHints,
      });

      const newAudioId = newId('patch');
      const outputPath = getAudioPath(newAudioId);

      // Prepare markers list
      const existingMarkers: SegmentMarker[] = parentMeta.segmentMarkers?.length
        ? parentMeta.segmentMarkers.map((m) => ({ ...m }))
        : await buildSubtitleMarkersFromAudio(
            sourcePath,
            parentMeta.fullText || parentMeta.textPreview || '',
            parentMeta.durationSec
          );

      if (mode === 'sentence') {
        const segIdx = Number(req.body?.segmentIndex);
        if (!Number.isInteger(segIdx) || segIdx < 0 || segIdx >= existingMarkers.length) {
          res.status(400).json({ errorFa: 'شماره جمله انتخاب‌شده معتبر نیست.' });
          return;
        }

        // Lossless cached-segment path when every segment has an existing raw WAV on disk
        const allCached = existingMarkers.every(
          (m) => m.segmentAudioId && fs.existsSync(getAudioPath(m.segmentAudioId))
        );

        if (allCached) {
          const newSegId = newId('seg');
          const newSegPath = getAudioPath(newSegId);
          const rawSegTmp = path.join(TMP_DIR, `${newSegId}-raw.wav`);
          tempFiles.push(rawSegTmp);
          fs.writeFileSync(rawSegTmp, synth.wavBuffer);

          // If user requested a speed override ONLY for this sentence, bake relative ratio into the cached clip
          const relativeRatio = speedOverride ? speedOverride / Math.max(0.5, baseSpeed) : 1.0;
          if (Math.abs(relativeRatio - 1.0) >= 0.01) {
            await processAudioEdit(rawSegTmp, newSegPath, {
              speed: relativeRatio,
            });
            if (fs.existsSync(rawSegTmp)) fs.unlinkSync(rawSegTmp);
          } else {
            fs.renameSync(rawSegTmp, newSegPath);
          }

          const updatedMarkers: SegmentMarker[] = existingMarkers.map((m, idx) =>
            idx === segIdx
              ? {
                  ...m,
                  id: newSegId,
                  text: newText,
                  tonePrompt: tonePrompt !== undefined ? tonePrompt : m.tonePrompt,
                  segmentAudioId: newSegId,
                  patched: true,
                  timingSource: 'patched',
                }
              : m
          );

          const segPaths = updatedMarkers.map((m) => getAudioPath(m.segmentAudioId!));
          const stitchedRaw = path.join(TMP_DIR, `${newAudioId}-stitched.wav`);
          tempFiles.push(stitchedRaw);

          await stitchAudioFiles(
            segPaths,
            stitchedRaw,
            sentencePauseMs,
            20,
            Boolean(baseControls.normalizeLoudness)
          );

          const needsPost =
            Math.abs(baseSpeed - 1) >= 0.01 ||
            Math.abs(baseControls.outputGainDb || 0) >= 0.1 ||
            Boolean(baseControls.normalizeLoudness);

          if (needsPost) {
            await processAudioEdit(stitchedRaw, outputPath, {
              speed: baseSpeed,
              volumeDb: baseControls.outputGainDb || 0,
              normalizeLufs: baseControls.normalizeLoudness ? targetLufs : null,
              peakLimitDb: -1.0,
            });
            if (fs.existsSync(stitchedRaw)) fs.unlinkSync(stitchedRaw);
          } else {
            fs.renameSync(stitchedRaw, outputPath);
          }

          // Recompute exact timestamps from cached segment probes
          let cursor = 0;
          let replacedDurationSec = 0;
          const pauseSecAdj = (sentencePauseMs / 1000) / baseSpeed;
          for (let i = 0; i < updatedMarkers.length; i++) {
            const p = await probeAudio(segPaths[i]);
            const durAdj = p.durationSec / baseSpeed;
            if (i === segIdx) replacedDurationSec = durAdj;
            updatedMarkers[i] = {
              ...updatedMarkers[i],
              startSec: Number(cursor.toFixed(2)),
              endSec: Number((cursor + durAdj).toFixed(2)),
            };
            cursor += durAdj + (i < updatedMarkers.length - 1 ? pauseSecAdj : 0);
          }

          const finalProbe = await probeAudio(outputPath);
          const loudness = await measureLoudness(outputPath);
          const waveformPeaks = await getWaveformPeaks(outputPath, 160);
          const updatedFullText = updatedMarkers.map((m) => m.text || '').filter(Boolean).join('\n');

          const artifact: AudioArtifact = {
            ...parentMeta,
            id: newAudioId,
            parentId: parentMeta.id,
            title: parentMeta.title.includes('(ویرایش موضعی)')
              ? parentMeta.title
              : `${parentMeta.title} (ویرایش موضعی)`,
            durationSec: finalProbe.durationSec,
            sampleRate: finalProbe.sampleRate,
            channels: finalProbe.channels,
            sizeBytes: finalProbe.sizeBytes,
            waveformPeaks,
            loudness,
            createdAt: new Date().toISOString(),
            textPreview: updatedFullText.slice(0, 140),
            fullText: updatedFullText,
            segmentMarkers: updatedMarkers,
            controlsSnapshot: baseControls,
            appliedSpeedFactor: baseSpeed,
            sentencePauseMs,
            isEdited: true,
            fallbackWarningFa: synth.fallbackWarningFa,
          };

          saveArtifactMeta(artifact);
          res.json({
            artifact,
            replacedDurationSec: Number(replacedDurationSec.toFixed(2)),
            strategyUsed: 'cached-segment',
          });
          return;
        }

        // Fallback: Smart silence-snapped splice into single-shot audio
        const targetMarker = existingMarkers[segIdx];
        const rawRep = path.join(TMP_DIR, `${newAudioId}-rep-raw.wav`);
        const procRep = path.join(TMP_DIR, `${newAudioId}-rep-proc.wav`);
        tempFiles.push(rawRep, procRep);
        fs.writeFileSync(rawRep, synth.wavBuffer);

        await processAudioEdit(rawRep, procRep, {
          speed: targetSpeed,
          volumeDb: baseControls.outputGainDb || 0,
          normalizeLufs: baseControls.normalizeLoudness ? targetLufs : null,
          peakLimitDb: -1.0,
        });

        const spliceRes = await spliceReplacementAudio({
          sourcePath,
          startSec: targetMarker.startSec,
          endSec: targetMarker.endSec,
          replacementPath: procRep,
          outputPath,
          fadeMs: 20,
          snapToSilence: true,
        });

        const oldSpan = Math.max(0.05, spliceRes.safeEndSec - spliceRes.safeStartSec);
        const delta = spliceRes.replacementDurSec - oldSpan;
        const updatedMarkers: SegmentMarker[] = existingMarkers.map((m, idx) => {
          if (idx === segIdx) {
            return {
              ...m,
              text: newText,
              tonePrompt: tonePrompt !== undefined ? tonePrompt : m.tonePrompt,
              patched: true,
              timingSource: 'patched',
              startSec: Number(spliceRes.safeStartSec.toFixed(2)),
              endSec: Number((spliceRes.safeStartSec + spliceRes.replacementDurSec).toFixed(2)),
            };
          }
          if (idx > segIdx) {
            return {
              ...m,
              startSec: Number(Math.max(0, m.startSec + delta).toFixed(2)),
              endSec: Number(Math.max(0.1, m.endSec + delta).toFixed(2)),
            };
          }
          return m;
        });

        const finalProbe = await probeAudio(outputPath);
        const loudness = await measureLoudness(outputPath);
        const waveformPeaks = await getWaveformPeaks(outputPath, 160);
        const updatedFullText = updatedMarkers.map((m) => m.text || '').filter(Boolean).join('\n');

        const artifact: AudioArtifact = {
          ...parentMeta,
          id: newAudioId,
          parentId: parentMeta.id,
          title: parentMeta.title.includes('(ویرایش موضعی)')
            ? parentMeta.title
            : `${parentMeta.title} (ویرایش موضعی)`,
          durationSec: finalProbe.durationSec,
          sampleRate: finalProbe.sampleRate,
          channels: finalProbe.channels,
          sizeBytes: finalProbe.sizeBytes,
          waveformPeaks,
          loudness,
          createdAt: new Date().toISOString(),
          textPreview: updatedFullText.slice(0, 140),
          fullText: updatedFullText,
          segmentMarkers: updatedMarkers,
          controlsSnapshot: baseControls,
          appliedSpeedFactor: baseSpeed,
          sentencePauseMs,
          isEdited: true,
          fallbackWarningFa: synth.fallbackWarningFa,
        };

        saveArtifactMeta(artifact);
        res.json({
          artifact,
          replacedDurationSec: Number(spliceRes.replacementDurSec.toFixed(2)),
          strategyUsed: 'smart-splice',
        });
        return;
      }

      // Time-range surgical replacement (1-2 words / arbitrary [startSec .. endSec])
      const startSec = Math.max(0, Number(req.body?.startSec) || 0);
      const endSec = Math.min(parentMeta.durationSec, Number(req.body?.endSec) || parentMeta.durationSec);
      if (endSec <= startSec + 0.05) {
        res.status(400).json({ errorFa: 'بازه زمانی انتخاب‌شده برای جایگزینی بسیار کوتاه یا نامعتبر است.' });
        return;
      }

      const rawRep = path.join(TMP_DIR, `${newAudioId}-tr-raw.wav`);
      const procRep = path.join(TMP_DIR, `${newAudioId}-tr-proc.wav`);
      tempFiles.push(rawRep, procRep);
      fs.writeFileSync(rawRep, synth.wavBuffer);

      await processAudioEdit(rawRep, procRep, {
        speed: targetSpeed,
        volumeDb: baseControls.outputGainDb || 0,
        normalizeLufs: baseControls.normalizeLoudness ? targetLufs : null,
        peakLimitDb: -1.0,
      });

      const spliceRes = await spliceReplacementAudio({
        sourcePath,
        startSec,
        endSec,
        replacementPath: procRep,
        outputPath,
        fadeMs: 18,
        snapToSilence: false,
      });

      const oldSpan = Math.max(0.05, spliceRes.safeEndSec - spliceRes.safeStartSec);
      const delta = spliceRes.replacementDurSec - oldSpan;
      const adjustedMarkers: SegmentMarker[] = existingMarkers.map((m) => {
        if (m.endSec <= spliceRes.safeStartSec) return m;
        if (m.startSec >= spliceRes.safeEndSec) {
          return {
            ...m,
            startSec: Number(Math.max(0, m.startSec + delta).toFixed(2)),
            endSec: Number(Math.max(0.1, m.endSec + delta).toFixed(2)),
          };
        }
        return {
          ...m,
          patched: true,
          tonePrompt: tonePrompt || m.tonePrompt,
          segmentAudioId: undefined, // range-spliced audio now diverges from raw sentence cache
          endSec: Number(Math.max(m.startSec + 0.1, m.endSec + delta).toFixed(2)),
        };
      });

      const finalProbe = await probeAudio(outputPath);
      const loudness = await measureLoudness(outputPath);
      const waveformPeaks = await getWaveformPeaks(outputPath, 160);

      const artifact: AudioArtifact = {
        ...parentMeta,
        id: newAudioId,
        parentId: parentMeta.id,
        title: parentMeta.title.includes('(ویرایش موضعی)')
          ? parentMeta.title
          : `${parentMeta.title} (ویرایش موضعی)`,
        durationSec: finalProbe.durationSec,
        sampleRate: finalProbe.sampleRate,
        channels: finalProbe.channels,
        sizeBytes: finalProbe.sizeBytes,
        waveformPeaks,
        loudness,
        createdAt: new Date().toISOString(),
        segmentMarkers: adjustedMarkers,
        controlsSnapshot: baseControls,
        appliedSpeedFactor: baseSpeed,
        sentencePauseMs,
        isEdited: true,
        fallbackWarningFa: synth.fallbackWarningFa,
      };

      saveArtifactMeta(artifact);
      res.json({
        artifact,
        replacedDurationSec: Number(spliceRes.replacementDurSec.toFixed(2)),
        strategyUsed: 'smart-splice',
      });
    } catch (err) {
      res.status(500).json({ errorFa: translateGeminiError(err) });
    } finally {
      for (const f of tempFiles) {
        try {
          if (fs.existsSync(f)) fs.unlinkSync(f);
        } catch {
          // ignore
        }
      }
    }
  });

  // Multi-speaker Dialogue Synthesis
  router.post('/tts/multi-speaker', async (req, res) => {
    try {
      const title = String(req.body?.title || 'گفتگوی چندگوینده').trim();
      const turns = (req.body?.turns || []) as DialogueTurn[];
      const mode = String(req.body?.mode || 'auto'); // 'native' | 'segmented' | 'auto'
      const normalizeLoudness = req.body?.normalizeLoudness !== false;

      if (!Array.isArray(turns) || turns.length === 0) {
        res.status(400).json({ errorFa: 'حداقل یک نوبت گفتگو برای تولید صوت لازم است.' });
        return;
      }

      const dict = listDictionary();
      const validTurns = turns.filter((t) => t.text && t.text.trim());
      const processedTurns = validTurns.map((t) => {
        const applied = applyPronunciationDictionary(t.text.trim(), dict);
        return {
          ...t,
          displayText: t.text.trim(),
          text: applied.speechReadyText,
          pronunciationHints: applied.pronunciationHints,
        };
      });
      const allTurnHints = processedTurns.flatMap((t) => t.pronunciationHints);

      if (processedTurns.length === 0) {
        res.status(400).json({ errorFa: 'متن نوبت‌های گفتگو خالی است.' });
        return;
      }

      const uniqueSpeakers = new Set(processedTurns.map((t) => t.speakerLabel.trim()));
      const canUseNative = uniqueSpeakers.size === 2 && processedTurns.length <= 16;

      const audioId = newId('multi');
      const finalPath = getAudioPath(audioId);
      let modelUsed = 'gemini-3.8-flash-tts';
      let estimatedTokens = 0;
      let estimatedCostUsd = 0;
      let segmentMarkers: SegmentMarker[] = [];
      let synthesisModeUsed: 'native-dual' | 'segmented-stitch' = 'segmented-stitch';

      if ((mode === 'native' || mode === 'auto') && canUseNative) {
        try {
          const nativeRes = await synthesizeDualSpeakerNative({
            turns: processedTurns,
            pronunciationHints: allTurnHints,
          });
          const rawTmp = path.join(TMP_DIR, `${audioId}-native.wav`);
          fs.writeFileSync(rawTmp, nativeRes.wavBuffer);
          if (normalizeLoudness) {
            await processAudioEdit(rawTmp, finalPath, { normalizeLufs: -16, peakLimitDb: -1.0 });
            fs.unlinkSync(rawTmp);
          } else {
            fs.renameSync(rawTmp, finalPath);
          }
          modelUsed = nativeRes.modelUsed;
          estimatedTokens = nativeRes.estimatedTokens;
          estimatedCostUsd = nativeRes.estimatedCostUsd;
          synthesisModeUsed = 'native-dual';
        } catch (nativeErr) {
          if (mode === 'native') {
            throw nativeErr;
          }
          // Fall back to segmented ordered synthesis
        }
      }

      if (synthesisModeUsed === 'segmented-stitch') {
        const segmentPaths: string[] = [];
        const tempIds: string[] = [];
        let cursor = 0;
        const avgPauseMs = Math.round(
          processedTurns.reduce((a, t) => a + (t.pauseAfterMs || 280), 0) / processedTurns.length
        );

        try {
          for (const turn of processedTurns) {
            const single = await synthesizeSingleSpeaker({
              modelId: 'gemini-3.8-flash-tts',
              autoModel: true,
              text: turn.text,
              voiceId: turn.voiceId,
              stylePrompt: turn.stylePrompt || 'Natural Iranian Persian dialogue.',
              pronunciationHints: turn.pronunciationHints,
            });
            const segId = newId('turn');
            const segPath = getAudioPath(segId);
            fs.writeFileSync(segPath, single.wavBuffer);
            const segProbe = await probeAudio(segPath);
            segmentMarkers.push({
              label: turn.speakerLabel,
              speaker: turn.speakerLabel,
              text: `${turn.speakerLabel}: ${turn.displayText}`,
              startSec: Number(cursor.toFixed(2)),
              endSec: Number((cursor + segProbe.durationSec).toFixed(2)),
              timingSource: 'turn-probed',
            });
            cursor += segProbe.durationSec + avgPauseMs / 1000;
            segmentPaths.push(segPath);
            tempIds.push(segPath);
            estimatedTokens += single.estimatedTokens;
            estimatedCostUsd += single.estimatedCostUsd;
            modelUsed = single.modelUsed;
          }

          await stitchAudioFiles(segmentPaths, finalPath, avgPauseMs, 20, normalizeLoudness);
        } finally {
          for (const p of tempIds) {
            try {
              if (fs.existsSync(p)) fs.unlinkSync(p);
            } catch {
              // ignore
            }
          }
        }
      }

      const probe = await probeAudio(finalPath);
      const loudness = await measureLoudness(finalPath);
      const waveformPeaks = await getWaveformPeaks(finalPath, 160);
      const fullDialogueText = processedTurns
        .map((t) => `${t.speakerLabel}: ${t.displayText}`)
        .join('\n');

      if (synthesisModeUsed === 'native-dual' && segmentMarkers.length === 0) {
        segmentMarkers = await buildSubtitleMarkersFromAudio(
          finalPath,
          fullDialogueText,
          probe.durationSec
        );
      }

      const artifact: AudioArtifact = {
        id: audioId,
        title,
        modelUsed,
        voiceId: processedTurns[0].voiceId,
        personaNameFa: Array.from(uniqueSpeakers).join(' و '),
        styleNameFa:
          synthesisModeUsed === 'native-dual' ? 'دیالوگ دوگوینده بومی' : 'دیالوگ چندبخشی مونتاژشده',
        durationSec: probe.durationSec,
        sampleRate: probe.sampleRate,
        channels: probe.channels,
        sizeBytes: probe.sizeBytes,
        waveformPeaks,
        loudness,
        segmentMarkers: segmentMarkers.length ? segmentMarkers : undefined,
        createdAt: new Date().toISOString(),
        textPreview: processedTurns.map((t) => `${t.speakerLabel}: ${t.displayText}`).join(' | ').slice(0, 140),
        fullText: fullDialogueText,
        estimatedTokens,
        estimatedCostUsd: Number(estimatedCostUsd.toFixed(6)),
      };

      saveArtifactMeta(artifact);
      appendHistory({
        id: newId('hist'),
        audioId,
        projectTitle: title,
        modelUsed,
        voiceId: artifact.voiceId,
        personaNameFa: artifact.personaNameFa,
        styleNameFa: artifact.styleNameFa,
        durationSec: probe.durationSec,
        charCount: processedTurns.reduce((a, t) => a + t.text.length, 0),
        estimatedCostUsd: artifact.estimatedCostUsd || 0,
        createdAt: artifact.createdAt,
        textSnippet: artifact.textPreview,
      });

      res.json({ artifact, synthesisModeUsed });
    } catch (err) {
      res.status(500).json({ errorFa: translateGeminiError(err) });
    }
  });

  // Long-text Chunked Job Queue & Target Duration
  router.get('/jobs', (_req, res) => {
    res.json({ jobs: listAllJobs() });
  });

  router.post('/jobs', (req, res) => {
    try {
      const job = createAndStartJob({
        title: String(req.body?.title || 'پردازش متن طولانی'),
        text: String(req.body?.text || ''),
        controls: req.body?.controls as SpeechControlsConfig,
        maxCharsPerChunk: Number(req.body?.maxCharsPerChunk || 1000),
        targetDurationSec:
          typeof req.body?.targetDurationSec === 'number' ? req.body.targetDurationSec : null,
        tolerancePercent: Number(req.body?.tolerancePercent || 5),
        autoTimeStretch: Boolean(req.body?.autoTimeStretch),
      });
      res.json({ job });
    } catch (err) {
      res.status(400).json({
        errorFa: err instanceof Error ? err.message : 'خطا در ایجاد صف پردازش.',
      });
    }
  });

  router.get('/jobs/:id', (req, res) => {
    const job = getJob(req.params.id);
    if (!job) {
      res.status(404).json({ errorFa: 'کار پردازشی موردنظر یافت نشد.' });
      return;
    }
    res.json({ job, artifact: job.finalAudioId ? getArtifactMeta(job.finalAudioId) : undefined });
  });

  router.post('/jobs/:id/cancel', (req, res) => {
    const job = cancelJob(req.params.id);
    if (!job) {
      res.status(404).json({ errorFa: 'کار پردازشی موردنظر یافت نشد.' });
      return;
    }
    res.json({ job });
  });

  router.post('/jobs/:id/resume', (req, res) => {
    const job = resumeJob(req.params.id);
    if (!job) {
      res.status(404).json({ errorFa: 'کار پردازشی موردنظر یافت نشد.' });
      return;
    }
    res.json({ job });
  });

  // Audio Streaming, Non-Destructive Processing & Export
  router.get('/audio/preview/:voiceId', (req, res) => {
    try {
      const voiceId = sanitizeId(req.params.voiceId);
      const filePath = getPreviewAudioPath(voiceId);
      if (!fs.existsSync(filePath)) {
        res.status(404).json({ errorFa: 'فایل پیش‌نمایش صوتی موجود نیست.' });
        return;
      }
      res.type('audio/wav').sendFile(filePath);
    } catch {
      res.status(400).json({ errorFa: 'شناسه پیش‌نمایش نامعتبر است.' });
    }
  });

  router.get('/audio/:id', (req, res) => {
    try {
      const id = sanitizeId(req.params.id);
      const filePath = getAudioPath(id);
      if (!fs.existsSync(filePath)) {
        res.status(404).json({ errorFa: 'فایل صوتی یافت نشد.' });
        return;
      }
      res.type('audio/wav').sendFile(filePath);
    } catch {
      res.status(400).json({ errorFa: 'شناسه فایل صوتی نامعتبر است.' });
    }
  });

  router.get('/artifacts', (_req, res) => {
    res.json({ artifacts: listArtifacts() });
  });

  router.post('/audio/:id/process', async (req, res) => {
    try {
      const sourceId = sanitizeId(req.params.id);
      const sourcePath = getAudioPath(sourceId);
      if (!fs.existsSync(sourcePath)) {
        res.status(404).json({ errorFa: 'فایل صوتی مبدأ یافت نشد.' });
        return;
      }
      const ops = (req.body?.operations || {}) as AudioEditOperations;
      const newAudioId = newId('edit');
      const outputPath = getAudioPath(newAudioId);

      await processAudioEdit(sourcePath, outputPath, ops);

      const probe = await probeAudio(outputPath);
      const loudness = await measureLoudness(outputPath);
      const waveformPeaks = await getWaveformPeaks(outputPath, 160);
      const parentMeta = getArtifactMeta(sourceId);
      const fullText = parentMeta?.fullText || parentMeta?.textPreview || '';

      let segmentMarkers = rescaleSegmentMarkers(parentMeta?.segmentMarkers, probe.durationSec, ops);
      if (ops.removeLongSilences && fullText) {
        segmentMarkers = await buildSubtitleMarkersFromAudio(outputPath, fullText, probe.durationSec);
      } else if (!segmentMarkers && fullText) {
        segmentMarkers = await buildSubtitleMarkersFromAudio(outputPath, fullText, probe.durationSec);
      }

      const artifact: AudioArtifact = {
        id: newAudioId,
        parentId: parentMeta?.parentId || sourceId,
        title: `${parentMeta?.title || 'فایل صوتی'} (ویرایش‌شده)`,
        modelUsed: parentMeta?.modelUsed || 'ffmpeg-post',
        voiceId: parentMeta?.voiceId || 'Kore',
        personaNameFa: parentMeta?.personaNameFa || 'استودیو',
        styleNameFa: parentMeta?.styleNameFa || 'ویرایش‌شده',
        durationSec: probe.durationSec,
        sampleRate: probe.sampleRate,
        channels: probe.channels,
        sizeBytes: probe.sizeBytes,
        waveformPeaks,
        loudness,
        createdAt: new Date().toISOString(),
        textPreview: parentMeta?.textPreview || '',
        fullText: parentMeta?.fullText,
        segmentMarkers,
        isEdited: true,
      };

      saveArtifactMeta(artifact);
      res.json({ artifact });
    } catch (err) {
      res.status(500).json({
        errorFa: `خطا در پردازش صوت: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  });

  router.post('/audio/merge', async (req, res) => {
    try {
      const audioIds = (req.body?.audioIds || []) as string[];
      const pauseMs = Number(req.body?.pauseMs ?? 300);
      const title = String(req.body?.title || 'فایل صوتی ادغام‌شده');

      if (!Array.isArray(audioIds) || audioIds.length < 2) {
        res.status(400).json({ errorFa: 'حداقل دو فایل صوتی برای ادغام لازم است.' });
        return;
      }
      const cleanIds = audioIds.map((id) => sanitizeId(id));
      const paths = cleanIds.map((id) => {
        const p = getAudioPath(id);
        if (!fs.existsSync(p)) throw new Error('یکی از فایل‌های صوتی انتخاب‌شده یافت نشد.');
        return p;
      });

      const mergedId = newId('merge');
      const outputPath = getAudioPath(mergedId);
      await stitchAudioFiles(paths, outputPath, pauseMs, 25, true);

      const probe = await probeAudio(outputPath);
      const loudness = await measureLoudness(outputPath);
      const waveformPeaks = await getWaveformPeaks(outputPath, 160);

      // Combine segmentMarkers and fullText from merged pieces
      const mergedMarkers: SegmentMarker[] = [];
      const mergedTextParts: string[] = [];
      let cursor = 0;
      const pauseSec = Math.max(0, pauseMs) / 1000;
      for (let i = 0; i < cleanIds.length; i++) {
        const pieceProbe = await probeAudio(paths[i]);
        const pieceMeta = getArtifactMeta(cleanIds[i]);
        const pieceText = pieceMeta?.fullText || pieceMeta?.textPreview || pieceMeta?.title || `قطعه ${i + 1}`;
        mergedTextParts.push(pieceText);

        if (pieceMeta?.segmentMarkers?.length) {
          for (const m of pieceMeta.segmentMarkers) {
            mergedMarkers.push({
              ...m,
              startSec: Number((cursor + m.startSec).toFixed(2)),
              endSec: Number((cursor + m.endSec).toFixed(2)),
            });
          }
        } else {
          mergedMarkers.push({
            label: pieceMeta?.title || `قطعه ${i + 1}`,
            text: pieceText,
            startSec: Number(cursor.toFixed(2)),
            endSec: Number((cursor + pieceProbe.durationSec).toFixed(2)),
            timingSource: 'chunk-probed',
          });
        }
        cursor += pieceProbe.durationSec + (i < cleanIds.length - 1 ? pauseSec : 0);
      }

      const artifact: AudioArtifact = {
        id: mergedId,
        title,
        modelUsed: 'ffmpeg-merge',
        voiceId: 'Kore',
        personaNameFa: 'ترکیب چندگانه',
        styleNameFa: 'مونتاژ',
        durationSec: probe.durationSec,
        sampleRate: probe.sampleRate,
        channels: probe.channels,
        sizeBytes: probe.sizeBytes,
        waveformPeaks,
        loudness,
        createdAt: new Date().toISOString(),
        textPreview: `${audioIds.length} قطعه صوتی ادغام‌شده`,
        fullText: mergedTextParts.join('\n\n'),
        segmentMarkers: mergedMarkers.length > 0 ? mergedMarkers : undefined,
        isEdited: true,
      };

      saveArtifactMeta(artifact);
      res.json({ artifact });
    } catch (err) {
      res.status(500).json({
        errorFa: err instanceof Error ? err.message : 'خطا در ادغام فایل‌های صوتی.',
      });
    }
  });

  router.post('/audio/:id/export', async (req, res) => {
    let tempExportPath: string | null = null;
    try {
      const id = sanitizeId(req.params.id);
      const sourcePath = getAudioPath(id);
      if (!fs.existsSync(sourcePath)) {
        res.status(404).json({ errorFa: 'فایل صوتی برای خروجی یافت نشد.' });
        return;
      }

      const opts = (req.body || {}) as ExportOptions;
      const safeBaseName =
        (opts.filename || 'ava-studio-output')
          .replace(/[^\u0600-\u06FFa-zA-Z0-9_-]+/g, '_')
          .slice(0, 64) || 'ava-studio-output';

      const exportId = newId('exp');
      const ext = opts.format || 'mp3';
      tempExportPath = path.join(TMP_DIR, `${exportId}.${ext}`);

      const { mimeType, extension } = await exportAudio(sourcePath, tempExportPath, {
        format: opts.format || 'mp3',
        mp3BitrateKbps: opts.mp3BitrateKbps || 192,
        sampleRate: opts.sampleRate || 24000,
        channels: opts.channels || 1,
        filename: safeBaseName,
        titleMeta: opts.titleMeta,
        artistMeta: opts.artistMeta || 'AVA STUDIO',
      });

      const fileBuf = fs.readFileSync(tempExportPath);
      res.setHeader('Content-Type', mimeType);
      res.setHeader(
        'Content-Disposition',
        `attachment; filename*=UTF-8''${encodeURIComponent(`${safeBaseName}.${extension}`)}`
      );
      res.send(fileBuf);
    } catch (err) {
      res.status(500).json({
        errorFa: `خطا در رمزگذاری و خروجی صوت: ${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      if (tempExportPath && fs.existsSync(tempExportPath)) {
        try {
          fs.unlinkSync(tempExportPath);
        } catch {
          // ignore
        }
      }
    }
  });

  router.post('/audio/:id/export-srt', async (req, res) => {
    try {
      const id = sanitizeId(req.params.id);
      const sourcePath = getAudioPath(id);
      if (!fs.existsSync(sourcePath)) {
        res.status(404).json({ errorFa: 'فایل صوتی برای تولید زیرنویس یافت نشد.' });
        return;
      }

      const opts = (req.body || {}) as Partial<SubtitleExportOptions>;
      const format = opts.format === 'vtt' ? 'vtt' : 'srt';
      const safeBaseName =
        (opts.filename || 'ava-studio-subtitles')
          .replace(/[^\u0600-\u06FFa-zA-Z0-9_-]+/g, '_')
          .slice(0, 64) || 'ava-studio-subtitles';

      let artifact = getArtifactMeta(id);
      if (!artifact) {
        const probe = await probeAudio(sourcePath);
        artifact = {
          id,
          title: safeBaseName,
          modelUsed: 'audio',
          voiceId: 'Kore',
          personaNameFa: 'استودیو',
          styleNameFa: 'سفارشی',
          durationSec: probe.durationSec,
          sampleRate: probe.sampleRate,
          channels: probe.channels,
          sizeBytes: probe.sizeBytes,
          waveformPeaks: [],
          createdAt: new Date().toISOString(),
          textPreview: safeBaseName,
        };
      } else if ((!artifact.segmentMarkers || artifact.segmentMarkers.length === 0) && (artifact.fullText || artifact.textPreview)) {
        const markers = await buildSubtitleMarkersFromAudio(
          sourcePath,
          artifact.fullText || artifact.textPreview,
          artifact.durationSec
        );
        if (markers.length > 0) {
          artifact = { ...artifact, segmentMarkers: markers };
        }
      }

      const cues =
        Array.isArray(opts.cues) && opts.cues.length > 0
          ? opts.cues
          : buildCuesFromArtifact(artifact, {
              includeSpeaker: opts.includeSpeaker ?? true,
              maxCharsPerLine: opts.maxCharsPerLine ?? 42,
              maxLinesPerCue: opts.maxLinesPerCue ?? 2,
            });

      const content =
        format === 'vtt'
          ? formatCuesToVtt(cues, {
              maxCharsPerLine: opts.maxCharsPerLine ?? 42,
              maxLinesPerCue: opts.maxLinesPerCue ?? 2,
            })
          : formatCuesToSrt(cues, {
              utf8Bom: opts.utf8Bom !== false,
              maxCharsPerLine: opts.maxCharsPerLine ?? 42,
              maxLinesPerCue: opts.maxLinesPerCue ?? 2,
            });

      res.setHeader(
        'Content-Type',
        format === 'vtt' ? 'text/vtt; charset=utf-8' : 'application/x-subrip; charset=utf-8'
      );
      res.setHeader(
        'Content-Disposition',
        `attachment; filename*=UTF-8''${encodeURIComponent(`${safeBaseName}.${format}`)}`
      );
      res.send(Buffer.from(content, 'utf-8'));
    } catch (err) {
      res.status(500).json({
        errorFa: `خطا در تولید فایل زیرنویس: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  });

  // Real audio pronunciation inspection using Gemini 3.5 Transcribe + Gemini Helium
  router.post('/audio/:id/verify-pronunciation', async (req, res) => {
    try {
      const id = sanitizeId(req.params.id);
      const sourcePath = getAudioPath(id);
      if (!fs.existsSync(sourcePath)) {
        res.status(404).json({ errorFa: 'فایل صوتی برای بررسی یافت نشد.' });
        return;
      }
      const artifact = getArtifactMeta(id);
      const expectedText = String(
        req.body?.expectedText || artifact?.fullText || artifact?.textPreview || ''
      ).trim();
      if (!expectedText) {
        res.status(400).json({ errorFa: 'متن مرجع برای مقایسه تلفظ در دسترس نیست.' });
        return;
      }
      const dict = listDictionary();
      const { speechReadyText, pronunciationHints } = applyPronunciationDictionary(
        expectedText,
        dict
      );
      const wavBuffer = fs.readFileSync(sourcePath);
      const report = await verifyPersianPronunciation({
        wavBuffer,
        expectedText: speechReadyText,
        pronunciationHints,
      });
      res.json(report);
    } catch (err) {
      res.status(500).json({ errorFa: translateGeminiError(err) });
    }
  });

  // Projects CRUD
  router.get('/projects', (_req, res) => {
    res.json({ projects: listProjects() });
  });

  router.post('/projects', (req, res) => {
    const incoming = req.body as StudioProject;
    const projects = listProjects();
    const now = new Date().toISOString();
    const project: StudioProject = {
      ...incoming,
      id: incoming.id ? sanitizeId(incoming.id) : newId('proj'),
      createdAt: incoming.createdAt || now,
      updatedAt: now,
    };
    const next = [project, ...projects.filter((p) => p.id !== project.id)];
    saveProjects(next);
    res.json({ project, projects: next });
  });

  router.delete('/projects/:id', (req, res) => {
    try {
      const id = sanitizeId(req.params.id);
      const next = listProjects().filter((p) => p.id !== id);
      saveProjects(next);
      res.json({ projects: next });
    } catch {
      res.status(400).json({ errorFa: 'شناسه پروژه معتبر نیست.' });
    }
  });

  // Dictionary CRUD
  router.get('/dictionary', (_req, res) => {
    res.json({ entries: listDictionary() });
  });

  router.put('/dictionary', (req, res) => {
    const entries = req.body?.entries as DictionaryEntry[];
    if (!Array.isArray(entries)) {
      res.status(400).json({ errorFa: 'فهرست واژه‌نامه نامعتبر است.' });
      return;
    }
    const saved = saveDictionary(entries);
    res.json({ entries: saved });
  });

  // Templates CRUD
  router.get('/templates', (_req, res) => {
    res.json({ templates: listTemplates() });
  });

  router.post('/templates', (req, res) => {
    const tpl = req.body as VoiceTemplate;
    const current = listTemplates();
    const savedTpl: VoiceTemplate = {
      ...tpl,
      id: tpl.id ? sanitizeId(tpl.id) : newId('tpl'),
      createdAt: tpl.createdAt || new Date().toISOString(),
    };
    const next = [savedTpl, ...current.filter((t) => t.id !== savedTpl.id)];
    saveTemplates(next);
    res.json({ templates: next });
  });

  router.delete('/templates/:id', (req, res) => {
    try {
      const id = sanitizeId(req.params.id);
      const next = listTemplates().filter((t) => t.id !== id);
      saveTemplates(next);
      res.json({ templates: next });
    } catch {
      res.status(400).json({ errorFa: 'شناسه الگو نامعتبر است.' });
    }
  });

  // History
  router.get('/history', (_req, res) => {
    res.json({ history: listHistory() });
  });

  return router;
}
