// 道具と画面の API が共通で使う処理
import { randomBytes } from "node:crypto";
import { classify, HHMM, jstDate, timeRange } from "./geo.js";
import { PLACE_DEFAULTS, SETTINGS_DEFAULTS, type Settings, type Store, type TileAlias, type Watch } from "./store.js";
import type { TileClient, TileInfo } from "./tile-client.js";
import type { Watcher } from "./watcher.js";

export type Invalid = (message: string) => Error;

export interface TileView extends TileInfo {
  alias: string | null;
  label: string | null;
  is_default: boolean;
  watch: boolean;
  last_seen_age_sec: number | null;
}

export interface LocationView extends TileView {
  place: string | null;
  place_label: string | null;
}

const PLACE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const ALIAS_ID = /^[A-Za-z0-9_-]{1,32}$/;

export interface BotSummary {
  id: string;
  name: string;
}

export class TileService {
  /** start でつなぐ。Bot の一覧（見張りの依頼元を確かめる） */
  listBots: (() => Promise<BotSummary[]>) | undefined;

  constructor(
    readonly store: Store,
    readonly client: TileClient,
    readonly watcher: Watcher,
    private readonly invalid: Invalid,
    private readonly notFound: (what: string, id: string) => Error,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private view(t: TileInfo, aliases: Map<string, TileAlias>): TileView {
    const a = aliases.get(t.uuid);
    const age = t.last_seen ? Math.round((this.now().getTime() - Date.parse(t.last_seen)) / 1000) : null;
    return { ...t, alias: a?.alias ?? null, label: a?.label || null, is_default: !!a?.is_default, watch: !!a?.watch, last_seen_age_sec: age };
  }

  private aliasMap(): Map<string, TileAlias> {
    return new Map(this.store.aliases().map((a) => [a.uuid, a]));
  }

  async listTiles(refresh = false): Promise<TileView[]> {
    const tiles = await this.client.tiles(refresh);
    const aliases = this.aliasMap();
    return [...tiles.values()]
      .map((t) => this.view(t, aliases))
      .sort((a, b) => Number(b.is_default) - Number(a.is_default) || Number(a.alias == null) - Number(b.alias == null) || (a.name || "").localeCompare(b.name || ""));
  }

  /** 別名・uuid・Tile の名前・"default"（既定の Tile）から Tile を選ぶ */
  resolveAlias(key: string | undefined): TileAlias | undefined {
    const aliases = this.store.aliases();
    const k = (key ?? "").trim();
    if (!k || k === "default") return aliases.find((a) => a.is_default) ?? aliases[0];
    return aliases.find((a) => a.alias === k || a.uuid === k || (a.label && a.label === k));
  }

  async location(key: string | undefined, refresh = false): Promise<LocationView> {
    const tiles = await this.client.tiles(refresh);
    const aliases = this.aliasMap();
    const a = this.resolveAlias(key);
    let t = a ? tiles.get(a.uuid) : undefined;
    if (!t && key && key !== "default") {
      t = tiles.get(key);
      if (!t) {
        const byName = [...tiles.values()].filter((x) => x.name === key);
        if (byName.length === 1) t = byName[0];
      }
    }
    if (!t) throw this.notFound("Tile", key || "default");
    const cfg = this.store.getSettings();
    const places = this.store.places();
    const place = classify(t.latitude, t.longitude, this.store.getState(t.uuid)?.place ?? null, places, cfg.exit_margin_m);
    return { ...this.view(t, aliases), place, place_label: place ? (places[place]?.label ?? place) : null };
  }

  /** 別名（履歴の tile 列）。履歴を引くときに使う */
  historyTileKey(key: string | undefined): string | undefined {
    if (!key) return undefined;
    return this.resolveAlias(key)?.alias ?? key;
  }

  history(q: { tile?: string; event?: string; date?: string; since?: string; until?: string; limit?: number }) {
    const range = this.range(q);
    const events = q.event
      ? q.event
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined;
    if (events?.some((e) => !["enter", "exit", "move"].includes(e))) throw this.invalid("event は enter・exit・move をカンマ区切りで指定してください");
    const limit = clampInt(q.limit, 100, 1, 1000);
    return this.store.history({ tile: this.historyTileKey(q.tile), events, ...range, limit });
  }

  track(q: { tile?: string; date?: string; since?: string; until?: string; max_accuracy?: number; limit?: number }) {
    const tile = this.historyTileKey(q.tile || "default");
    if (!tile) throw this.invalid("Tile の別名が設定されていません。設定で別名を付け、見張りをオンにしてください");
    const range = this.range(q);
    const limit = clampInt(q.limit, 5000, 1, 50000);
    return { tile, points: this.store.track(tile, { ...range, maxAccuracy: q.max_accuracy, limit }) };
  }

  private range(q: { date?: string; since?: string; until?: string }) {
    try {
      return timeRange(q);
    } catch (e) {
      throw this.invalid(e instanceof Error ? e.message : String(e));
    }
  }

  /** 画面の「位置」ページ用。1 回で必要なものをまとめて返す */
  async overview(q: { tile?: string; date?: string }) {
    const date = q.date || jstDate(this.now());
    const alias = this.resolveAlias(q.tile);
    let current: LocationView | { error: string } | null = null;
    if (alias) {
      try {
        current = await this.location(alias.alias);
      } catch (e) {
        current = { error: e instanceof Error ? e.message : String(e) };
      }
    }
    const range = this.range({ date });
    return {
      date,
      tile: alias?.alias ?? null,
      aliases: this.store.aliases(),
      current,
      watcher: this.watcher.health(),
      places: this.store.places(),
      events: alias ? this.store.history({ tile: alias.alias, ...range, limit: 500 }) : [],
      track: alias ? this.store.track(alias.alias, { ...range, limit: 20000 }) : [],
    };
  }

  settingsView() {
    return {
      settings: this.store.getSettings(),
      places: this.store.places(),
      aliases: this.store.aliases(),
      watches: this.watches(),
      watcher: this.watcher.health(),
      counts: this.store.counts(),
    };
  }

  updateSettings(raw: Record<string, unknown>): Settings {
    const clean: Partial<Settings> = {};
    for (const [k, v] of Object.entries(raw)) {
      if (!(k in SETTINGS_DEFAULTS)) throw this.invalid(`知らない設定です: ${k}`);
      const def = SETTINGS_DEFAULTS[k as keyof Settings];
      if (typeof def === "boolean") {
        if (typeof v !== "boolean") throw this.invalid(`${k} は true か false で指定してください`);
        (clean as Record<string, unknown>)[k] = v;
      } else if (typeof def === "number") {
        const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
        if (typeof n !== "number" || !Number.isFinite(n) || n < 0) throw this.invalid(`${k} は 0 以上の数で指定してください`);
        (clean as Record<string, unknown>)[k] = n;
      } else {
        if (typeof v !== "string") throw this.invalid(`${k} は文字列で指定してください`);
        (clean as Record<string, unknown>)[k] = v.trim();
      }
    }
    for (const k of ["quiet_start", "quiet_end"] as const) {
      if (clean[k] && !HHMM.test(clean[k])) throw this.invalid(`${k} は HH:MM（日本時間）で指定してください`);
    }
    if (clean.poll_interval_sec != null && clean.poll_interval_sec < 30) throw this.invalid("poll_interval_sec は 30 秒以上にしてください");
    if (clean.move_threshold_m != null && clean.move_threshold_m < 50) throw this.invalid("move_threshold_m は 50 m 以上にしてください");
    this.store.putSettings(clean);
    this.watcher.wake();
    return this.store.getSettings();
  }

  putPlace(name: string, raw: Record<string, unknown>) {
    const id = name.trim();
    if (!PLACE_ID.test(id)) throw this.invalid("登録地の ID は英数字・_・- の 64 文字までにしてください（例: home, office）");
    const existing = this.store.places()[id];
    const m = { ...PLACE_DEFAULTS, ...(existing ?? {}), ...raw } as Record<string, unknown>;
    const lat = Number(m.lat);
    const lon = Number(m.lon);
    const radius = Number(m.radius_m);
    if (m.lat == null || m.lon == null || !Number.isFinite(lat) || !Number.isFinite(lon)) throw this.invalid("lat と lon（緯度・経度）が必要です");
    if (lat < -90 || lat > 90 || lon < -180 || lon > 180) throw this.invalid("緯度・経度の範囲が正しくありません");
    if (!Number.isFinite(radius) || radius < 20 || radius > 50000) throw this.invalid("radius_m は 20〜50000 m にしてください");
    const place = {
      label: String(m.label ?? "").trim() || id,
      lat,
      lon,
      radius_m: radius,
      notify_enter: m.notify_enter !== false,
      notify_exit: m.notify_exit !== false,
      instruction: String(m.instruction ?? ""),
      sort: Math.trunc(Number(m.sort) || 0),
    };
    this.store.putPlace(id, place);
    this.watcher.wake();
    return { name: id, ...place };
  }

  deletePlace(name: string) {
    if (!this.store.deletePlace(name)) throw this.notFound("登録地", name);
    return { deleted: name };
  }

  putAlias(uuid: string, raw: Record<string, unknown>) {
    const alias = String(raw.alias ?? "").trim();
    if (!ALIAS_ID.test(alias)) throw this.invalid("別名は英数字・_・- の 32 文字までにしてください（例: me, wallet）");
    const a: TileAlias = { uuid, alias, label: String(raw.label ?? "").trim(), is_default: raw.is_default === true, watch: raw.watch === true };
    this.store.putAlias(a);
    this.watcher.wake();
    return a;
  }

  deleteAlias(uuid: string) {
    if (!this.store.deleteAlias(uuid)) throw this.notFound("Tile の別名", uuid);
    return { deleted: uuid };
  }

  // ── 見張りの依頼 ──
  watches(): Watch[] {
    return this.store.watches(this.now().toISOString());
  }

  /** 「〇〇したら知らせて」を登録する。bot_id が依頼元（条件に合ったら起こす Bot） */
  async addWatch(raw: Record<string, unknown>, createdBy?: string): Promise<Watch> {
    const event = raw.event ?? "any";
    if (event !== "enter" && event !== "exit" && event !== "move" && event !== "any") throw this.invalid("event は enter・exit・move・any のどれかです");
    const place = typeof raw.place === "string" && raw.place.trim() ? raw.place.trim() : null;
    if (place && !this.store.places()[place]) {
      throw this.invalid(`登録地 '${place}' がありません。登録地の ID は ${Object.keys(this.store.places()).join("・") || "（まだありません）"} です`);
    }
    if (place && event === "move") throw this.invalid("move（登録地の外での移動）には place を付けられません");
    let tile: string | null = null;
    if (typeof raw.tile === "string" && raw.tile.trim() && raw.tile.trim() !== "default") {
      const a = this.resolveAlias(raw.tile.trim());
      if (!a) throw this.invalid(`Tile '${raw.tile}' に別名がありません`);
      if (!a.watch) throw this.invalid(`Tile '${a.alias}' は見張っていません。設定で「見張る」をオンにしてください`);
      tile = a.alias;
    } else if (!this.store.aliases().some((a) => a.is_default && a.watch)) {
      throw this.invalid("既定の Tile がないか、見張っていません。設定で既定と「見張る」をオンにしてください");
    }
    const botId = typeof raw.bot_id === "string" && raw.bot_id.trim() ? raw.bot_id.trim() : createdBy;
    if (!botId) throw this.invalid("知らせる先の Bot（bot_id）が必要です");
    if (this.listBots) {
      const bots = await this.listBots();
      const want = botId.replace(/^@/, "").toLowerCase();
      const hit = bots.find((b) => b.id.toLowerCase() === want) ?? bots.find((b) => b.name.toLowerCase() === want);
      if (!hit) throw this.invalid(`Bot '${botId}' がありません`);
      raw = { ...raw, bot_id: hit.id };
    }
    const hours = raw.hours == null ? 24 : Number(raw.hours);
    if (!Number.isFinite(hours) || hours < 0 || hours > 24 * 366) throw this.invalid("hours は 0（無期限）〜 8784 にしてください");
    const now = this.now();
    const w: Watch = {
      id: randomBytes(3).toString("hex"),
      bot_id: (raw.bot_id as string | undefined) ?? botId,
      event,
      place,
      tile,
      tell: String(raw.tell ?? "").trim().slice(0, 1000),
      repeat: raw.repeat === true,
      expires_at: hours > 0 ? new Date(now.getTime() + hours * 3_600_000).toISOString() : null,
      created_at: now.toISOString(),
      created_by: createdBy ?? null,
      last_fired: null,
    };
    this.store.addWatch(w);
    return w;
  }

  removeWatch(id: string) {
    if (!this.store.deleteWatch(id)) throw this.notFound("見張りの依頼", id);
    return { deleted: id };
  }

  /** 試しに知らせる（履歴には残さない） */
  async testNotify(raw: Record<string, unknown>) {
    const event = raw.event ?? "exit";
    if (event !== "enter" && event !== "exit" && event !== "move") throw this.invalid("event は enter・exit・move のどれかです");
    const places = this.store.places();
    const place = typeof raw.place === "string" && raw.place ? raw.place : Object.keys(places)[0];
    if (event !== "move" && (!place || !places[place])) throw this.invalid("登録地がありません。先に登録地を追加してください");
    const alias = this.resolveAlias("default") ?? { uuid: "", alias: "default", label: "", is_default: true, watch: false };
    const p = place ? places[place] : undefined;
    const ev = {
      id: 0,
      tile: alias.alias,
      uuid: alias.uuid,
      event,
      place: event === "move" ? null : (place ?? null),
      latitude: p?.lat ?? 35.68,
      longitude: p?.lon ?? 139.76,
      accuracy_m: 0,
      last_seen: null,
      detected_at: this.now().toISOString(),
      distance_m: 0,
    } as const;
    const from = event === "exit" ? (place ?? null) : null;
    const to = event === "enter" ? (place ?? null) : null;
    const r = await this.watcher.testNotify({ ...ev }, alias, from, to, this.store.getSettings());
    return { ...r, result: this.watcher.lastNotify?.result };
  }
}

function clampInt(v: unknown, def: number, min: number, max: number): number {
  const n = typeof v === "string" ? Number(v) : v;
  if (typeof n !== "number" || !Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}
