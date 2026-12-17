// 画面（iframe）から呼ぶ認証付き API（/v1/plugins/tile/api/*）
import type { PluginAuthedRouter, PluginHelpers } from "@karakuri/plugin-sdk";
import { homedir } from "node:os";
import { importFromTileApi } from "./importer.js";
import type { MapTiles } from "./maptiles.js";
import type { TileService } from "./service.js";
import { TileError } from "./tile-client.js";

export interface RouteDeps {
  service(): TileService | undefined;
  maptiles(): MapTiles | undefined;
  /** 取り込みのあと、端末 ID を切り替える */
  afterImport(): void;
  helpers: PluginHelpers;
}

export function buildRoutes(app: PluginAuthedRouter, d: RouteDeps): void {
  const h = d.helpers;
  const svc = () => {
    const s = d.service();
    if (!s) throw h.conflict("Tile 位置情報プラグインがまだ起動していません");
    return s;
  };
  const tileErr = (e: unknown): never => {
    if (e instanceof TileError) throw h.upstream(e.message);
    throw e;
  };
  const body = async (c: { req: { json(): Promise<unknown> } }): Promise<Record<string, unknown>> => {
    const v = await c.req.json().catch(() => undefined);
    if (!v || typeof v !== "object" || Array.isArray(v)) throw h.invalid("本文は JSON のオブジェクトにしてください");
    return v as Record<string, unknown>;
  };

  app.get("/overview", async (c) => c.json(await svc().overview({ tile: c.req.query("tile"), date: c.req.query("date") })));

  app.get("/tiles", async (c) => c.json({ tiles: await svc().listTiles(c.req.query("refresh") === "1").catch(tileErr) }));

  app.get("/settings", (c) => c.json(svc().settingsView()));
  app.put("/settings", async (c) => {
    svc().updateSettings(await body(c));
    return c.json(svc().settingsView());
  });

  app.put("/places/:name", async (c) => c.json(svc().putPlace(c.req.param("name"), await body(c))));
  app.delete("/places/:name", (c) => c.json(svc().deletePlace(c.req.param("name"))));

  app.put("/aliases/:uuid", async (c) => c.json(svc().putAlias(c.req.param("uuid"), await body(c))));
  app.delete("/aliases/:uuid", (c) => c.json(svc().deleteAlias(c.req.param("uuid"))));

  app.get("/watches", (c) => c.json({ watches: svc().watches() }));
  app.post("/watches", async (c) => c.json(await svc().addWatch(await body(c))));
  app.delete("/watches/:id", (c) => c.json(svc().removeWatch(c.req.param("id"))));

  app.post("/test-notify", async (c) => c.json(await svc().testNotify(await body(c))));

  app.post("/poll", async (c) => {
    const s = svc();
    const fired = await s.watcher.pollOnce().catch(tileErr);
    return c.json({ fired: fired.length, watcher: s.watcher.health() });
  });

  app.post("/import", async (c) => {
    const b = await body(c);
    let dir = typeof b.dir === "string" ? b.dir.trim() : "";
    if (dir === "~" || dir.startsWith("~/")) dir = homedir() + dir.slice(1);
    if (!dir.startsWith("/")) throw h.invalid("tile-api のフォルダを絶対パスで指定してください");
    const s = svc();
    let result;
    try {
      result = importFromTileApi(s.store, dir);
    } catch (e) {
      throw h.invalid(`取り込めませんでした: ${e instanceof Error ? e.message : String(e)}`);
    }
    d.afterImport();
    s.watcher.wake();
    return c.json(result);
  });

  app.get("/maptile/:z/:x/:y", async (c) => {
    const m = d.maptiles();
    if (!m) throw h.conflict("まだ起動していません");
    const [z, x, y] = [c.req.param("z"), c.req.param("x"), c.req.param("y")].map(Number) as [number, number, number];
    try {
      return c.json(await m.get(z, x, y));
    } catch (e) {
      if (e instanceof RangeError) throw h.invalid(e.message);
      throw h.upstream(e instanceof Error ? e.message : String(e));
    }
  });
}
