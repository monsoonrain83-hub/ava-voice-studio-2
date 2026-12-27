import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Loader2,
  Play,
  RotateCcw,
  Scissors,
  Sparkles,
  Square,
  Wand2,
} from 'lucide-react';
import { SENTENCE_TONE_PRESETS } from '../data/catalog';
import { patchAudioSegment } from '../services/api';
import type { AudioArtifact, SegmentMarker } from '../types/studio';
import { formatTimecode } from '../utils/persianText';

interface SegmentToneEditorProps {
  artifact: AudioArtifact;
  allArtifacts?: AudioArtifact[];
  onPatchedArtifact: (next: AudioArtifact) => void;
  onSelectArtifact?: (target: AudioArtifact) => void;
  applyDictionary?: boolean;
}

export const SegmentToneEditor: React.FC<SegmentToneEditorProps> = ({
  artifact,
  allArtifacts,
  onPatchedArtifact,
  onSelectArtifact,
  applyDictionary = true,
}) => {
  const [mode, setMode] = useState<'sentence' | 'timerange'>('sentence');
  const [expandedIdx, setExpandedIdx] = useState<number | null>(0);
  const [draftTexts, setDraftTexts] = useState<Record<number, string>>({});
  const [draftTones, setDraftTones] = useState<Record<number, string>>({});
  const [draftSpeeds, setDraftSpeeds] = useState<Record<number, number>>({});
  const [patchingIdx, setPatchingIdx] = useState<number | null>(null);

  // Time-range (1-2 word) surgical patch state
  const [rangeStart, setRangeStart] = useState(0);
  const [rangeEnd, setRangeEnd] = useState(Math.min(2, artifact.durationSec || 2));
  const [rangeText, setRangeText] = useState('');
  const [rangeTone, setRangeTone] = useState('');
  const [rangeSpeed, setRangeSpeed] = useState<number>(artifact.appliedSpeedFactor || 1.0);
  const [patchingRange, setPatchingRange] = useState(false);

  const [playingId, setPlayingId] = useState<string | null>(null);
  const [errorFa, setErrorFa] = useState<string | null>(null);
  const [noticeFa, setNoticeFa] = useState<string | null>(null);

  const snippetAudioRef = useRef<HTMLAudioElement | null>(null);
  const stopAtRef = useRef<number | null>(null);

  const markers: SegmentMarker[] = useMemo(() => {
    if (artifact.segmentMarkers && artifact.segmentMarkers.length > 0) {
      return artifact.segmentMarkers;
    }
    const text = (artifact.fullText || artifact.textPreview || '').trim();
    if (!text) return [];
    const parts = text
      .split(/(?<=[.!?؟؛])\s+|\n+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const totalChars = Math.max(
      1,
      parts.reduce((acc, s) => acc + Math.max(1, s.replace(/\s/g, '').length), 0)
    );
    let cursor = 0;
    const dur = Math.max(0.2, artifact.durationSec || 0.2);
    return parts.map((p, idx) => {
      const share = Math.max(1, p.replace(/\s/g, '').length) / totalChars;
      const startSec = Number(cursor.toFixed(2));
      const endSec = Number(Math.min(dur, idx === parts.length - 1 ? dur : cursor + dur * share).toFixed(2));
      cursor = endSec;
      return {
        label: `جمله ${idx + 1}`,
        text: p,
        startSec,
        endSec,
        timingSource: 'full-clip' as const,
      };
    });
  }, [artifact.id, artifact.segmentMarkers, artifact.fullText, artifact.textPreview, artifact.durationSec]);

  useEffect(() => {
    const nextTexts: Record<number, string> = {};
    const nextTones: Record<number, string> = {};
    const nextSpeeds: Record<number, number> = {};
    const baseSpeed = artifact.appliedSpeedFactor || 1.0;
    markers.forEach((m, idx) => {
      nextTexts[idx] = m.text || '';
      nextTones[idx] = m.tonePrompt || '';
      nextSpeeds[idx] = baseSpeed;
    });
    setDraftTexts(nextTexts);
    setDraftTones(nextTones);
    setDraftSpeeds(nextSpeeds);
    setRangeSpeed(baseSpeed);
    setRangeStart(0);
    setRangeEnd(Math.min(2, Number((artifact.durationSec || 2).toFixed(2))));
    setPlayingId(null);
    if (snippetAudioRef.current) {
      snippetAudioRef.current.pause();
      snippetAudioRef.current.load();
    }
  }, [artifact.id, markers.length]);

  const stopSnippet = () => {
    if (snippetAudioRef.current) {
      snippetAudioRef.current.pause();
    }
    stopAtRef.current = null;
    setPlayingId(null);
  };

  const playSlice = async (idKey: string, startSec: number, endSec: number) => {
    const audio = snippetAudioRef.current;
    if (!audio) return;
    if (playingId === idKey) {
      stopSnippet();
      return;
    }
    try {
      stopAtRef.current = Math.max(startSec + 0.08, endSec);
      audio.currentTime = Math.max(0, startSec);
      setPlayingId(idKey);
      await audio.play();
    } catch {
      setPlayingId(null);
    }
  };

  const handlePatchSentence = async (idx: number) => {
    const text = (draftTexts[idx] || '').trim();
    if (!text) {
      setErrorFa('متن جمله نمی‌تواند خالی باشد.');
      return;
    }
    const tonePrompt = (draftTones[idx] || '').trim();
    const baseSpeed = artifact.appliedSpeedFactor || 1.0;
    const chosenSpeed = draftSpeeds[idx] ?? baseSpeed;
    const speedOverride = Math.abs(chosenSpeed - baseSpeed) >= 0.01 ? chosenSpeed : null;

    setPatchingIdx(idx);
    setErrorFa(null);
    setNoticeFa(null);
    stopSnippet();

    try {
      const res = await patchAudioSegment(artifact.id, {
        mode: 'sentence',
        segmentIndex: idx,
        newText: text,
        tonePrompt,
        speedOverride,
        applyDictionary,
      });
      onPatchedArtifact(res.artifact);
      setNoticeFa(
        res.strategyUsed === 'cached-segment'
          ? `فقط جمله ${idx + 1} بازتولید شد و با حفظ کامل کیفیت بقیه جملات جایگزین گردید (${res.replacedDurationSec} ثانیه).`
          : `فقط جمله ${idx + 1} بازتولید شد و به شکل هوشمند در جای خود قرار گرفت؛ بقیه صوت دست‌نخورده ماند.`
      );
    } catch (err) {
      setErrorFa(err instanceof Error ? err.message : 'خطا در ویرایش موضعی جمله.');
    } finally {
      setPatchingIdx(null);
    }
  };

  const handlePatchRange = async () => {
    const text = rangeText.trim();
    if (!text) {
      setErrorFa('کلمات یا عبارت جایگزین را وارد کنید.');
      return;
    }
    if (rangeEnd <= rangeStart + 0.05) {
      setErrorFa('زمان پایان باید بزرگ‌تر از زمان شروع باشد.');
      return;
    }
    const baseSpeed = artifact.appliedSpeedFactor || 1.0;
    const speedOverride = Math.abs(rangeSpeed - baseSpeed) >= 0.01 ? rangeSpeed : null;

    setPatchingRange(true);
    setErrorFa(null);
    setNoticeFa(null);
    stopSnippet();

    try {
      const res = await patchAudioSegment(artifact.id, {
        mode: 'timerange',
        startSec: rangeStart,
        endSec: rangeEnd,
        newText: text,
        tonePrompt: rangeTone.trim() || undefined,
        speedOverride,
        applyDictionary,
      });
      onPatchedArtifact(res.artifact);
      setNoticeFa(
        `بازه ${formatTimecode(rangeStart)} تا ${formatTimecode(rangeEnd)} با عبارت جدید جایگزین شد (${res.replacedDurationSec} ثانیه) و بقیه صدا بدون تغییر باقی ماند.`
      );
    } catch (err) {
      setErrorFa(err instanceof Error ? err.message : 'خطا در جایگزینی بازه زمانی.');
    } finally {
      setPatchingRange(false);
    }
  };

  const parentArtifact =
    artifact.parentId && allArtifacts
      ? allArtifacts.find((a) => a.id === artifact.parentId)
      : undefined;

  const allCached = markers.length > 0 && markers.every((m) => Boolean(m.segmentAudioId));

  if (markers.length === 0) return null;

  return (
    <section className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111827] p-4 sm:p-5 space-y-4">
      <audio
        ref={snippetAudioRef}
        src={`/api/audio/${encodeURIComponent(artifact.id)}`}
        onTimeUpdate={() => {
          const audio = snippetAudioRef.current;
          if (!audio || stopAtRef.current === null) return;
          if (audio.currentTime >= stopAtRef.current) {
            audio.pause();
            stopAtRef.current = null;
            setPlayingId(null);
          }
        }}
        onEnded={() => {
          stopAtRef.current = null;
          setPlayingId(null);
        }}
      />

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100 flex items-center gap-2">
            <Scissors className="w-4 h-4 text-teal-700 dark:text-teal-400" />
            <span>ویرایش موضعی کلمات، جملات و لحن</span>
          </h3>
          <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
            {allCached
              ? 'هر جمله فایل مستقل دارد؛ با تغییر متن یا پرامپت لحن، فقط همان جمله بازتولید می‌شود و کیفیت بقیه صوت کاملاً حفظ می‌گردد.'
              : 'می‌توانید فقط یک جمله یا بازه کوتاهی (مثلاً ۱–۲ کلمه) را اصلاح کنید یا لحن آن را با پرامپت تغییر دهید بدون اینکه کل صوت دوباره تولید شود.'}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {parentArtifact && onSelectArtifact && (
            <button
              type="button"
              onClick={() => onSelectArtifact(parentArtifact)}
              className="studio-focus inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-xs text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              <span>بازگشت به نسخه قبلی</span>
            </button>
          )}
          <div className="inline-flex rounded-lg bg-slate-100 dark:bg-slate-800 p-0.5 text-xs">
            <button
              type="button"
              onClick={() => setMode('sentence')}
              className={`px-2.5 py-1 rounded-md font-medium transition-colors ${
                mode === 'sentence'
                  ? 'bg-white dark:bg-slate-700 text-slate-900 dark:text-white shadow-xs'
                  : 'text-slate-600 dark:text-slate-400'
              }`}
            >
              جمله و لحن
            </button>
            <button
              type="button"
              onClick={() => setMode('timerange')}
              className={`px-2.5 py-1 rounded-md font-medium transition-colors ${
                mode === 'timerange'
                  ? 'bg-white dark:bg-slate-700 text-slate-900 dark:text-white shadow-xs'
                  : 'text-slate-600 dark:text-slate-400'
              }`}
            >
              تعویض چند کلمه (بازه زمانی)
            </button>
          </div>
        </div>
      </div>

      {errorFa && (
        <div className="rounded-lg border border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-950/40 p-2.5 text-xs text-red-700 dark:text-red-300">
          {errorFa}
        </div>
      )}

      {noticeFa && !errorFa && (
        <div className="rounded-lg border border-teal-200 dark:border-teal-900 bg-teal-50/70 dark:bg-teal-950/30 p-2.5 text-xs text-teal-800 dark:text-teal-300 flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          <span>{noticeFa}</span>
        </div>
      )}

      {mode === 'sentence' ? (
        <div className="space-y-2">
          {markers.map((seg, idx) => {
            const isExpanded = expandedIdx === idx;
            const textVal = draftTexts[idx] ?? seg.text ?? '';
            const toneVal = draftTones[idx] ?? seg.tonePrompt ?? '';
            const baseSpeed = artifact.appliedSpeedFactor || 1.0;
            const speedVal = draftSpeeds[idx] ?? baseSpeed;
            const isDirtyText = textVal.trim() !== (seg.text || '').trim();
            const isDirtyTone = toneVal.trim() !== (seg.tonePrompt || '').trim();
            const isDirtySpeed = Math.abs(speedVal - baseSpeed) >= 0.01;
            const isPlayingThis = playingId === `seg-${idx}`;

            return (
              <div
                key={`${seg.id || seg.label}-${idx}`}
                className={`rounded-lg border transition-colors ${
                  isExpanded
                    ? 'border-teal-600/50 dark:border-teal-500/50 bg-teal-50/20 dark:bg-teal-950/15'
                    : 'border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-900/40'
                }`}
              >
                <div className="flex items-center gap-2.5 p-2.5">
                  <button
                    type="button"
                    onClick={() => playSlice(`seg-${idx}`, seg.startSec, seg.endSec)}
                    title={isPlayingThis ? 'توقف' : 'پخش فقط همین جمله'}
                    className={`studio-focus w-8 h-8 rounded-lg flex items-center justify-center shrink-0 transition-colors ${
                      isPlayingThis
                        ? 'bg-teal-700 text-white'
                        : 'bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-700'
                    }`}
                  >
                    {isPlayingThis ? (
                      <Square className="w-3.5 h-3.5" />
                    ) : (
                      <Play className="w-3.5 h-3.5" />
                    )}
                  </button>

                  <button
                    type="button"
                    onClick={() => setExpandedIdx(isExpanded ? null : idx)}
                    className="flex-1 min-w-0 text-right flex items-center justify-between gap-2"
                  >
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-slate-500 dark:text-slate-400">
                        <span className="font-bold text-slate-700 dark:text-slate-200">
                          {seg.label}
                        </span>
                        <span dir="ltr" className="font-mono tabular-nums">
                          {formatTimecode(seg.startSec)}–{formatTimecode(seg.endSec)}
                        </span>
                        {seg.segmentAudioId && (
                          <span className="text-teal-700 dark:text-teal-400 font-medium">
                            · مستقل
                          </span>
                        )}
                        {seg.patched && (
                          <span className="text-amber-700 dark:text-amber-400 font-medium">
                            · ویرایش‌شده
                          </span>
                        )}
                        {seg.tonePrompt && (
                          <span className="text-indigo-600 dark:text-indigo-400 font-medium truncate max-w-[180px]">
                            · لحن: {seg.tonePrompt}
                          </span>
                        )}
                      </div>
                      <div className="text-xs text-slate-800 dark:text-slate-200 truncate mt-0.5">
                        {seg.text || '—'}
                      </div>
                    </div>
                    {isExpanded ? (
                      <ChevronUp className="w-4 h-4 text-slate-400 shrink-0" />
                    ) : (
                      <ChevronDown className="w-4 h-4 text-slate-400 shrink-0" />
                    )}
                  </button>
                </div>

                {isExpanded && (
                  <div className="px-3 pb-3 pt-1 border-t border-slate-200/70 dark:border-slate-800 space-y-3">
                    <div>
                      <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-400 mb-1">
                        متن جمله (برای اصلاح ۱–۲ کلمه یا افزودن اعراب مثل خِرامه / اِوَز):
                      </label>
                      <textarea
                        rows={2}
                        dir="rtl"
                        value={textVal}
                        onChange={(e) =>
                          setDraftTexts((prev) => ({ ...prev, [idx]: e.target.value }))
                        }
                        className="studio-focus w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#0B0F17] p-2.5 text-xs leading-6 text-slate-900 dark:text-slate-100"
                      />
                    </div>

                    <div className="space-y-1.5">
                      <label className="flex items-center gap-1.5 text-[11px] font-semibold text-slate-600 dark:text-slate-400">
                        <Sparkles className="w-3.5 h-3.5 text-teal-600 dark:text-teal-400" />
                        <span>پرامپت تغییر لحن این جمله (اختیاری):</span>
                      </label>
                      <input
                        type="text"
                        dir="rtl"
                        value={toneVal}
                        onChange={(e) =>
                          setDraftTones((prev) => ({ ...prev, [idx]: e.target.value }))
                        }
                        placeholder="مثلاً: آرام و شمرده بخوان، یا پرهیجان و با تأکید روی عدد بارش..."
                        className="studio-focus w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#0B0F17] px-3 py-1.5 text-xs text-slate-900 dark:text-slate-100"
                      />
                      <div className="flex flex-wrap gap-1.5 pt-0.5">
                        {SENTENCE_TONE_PRESETS.map((preset) => (
                          <button
                            key={preset.labelFa}
                            type="button"
                            onClick={() =>
                              setDraftTones((prev) => ({ ...prev, [idx]: preset.prompt }))
                            }
                            className="px-2 py-0.5 rounded-md text-[11px] border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-600 dark:text-slate-300 hover:border-teal-500 hover:text-teal-700 dark:hover:text-teal-300 transition-colors"
                          >
                            {preset.labelFa}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                      <div className="flex items-center gap-2 text-[11px] text-slate-600 dark:text-slate-400">
                        <span>سرعت همین جمله:</span>
                        <input
                          type="range"
                          min={0.75}
                          max={1.35}
                          step={0.05}
                          value={speedVal}
                          onChange={(e) =>
                            setDraftSpeeds((prev) => ({
                              ...prev,
                              [idx]: parseFloat(e.target.value),
                            }))
                          }
                          className="w-24 accent-teal-700"
                        />
                        <span dir="ltr" className="font-mono tabular-nums font-semibold">
                          {speedVal.toFixed(2)}x
                        </span>
                      </div>

                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => {
                            setMode('timerange');
                            setRangeStart(seg.startSec);
                            setRangeEnd(seg.endSec);
                            setRangeText(textVal);
                            setRangeTone(toneVal);
                          }}
                          className="text-[11px] text-slate-500 hover:text-teal-700 dark:hover:text-teal-400 underline"
                        >
                          تعویض بازه دقیق
                        </button>
                        <button
                          type="button"
                          disabled={patchingIdx !== null || !textVal.trim()}
                          onClick={() => handlePatchSentence(idx)}
                          className="studio-focus inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-bold bg-teal-700 hover:bg-teal-800 dark:bg-teal-600 dark:hover:bg-teal-500 text-white disabled:opacity-50"
                        >
                          {patchingIdx === idx ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <Wand2 className="w-3.5 h-3.5" />
                          )}
                          <span>
                            {isDirtyText || isDirtyTone || isDirtySpeed
                              ? 'اعمال تغییر فقط روی همین جمله'
                              : 'بازتولید فقط همین جمله'}
                          </span>
                        </button>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      ) : (
        <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-900/40 p-3.5 space-y-3">
          <p className="text-[11px] text-slate-600 dark:text-slate-400 leading-5">
            زمان شروع و پایان ۱–۲ کلمه‌ای را که اشتباه خوانده شده مشخص کنید، پیش‌نمایش را بشنوید، عبارت صحیح (با اعراب دقیق) و پرامپت لحن دلخواه را بنویسید و فقط همان بازه را جایگزین کنید.
          </p>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 items-end text-xs">
            <div>
              <label className="block text-[11px] font-semibold mb-1">شروع (ثانیه)</label>
              <input
                type="number"
                min={0}
                max={Math.max(0, artifact.durationSec - 0.1)}
                step={0.1}
                value={rangeStart}
                onChange={(e) => setRangeStart(Math.max(0, Number(e.target.value)))}
                className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#0B0F17] px-2.5 py-1.5 font-mono tabular-nums"
              />
            </div>
            <div>
              <label className="block text-[11px] font-semibold mb-1">پایان (ثانیه)</label>
              <input
                type="number"
                min={0.1}
                max={artifact.durationSec}
                step={0.1}
                value={rangeEnd}
                onChange={(e) => setRangeEnd(Math.min(artifact.durationSec, Number(e.target.value)))}
                className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#0B0F17] px-2.5 py-1.5 font-mono tabular-nums"
              />
            </div>
            <div>
              <label className="block text-[11px] font-semibold mb-1">سرعت عبارت</label>
              <input
                type="number"
                min={0.75}
                max={1.35}
                step={0.05}
                value={rangeSpeed}
                onChange={(e) => setRangeSpeed(Number(e.target.value) || 1.0)}
                className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#0B0F17] px-2.5 py-1.5 font-mono tabular-nums"
              />
            </div>
            <button
              type="button"
              onClick={() => playSlice('range-preview', rangeStart, rangeEnd)}
              className="studio-focus inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs font-medium hover:bg-slate-100 dark:hover:bg-slate-700"
            >
              {playingId === 'range-preview' ? (
                <>
                  <Square className="w-3.5 h-3.5" />
                  <span>توقف</span>
                </>
              ) : (
                <>
                  <Play className="w-3.5 h-3.5" />
                  <span>شنیدن این بازه</span>
                </>
              )}
            </button>
          </div>

          <div className="flex flex-wrap gap-1.5">
            {markers.map((m, idx) => (
              <button
                key={`fill-${idx}`}
                type="button"
                onClick={() => {
                  setRangeStart(m.startSec);
                  setRangeEnd(m.endSec);
                  setRangeText(m.text || '');
                  setRangeTone(m.tonePrompt || '');
                }}
                className="px-2 py-0.5 rounded-md text-[11px] bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:border-teal-500"
              >
                {m.label} ({formatTimecode(m.startSec)})
              </button>
            ))}
          </div>

          <div>
            <label className="block text-[11px] font-semibold mb-1">
              کلمه یا عبارت جایگزین (با اعراب دقیق):
            </label>
            <input
              type="text"
              dir="rtl"
              value={rangeText}
              onChange={(e) => setRangeText(e.target.value)}
              placeholder="مثلاً: اِستَهبان یا خِرامه..."
              className="studio-focus w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#0B0F17] px-3 py-2 text-xs text-slate-900 dark:text-slate-100"
            />
          </div>

          <div className="space-y-1.5">
            <label className="block text-[11px] font-semibold">پرامپت لحن این بازه (اختیاری):</label>
            <input
              type="text"
              dir="rtl"
              value={rangeTone}
              onChange={(e) => setRangeTone(e.target.value)}
              placeholder="مثلاً: شمرده، دقیق و هم‌لحن با جملات اطراف..."
              className="studio-focus w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#0B0F17] px-3 py-1.5 text-xs text-slate-900 dark:text-slate-100"
            />
            <div className="flex flex-wrap gap-1.5">
              {SENTENCE_TONE_PRESETS.slice(0, 6).map((preset) => (
                <button
                  key={preset.labelFa}
                  type="button"
                  onClick={() => setRangeTone(preset.prompt)}
                  className="px-2 py-0.5 rounded-md text-[11px] border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-600 dark:text-slate-300 hover:border-teal-500"
                >
                  {preset.labelFa}
                </button>
              ))}
            </div>
          </div>

          <div className="flex justify-end">
            <button
              type="button"
              disabled={patchingRange || !rangeText.trim()}
              onClick={handlePatchRange}
              className="studio-focus inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-teal-700 hover:bg-teal-800 text-white text-xs font-bold disabled:opacity-50"
            >
              {patchingRange ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Wand2 className="w-3.5 h-3.5" />
              )}
              <span>جایگزینی فقط همین بازه</span>
            </button>
          </div>
        </div>
      )}
    </section>
  );
};
