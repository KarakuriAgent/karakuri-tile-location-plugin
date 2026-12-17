// 見張り：見張る Tile の位置を定期的に読み、全測位点を記録し、登録地への出入りと大きな移動を見つけて Bot に知らせる
import { classify, haversineM, inQuietHours, jstDateTime, type Place } from "./geo.js";
import type { MoveEvent, Settings, Store, TileAlias, Watch } from "./store.js";
import type { TileClient } from "./tile-client.js";

export interface Logger {
  info(msg: string, data?: Record<string, unknown>): void;
  warn(msg: string, data?: Record<string, unknown>): void;
  error(msg: string, data?: Record<string, unknown>): void;
}

export interface Notification {
  instruction: string;
  payload: string;
  dedupeKey: string;
}

export type Deliver = (botId: string, n: Notification) => Promise<{ accepted: boolean; reason?: string }>;

export interface WatcherHealth {
  running: boolean;
  last_poll: string | null;
  last_error: string | null;
  last_notify: { at: string; result: string } | null;
  interval_sec: number;
}

export class Watcher {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running = false;
  private polling: Promise<unknown> | undefined;
  lastPoll: string | null = null;
  lastError: string | null = null;
  lastNotify: { at: string; result: string } | null = null;

  constructor(
    private readonly store: Store,
    private readonly client: TileClient,
    private readonly deliver: Deliver,
    private readonly log: Logger,
    private readonly now: () => Date = () => new Date(),
  ) {}

  start(): void {
    if (this.running) return;
    this.running = true;
    this.schedule(1_000);
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    await this.polling?.catch(() => undefined);
  }

  /** 設定を変えたときなど、すぐに読み直す */
  wake(): void {
    if (this.running) this.schedule(500);
  }

  health(): WatcherHealth {
    return {
      running: this.running,
      last_poll: this.lastPoll,
      last_error: this.lastError,
      last_notify: this.lastNotify,
      interval_sec: this.store.getSettings().poll_interval_sec,
    };
  }

