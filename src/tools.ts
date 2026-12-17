// Bot が使う道具
import type { ToolDefinition, ToolDriver, ToolResult } from "@karakuri/plugin-sdk";
import { jstDateTime } from "./geo.js";
import type { TileService } from "./service.js";
import type { Fix, MoveEvent, Watch } from "./store.js";
import { TileError } from "./tile-client.js";

const TILE_ARG = {
  type: "string",
  description: "Tile の別名（例: me, wallet）・uuid・名前。省略すると既定の Tile（ふつうは本人のスマホ）",
};
const RANGE_ARGS = {
  date: { type: "string", description: "日本時間の 1 日（YYYY-MM-DD）。since / until より優先" },
  since: { type: "string", description: "この時刻以降（ISO 8601。タイムゾーンがなければ日本時間）" },
  until: { type: "string", description: "この時刻より前（ISO 8601。タイムゾーンがなければ日本時間）" },
};

export const TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    name: "tile_list",
    label: "Tile の一覧",
    description: "アカウントのすべての Tile と、それぞれの最後の位置・別名を返します。",
    defaultAction: "allow",
    inputSchema: { type: "object", properties: { refresh: { type: "boolean", description: "true なら Tile から取り直す" } } },
  },
  {
    name: "tile_location",
    label: "Tile の現在地",
    description:
      "Tile の現在地（緯度経度・誤差・いつの位置か）と、登録地（自宅など）の中にいるかを返します。「今どこ」「家にいる？」「財布どこ」に使います。位置が古いときは「最後に確認されたのは〜」と伝え、誤差があるので「〜付近」と言います。",
    defaultAction: "allow",
    inputSchema: {
      type: "object",
      properties: { tile: TILE_ARG, refresh: { type: "boolean", description: "true なら Tile から取り直す" } },
    },
  },
  {
    name: "tile_history",
    label: "Tile の移動の記録",
    description:
      "登録地に着いた（enter）・出た（exit）・登録地の外で大きく動いた（move）の記録を新しい順に返します。「何時に家を出た？」などに使います。どこに寄ったかは tile_track を使います。",
    defaultAction: "allow",
    inputSchema: {
      type: "object",
      properties: {
        tile: TILE_ARG,
        event: { type: "string", description: "種類で絞る。enter・exit・move をカンマ区切り" },
        ...RANGE_ARGS,
        limit: { type: "integer", minimum: 1, maximum: 1000, description: "最大件数（既定 100）" },
      },
    },
  },
  {
    name: "tile_track",
    label: "Tile の軌跡",
    description:
      "記録したすべての測位点（2 分おき程度）を古い順に返します。「今日どこに行った」「どこに寄った」に使います。同じ付近に点が固まっている時間帯が、止まっていた場所です。",
    defaultAction: "allow",
    inputSchema: {
      type: "object",
      properties: {
        tile: TILE_ARG,
        ...RANGE_ARGS,
        max_accuracy: { type: "number", description: "誤差がこの m を超える点を除く（例: 200）" },
        limit: { type: "integer", minimum: 1, maximum: 2000, description: "最大件数（既定 300。新しい方から数える）" },
      },
    },
  },
  {
    name: "tile_places",
    label: "Tile の登録地と設定",
    description: "登録地（自宅など）と知らせの設定、Tile の別名を返します。",
    defaultAction: "allow",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "tile_watch_add",
    label: "Tile の見張りを頼む",
    description:
      "「自宅を出たら教えて」「駅に着いたら知らせて」のような見張りを登録します。条件に合うと、bot_id の Bot（省略するとあなた）に知らせが届きます。place は登録地の ID（tile_places で確認）。登録地にない場所は、先に tile_put_place で登録します。登録したら id・条件・期限を依頼元に伝えます。",
    defaultAction: "allow",
    inputSchema: {
      type: "object",
      properties: {
        event: { type: "string", enum: ["enter", "exit", "move", "any"], description: "enter=着いたら、exit=出たら、move=登録地の外で大きく動いたら、any=どれでも（既定）" },
        place: { type: "string", description: "登録地の ID（例: home）。省略するとどの登録地でも" },
        tile: TILE_ARG,
        tell: { type: "string", description: "知らせるときに何をしてほしいか（例: 出発を知らせて傘の確認を促す）" },
        bot_id: { type: "string", description: "知らせる先の Bot の id か名前。省略するとあなた自身" },
        hours: { type: "number", description: "有効な時間。既定 24、0 で無期限" },
        repeat: { type: "boolean", description: "true なら条件に合うたびに毎回知らせる。既定は 1 回で終わり" },
      },
    },
  },
  {
    name: "tile_watch_list",
    label: "Tile の見張りの一覧",
    description: "登録されている見張りの依頼（期限内のもの）を返します。",
    defaultAction: "allow",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "tile_watch_remove",
    label: "Tile の見張りを取り消す",
    description: "見張りの依頼を id で取り消します。",
    defaultAction: "allow",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  },
  {
    name: "tile_put_place",
    label: "Tile の登録地を追加・変更",
    description:
      "登録地を追加・変更します。ユーザーに頼まれたときだけ使います。住所しか分からないときは緯度経度を調べ、登録前にユーザーに確かめます。instruction はその場所で出来事があったとき Bot が従う指示です。",
    defaultAction: "ask",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "英数字の短い ID（例: home, office）。同じ ID なら上書き" },
        label: { type: "string", description: "表示名（例: 会社）" },
        lat: { type: "number" },
        lon: { type: "number" },
        radius_m: { type: "number", description: "半径（m、20〜50000。既定 250）" },
        notify_enter: { type: "boolean", description: "着いたときに知らせる（既定 true）" },
        notify_exit: { type: "boolean", description: "出たときに知らせる（既定 true）" },
        instruction: { type: "string", description: "この場所で出来事があったときの指示" },
      },
      required: ["id"],
    },
  },
  {
    name: "tile_delete_place",
    label: "Tile の登録地を削除",
    description: "登録地を削除します。ユーザーに頼まれたときだけ使います。",
    defaultAction: "ask",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  },
  {
    name: "tile_update_settings",
    label: "Tile の知らせの設定を変更",
    description: "知らせの設定を変えます。ユーザーに頼まれたときだけ使います。指定した項目だけ変わります。",
    defaultAction: "ask",
    inputSchema: {
      type: "object",
      properties: {
        notify_enabled: { type: "boolean", description: "知らせ全体のオン・オフ（記録は続く）" },
        notify_move: { type: "boolean", description: "登録地の外で大きく動いたときも知らせる" },
        move_threshold_m: { type: "number", description: "大きく動いたとみなす距離（m、50 以上）" },
        poll_interval_sec: { type: "number", description: "位置を読む間隔（秒、30 以上）" },
        exit_margin_m: { type: "number", description: "出たとみなすまでの余白（m）" },
        max_accuracy_m: { type: "number", description: "これより誤差の大きい位置では判定しない（m）" },
        quiet_start: { type: "string", description: "知らせない時間帯の始まり（HH:MM 日本時間。空で無効）" },
        quiet_end: { type: "string", description: "知らせない時間帯の終わり（HH:MM 日本時間）" },
        default_instruction: { type: "string", description: "毎回の知らせに添える指示" },
      },
    },
  },
];

