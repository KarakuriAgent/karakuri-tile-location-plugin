import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { classify, inQuietHours, timeRange, type Place } from "../src/geo.js";
import { importFromTileApi, normTs, parseTilesYaml } from "../src/importer.js";
import { TileService } from "../src/service.js";
import { Store } from "../src/store.js";
import { TileClient, type TileInfo } from "../src/tile-client.js";
import { createToolDriver } from "../src/tools.js";
import { buildNotification, generalInstructions, type Notification, Watcher } from "../src/watcher.js";

const HOME: Place = { label: "自宅", lat: 35.0, lon: 139.0, radius_m: 250, notify_enter: true, notify_exit: true, instruction: "家の指示", sort: 0 };
const silent = { info() {}, warn() {}, error() {} };
const invalid = (m: string) => new Error(m);
const notFound = (w: string, id: string) => new Error(`${w} ${id} not found`);

/** 北へ m メートル */
const north = (m: number) => 35.0 + m / 111_195;

describe("geo", () => {
  it("今いる登録地は半径＋余白まで出ていない扱いにする", () => {
    const places = { home: HOME };
    expect(classify(north(200), 139, null, places, 150)).toBe("home");
    expect(classify(north(300), 139, null, places, 150)).toBeNull();
    expect(classify(north(300), 139, "home", places, 150)).toBe("home");
    expect(classify(north(450), 139, "home", places, 150)).toBeNull();
  });

  it("日をまたぐ静かな時間帯", () => {
    const at = (hhmm: string) => new Date(`2026-12-17T${hhmm}:00+09:00`);
    expect(inQuietHours("23:00", "07:00", at("23:30"))).toBe(true);
    expect(inQuietHours("23:00", "07:00", at("06:59"))).toBe(true);
    expect(inQuietHours("23:00", "07:00", at("07:00"))).toBe(false);
    expect(inQuietHours("", "07:00", at("03:00"))).toBe(false);
  });

  it("date は日本時間の 1 日、タイムゾーンのない日時は日本時間", () => {
    expect(timeRange({ date: "2026-11-10" })).toEqual({ since: "2026-11-09T15:00:00.000Z", until: "2026-11-10T15:00:00.000Z" });
    expect(timeRange({ since: "2026-11-10T09:00" }).since).toBe("2026-11-10T00:00:00.000Z");
    expect(timeRange({ since: "2026-11-10T09:00:00+00:00" }).since).toBe("2026-11-10T09:00:00.000Z");
    expect(() => timeRange({ date: "11/10" })).toThrow();
  });
});

class FakeClient {
  tiles: Map<string, TileInfo> = new Map();
  set(uuid: string, lat: number, lon: number, seen: string, acc = 20) {
    this.tiles.set(uuid, { uuid, name: "Phone", kind: "PHONE", archetype: "", latitude: lat, longitude: lon, accuracy_m: acc, last_seen: seen, lost: false, dead: false });
  }
}

function setup(now = () => new Date("2026-12-17T12:00:00+09:00")) {
  const store = new Store(":memory:");
  const fake = new FakeClient();
  const client = { tiles: async () => fake.tiles, reset() {}, useClientUuid() {}, clientUuid: "x" } as unknown as TileClient;
  const sent: { botId: string; n: Notification }[] = [];
  const watcher = new Watcher(
    store,
    client,
    async (botId, n) => {
      sent.push({ botId, n });
      return { accepted: true };
    },
    silent,
    now,
  );
  const service = new TileService(store, client, watcher, invalid, notFound, now);
  store.putPlace("home", HOME);
  store.putAlias({ uuid: "u1", alias: "me", label: "Pixel", is_default: true, watch: true });
  store.putSettings({ notify_bot_id: "bot1" });
  return { store, fake, watcher, service, sent };
}

