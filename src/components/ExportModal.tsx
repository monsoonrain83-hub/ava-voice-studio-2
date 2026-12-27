import React, { useEffect, useMemo, useState } from 'react';
import { Download, FileText, Info, RotateCcw, Volume2, X } from 'lucide-react';
import { downloadExportedAudio, downloadExportedSubtitle } from '../services/api';
import type { AudioArtifact, ExportFormat, ExportOptions, SrtCue } from '../types/studio';
import {
  buildCuesFromArtifact,
  describeTimingSourceFa,
  toSrtTimestamp,
} from '../utils/subtitles';

interface ExportModalProps {
  artifact: AudioArtifact;
  initialMode?: 'audio' | 'subtitle';
  onClose: () => void;
}

export const ExportModal: React.FC<ExportModalProps> = ({
  artifact,
  initialMode = 'audio',
  onClose,
}) => {
  const [exportMode, setExportMode] = useState<'audio' | 'subtitle'>(initialMode);
  const [format, setFormat] = useState<ExportFormat>('mp3');
  const [mp3Bitrate, setMp3Bitrate] = useState<128 | 192 | 256 | 320>(192);
  const [sampleRate, setSampleRate] = useState<16000 | 22050 | 24000 | 44100 | 48000>(24000);
  const [channels, setChannels] = useState<1 | 2>(1);
  const [filename, setFilename] = useState(
    artifact.title.replace(/[^\u0600-\u06FFa-zA-Z0-9_-]+/g, '_') || 'ava-studio'
  );

  // Subtitle / SRT options & editable cues
  const [subFormat, setSubFormat] = useState<'srt' | 'vtt'>('srt');
  const [maxCharsPerLine, setMaxCharsPerLine] = useState<number>(42);
  const [includeSpeaker, setIncludeSpeaker] = useState<boolean>(true);
  const [utf8Bom, setUtf8Bom] = useState<boolean>(true);

  const generatedCues = useMemo(
    () =>
      buildCuesFromArtifact(artifact, {
        maxCharsPerLine,
        maxLinesPerCue: 2,
        includeSpeaker,
      }),
    [artifact, maxCharsPerLine, includeSpeaker]
  );

  const [cues, setCues] = useState<SrtCue[]>(generatedCues);
  const [cuesEdited, setCuesEdited] = useState(false);

  useEffect(() => {
    if (!cuesEdited) {
      setCues(generatedCues);
    }
  }, [generatedCues, cuesEdited]);

  const [downloading, setDownloading] = useState(false);
  const [errorFa, setErrorFa] = useState<string | null>(null);

  const handleExportAudio = async () => {
    setDownloading(true);
    setErrorFa(null);
    try {
      const opts: ExportOptions = {
        format,
        mp3BitrateKbps: mp3Bitrate,
        sampleRate,
        channels,
        filename,
        titleMeta: artifact.title,
        artistMeta: `آوا استودیو - ${artifact.personaNameFa}`,
      };
      await downloadExportedAudio(artifact.id, opts);
    } catch (err) {
      setErrorFa(err instanceof Error ? err.message : 'خطا در دریافت خروجی صوتی.');
    } finally {
      setDownloading(false);
    }
  };

  const handleExportSubtitle = async (targetFormat: 'srt' | 'vtt' = subFormat) => {
    setDownloading(true);
    setErrorFa(null);
    try {
      await downloadExportedSubtitle(artifact.id, {
        format: targetFormat,
        filename,
        includeSpeaker,
        maxCharsPerLine,
        maxLinesPerCue: 2,
        utf8Bom,
        cues,
      });
    } catch (err) {
      setErrorFa(err instanceof Error ? err.message : 'خطا در دریافت فایل زیرنویس.');
    } finally {
      setDownloading(false);
    }
  };

  const updateCueText = (idx: number, text: string) => {
    setCuesEdited(true);
    setCues((prev) => prev.map((c, i) => (i === idx ? { ...c, text } : c)));
  };

  const updateCueTime = (idx: number, field: 'startSec' | 'endSec', value: number) => {
    if (!Number.isFinite(value) || value < 0) return;
    setCuesEdited(true);
    setCues((prev) =>
      prev.map((c, i) => {
        if (i !== idx) return c;
        const next = { ...c, [field]: Number(value.toFixed(2)) };
        if (next.endSec <= next.startSec) {
          next.endSec = Number((next.startSec + 0.2).toFixed(2));
        }
        return next;
      })
    );
  };

  const hasSpeakerLabels = Boolean(artifact.segmentMarkers?.some((m) => m.speaker));

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="export-modal-title"
    >
      <div className="w-full max-w-2xl max-h-[90vh] flex flex-col rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111827] p-5 sm:p-6 shadow-xl">
        <div className="flex items-center justify-between pb-3 border-b border-slate-200 dark:border-slate-800 shrink-0">
          <h2 id="export-modal-title" className="text-base font-bold text-slate-900 dark:text-slate-100">
            خروجی و دانلود صوت و زیرنویس
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="بستن پنجره خروجی"
            className="studio-focus p-1.5 rounded-lg text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Mode Switcher */}
        <div className="mt-4 flex items-center gap-1.5 bg-slate-100 dark:bg-slate-800/80 p-1 rounded-lg shrink-0">
          <button
            type="button"
            onClick={() => setExportMode('audio')}
            className={`flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-md text-xs font-semibold transition-colors ${
              exportMode === 'audio'
                ? 'bg-white dark:bg-slate-700 text-slate-900 dark:text-white shadow-xs'
                : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
            }`}
          >
            <Volume2 className="w-3.5 h-3.5" />
            <span>خروجی صوتی (MP3 / WAV / FLAC)</span>
          </button>
          <button
            type="button"
            onClick={() => setExportMode('subtitle')}
            className={`flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-md text-xs font-semibold transition-colors ${
              exportMode === 'subtitle'
                ? 'bg-white dark:bg-slate-700 text-slate-900 dark:text-white shadow-xs'
                : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
            }`}
          >
            <FileText className="w-3.5 h-3.5" />
            <span>خروجی زیرنویس (SRT / VTT)</span>
          </button>
        </div>

        <div className="space-y-4 mt-4 overflow-y-auto pr-0.5 flex-1">
          <div>
            <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
              نام فایل خروجی
            </label>
            <input
              type="text"
              value={filename}
              onChange={(e) => setFilename(e.target.value)}
              className="studio-focus w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-sm text-slate-900 dark:text-slate-100"
            />
          </div>

          {exportMode === 'audio' ? (
            <>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                    فرمت صوتی
                  </label>
                  <select
                    value={format}
                    onChange={(e) => setFormat(e.target.value as ExportFormat)}
                    className="studio-focus w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-sm text-slate-900 dark:text-slate-100"
                  >
                    <option value="mp3">MP3 (سازگار و فشرده)</option>
                    <option value="wav">WAV (بدون افت - PCM)</option>
                    <option value="flac">FLAC (فشرده‌سازی بدون افت)</option>
                    <option value="m4a">M4A / AAC</option>
                    <option value="ogg">OGG / Opus</option>
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                    نرخ نمونه‌برداری (Sample Rate)
                  </label>
                  <select
                    value={sampleRate}
                    onChange={(e) =>
                      setSampleRate(Number(e.target.value) as 16000 | 22050 | 24000 | 44100 | 48000)
                    }
                    className="studio-focus w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-sm font-mono tabular-nums text-slate-900 dark:text-slate-100"
                  >
                    <option value={24000}>24000 Hz (نرخ بومی مدل)</option>
                    <option value={44100}>44100 Hz (استاندارد CD)</option>
                    <option value={48000}>48000 Hz (ویدیو و پخش)</option>
                    <option value={22050}>22050 Hz</option>
                    <option value={16000}>16000 Hz (تلفنی/سبک)</option>
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {format === 'mp3' && (
                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                      نرخ بیت MP3
                    </label>
                    <select
                      value={mp3Bitrate}
                      onChange={(e) => setMp3Bitrate(Number(e.target.value) as 128 | 192 | 256 | 320)}
                      className="studio-focus w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-sm font-mono tabular-nums text-slate-900 dark:text-slate-100"
                    >
                      <option value={128}>128 kbps</option>
                      <option value={192}>192 kbps (پیشنهادی)</option>
                      <option value={256}>256 kbps</option>
                      <option value={320}>320 kbps</option>
                    </select>
                  </div>
                )}

                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                    کانال صوتی
                  </label>
                  <select
                    value={channels}
                    onChange={(e) => setChannels(Number(e.target.value) as 1 | 2)}
                    className="studio-focus w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-sm text-slate-900 dark:text-slate-100"
                  >
                    <option value={1}>مونو (تک‌کاناله - بومی گفتار)</option>
                    <option value={2}>استریو (دوکاناله)</option>
                  </select>
                </div>
              </div>

              <div className="rounded-lg bg-slate-50 dark:bg-slate-900/80 border border-slate-200 dark:border-slate-800 p-3 flex items-start gap-2 text-xs text-slate-600 dark:text-slate-400">
                <Info className="w-4 h-4 shrink-0 mt-0.5 text-teal-600 dark:text-teal-400" />
                <span>
                  صوت پایه با نرخ نمونه‌برداری بومی 24kHz تولید شده است؛ انتخاب نرخ نمونه‌برداری یا بیت‌ریت بالاتر صرفاً برای سازگاری با نرم‌افزارهای تدوین است و کیفیت اصلی تولیدشده را افزایش نمی‌دهد.
                </span>
              </div>
            </>
          ) : (
            <>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                    فرمت زیرنویس
                  </label>
                  <select
                    value={subFormat}
                    onChange={(e) => setSubFormat(e.target.value as 'srt' | 'vtt')}
                    className="studio-focus w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-sm text-slate-900 dark:text-slate-100"
                  >
                    <option value="srt">SRT — استاندارد SubRip (ویدیو و تدوین)</option>
                    <option value="vtt">VTT — استاندارد WebVTT (وب)</option>
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                    حداکثر نویسه در هر خط زیرنویس
                  </label>
                  <select
                    value={maxCharsPerLine}
                    onChange={(e) => {
                      setCuesEdited(false);
                      setMaxCharsPerLine(Number(e.target.value));
                    }}
                    className="studio-focus w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-sm font-mono tabular-nums text-slate-900 dark:text-slate-100"
                  >
                    <option value={34}>۳۴ نویسه (مناسب موبایل / ریلز)</option>
                    <option value={42}>۴۲ نویسه (استاندارد پخش و یوتیوب)</option>
                    <option value={56}>۵۶ نویسه (صفحه‌عریض)</option>
                  </select>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-4 text-xs text-slate-700 dark:text-slate-300">
                {subFormat === 'srt' && (
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={utf8Bom}
                      onChange={(e) => setUtf8Bom(e.target.checked)}
                      className="accent-teal-700"
                    />
                    <span>افزودن UTF-8 BOM (برای نمایش صحیح فارسی در Premiere / تدوین)</span>
                  </label>
                )}

                {hasSpeakerLabels && (
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={includeSpeaker}
                      onChange={(e) => {
                        setCuesEdited(false);
                        setIncludeSpeaker(e.target.checked);
                      }}
                      className="accent-teal-700"
                    />
                    <span>درج نام گوینده در ابتدای دیالوگ</span>
                  </label>
                )}
              </div>

              <div className="rounded-lg bg-slate-50 dark:bg-slate-900/80 border border-slate-200 dark:border-slate-800 p-3 flex items-start gap-2 text-xs text-slate-600 dark:text-slate-400">
                <Info className="w-4 h-4 shrink-0 mt-0.5 text-teal-600 dark:text-teal-400" />
                <div className="space-y-0.5">
                  <div className="font-medium text-slate-800 dark:text-slate-200">
                    {describeTimingSourceFa(artifact)} ({cues.length} زیرنویس)
                  </div>
                  <div>
                    در صورت نیاز می‌توانید متن یا زمان شروع و پایان هر سطر را پیش از دانلود در فهرست زیر ویرایش کنید.
                  </div>
                </div>
              </div>

              {/* Editable Cues List */}
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-slate-700 dark:text-slate-300">
                    پیش‌نمایش و ویرایش سطرهای زیرنویس
                  </span>
                  {cuesEdited && (
                    <button
                      type="button"
                      onClick={() => {
                        setCuesEdited(false);
                        setCues(generatedCues);
                      }}
                      className="inline-flex items-center gap-1 text-xs text-teal-700 dark:text-teal-400 hover:underline"
                    >
                      <RotateCcw className="w-3 h-3" />
                      <span>بازنشانی زمان‌بندی خودکار</span>
                    </button>
                  )}
                </div>

                <div className="max-h-60 overflow-y-auto space-y-2 rounded-lg border border-slate-200 dark:border-slate-800 p-2 bg-slate-50/50 dark:bg-[#0B0F17]">
                  {cues.map((cue, idx) => (
                    <div
                      key={idx}
                      className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111827] p-2.5 space-y-2"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                        <span className="font-mono font-semibold text-slate-500">
                          #{idx + 1}
                        </span>
                        <div dir="ltr" className="flex items-center gap-1.5 font-mono tabular-nums">
                          <input
                            type="number"
                            step={0.1}
                            min={0}
                            value={cue.startSec}
                            onChange={(e) =>
                              updateCueTime(idx, 'startSec', parseFloat(e.target.value))
                            }
                            aria-label={`شروع زیرنویس ${idx + 1} به ثانیه`}
                            className="w-20 rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-1.5 py-0.5 text-xs text-center"
                          />
                          <span className="text-slate-400">←</span>
                          <input
                            type="number"
                            step={0.1}
                            min={0}
                            value={cue.endSec}
                            onChange={(e) =>
                              updateCueTime(idx, 'endSec', parseFloat(e.target.value))
                            }
                            aria-label={`پایان زیرنویس ${idx + 1} به ثانیه`}
                            className="w-20 rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-1.5 py-0.5 text-xs text-center"
                          />
                          <span className="text-slate-400 hidden sm:inline">
                            ({toSrtTimestamp(cue.startSec)} → {toSrtTimestamp(cue.endSec)})
                          </span>
                        </div>
                      </div>
                      <textarea
                        rows={2}
                        dir="rtl"
                        value={cue.text}
                        onChange={(e) => updateCueText(idx, e.target.value)}
                        className="studio-focus w-full rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-2.5 py-1.5 text-xs leading-relaxed text-slate-900 dark:text-slate-100 resize-none"
                      />
                    </div>
                  ))}
                </div>
              </div>
            </>
          )}

          {errorFa && (
            <div className="rounded-lg bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 p-3 text-xs text-red-700 dark:text-red-300">
              {errorFa}
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 mt-5 pt-4 border-t border-slate-200 dark:border-slate-800 shrink-0">
          <div>
            {exportMode === 'audio' && (
              <button
                type="button"
                disabled={downloading}
                onClick={() => handleExportSubtitle('srt')}
                className="studio-focus inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-medium border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800"
              >
                <FileText className="w-3.5 h-3.5" />
                <span>دانلود سریع SRT</span>
              </button>
            )}
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="studio-focus px-4 py-2 rounded-lg text-sm font-medium text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
            >
              انصراف
            </button>
            {exportMode === 'audio' ? (
              <button
                type="button"
                disabled={downloading}
                onClick={handleExportAudio}
                className="studio-focus inline-flex items-center gap-2 px-5 py-2 rounded-lg text-sm font-semibold bg-teal-700 hover:bg-teal-800 disabled:opacity-60 text-white transition-colors"
              >
                <Download className="w-4 h-4" />
                <span>{downloading ? 'در حال رمزگذاری...' : `دانلود ${format.toUpperCase()}`}</span>
              </button>
            ) : (
              <button
                type="button"
                disabled={downloading || cues.length === 0}
                onClick={() => handleExportSubtitle(subFormat)}
                className="studio-focus inline-flex items-center gap-2 px-5 py-2 rounded-lg text-sm font-semibold bg-teal-700 hover:bg-teal-800 disabled:opacity-60 text-white transition-colors"
              >
                <Download className="w-4 h-4" />
                <span>{downloading ? 'در حال آماده‌سازی...' : `دانلود ${subFormat.toUpperCase()}`}</span>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
