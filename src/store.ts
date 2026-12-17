// 保存：設定・登録地・Tile の別名・移動の記録（events）・全測位点（fixes）・Tile ごとの最新状態
// 表の形は tile-api（~/workspace/tile-api）と同じにして、そのまま取り込めるようにしている
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { Place } from "./geo.js";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  detected_at TEXT NOT NULL,
  last_seen   TEXT,
  tile        TEXT NOT NULL,
  uuid        TEXT NOT NULL,
  event       TEXT NOT NULL,
  place       TEXT,
  latitude    REAL,
  longitude   REAL,
  accuracy_m  REAL,
  distance_m  REAL
);
CREATE INDEX IF NOT EXISTS events_tile_time ON events(tile, detected_at);
CREATE TABLE IF NOT EXISTS fixes (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  tile        TEXT NOT NULL,
  uuid        TEXT NOT NULL,
  last_seen   TEXT NOT NULL,
  latitude    REAL NOT NULL,
  longitude   REAL NOT NULL,
  accuracy_m  REAL,
  place       TEXT,
  UNIQUE(uuid, last_seen)
);
CREATE INDEX IF NOT EXISTS fixes_tile_time ON fixes(tile, last_seen);
CREATE TABLE IF NOT EXISTS places (
  name          TEXT PRIMARY KEY,
  label         TEXT NOT NULL,
  lat           REAL NOT NULL,
  lon           REAL NOT NULL,
  radius_m      REAL NOT NULL DEFAULT 250,
  notify_enter  INTEGER NOT NULL DEFAULT 1,
  notify_exit   INTEGER NOT NULL DEFAULT 1,
  instruction   TEXT NOT NULL DEFAULT '',
  sort          INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tile_state (
  uuid        TEXT PRIMARY KEY,
  tile        TEXT NOT NULL,
  place       TEXT,
  anchor_lat  REAL,
  anchor_lon  REAL,
  last_seen   TEXT,
  latitude    REAL,
  longitude   REAL,
  accuracy_m  REAL,
  updated_at  TEXT
);
CREATE TABLE IF NOT EXISTS tiles (
  uuid        TEXT PRIMARY KEY,
  alias       TEXT NOT NULL UNIQUE,
  label       TEXT NOT NULL DEFAULT '',
  is_default  INTEGER NOT NULL DEFAULT 0,
  watch       INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS watches (
  id          TEXT PRIMARY KEY,
  bot_id      TEXT NOT NULL,
  event       TEXT NOT NULL,
  place       TEXT,
  tile        TEXT,
  tell        TEXT NOT NULL DEFAULT '',
  repeat      INTEGER NOT NULL DEFAULT 0,
  expires_at  TEXT,
  created_at  TEXT NOT NULL,
  created_by  TEXT,
  last_fired  TEXT
);
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

export interface Settings {
  /** Bot への知らせの大元のスイッチ（記録はいつでも残す） */
  notify_enabled: boolean;
  /** 登録地の外で大きく動いたときも知らせる */
  notify_move: boolean;
  move_threshold_m: number;
  poll_interval_sec: number;
  exit_margin_m: number;
  max_accuracy_m: number;
  /** 日本時間 HH:MM。この間は知らせない（空で無効） */
  quiet_start: string;
  quiet_end: string;
  /** 毎回の知らせに添える指示 */
  default_instruction: string;
  /** 知らせる先の Bot（空なら知らせない） */
  notify_bot_id: string;
}

export const SETTINGS_DEFAULTS: Settings = {
  notify_enabled: true,
  notify_move: false,
  move_threshold_m: 500,
  poll_interval_sec: 120,
  exit_margin_m: 150,
  max_accuracy_m: 1000,
  quiet_start: "",
  quiet_end: "",
  default_instruction: "",
  notify_bot_id: "",
};

export const PLACE_DEFAULTS = { radius_m: 250, notify_enter: true, notify_exit: true, instruction: "", sort: 0 };

export interface TileAlias {
  uuid: string;
  alias: string;
  label: string;
  is_default: boolean;
  watch: boolean;
}

export interface TileState {
  uuid: string;
  tile: string;
  place: string | null;
  anchor_lat: number | null;
  anchor_lon: number | null;
  last_seen: string | null;
  latitude: number | null;
  longitude: number | null;
  accuracy_m: number | null;
  updated_at: string | null;
}

export interface MoveEvent {
  id: number;
  detected_at: string;
  last_seen: string | null;
  tile: string;
  uuid: string;
  event: "enter" | "exit" | "move";
  place: string | null;
  latitude: number | null;
  longitude: number | null;
  accuracy_m: number | null;
  distance_m: number | null;
}

export interface Fix {
  id: number;
  tile: string;
  uuid: string;
  last_seen: string;
  latitude: number;
  longitude: number;
  accuracy_m: number | null;
  place: string | null;
}

/** 「〇〇したら知らせて」の依頼。条件に合ったら bot_id の Bot を起こす */
export interface Watch {
  id: string;
  bot_id: string;
  /** enter・exit・move・any（どれでも） */
  event: "enter" | "exit" | "move" | "any";
  /** 登録地の ID。null ならどこでも */
  place: string | null;
  /** Tile の別名。null なら既定の Tile */
  tile: string | null;
  /** 知らせるときに添える、依頼の内容 */
  tell: string;
  repeat: boolean;
  /** UTC ISO。null なら無期限 */
  expires_at: string | null;
  created_at: string;
  /** 登録した Bot（依頼元と違うことがある） */
  created_by: string | null;
  last_fired: string | null;
}

type Row = Record<string, SQLInputValue>;

export class Store {
  readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode=WAL");
    this.db.exec(SCHEMA);
  }

  close(): void {
    if (this.db.isOpen) this.db.close();
  }

  // ── 設定 ──
  getSettings(): Settings {
    const out: Record<string, unknown> = { ...SETTINGS_DEFAULTS };
    for (const r of this.db.prepare("SELECT key, value FROM settings").all() as { key: string; value: string }[]) {
      if (r.key in SETTINGS_DEFAULTS) {
        try {
          out[r.key] = JSON.parse(r.value);
        } catch {
          /* 壊れた値は既定のまま */
        }
      }
    }
    return out as unknown as Settings;
  }

  putSettings(values: Partial<Settings>): void {
    const st = this.db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)");
    for (const [k, v] of Object.entries(values)) st.run(k, JSON.stringify(v));
  }

  // ── 登録地 ──
  places(): Record<string, Place> {
    const out: Record<string, Place> = {};
    for (const r of this.db.prepare("SELECT * FROM places ORDER BY sort, name").all() as unknown as (Place & { name: string })[]) {
      const { name, ...p } = r;
      out[name] = { ...p, notify_enter: !!p.notify_enter, notify_exit: !!p.notify_exit };
    }
    return out;
  }

  putPlace(name: string, p: Place): void {
    this.db
      .prepare(
        `INSERT INTO places (name, label, lat, lon, radius_m, notify_enter, notify_exit, instruction, sort)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET label=excluded.label, lat=excluded.lat, lon=excluded.lon,
           radius_m=excluded.radius_m, notify_enter=excluded.notify_enter, notify_exit=excluded.notify_exit,
           instruction=excluded.instruction, sort=excluded.sort`,
      )
      .run(name, p.label, p.lat, p.lon, p.radius_m, p.notify_enter ? 1 : 0, p.notify_exit ? 1 : 0, p.instruction, p.sort);
  }

  deletePlace(name: string): boolean {
    return Number(this.db.prepare("DELETE FROM places WHERE name=?").run(name).changes) > 0;
  }

  // ── Tile の別名 ──
  aliases(): TileAlias[] {
    return (this.db.prepare("SELECT * FROM tiles ORDER BY is_default DESC, alias").all() as unknown as TileAlias[]).map((r) => ({
      ...r,
      is_default: !!r.is_default,
      watch: !!r.watch,
    }));
  }

  putAlias(a: TileAlias): void {
    // 取り込みの途中（すでにトランザクションの中）なら、そのまま中で書く
    const own = !this.db.isTransaction;
    if (own) this.db.exec("BEGIN");
    try {
      // 同じ別名を別の Tile が使っていたら外す。既定は 1 つだけ
      this.db.prepare("DELETE FROM tiles WHERE alias=? AND uuid<>?").run(a.alias, a.uuid);
      if (a.is_default) this.db.prepare("UPDATE tiles SET is_default=0 WHERE uuid<>?").run(a.uuid);
      this.db
        .prepare(
          `INSERT INTO tiles (uuid, alias, label, is_default, watch) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(uuid) DO UPDATE SET alias=excluded.alias, label=excluded.label,
             is_default=excluded.is_default, watch=excluded.watch`,
        )
        .run(a.uuid, a.alias, a.label, a.is_default ? 1 : 0, a.watch ? 1 : 0);
      if (own) this.db.exec("COMMIT");
    } catch (e) {
      if (own) this.db.exec("ROLLBACK");
      throw e;
    }
  }

  deleteAlias(uuid: string): boolean {
    return Number(this.db.prepare("DELETE FROM tiles WHERE uuid=?").run(uuid).changes) > 0;
  }

  // ── 状態 ──
  getState(uuid: string): TileState | undefined {
    return this.db.prepare("SELECT * FROM tile_state WHERE uuid=?").get(uuid) as TileState | undefined;
  }

  allStates(): TileState[] {
    return this.db.prepare("SELECT * FROM tile_state ORDER BY tile").all() as unknown as TileState[];
  }

  putState(s: TileState): void {
    this.insert("INSERT OR REPLACE", "tile_state", s as unknown as Row);
  }

  addEvent(e: Omit<MoveEvent, "id">): number {
    return Number(this.insert("INSERT", "events", e as unknown as Row).lastInsertRowid);
  }

  addFix(f: Omit<Fix, "id">): boolean {
    return Number(this.insert("INSERT OR IGNORE", "fixes", f as unknown as Row).changes) > 0;
  }

  track(tile: string, o: { since?: string; until?: string; maxAccuracy?: number; limit?: number } = {}): Fix[] {
    const where = ["tile=?"];
    const args: SQLInputValue[] = [tile];
    if (o.since) (where.push("last_seen>=?"), args.push(o.since));
    if (o.until) (where.push("last_seen<?"), args.push(o.until));
    if (o.maxAccuracy != null) (where.push("(accuracy_m IS NULL OR accuracy_m<=?)"), args.push(o.maxAccuracy));
    // 新しい方から limit 件を、古い順に並べて返す（線を引く順）
    const sql = `SELECT * FROM (SELECT * FROM fixes WHERE ${where.join(" AND ")} ORDER BY last_seen DESC LIMIT ?) ORDER BY last_seen`;
    return this.db.prepare(sql).all(...args, o.limit ?? 5000) as unknown as Fix[];
  }

  history(o: { tile?: string; events?: string[]; since?: string; until?: string; limit?: number } = {}): MoveEvent[] {
    const where: string[] = [];
    const args: SQLInputValue[] = [];
    if (o.tile) (where.push("tile=?"), args.push(o.tile));
    if (o.events?.length) (where.push(`event IN (${o.events.map(() => "?").join(",")})`), args.push(...o.events));
    if (o.since) (where.push("detected_at>=?"), args.push(o.since));
    if (o.until) (where.push("detected_at<?"), args.push(o.until));
    const sql = `SELECT * FROM events${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY detected_at DESC, id DESC LIMIT ?`;
    return this.db.prepare(sql).all(...args, o.limit ?? 100) as unknown as MoveEvent[];
  }

  counts(): { events: number; fixes: number } {
    const n = (t: string) => Number((this.db.prepare(`SELECT count(*) AS n FROM ${t}`).get() as { n: number }).n);
    return { events: n("events"), fixes: n("fixes") };
  }

  // ── 見張りの依頼 ──
  /** 期限切れを消してから返す */
  watches(now: string): Watch[] {
    this.db.prepare("DELETE FROM watches WHERE expires_at IS NOT NULL AND expires_at<=?").run(now);
    return (this.db.prepare("SELECT * FROM watches ORDER BY created_at, id").all() as unknown as Watch[]).map((w) => ({ ...w, repeat: !!w.repeat }));
  }

  addWatch(w: Watch): void {
    this.insert("INSERT", "watches", { ...w, repeat: w.repeat ? 1 : 0 } as unknown as Row);
  }

  deleteWatch(id: string): boolean {
    return Number(this.db.prepare("DELETE FROM watches WHERE id=?").run(id).changes) > 0;
  }

  markWatchFired(id: string, at: string): void {
    this.db.prepare("UPDATE watches SET last_fired=? WHERE id=?").run(at, id);
  }

  // ── その他 ──
  getMeta(key: string): string | undefined {
    return (this.db.prepare("SELECT value FROM meta WHERE key=?").get(key) as { value: string } | undefined)?.value;
  }

  setMeta(key: string, value: string): void {
    this.db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(key, value);
  }

  private insert(verb: string, table: string, row: Row) {
    const cols = Object.keys(row);
    return this.db
      .prepare(`${verb} INTO ${table} (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`)
      .run(...cols.map((c) => row[c] ?? null));
  }
}