describe("watcher", () => {
  it("最初は状態だけ。出た・着いたを記録して知らせ、同じ測位は飛ばす", async () => {
    const { store, fake, watcher, sent } = setup();
    fake.set("u1", 35.0, 139.0, "2026-12-17T01:00:00.000Z");
    expect(await watcher.pollOnce()).toEqual([]);
    expect(store.getState("u1")?.place).toBe("home");

    fake.set("u1", north(1000), 139.0, "2026-12-17T01:02:00.000Z");
    const ev = await watcher.pollOnce();
    expect(ev.map((e) => [e.event, e.place])).toEqual([["exit", "home"]]);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.botId).toBe("bot1");
    expect(sent[0]!.n.instruction).toBe("家の指示");
    expect(sent[0]!.n.payload).toContain("Pixel が 自宅 を出発しました");
    expect(sent[0]!.n.dedupeKey).toBe(`event:${ev[0]!.id}`);

    expect(await watcher.pollOnce()).toEqual([]); // 同じ測位
    fake.set("u1", 35.0, 139.0, "2026-12-17T01:30:00.000Z");
    expect((await watcher.pollOnce()).map((e) => e.event)).toEqual(["enter"]);
    expect(store.counts()).toEqual({ events: 2, fixes: 3 });
  });

  it("登録地の外での大きな移動は、設定でオンのときだけ知らせる", async () => {
    const { store, fake, watcher, sent } = setup();
    fake.set("u1", north(2000), 139.0, "2026-12-17T01:00:00.000Z");
    await watcher.pollOnce();
    fake.set("u1", north(2300), 139.0, "2026-12-17T01:02:00.000Z");
    expect(await watcher.pollOnce()).toEqual([]); // 500 m 未満
    fake.set("u1", north(2700), 139.0, "2026-12-17T01:04:00.000Z");
    expect((await watcher.pollOnce()).map((e) => e.event)).toEqual(["move"]);
    expect(sent).toHaveLength(0);
    store.putSettings({ notify_move: true });
    fake.set("u1", north(3300), 139.0, "2026-12-17T01:06:00.000Z");
    expect((await watcher.pollOnce()).map((e) => e.event)).toEqual(["move"]);
    expect(sent).toHaveLength(1);
  });

  it("誤差の大きい点は記録だけして判定しない。静かな時間帯は知らせない", async () => {
    const { store, fake, watcher, sent } = setup(() => new Date("2026-12-17T23:30:00+09:00"));
    fake.set("u1", 35.0, 139.0, "2026-12-17T01:00:00.000Z");
    await watcher.pollOnce();
    fake.set("u1", north(5000), 139.0, "2026-12-17T01:02:00.000Z", 3000);
    expect(await watcher.pollOnce()).toEqual([]);
    expect(store.getState("u1")?.place).toBe("home");
    store.putSettings({ quiet_start: "23:00", quiet_end: "07:00" });
    fake.set("u1", north(5000), 139.0, "2026-12-17T01:04:00.000Z", 30);
    expect((await watcher.pollOnce()).map((e) => e.event)).toEqual(["exit"]);
    expect(sent).toHaveLength(0);
  });

  it("知らせる Bot がなければ試しの知らせは届けない", async () => {
    const { store, watcher } = setup();
    store.putSettings({ notify_bot_id: "" });
    const r = await watcher.testNotify(
      { id: 1, detected_at: "", last_seen: null, tile: "me", uuid: "u1", event: "enter", place: "home", latitude: 35, longitude: 139, accuracy_m: 10, distance_m: 0 },
      { uuid: "u1", alias: "me", label: "", is_default: true, watch: true },
      null,
      "home",
      store.getSettings(),
    );
    expect(r).toEqual({ accepted: false, reason: "no_bot" });
  });

  it("知らせの本文と指示", () => {
    const ev = { id: 7, detected_at: "", last_seen: null, tile: "me", uuid: "u1", event: "enter", place: "home", latitude: 35, longitude: 139, accuracy_m: 12.4, distance_m: 800 } as const;
    const n = buildNotification({ ...ev }, { alias: "me", label: "" }, null, "home", { home: HOME }, new Date("2026-12-17T08:05:00+09:00"));
    expect(generalInstructions({ ...ev }, { ...new Store(":memory:").getSettings(), default_instruction: "短く" }, { home: HOME })).toEqual(["短く", "家の指示"]);
    expect(n.payload.split("\n")[0]).toBe("me が 自宅 に到着しました（登録地の外 → 自宅）");
    expect(n.payload).toContain("時刻: 2026-12-17 08:05（日本時間）");
    expect(n.payload).toContain("誤差: 約 12 m");
    expect(n.dedupeKey).toBe("event:7");
  });
});

