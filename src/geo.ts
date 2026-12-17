// 距離・登録地の判定・時刻の扱い（日本時間）

export const TIME_ZONE = "Asia/Tokyo";
const JST_OFFSET_MS = 9 * 60 * 60 * 1000;

export interface Place {
  label: string;
  lat: number;
  lon: number;
  radius_m: number;
  notify_enter: boolean;
  notify_exit: boolean;
  instruction: string;
  sort: number;
}

export function haversineM(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const r = 6371000;
  const rad = Math.PI / 180;
  const p1 = lat1 * rad;
  const p2 = lat2 * rad;
  const dp = p2 - p1;
  const dl = (lon2 - lon1) * rad;
  const a = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2 * r * Math.asin(Math.sqrt(a));
}

/**
 * 点がどの登録地の中か。今いる登録地は、半径＋出る判定の余白までは出ていない扱いにする
 * （境目で入った・出たを繰り返さないため）。どこにも入っていなければ null
 */
export function classify(
  lat: number | null | undefined,
  lon: number | null | undefined,
  current: string | null,
  places: Record<string, Place>,
  exitMarginM: number,
): string | null {
  if (lat == null || lon == null) return current;
  if (current && places[current]) {
    const p = places[current];
    if (haversineM(lat, lon, p.lat, p.lon) <= p.radius_m + exitMarginM) return current;
  }
  let best: string | null = null;
  let bestD = Infinity;
  for (const [name, p] of Object.entries(places)) {
    const d = haversineM(lat, lon, p.lat, p.lon);
    if (d <= p.radius_m && d < bestD) {
      best = name;
      bestD = d;
    }
  }
  return best;
}

/** 日本時間の HH:MM */
export function jstClock(d: Date): string {
  return new Date(d.getTime() + JST_OFFSET_MS).toISOString().slice(11, 16);
}

/** 日本時間の YYYY-MM-DD HH:MM */
export function jstDateTime(d: Date): string {
  return new Date(d.getTime() + JST_OFFSET_MS).toISOString().slice(0, 16).replace("T", " ");
}

/** 日本時間の YYYY-MM-DD */
export function jstDate(d: Date): string {
  return new Date(d.getTime() + JST_OFFSET_MS).toISOString().slice(0, 10);
}

/** 静かな時間帯 [start, end) に入っているか。日をまたぐ指定（23:00〜07:00）にも対応 */
export function inQuietHours(start: string, end: string, now: Date = new Date()): boolean {
  if (!start || !end || start === end) return false;
  const t = jstClock(now);
  return start < end ? start <= t && t < end : t >= start || t < end;
}

export const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

/** ISO 8601 を UTC の ISO 文字列にする。タイムゾーンのない値は日本時間とみなす */
export function toUtcIso(value: string | undefined | null): string | undefined {
  if (!value) return undefined;
  const v = value.trim().replace(" ", "T");
  const hasZone = /(Z|[+-]\d{2}:?\d{2})$/i.test(v);
  const withTime = /T\d{2}:\d{2}/.test(v) ? v : `${v}T00:00:00`;
  const ms = Date.parse(hasZone ? withTime : `${withTime}+09:00`);
  if (Number.isNaN(ms)) throw new RangeError(`日時の形式が正しくありません: ${value}`);
  return new Date(ms).toISOString();
}

/** date（日本時間の 1 日）か since / until から、UTC の範囲を作る */
export function timeRange(q: { date?: string; since?: string; until?: string }): { since?: string; until?: string } {
  if (q.date) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(q.date)) throw new RangeError("date は YYYY-MM-DD で指定してください");
    const start = Date.parse(`${q.date}T00:00:00+09:00`);
    if (Number.isNaN(start)) throw new RangeError("date は YYYY-MM-DD で指定してください");
    return { since: new Date(start).toISOString(), until: new Date(start + 86_400_000).toISOString() };
  }
  return { since: toUtcIso(q.since), until: toUtcIso(q.until) };
}