  private schedule(ms: number): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.tick(), ms);
    this.timer.unref?.();
  }

  private async tick(): Promise<void> {
    if (!this.running) return;
    if (this.polling) {
      this.schedule(1_000);
      return;
    }
    this.polling = this.pollOnce()
      .then(() => {
        this.lastError = null;
      })
      .catch((e: unknown) => {
        this.lastError = e instanceof Error ? e.message : String(e);
        this.log.warn("poll failed", { error: this.lastError });
      })
      .finally(() => {
        this.polling = undefined;
      });
    await this.polling;
    if (this.running) this.schedule(Math.max(30, this.store.getSettings().poll_interval_sec) * 1000);
  }

  /** 1 回分。見つけた出来事を返す */
  async pollOnce(): Promise<MoveEvent[]> {
    const watched = this.store.aliases().filter((a) => a.watch);
    if (!watched.length) return [];
    const cfg = this.store.getSettings();
    const tiles = await this.client.tiles(true);
    this.lastPoll = this.now().toISOString();
    const fired: MoveEvent[] = [];
    for (const alias of watched) {
      const t = tiles.get(alias.uuid);
      if (!t || t.latitude == null || t.longitude == null) continue;
      const { latitude: lat, longitude: lon, accuracy_m: acc, last_seen: seen } = t;
      const st = this.store.getState(alias.uuid);
      if (st && st.last_seen === seen) continue; // 新しい測位がない
      const places = this.store.places();
      const prevPlace = st?.place ?? null;
      const place = classify(lat, lon, prevPlace, places, cfg.exit_margin_m);
      if (seen) {
        // 全測位点は精度が悪くても残す（画面側で絞れる）
        this.store.addFix({ tile: alias.alias, uuid: alias.uuid, last_seen: seen, latitude: lat, longitude: lon, accuracy_m: acc, place });
      }
      if (acc != null && acc > cfg.max_accuracy_m) continue;

      const anchor: [number, number] = st && st.anchor_lat != null && st.anchor_lon != null ? [st.anchor_lat, st.anchor_lon] : [lat, lon];
      const dist = haversineM(anchor[0], anchor[1], lat, lon);
      const base = {
        tile: alias.alias,
        uuid: alias.uuid,
        latitude: lat,
        longitude: lon,
        accuracy_m: acc,
        last_seen: seen,
        detected_at: this.now().toISOString(),
        distance_m: Math.round(dist * 10) / 10,
      };
      const events: Omit<MoveEvent, "id">[] = [];
      if (!st) {
        this.log.info("initial state", { tile: alias.alias, place });
      } else if (place !== prevPlace) {
        if (prevPlace) events.push({ ...base, event: "exit", place: prevPlace });
        if (place) events.push({ ...base, event: "enter", place });
      } else if (place === null && dist >= cfg.move_threshold_m) {
        events.push({ ...base, event: "move", place: null });
      }

      const movedAnchor = !st || events.length > 0;
      this.store.putState({
        uuid: alias.uuid,
        tile: alias.alias,
        place,
        anchor_lat: movedAnchor ? lat : anchor[0],
        anchor_lon: movedAnchor ? lon : anchor[1],
        last_seen: seen,
        latitude: lat,
        longitude: lon,
        accuracy_m: acc,
        updated_at: this.now().toISOString(),
      });
      for (const e of events) {
        const ev: MoveEvent = { ...e, id: this.store.addEvent(e) };
        this.log.info("event", { tile: ev.tile, event: ev.event, place: ev.place, distance_m: ev.distance_m });
        fired.push(ev);
        await this.dispatch(ev, alias, prevPlace, place, cfg, places);
      }
    }
    return fired;
  }

  /** 1 つの出来事を、知らせる Bot と、条件に合う見張りの依頼元に届ける。同じ Bot へは 1 通にまとめる */
  async dispatch(ev: MoveEvent, alias: TileAlias, from: string | null, to: string | null, cfg: Settings, places: Record<string, Place>): Promise<void> {
    if (!cfg.notify_enabled) return;
    const now = this.now();
    const targets = new Map<string, { instructions: string[]; watches: Watch[] }>();
    const target = (botId: string) => {
      let t = targets.get(botId);
      if (!t) targets.set(botId, (t = { instructions: [], watches: [] }));
      return t;
    };
    if (cfg.notify_bot_id && shouldNotify(ev, cfg, places, now)) target(cfg.notify_bot_id).instructions.push(...generalInstructions(ev, cfg, places));
    const defaultAlias = this.store.aliases().find((a) => a.is_default)?.alias ?? null;
    for (const w of this.store.watches(now.toISOString())) {
      if (!watchMatches(w, ev, defaultAlias)) continue;
      const t = target(w.bot_id);
      t.watches.push(w);
      t.instructions.push(watchInstruction(w, places));
    }
    if (!targets.size) return;
    const n = buildNotification(ev, alias, from, to, places, now);
    const results: string[] = [];
    for (const [botId, t] of targets) {
      const r = await this.send(botId, { ...n, instruction: t.instructions.join("\n\n") });
      results.push(`${botId}: ${r.accepted ? "届けました" : `届けませんでした（${r.reason}）`}`);
      if (!r.accepted) continue;
      for (const w of t.watches) {
        if (w.repeat) this.store.markWatchFired(w.id, now.toISOString());
        else this.store.deleteWatch(w.id);
      }
    }
    this.lastNotify = { at: now.toISOString(), result: results.join("、") };
  }

  /** 試しに、知らせる Bot へ送る（記録や見張りの依頼には触れない） */
  async testNotify(ev: MoveEvent, alias: TileAlias, from: string | null, to: string | null, cfg: Settings): Promise<{ accepted: boolean; reason?: string }> {
    const at = this.now().toISOString();
    if (!cfg.notify_bot_id) {
      this.lastNotify = { at, result: "知らせる Bot が選ばれていません" };
      return { accepted: false, reason: "no_bot" };
    }
    const places = this.store.places();
    const n = buildNotification(ev, alias, from, to, places, this.now(), true);
    const r = await this.send(cfg.notify_bot_id, { ...n, instruction: generalInstructions(ev, cfg, places).join("\n\n") });
    this.lastNotify = { at, result: r.accepted ? "届けました" : `届けませんでした（${r.reason}）` };
    return r;
  }

  private async send(botId: string, n: Notification): Promise<{ accepted: boolean; reason?: string }> {
    try {
      return await this.deliver(botId, n);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.log.warn("notify failed", { botId, error: msg });
      return { accepted: false, reason: msg };
    }
  }
}