describe("見張りの依頼", () => {
  const leaveHome = async (fake: FakeClient, watcher: Watcher, t = "01:02") => {
    fake.set("u1", 35.0, 139.0, "2026-12-17T01:00:00.000Z");
    await watcher.pollOnce();
    fake.set("u1", north(1000), 139.0, `2026-12-17T${t}:00.000Z`);
    return watcher.pollOnce();
  };

  it("条件に合うと依頼元に届き、1 回だけの依頼は消える。同じ Bot への知らせは 1 通にまとめる", async () => {
    const { fake, watcher, service, sent } = setup();
    service.listBots = async () => [{ id: "bot1", name: "ロボ花音" }, { id: "bot2", name: "予定マン" }];
    const w1 = await service.addWatch({ event: "exit", place: "home", tell: "傘の確認を促す" }, "bot2");
    await service.addWatch({ event: "enter", place: "home", tell: "おかえり" }, "bot2");
    await service.addWatch({ event: "any", tell: "毎回", repeat: true, bot_id: "ロボ花音" }, "bot2");
    expect(w1).toMatchObject({ bot_id: "bot2", event: "exit", place: "home", tile: null, repeat: false, created_by: "bot2" });
    expect(w1.expires_at).toBe("2026-12-18T03:00:00.000Z");

    await leaveHome(fake, watcher);
    expect(sent.map((x) => x.botId).sort()).toEqual(["bot1", "bot2"]);
    const toBot2 = sent.find((x) => x.botId === "bot2")!.n;
    expect(toBot2.instruction).toContain(`見張りの依頼（id: ${w1.id}、自宅に出たら、1 回だけの依頼で、これで終わりです）`);
    expect(toBot2.instruction).toContain("依頼の内容: 傘の確認を促す");
    const toBot1 = sent.find((x) => x.botId === "bot1")!.n;
    expect(toBot1.instruction.split("\n\n")).toHaveLength(2); // 家の指示 ＋ 見張り
    expect(toBot1.instruction).toContain("家の指示");
    expect(toBot1.instruction).toContain("毎回知らせる依頼です");

    const left = service.watches();
    expect(left.map((w) => w.event).sort()).toEqual(["any", "enter"]);
    expect(left.find((w) => w.event === "any")!.last_fired).not.toBeNull();
  });

  it("知らせない時間帯でも依頼は届く。知らせ全体がオフなら届かない。期限が切れたら消える", async () => {
    let now = new Date("2026-12-17T23:30:00+09:00");
    const { store, fake, watcher, service, sent } = setup(() => now);
    store.putSettings({ quiet_start: "23:00", quiet_end: "07:00" });
    await service.addWatch({ event: "exit", place: "home" }, "bot2");
    await leaveHome(fake, watcher);
    expect(sent.map((x) => x.botId)).toEqual(["bot2"]);

    store.putSettings({ notify_enabled: false });
    await service.addWatch({ event: "enter", repeat: true }, "bot2");
    fake.set("u1", 35.0, 139.0, "2026-12-17T01:10:00.000Z");
    await watcher.pollOnce();
    expect(sent).toHaveLength(1);

    await service.addWatch({ event: "any", hours: 1 }, "bot2");
    now = new Date("2026-12-18T01:00:00+09:00");
    expect(service.watches().map((w) => w.event)).toEqual(["enter"]);
  });

  it("Tile や場所が違えば届かない", async () => {
    const { store, fake, watcher, service, sent } = setup();
    store.putPlace("office", { ...HOME, label: "会社", lat: 36 });
    store.putAlias({ uuid: "u2", alias: "wallet", label: "財布", is_default: false, watch: true });
    await service.addWatch({ event: "exit", place: "office" }, "bot2");
    await service.addWatch({ event: "exit", tile: "wallet" }, "bot2");
    await leaveHome(fake, watcher);
    expect(sent.map((x) => x.botId)).toEqual(["bot1"]); // いつもの知らせだけ
    expect(service.watches()).toHaveLength(2);
  });

  it("登録の入力を確かめる", async () => {
    const { store, service } = setup();
    service.listBots = async () => [{ id: "bot2", name: "予定マン" }];
    await expect(service.addWatch({ event: "exit", place: "station" }, "bot2")).rejects.toThrow("登録地 'station' がありません");
    await expect(service.addWatch({ event: "move", place: "home" }, "bot2")).rejects.toThrow("place を付けられません");
    await expect(service.addWatch({ event: "arrive" }, "bot2")).rejects.toThrow("event は");
    await expect(service.addWatch({ event: "exit" }, "nobody")).rejects.toThrow("Bot 'nobody' がありません");
    await expect(service.addWatch({ event: "exit" })).rejects.toThrow("bot_id");
    await expect(service.addWatch({ tile: "wallet" }, "bot2")).rejects.toThrow("別名がありません");
    store.putAlias({ uuid: "u2", alias: "wallet", label: "", is_default: false, watch: false });
    await expect(service.addWatch({ tile: "wallet" }, "bot2")).rejects.toThrow("見張っていません");
    expect((await service.addWatch({ event: "exit", hours: 0 }, "予定マン")).expires_at).toBeNull();
    expect(() => service.removeWatch("zzz")).toThrow("not found");
  });

  it("道具から登録すると、依頼元は呼んだ Bot になる", async () => {
    const { service } = setup();
    const driver = createToolDriver(() => service, { invalid });
    const r = await driver.execute({} as never, "tile_watch_add", { event: "exit", place: "home", tell: "知らせて" }, { agentId: "bot9" } as never);
    const body = JSON.parse((r.content[0] as { text: string }).text);
    expect(body.registered).toMatchObject({ bot_id: "bot9", event: "exit", place: "home", tile: "（既定の Tile）" });
    const txt = async (tool: string, args: object) => ((await driver.execute({} as never, tool, args, {} as never)).content[0] as { text: string }).text;
    const list = JSON.parse(await txt("tile_watch_list", {}));
    expect(list).toHaveLength(1);
    await driver.execute({} as never, "tile_watch_remove", { id: body.registered.id }, {} as never);
    expect(await txt("tile_watch_list", {})).toBe("見張りの依頼はありません");
  });
});

