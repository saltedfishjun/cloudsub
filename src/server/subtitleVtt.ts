/**
 * Safe SRT / ASS / SSA / VTT -> WebVTT Converter for CloudSub Web Cinema Player.
 *
 * Sanitizes all subtitle text (strips HTML/script tags and ASS override codes) so
 * external 115 subtitle tracks render safely inside native browser `<track>` elements.
 */

function stripUnsafeSubtitleMarkup(text: string): string {
  return String(text || '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<\/?[a-z][^>]*>/gi, '')
    .replace(/\{\\[^}]*\}/g, '')
    .replace(/\\N|\\n/g, '\n')
    .replace(/\\h/g, ' ')
    .trim();
}

function pad2(n: number): string {
  return String(Math.max(0, Math.floor(n))).padStart(2, '0');
}

function pad3(n: number): string {
  return String(Math.max(0, Math.floor(n))).padStart(3, '0');
}

function parseAssTimeToVtt(raw: string): string | null {
  // Format: H:MM:SS.cc (centiseconds)
  const m = String(raw || '')
    .trim()
    .match(/^(\d+):(\d{1,2}):(\d{1,2})[.:](\d{1,3})$/);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  const sec = Number(m[3]);
  const fracStr = m[4];
  const ms = fracStr.length === 2 ? Number(fracStr) * 10 : fracStr.length === 1 ? Number(fracStr) * 100 : Number(fracStr);
  return `${pad2(h)}:${pad2(min)}:${pad2(sec)}.${pad3(ms)}`;
}

function normalizeSrtTimeToken(raw: string): string {
  const m = raw.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?[,.](\d{1,3})$/);
  if (!m) return raw;
  const hasHours = m[3] !== undefined;
  const h = hasHours ? Number(m[1]) : 0;
  const min = hasHours ? Number(m[2]) : Number(m[1]);
  const sec = hasHours ? Number(m[3]) : Number(m[2]);
  const fracStr = m[4];
  const ms =
    fracStr.length === 1
      ? Number(fracStr) * 100
      : fracStr.length === 2
        ? Number(fracStr) * 10
        : Number(fracStr);
  return `${pad2(h)}:${pad2(min)}:${pad2(sec)}.${pad3(ms)}`;
}

/**
 * Decodes raw subtitle bytes into a UTF-8 string with automatic encoding detection:
 * - Honors UTF-8 / UTF-16LE / UTF-16BE BOMs
 * - Strictly validates UTF-8 first (zero false conversions on valid UTF-8 files)
 * - Falls back to GB18030 (superset of GBK/GB2312) for legacy Chinese SRT/ASS tracks
 */
export function decodeSubtitleBuffer(buf: Buffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : Buffer.from(buf);
  if (bytes.length === 0) return '';

  // 1. UTF-8 BOM
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(3));
  }
  // 2. UTF-16LE BOM
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder('utf-16le', { fatal: false }).decode(bytes.subarray(2));
  }
  // 3. UTF-16BE BOM
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    try {
      return new TextDecoder('utf-16be', { fatal: false }).decode(bytes.subarray(2));
    } catch {
      // Swap byte pairs manually if utf-16be decoder is unavailable
      const body = bytes.subarray(2);
      const swapped = Buffer.allocUnsafe(body.length - (body.length % 2));
      for (let i = 0; i + 1 < body.length; i += 2) {
        swapped[i] = body[i + 1];
        swapped[i + 1] = body[i];
      }
      return swapped.toString('utf16le');
    }
  }

  // 4. Strict UTF-8 check
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    // 5. Fallback to GB18030 (covers GBK / GB2312 Chinese subtitles)
    try {
      return new TextDecoder('gb18030', { fatal: false }).decode(bytes);
    } catch {
      return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
    }
  }
}

function convertSrtToVtt(raw: string): string {
  const normalized = raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const blocks = normalized.split(/\n{2,}/);
  const cues: string[] = ['WEBVTT\n'];

  for (const block of blocks) {
    const lines = block
      .split('\n')
      .map((l) => l.trimEnd())
      .filter((l) => l.length > 0);
    if (lines.length === 0) continue;

    let timeIdx = lines.findIndex((l) => l.includes('-->'));
    if (timeIdx < 0) continue;

    const timeLine = lines[timeIdx].replace(
      /\b\d{1,2}:\d{2}(?::\d{2})?[,.]\d{1,3}\b/g,
      (tok) => normalizeSrtTimeToken(tok)
    );
    const textLines = lines
      .slice(timeIdx + 1)
      .map((l) => stripUnsafeSubtitleMarkup(l))
      .filter(Boolean);
    if (textLines.length === 0) continue;

    cues.push(`${timeLine}\n${textLines.join('\n')}\n`);
  }

  return cues.join('\n');
}

function convertAssToVtt(raw: string): string {
  const normalized = raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  const cues: string[] = ['WEBVTT\n'];

  let inEvents = false;
  let formatCols: string[] = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^\[Events\]/i.test(line)) {
      inEvents = true;
      continue;
    }
    if (line.startsWith('[') && !/^\[Events\]/i.test(line)) {
      inEvents = false;
      continue;
    }
    if (!inEvents) continue;

    if (/^Format:/i.test(line)) {
      formatCols = line
        .slice(7)
        .split(',')
        .map((c) => c.trim().toLowerCase());
      continue;
    }

    if (/^Dialogue:/i.test(line)) {
      const rest = line.slice(9).trim();
      const startIdx = formatCols.indexOf('start') >= 0 ? formatCols.indexOf('start') : 1;
      const endIdx = formatCols.indexOf('end') >= 0 ? formatCols.indexOf('end') : 2;
      const textIdx = formatCols.indexOf('text') >= 0 ? formatCols.indexOf('text') : 9;

      const fields: string[] = [];
      let cursor = 0;
      for (let i = 0; i < textIdx; i++) {
        const comma = rest.indexOf(',', cursor);
        if (comma < 0) break;
        fields.push(rest.slice(cursor, comma).trim());
        cursor = comma + 1;
      }
      fields.push(rest.slice(cursor));

      const start = parseAssTimeToVtt(fields[startIdx] || '');
      const end = parseAssTimeToVtt(fields[endIdx] || '');
      const text = stripUnsafeSubtitleMarkup(fields[textIdx] || '');
      if (start && end && text) {
        cues.push(`${start} --> ${end}\n${text}\n`);
      }
    }
  }

  return cues.join('\n');
}

export function convertSubtitleToWebVtt(rawContent: string, extHint?: string): string {
  const text = String(rawContent || '').replace(/^\uFEFF/, '');
  const ext = String(extHint || '').toLowerCase().replace(/^\./, '');

  if (ext === 'vtt' || /^WEBVTT\b/i.test(text.trimStart())) {
    const normalized = text.replace(/\r\n?/g, '\n');
    const lines = normalized.split('\n').map((l) => {
      if (l.includes('-->') || /^WEBVTT\b/i.test(l) || /^NOTE\b/i.test(l)) return l;
      return stripUnsafeSubtitleMarkup(l);
    });
    return lines.join('\n');
  }

  if (ext === 'ass' || ext === 'ssa' || /\[Events\]/i.test(text)) {
    return convertAssToVtt(text);
  }

  return convertSrtToVtt(text);
}
