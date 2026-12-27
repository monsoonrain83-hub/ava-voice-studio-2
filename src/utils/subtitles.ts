import type { AudioArtifact, SegmentMarker, SrtCue } from '../types/studio';

export function toSrtTimestamp(sec: number): string {
  const safe = Math.max(0, Number.isFinite(sec) ? sec : 0);
  const totalMs = Math.round(safe * 1000);
  const hrs = Math.floor(totalMs / 3_600_000);
  const mins = Math.floor((totalMs % 3_600_000) / 60_000);
  const secs = Math.floor((totalMs % 60_000) / 1000);
  const ms = totalMs % 1000;
  return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
}

export function toVttTimestamp(sec: number): string {
  return toSrtTimestamp(sec).replace(',', '.');
}

export function parseSrtTimestamp(ts: string): number | null {
  const m = ts.trim().match(/^(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})$/);
  if (!m) return null;
  const hrs = parseInt(m[1], 10);
  const mins = parseInt(m[2], 10);
  const secs = parseInt(m[3], 10);
  const ms = parseInt(m[4].padEnd(3, '0'), 10);
  return hrs * 3600 + mins * 60 + secs + ms / 1000;
}

/**
 * Wraps Persian/Latin subtitle text cleanly across at most `maxLines` lines
 * without splitting words mid-token.
 */
export function wrapSubtitleLines(
  text: string,
  maxCharsPerLine = 42,
  maxLines = 2
): string {
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  if (maxCharsPerLine <= 0 || cleaned.length <= maxCharsPerLine) return cleaned;

  const words = cleaned.split(' ');
  const lines: string[] = [];
  let current = '';

  for (const word of words) {
    if (!current) {
      current = word;
      continue;
    }
    if (current.length + 1 + word.length <= maxCharsPerLine) {
      current = `${current} ${word}`;
    } else {
      lines.push(current);
      current = word;
    }
  }
  if (current) lines.push(current);

  if (lines.length <= maxLines) {
    return lines.join('\n');
  }

  // Merge tail lines into the last allowed line if slightly over
  const head = lines.slice(0, maxLines - 1);
  const tail = lines.slice(maxLines - 1).join(' ');
  return [...head, tail].join('\n');
}

/**
 * Splits a long spoken text block into subtitle-sized phrases (~maxCharsPerCue),
 * preferring sentence/clause punctuation boundaries.
 */
export function splitTextForSubtitleCues(text: string, maxCharsPerCue = 84): string[] {
  const clean = text.replace(/\r/g, '').trim();
  if (!clean) return [];
  if (clean.length <= maxCharsPerCue) return [clean];

  // First split by sentence endings and newlines
  const rawParts = clean
    .split(/(?<=[.!?؟؛\n،,])\s+|\n+/)
    .map((p) => p.trim())
    .filter(Boolean);

  const grouped: string[] = [];
  let buf = '';

  const flush = () => {
    if (buf.trim()) {
      grouped.push(buf.trim());
      buf = '';
    }
  };

  for (const part of rawParts) {
    if (part.length <= maxCharsPerCue) {
      if (buf && buf.length + 1 + part.length > maxCharsPerCue) {
        flush();
      }
      buf = buf ? `${buf} ${part}` : part;
    } else {
      flush();
      // Word-wrap very long clauses into separate cues
      const words = part.split(/\s+/);
      let line = '';
      for (const w of words) {
        if (line && line.length + 1 + w.length > maxCharsPerCue) {
          grouped.push(line.trim());
          line = w;
        } else {
          line = line ? `${line} ${w}` : w;
        }
      }
      if (line.trim()) grouped.push(line.trim());
    }
  }
  flush();
  return grouped.length > 0 ? grouped : [clean];
}