describe("service", () => {
  it("設定と登録地の入力を確かめる", () => {
    const { service } = setup();
    expect(() => service.updateSettings({ poll_interval_sec: 10 })).toThrow("30 秒以上");
    expect(() => service.updateSettings({ quiet_start: "7:00" })).toThrow("HH:MM");
    expect(() => service.updateSettings({ unknown: 1 })).toThrow("知らない設定");
    expect(service.updateSettings({ notify_move: true, quiet_start: "23:00" }).notify_move).toBe(true);
    expect(() => service.putPlace("会社", { lat: 1, lon: 1 })).toThrow("ID");
    expect(() => service.putPlace("office", { lat: 1 })).toThrow("lat と lon");
    expect(() => service.putPlace("office", { lat: 1, lon: 1, radius_m: 5 })).toThrow("radius_m");
    expect(service.putPlace("office", { lat: "35.6", lon: 139.7, notify_exit: false })).toMatchObject({ label: "office", radius_m: 250, notify_enter: true, notify_exit: false });
  });

  it("別名・既定は 1 つだけ", () => {
    const { service, store } = setup();
    service.putAlias("u2", { alias: "wallet", label: "財布", is_default: true });
    expect(store.aliases().filter((a) => a.is_default).map((a) => a.alias)).toEqual(["wallet"]);
    service.putAlias("u3", { alias: "wallet" });
    expect(store.aliases().map((a) => a.uuid).sort()).toEqual(["u1", "u3"]);
    expect(() => service.putAlias("u4", { alias: "財布" })).toThrow("別名");
  });
});