type Args = Record<string, unknown>;

const text = (body: unknown): ToolResult => ({ content: [{ type: "text", text: typeof body === "string" ? body : JSON.stringify(body, null, 1) }] });

const jst = (iso: string | null | undefined) => (iso ? jstDateTime(new Date(iso)) : null);

function eventView(e: MoveEvent) {
  return {
    time_jst: jst(e.detected_at),
    event: e.event,
    place: e.place,
    tile: e.tile,
    lat: e.latitude,
    lon: e.longitude,
    accuracy_m: e.accuracy_m,
    distance_m: e.distance_m,
  };
}

function watchView(w: Watch) {
  return {
    id: w.id,
    bot_id: w.bot_id,
    event: w.event,
    place: w.place,
    tile: w.tile ?? "（既定の Tile）",
    tell: w.tell,
    repeat: w.repeat,
    expires_jst: jst(w.expires_at) ?? "無期限",
    last_fired_jst: jst(w.last_fired),
  };
}

/** 測位点を短い行にする（トークンを抑える） */
function trackText(tile: string, pts: Fix[]): string {
  if (!pts.length) return `${tile}: この範囲の測位点はありません`;
  const lines = pts.map(
    (p) => `${jst(p.last_seen)} ${p.latitude.toFixed(5)},${p.longitude.toFixed(5)}${p.accuracy_m != null ? ` ±${Math.round(p.accuracy_m)}m` : ""}${p.place ? ` [${p.place}]` : ""}`,
  );
  return `${tile}: ${pts.length} 点（日本時間 緯度,経度 誤差 [登録地]）\n${lines.join("\n")}`;
}