export function shouldNotify(ev: MoveEvent, cfg: Settings, places: Record<string, Place>, now: Date): boolean {
  if (!cfg.notify_enabled || inQuietHours(cfg.quiet_start, cfg.quiet_end, now)) return false;
  if (ev.event === "move") return cfg.notify_move;
  const p = ev.place ? places[ev.place] : undefined;
  if (!p) return false;
  return ev.event === "enter" ? p.notify_enter : p.notify_exit;
}

/** 見張りの依頼に合うか。依頼は知らせない時間帯や登録地ごとの知らせの設定に関係なく届ける */
export function watchMatches(w: Watch, ev: MoveEvent, defaultAlias: string | null): boolean {
  if (w.event !== "any" && w.event !== ev.event) return false;
  if (w.place && w.place !== ev.place) return false;
  return (w.tile ?? defaultAlias) === ev.tile;
}

export function generalInstructions(ev: MoveEvent, cfg: Settings, places: Record<string, Place>): string[] {
  const target = ev.event === "move" ? null : ev.place;
  return [cfg.default_instruction.trim(), target ? (places[target]?.instruction ?? "").trim() : ""].filter(Boolean);
}

export function watchInstruction(w: Watch, places: Record<string, Place>): string {
  const ev = { enter: "着いたら", exit: "出たら", move: "大きく動いたら", any: "動きがあったら" }[w.event];
  const where = w.place ? `${places[w.place]?.label ?? w.place}に` : w.event === "move" ? "" : "どこかに";
  const once = w.repeat ? "毎回知らせる依頼です" : "1 回だけの依頼で、これで終わりです";
  return `見張りの依頼（id: ${w.id}、${where}${ev}、${once}）に当てはまりました。依頼の内容: ${w.tell || "（なし）"}`;
}

export function buildNotification(
  ev: MoveEvent,
  alias: Pick<TileAlias, "alias" | "label">,
  from: string | null,
  to: string | null,
  places: Record<string, Place>,
  now: Date,
  test = false,
): Omit<Notification, "instruction"> {
  const label = (p: string | null) => (p ? (places[p]?.label ?? p) : "登録地の外");
  const who = alias.label || alias.alias;
  const target = ev.event === "move" ? null : ev.place;
  const verb = { enter: "に到着", exit: "を出発", move: "付近へ移動" }[ev.event];
  const summary = `${test ? "【テスト】" : ""}${who} が${target ? ` ${label(target)} ` : ""}${verb}しました（${label(from)} → ${label(to)}）`;
  const lines = [
    summary,
    `出来事: tile.${ev.event}`,
    `Tile: ${who}（${alias.alias}）`,
    `時刻: ${jstDateTime(now)}（日本時間）`,
    ev.latitude != null && ev.longitude != null ? `位置: ${ev.latitude.toFixed(5)}, ${ev.longitude.toFixed(5)}` : "",
    ev.accuracy_m != null ? `誤差: 約 ${Math.round(ev.accuracy_m)} m` : "",
    ev.distance_m != null ? `前の記録点からの距離: 約 ${Math.round(ev.distance_m)} m` : "",
    ev.latitude != null && ev.longitude != null ? `地図: https://maps.google.com/?q=${ev.latitude},${ev.longitude}` : "",
  ].filter(Boolean);
  return { payload: lines.join("\n"), dedupeKey: test ? `test:${now.getTime()}` : `event:${ev.id}` };
}