describe("tools", () => {
  it("現在地・軌跡・設定の変更", async () => {
    const { fake, watcher, service } = setup();
    fake.set("u1", 35.0, 139.0, "2026-12-17T01:00:00.000Z");
    await watcher.pollOnce();
    fake.set("u1", north(1000), 139.0, "2026-12-17T01:02:00.000Z");
    await watcher.pollOnce();
    const driver = createToolDriver(() => service, { invalid });
    const p = {} as never;
    const ctx = {} as never;
    const text = (r: { content: { type: string; text?: string }[] }) => (r.content[0] as { text: string }).text;

    const loc = JSON.parse(text(await driver.execute(p, "tile_location", {}, ctx)));
    expect(loc).toMatchObject({ alias: "me", place: null, place_label: null, last_seen_jst: "2026-12-17 10:02" });

    const track = text(await driver.execute(p, "tile_track", { date: "2026-12-17" }, ctx));
    expect(track.split("\n")).toHaveLength(3);
    expect(track).toContain("2026-12-17 10:00 35.00000,139.00000 ±20m [home]");

    const hist = JSON.parse(text(await driver.execute(p, "tile_history", { event: "exit" }, ctx)));
    expect(hist.events[0]).toMatchObject({ event: "exit", place: "home", time_jst: "2026-12-17 12:00" });

    const st = JSON.parse(text(await driver.execute(p, "tile_update_settings", { notify_move: true, notify_bot_id: "evil" }, ctx)));
    expect(st.settings.notify_move).toBe(true);
    expect(st.settings.notify_bot_id).toBeUndefined();
    expect(service.store.getSettings().notify_bot_id).toBe("bot1");

    const defs = await driver.discover(p, new AbortController().signal);
    expect(defs.filter((d) => d.defaultAction === "ask").map((d) => d.name).sort()).toEqual(["tile_delete_place", "tile_put_place", "tile_update_settings"]);
  });
});

describe("TileClient", () => {
  it("フォームでログインし、クッキーを付けて取得する。412 は飛ばし、401 ならログインし直す", async () => {
    const calls: { method: string; url: string; body?: string; cookie?: string }[] = [];
    let tileStatesCalls = 0;
    const fakeFetch = (async (url: string, init: RequestInit) => {
      const h = init.headers as Record<string, string>;
      calls.push({ method: init.method!, url, body: init.body as string | undefined, cookie: h.Cookie });
      const json = (status: number, body: unknown, cookie?: string) =>
        new Response(JSON.stringify(body), { status, headers: cookie ? { "set-cookie": cookie, "content-type": "application/json" } : { "content-type": "application/json" } });
      if (url.endsWith("/sessions")) return json(200, { result: { session_expiration_timestamp: Date.now() + 3_600_000, user: { user_uuid: "u" } } }, `SESSION=s${calls.length}; Path=/; HttpOnly`);
      if (url.includes("/clients/")) return json(200, { result: {} });
      if (url.endsWith("/tiles/tile_states")) {
        tileStatesCalls++;
        if (tileStatesCalls === 2) return json(401, {});
        return json(200, { result: [{ tile_id: "a" }, { tile_id: "label" }] });
      }
      if (url.endsWith("/tiles/a")) return json(200, { result: { tile_uuid: "a", name: "財布", tile_type: "TILE", archetype: "WALLET", is_dead: false, last_tile_state: { latitude: 35, longitude: 139, h_accuracy: 12, timestamp: 1_765_000_000_000, is_lost: false } } });
      if (url.endsWith("/tiles/label")) return json(412, {});
      return json(404, {});
    }) as unknown as typeof fetch;
    let saved = "";
    const c = new TileClient({ credentials: async () => ({ email: "a@b.c", password: "p w" }), onClientUuid: (id) => (saved = id), fetch: fakeFetch, cacheTtlMs: 0 });
    expect(saved).toBe(c.clientUuid);

    const tiles = await c.tiles();
    expect([...tiles.keys()]).toEqual(["a"]);
    expect(tiles.get("a")).toMatchObject({ name: "財布", accuracy_m: 12, last_seen: new Date(1_765_000_000_000).toISOString(), lost: false });
    const login = calls.find((x) => x.url.endsWith("/sessions"))!;
    expect(login.body).toBe("email=a%40b.c&password=p+w");
    expect(calls.find((x) => x.url.endsWith("/tile_states"))!.cookie).toBe("SESSION=s2");

    await c.tiles(true); // 401 → ログインし直す
    expect(calls.filter((x) => x.url.endsWith("/sessions"))).toHaveLength(2);
    expect(tileStatesCalls).toBe(3);
  });

  it("アカウントがなければ分かるエラー", async () => {
    const c = new TileClient({ credentials: async () => undefined, fetch: (async () => new Response("{}")) as unknown as typeof fetch });
    await expect(c.tiles()).rejects.toThrow("メールアドレスとパスワード");
  });
});

