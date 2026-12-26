/**
 * Parses a human-friendly clock timestamp or plain seconds into seconds (>= 0).
 * Accepts formats such as:
 *   "8:18"      -> 498s
 *   "10:55"     -> 655s
 *   "0:04.5"    -> 4.5s
 *   "1:02:30"   -> 3750s
 *   "1:02:30.25"-> 3750.25s
 *   "45" / "45s"-> 45s
 *   ":30"       -> 30s
 */
export function parseClockTime(raw: string): number | null {
  let s = raw.trim();
  if (!s) return null;
  if (s.endsWith('s') || s.endsWith('S')) {
    s = s.slice(0, -1).trim();
  }
  if (!s || s.startsWith('-')) return null;

  if (!s.includes(':')) {
    if (!/^\d+(\.\d+)?$/.test(s)) return null;
    const val = Number(s);
    return Number.isFinite(val) && val >= 0 ? val : null;
  }

  const parts = s.split(':');
  if (parts.length < 2 || parts.length > 3) return null;

  if (parts.length === 2) {
    const [mRaw, secRaw] = parts;
    if (mRaw !== '' && !/^\d+$/.test(mRaw)) return null;
    if (!/^\d+(\.\d+)?$/.test(secRaw)) return null;
    const mins = mRaw === '' ? 0 : Number(mRaw);
    const secs = Number(secRaw);
    if (!Number.isFinite(mins) || !Number.isFinite(secs) || secs < 0) return null;
    return mins * 60 + secs;
  }

  // H:MM:SS(.xx)
  const [hRaw, mRaw, secRaw] = parts;
  if (hRaw !== '' && !/^\d+$/.test(hRaw)) return null;
  if (!/^\d+$/.test(mRaw) || !/^\d+(\.\d+)?$/.test(secRaw)) return null;
  const hours = hRaw === '' ? 0 : Number(hRaw);
  const mins = Number(mRaw);
  const secs = Number(secRaw);
  if (!Number.isFinite(hours) || !Number.isFinite(mins) || !Number.isFinite(secs) || secs < 0) {
    return null;
  }
  return hours * 3600 + mins * 60 + secs;
}

/**
 * Formats seconds as concise clock time (e.g. 498 -> "8:18", 655 -> "10:55",
 * 4.5 -> "0:04.5", 3725 -> "1:02:05").
 */
export function formatClockTime(seconds: number): string {
  const safe = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  const totalCs = Math.round(safe * 100);
  const wholeSec = Math.floor(totalCs / 100);
  const cs = totalCs % 100;

  const hours = Math.floor(wholeSec / 3600);
  const mins = Math.floor((wholeSec % 3600) / 60);
  const secs = wholeSec % 60;

  const frac =
    cs === 0 ? '' : cs % 10 === 0 ? `.${cs / 10}` : `.${String(cs).padStart(2, '0')}`;

  if (hours > 0) {
    return `${hours}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}${frac}`;
  }
  return `${mins}:${String(secs).padStart(2, '0')}${frac}`;
}
