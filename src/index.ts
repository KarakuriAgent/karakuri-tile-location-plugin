import type { KarakuriPlugin, PluginSettingField } from "@karakuri/plugin-sdk";
import { MapTiles } from "./maptiles.js";
import { buildRoutes } from "./routes.js";
import { TileService } from "./service.js";
import { Store } from "./store.js";
import { TileClient } from "./tile-client.js";
import { createToolDriver } from "./tools.js";
import { type Deliver, Watcher } from "./watcher.js";

export const SETTING_FIELDS: PluginSettingField[] = [
  { name: "email", label: "Tile のメールアドレス", type: "text", required: true, hint: "Tile アプリにログインしているアカウント" },
  { name: "password", label: "Tile のパスワード", type: "secret", required: true, hint: "暗号化して保管します" },
];

interface Running {
  store: Store;
  client: TileClient;
  watcher: Watcher;
  service: TileService;
  maptiles: MapTiles;
}

let running: Running | undefined;
/** start でつなぐ、Bot へ届ける口 */
let deliver: Deliver | undefined;

const plugin: KarakuriPlugin = {
  setup(ctx) {
    const settings = ctx.settings;
    ctx.registerSettings({
      fields: SETTING_FIELDS,
      parse(raw) {
        const email = typeof raw.email === "string" ? raw.email.trim() : "";
        if (email && !/^[^\s@]+@[^\s@]+$/.test(email)) throw ctx.helpers.invalid("メールアドレスの形式が正しくありません");
        return { email };
      },
      onChange() {
        // アカウントが変わったら、次の取得でログインし直す
        running?.client.reset();
        running?.watcher.wake();
      },
    });

    ctx.registerToolDriver(createToolDriver(() => running?.service, ctx.helpers));

    ctx.registerRoutes((app) =>
      buildRoutes(app, {
        service: () => running?.service,
        maptiles: () => running?.maptiles,
        afterImport: () => {
          const id = running?.store.getMeta("client_uuid");
          if (id) running?.client.useClientUuid(id);
        },
        helpers: ctx.helpers,
      }),
    );

    // start より前に作っておく（start が失敗しても道具と画面がエラーを返せるように）
    const store = new Store(ctx.storage.resolvePath("tile.db"));
    const client = new TileClient({
      credentials: async () => {
        const v = await settings.get();
        const email = typeof v.email === "string" ? v.email.trim() : "";
        const password = (await settings.secret("password")) ?? "";
        return email && password ? { email, password } : undefined;
      },
      clientUuid: store.getMeta("client_uuid"),
      onClientUuid: (id) => store.setMeta("client_uuid", id),
    });
    const log = ctx.logger;
    const watcher = new Watcher(
      store,
      client,
      async (botId, n) => (deliver ? deliver(botId, n) : { accepted: false, reason: "not_started" }),
      log,
    );
    const service = new TileService(store, client, watcher, ctx.helpers.invalid, ctx.helpers.notFound);
    const maptiles = new MapTiles((rel) => ctx.storage.resolvePath(rel));
    running = { store, client, watcher, service, maptiles };
    ctx.logger.info("Tile plugin registered");
  },

  start(rt) {
    deliver = async (botId, n) => {
      const r = await rt.bots.deliverEvent({ botId, sourceName: "Tile", instruction: n.instruction || undefined, payload: n.payload, dedupeKey: n.dedupeKey });
      return r.accepted ? { accepted: true } : { accepted: false, reason: r.reason };
    };
    if (running) running.service.listBots = () => rt.bots.list();
    running?.watcher.start();
  },

  async stop() {
    const r = running;
    running = undefined;
    deliver = undefined;
    if (!r) return;
    await r.watcher.stop();
    r.store.close();
  },
};

export default plugin;