export function createToolDriver(getService: () => TileService | undefined, helpers: { invalid(m: string): Error }): ToolDriver {
  const svc = () => {
    const s = getService();
    if (!s) throw helpers.invalid("Tile 位置情報プラグインがまだ起動していません");
    return s;
  };
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);

  return {
    kind: "tile",
    label: "Tile 位置情報",
    description: "Tile の現在地・登録地・移動の記録・軌跡（アカウントや登録地はプラグインの設定画面で設定します）",
    multiple: false,
    fields: [],
    parseConfig: () => ({}),

    async discover() {
      return TOOL_DEFINITIONS;
    },

    async execute(_p, tool, rawArgs, ctx) {
      const a = (rawArgs && typeof rawArgs === "object" ? rawArgs : {}) as Args;
      const s = svc();
      try {
        switch (tool) {
          case "tile_list": {
            const tiles = await s.listTiles(a.refresh === true);
            return text(tiles.map((t) => ({ ...t, last_seen_jst: jst(t.last_seen) })));
          }
          case "tile_location": {
            const loc = await s.location(str(a.tile), a.refresh === true);
            return text({ ...loc, last_seen_jst: jst(loc.last_seen), maps_url: loc.latitude != null ? `https://maps.google.com/?q=${loc.latitude},${loc.longitude}` : null });
          }
          case "tile_history": {
            const events = s.history({ tile: str(a.tile), event: str(a.event), date: str(a.date), since: str(a.since), until: str(a.until), limit: a.limit as number });
            return text({ count: events.length, events: events.map(eventView) });
          }
          case "tile_track": {
            const limit = typeof a.limit === "number" ? Math.min(2000, a.limit) : 300;
            const maxAcc = typeof a.max_accuracy === "number" ? a.max_accuracy : undefined;
            const r = s.track({ tile: str(a.tile), date: str(a.date), since: str(a.since), until: str(a.until), max_accuracy: maxAcc, limit });
            return text(trackText(r.tile, r.points));
          }
          case "tile_places": {
            const v = s.settingsView();
            const { notify_bot_id: _bot, ...settings } = v.settings;
            return text({ places: v.places, settings, aliases: v.aliases });
          }
          case "tile_watch_add": {
            const w = await s.addWatch(a, ctx?.agentId);
            return text({ registered: watchView(w) });
          }
          case "tile_watch_list": {
            const list = s.watches();
            return text(list.length ? list.map(watchView) : "見張りの依頼はありません");
          }
          case "tile_watch_remove": {
            const id = str(a.id);
            if (!id) throw helpers.invalid("id が必要です");
            return text(s.removeWatch(id));
          }
          case "tile_put_place": {
            const id = str(a.id);
            if (!id) throw helpers.invalid("id が必要です");
            const { id: _id, ...rest } = a;
            return text({ saved: s.putPlace(id, rest) });
          }
          case "tile_delete_place": {
            const id = str(a.id);
            if (!id) throw helpers.invalid("id が必要です");
            return text(s.deletePlace(id));
          }
          case "tile_update_settings": {
            const { notify_bot_id: _bot, ...rest } = a;
            const { notify_bot_id: _b, ...settings } = s.updateSettings(rest);
            return text({ settings });
          }
          default:
            throw helpers.invalid(`知らない道具です: ${tool}`);
        }
      } catch (e) {
        if (e instanceof TileError) return { ...text(`${e.message}。しばらくしてからもう一度試してください。`), isError: true };
        throw e;
      }
    },
  };
}