export function buildCuesFromMarkers(
  markers: SegmentMarker[],
  options?: {
    maxCharsPerLine?: number;
    maxLinesPerCue?: number;
    includeSpeaker?: boolean;
  }
): SrtCue[] {
  const maxCharsPerLine = options?.maxCharsPerLine ?? 42;
  const maxLinesPerCue = options?.maxLinesPerCue ?? 2;
  const includeSpeaker = options?.includeSpeaker ?? true;
  const maxCharsPerCue = Math.max(24, maxCharsPerLine * maxLinesPerCue);

  const cues: SrtCue[] = [];
  let idx = 1;

  for (const seg of markers) {
    const start = Math.max(0, seg.startSec);
    const end = Math.max(start + 0.2, seg.endSec);
    let rawText = (seg.text || seg.label || '').trim();
    if (!rawText) continue;

    if (!includeSpeaker && seg.speaker && rawText.startsWith(`${seg.speaker}:`)) {
      rawText = rawText.slice(seg.speaker.length + 1).trim();
    }

    const parts = splitTextForSubtitleCues(rawText, maxCharsPerCue);
    if (parts.length === 1) {
      cues.push({
        index: idx++,
        startSec: Number(start.toFixed(3)),
        endSec: Number(end.toFixed(3)),
        text: wrapSubtitleLines(parts[0], maxCharsPerLine, maxLinesPerCue),
        speaker: seg.speaker,
      });
      continue;
    }

    const totalWeight = parts.reduce((acc, p) => acc + Math.max(1, p.replace(/\s/g, '').length), 0);
    const totalDur = Math.max(0.4, end - start);
    let cursor = start;

    parts.forEach((part, pIdx) => {
      const weight = Math.max(1, part.replace(/\s/g, '').length) / totalWeight;
      const isLast = pIdx === parts.length - 1;
      const subEnd = isLast ? end : Math.min(end, cursor + totalDur * weight);
      const prefix =
        includeSpeaker && seg.speaker && pIdx === 0 && !part.startsWith(`${seg.speaker}:`)
          ? `${seg.speaker}: `
          : '';
      cues.push({
        index: idx++,
        startSec: Number(cursor.toFixed(3)),
        endSec: Number(Math.max(cursor + 0.15, subEnd).toFixed(3)),
        text: wrapSubtitleLines(`${prefix}${part}`, maxCharsPerLine, maxLinesPerCue),
        speaker: seg.speaker,
      });
      cursor = subEnd;
    });
  }

  return cues;
}

export function buildCuesFromArtifact(
  artifact: AudioArtifact,
  options?: {
    maxCharsPerLine?: number;
    maxLinesPerCue?: number;
    includeSpeaker?: boolean;
  }
): SrtCue[] {
  if (artifact.segmentMarkers && artifact.segmentMarkers.length > 0) {
    return buildCuesFromMarkers(artifact.segmentMarkers, options);
  }
  const fallbackText = (artifact.fullText || artifact.textPreview || artifact.title || '').trim();
  const dur = Math.max(0.5, artifact.durationSec || 1);
  return buildCuesFromMarkers(
    [
      {
        label: 'کل قطعه',
        text: fallbackText,
        startSec: 0,
        endSec: Number(dur.toFixed(3)),
        timingSource: 'full-clip',
      },
    ],
    options
  );
}

export function formatCuesToSrt(
  cues: SrtCue[],
  options?: {
    utf8Bom?: boolean;
    maxCharsPerLine?: number;
    maxLinesPerCue?: number;
  }
): string {
  const maxChars = options?.maxCharsPerLine ?? 42;
  const maxLines = options?.maxLinesPerCue ?? 2;

  const blocks = cues.map((cue, i) => {
    const start = Math.max(0, cue.startSec);
    const end = Math.max(start + 0.1, cue.endSec);
    const body = wrapSubtitleLines(cue.text, maxChars, maxLines);
    return `${i + 1}\r\n${toSrtTimestamp(start)} --> ${toSrtTimestamp(end)}\r\n${body}`;
  });

  const payload = blocks.join('\r\n\r\n') + (blocks.length > 0 ? '\r\n' : '');
  return options?.utf8Bom !== false ? `\uFEFF${payload}` : payload;
}

export function formatCuesToVtt(
  cues: SrtCue[],
  options?: {
    maxCharsPerLine?: number;
    maxLinesPerCue?: number;
  }
): string {
  const maxChars = options?.maxCharsPerLine ?? 42;
  const maxLines = options?.maxLinesPerCue ?? 2;

  const blocks = cues.map((cue, i) => {
    const start = Math.max(0, cue.startSec);
    const end = Math.max(start + 0.1, cue.endSec);
    const body = wrapSubtitleLines(cue.text, maxChars, maxLines);
    return `${i + 1}\n${toVttTimestamp(start)} --> ${toVttTimestamp(end)}\n${body}`;
  });

  return `WEBVTT\n\n${blocks.join('\n\n')}\n`;
}

export function describeTimingSourceFa(artifact: AudioArtifact): string {
  const src = artifact.segmentMarkers?.[0]?.timingSource;
  if (src === 'chunk-probed') {
    return 'زمان‌بندی دقیق بر پایه طول واقعی هر قطعه (ffprobe)';
  }
  if (src === 'turn-probed') {
    return 'زمان‌بندی دقیق بر پایه هر نوبت گفتگو (ffprobe)';
  }
  if (src === 'silence-detected') {
    return 'زمان‌بندی هم‌تراز شده با مکث‌های واقعی صوت (FFmpeg silencedetect)';
  }
  if (artifact.segmentMarkers && artifact.segmentMarkers.length > 1) {
    return 'زمان‌بندی بر پایه نشانگرهای قطعات صوتی';
  }
  return 'زمان‌بندی بر پایه مدت کل فایل و تقسیم‌بندی جملات';
}
