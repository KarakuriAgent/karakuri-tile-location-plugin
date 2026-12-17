// 地図の画像（OpenStreetMap）の中継。画面の iframe は外の画像を読めないので、プラグインの API を通して渡す
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

const MAX_AGE_MS = 30 * 86_400_000;
const USER_AGENT = "karakuri-tile-location-plugin/0.1 (personal use)";

export class MapTiles {
  constructor(
    private readonly resolvePath: (rel: string) => string,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  async get(z: number, x: number, y: number): Promise<{ mimeType: string; data: string }> {
    if (![z, x, y].every(Number.isInteger) || z < 0 || z > 19 || x < 0 || y < 0 || x >= 2 ** z || y >= 2 ** z) {
      throw new RangeError("地図の位置が正しくありません");
    }
    const file = this.resolvePath(`maptiles/${z}/${x}/${y}.png`);
    const cached = await stat(file).catch(() => undefined);
    if (cached && Date.now() - cached.mtimeMs < MAX_AGE_MS) {
      return { mimeType: "image/png", data: (await readFile(file)).toString("base64") };
    }
    const res = await this.fetchFn(`https://tile.openstreetmap.org/${z}/${x}/${y}.png`, {
      headers: { "User-Agent": USER_AGENT },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      // 取れなくても、古い画像があれば使う
      if (cached) return { mimeType: "image/png", data: (await readFile(file)).toString("base64") };
      throw new Error(`地図の画像を取得できません（HTTP ${res.status}）`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, buf);
    return { mimeType: res.headers.get("content-type") ?? "image/png", data: buf.toString("base64") };
  }
}
