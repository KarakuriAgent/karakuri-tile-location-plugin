// tile-api（~/workspace/tile-api）からの取り込み：履歴・測位点・登録地・設定・別名・端末 ID
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SETTINGS_DEFAULTS, type Store, type TileAlias } from "./store.js";

export interface ImportResult {
  events: number;
  fixes: number;
  states: number;
  places: number;
  aliases: number;
  settings: number;
  clientUuid: boolean;
}

/** Python の isoformat（+00:00・マイクロ秒）を、JS の toISOString の形にそろえる */
export function normTs(v: unknown): string | null {
  if (typeof v !== "string" || !v) return null;
  const ms = Date.parse(v);
  return Number.isNaN(ms) ? v : new Date(ms).toISOString();
}

/**
 * tiles.yaml の `tiles:` の下だけを読む小さな読み取り。
 * 次の 2 つの書き方に対応する（tile-api の README の形）
 *   me:
 *     uuid: abc
 *     label: "Pixel"
 *   wallet: { uuid: def, label: "財布" }
 */
export function parseTilesYaml(text: string): TileAlias[] {
  const out: TileAlias[] = [];
  let inTiles = false;
  let cur: Record<string, string> | undefined;
  let curName = "";
  const flush = () => {
    if (cur && curName && cur.uuid) {
      out.push({
        uuid: cur.uuid,
        alias: curName,
        label: cur.label ?? "",
        is_default: cur.default === "true",
        watch: cur.watch === "true",
      });
    }
    cur = undefined;
    curName = "";
  };
  const scalar = (s: string) => {
    const v = s.replace(/\s+#.*$/, "").trim();
    const m = /^"(.*)"$/.exec(v) ?? /^'(.*)'$/.exec(v);
    return m ? m[1]! : v;
  };
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\t/g, "  ");
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const indent = line.length - line.trimStart().length;
    if (indent === 0) {
      flush();
      inTiles = /^tiles:\s*(#.*)?$/.test(line);
      continue;
    }
    if (!inTiles) continue;
    const m = /^(\s+)([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (!m) continue;
    const [, , key, rest] = m;
    if (indent <= 2) {
      flush();
      curName = key!;
      cur = {};
      const flow = /^\{(.*)\}\s*(#.*)?$/.exec(rest!.trim());
      if (flow) {
        for (const part of flow[1]!.split(",")) {
          const kv = /^\s*([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(part);
          if (kv) cur[kv[1]!] = scalar(kv[2]!);
        }
      }
    } else if (cur) {
      cur[key!] = scalar(rest!);
    }
  }
  flush();
  return out;
}

/**
 * tile-api のフォルダから取り込む。移動の記録・測位点・Tile ごとの状態は置き換え、
 * 登録地・別名・設定は上書きで足す
 */
export function importFromTileApi(store: Store, dir: string): ImportResult {
  const dbPath = join(dir, "state", "history.db");
  if (!existsSync(dbPath)) throw new Error(`${dbPath} が見つかりません`);
  const src = new DatabaseSync(dbPath, { readOnly: true });
  const result: ImportResult = { events: 0, fixes: 0, states: 0, places: 0, aliases: 0, settings: 0, clientUuid: false };
  const tables = new Set((src.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((r) => r.name));
  const all = (t: string) => (tables.has(t) ? (src.prepare(`SELECT * FROM ${t}`).all() as Record<string, unknown>[]) : []);

  const db = store.db;
  db.exec("BEGIN");
  try {
    db.exec("DELETE FROM events; DELETE FROM fixes; DELETE FROM tile_state;");
    const insEvent = db.prepare(
      "INSERT INTO events (detected_at, last_seen, tile, uuid, event, place, latitude, longitude, accuracy_m, distance_m) VALUES (?,?,?,?,?,?,?,?,?,?)",
    );
    for (const r of all("events").sort((a, b) => Number(a.id) - Number(b.id))) {
      insEvent.run(normTs(r.detected_at) ?? "", normTs(r.last_seen), str(r.tile), str(r.uuid), str(r.event), nstr(r.place), num(r.latitude), num(r.longitude), num(r.accuracy_m), num(r.distance_m));
      result.events++;
    }
    const insFix = db.prepare("INSERT OR IGNORE INTO fixes (tile, uuid, last_seen, latitude, longitude, accuracy_m, place) VALUES (?,?,?,?,?,?,?)");
    for (const r of all("fixes")) {
      const ts = normTs(r.last_seen);
      if (!ts || num(r.latitude) == null || num(r.longitude) == null) continue;
      if (Number(insFix.run(str(r.tile), str(r.uuid), ts, num(r.latitude), num(r.longitude), num(r.accuracy_m), nstr(r.place)).changes) > 0) result.fixes++;
    }
    for (const r of all("tile_state")) {
      store.putState({
        uuid: str(r.uuid),
        tile: str(r.tile),
        place: nstr(r.place),
        anchor_lat: num(r.anchor_lat),
        anchor_lon: num(r.anchor_lon),
        last_seen: normTs(r.last_seen),
        latitude: num(r.latitude),
        longitude: num(r.longitude),
        accuracy_m: num(r.accuracy_m),
        updated_at: normTs(r.updated_at),
      });
      result.states++;
    }
    for (const r of all("places")) {
      store.putPlace(str(r.name), {
        label: str(r.label) || str(r.name),
        lat: Number(r.lat),
        lon: Number(r.lon),
        radius_m: Number(r.radius_m ?? 250),
        notify_enter: !!r.notify_enter,
        notify_exit: !!r.notify_exit,
        instruction: str(r.instruction),
        sort: Number(r.sort ?? 0),
      });
      result.places++;
    }
    const settings: Record<string, unknown> = {};
    for (const r of all("settings")) {
      const k = str(r.key);
      if (k in SETTINGS_DEFAULTS && k !== "notify_bot_id") {
        try {
          settings[k] = JSON.parse(str(r.value));
          result.settings++;
        } catch {
          /* 読めない値は飛ばす */
        }
      }
    }
    store.putSettings(settings);

    const yamlPath = join(dir, "tiles.yaml");
    if (existsSync(yamlPath)) {
      for (const a of parseTilesYaml(readFileSync(yamlPath, "utf8"))) {
        store.putAlias(a);
        result.aliases++;
      }
    }
    const uuidPath = join(dir, "state", "client_uuid");
    if (existsSync(uuidPath)) {
      const id = readFileSync(uuidPath, "utf8").trim();
      if (/^[0-9a-f-]{8,64}$/i.test(id)) {
        store.setMeta("client_uuid", id);
        result.clientUuid = true;
      }
    }
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  } finally {
    src.close();
  }
  return result;
}

function str(v: unknown): string {
  return v == null ? "" : String(v);
}
function nstr(v: unknown): string | null {
  return v == null || v === "" ? null : String(v);
}
function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}