describe("importer", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tile-api-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("tiles.yaml の 2 つの書き方を読む", () => {
    const a = parseTilesYaml(`# コメント
tiles:
  me:
    uuid: aaa
    label: "Pixel 9 Pro"
    default: true   # 既定
    watch: true
  wallet:  { uuid: bbb, label: "財布" }
  nouuid: { label: "x" }
other:
  x: 1
`);
    expect(a).toEqual([
      { uuid: "aaa", alias: "me", label: "Pixel 9 Pro", is_default: true, watch: true },
      { uuid: "bbb", alias: "wallet", label: "財布", is_default: false, watch: false },
    ]);
  });

  it("tile-api の DB を取り込み、時刻をそろえる", () => {
    mkdirSync(join(dir, "state"));
    const src = new DatabaseSync(join(dir, "state", "history.db"));
    src.exec(`
      CREATE TABLE events (id INTEGER PRIMARY KEY, detected_at TEXT, last_seen TEXT, tile TEXT, uuid TEXT, event TEXT, place TEXT, latitude REAL, longitude REAL, accuracy_m REAL, distance_m REAL);
      CREATE TABLE fixes (id INTEGER PRIMARY KEY, tile TEXT, uuid TEXT, last_seen TEXT, latitude REAL, longitude REAL, accuracy_m REAL, place TEXT);
      CREATE TABLE places (name TEXT PRIMARY KEY, label TEXT, lat REAL, lon REAL, radius_m REAL, notify_enter INTEGER, notify_exit INTEGER, instruction TEXT, sort INTEGER);
      CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE tile_state (uuid TEXT PRIMARY KEY, tile TEXT, place TEXT, anchor_lat REAL, anchor_lon REAL, last_seen TEXT, latitude REAL, longitude REAL, accuracy_m REAL, updated_at TEXT);
      INSERT INTO events VALUES (1, '2026-11-10T04:30:00+00:00', '2026-11-10T04:29:46.565000+00:00', 'me', 'aaa', 'exit', 'home', 35, 139, 10, 400);
      INSERT INTO fixes VALUES (1, 'me', 'aaa', '2026-11-10T04:29:46.565000+00:00', 35, 139, 10, NULL);
      INSERT INTO places VALUES ('home', '自宅', 35, 139, 250, 1, 0, '', 0);
      INSERT INTO settings VALUES ('notify_move', 'true'), ('quiet_start', '"23:00"'), ('bogus', '1');
      INSERT INTO tile_state VALUES ('aaa', 'me', NULL, 35, 139, '2026-11-10T04:29:46.565000+00:00', 35, 139, 10, '2026-11-10T04:30:00+00:00');
    `);
    src.close();
    writeFileSync(join(dir, "tiles.yaml"), "tiles:\n  me: { uuid: aaa, label: \"Pixel\", default: true, watch: true }\n");
    writeFileSync(join(dir, "state", "client_uuid"), "0f0e0d0c-1111-2222-3333-444455556666\n");

    const store = new Store(":memory:");
    store.addEvent({ detected_at: "x", last_seen: null, tile: "old", uuid: "o", event: "move", place: null, latitude: 0, longitude: 0, accuracy_m: 0, distance_m: 0 });
    const r = importFromTileApi(store, dir);
    expect(r).toEqual({ events: 1, fixes: 1, states: 1, places: 1, aliases: 1, settings: 2, clientUuid: true });
    expect(store.history()).toHaveLength(1);
    expect(store.history()[0]).toMatchObject({ detected_at: "2026-11-10T04:30:00.000Z", last_seen: "2026-11-10T04:29:46.565Z" });
    expect(store.getState("aaa")?.last_seen).toBe("2026-11-10T04:29:46.565Z");
    expect(store.places().home).toMatchObject({ label: "自宅", notify_enter: true, notify_exit: false });
    expect(store.getSettings()).toMatchObject({ notify_move: true, quiet_start: "23:00" });
    expect(store.aliases()[0]).toMatchObject({ alias: "me", is_default: true, watch: true });
    expect(store.getMeta("client_uuid")).toBe("0f0e0d0c-1111-2222-3333-444455556666");
  });

  it("DB がなければ失敗して何も変えない", () => {
    const store = new Store(":memory:");
    expect(() => importFromTileApi(store, dir)).toThrow("見つかりません");
    expect(normTs("2026-11-10T04:30:00+00:00")).toBe("2026-11-10T04:30:00.000Z");
  });
});
