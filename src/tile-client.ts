// Tile の非公式 API（pytile と同じやりとり）。ログインはクッキーのセッションで続く
import { randomUUID } from "node:crypto";

const API_URL = "https://production.tile-api.com/api/v1";
const APP_ID = "ios-tile-production";
const APP_VERSION = "2.89.1.4774";
const API_VERSION = "1.0";
const USER_AGENT = "Tile/4774 CFNetwork/1312 Darwin/21.0.0";
const LOCALE = "en-US";
const TIMEOUT_MS = 15_000;

export interface TileInfo {
  uuid: string;
  name: string;
  kind: string;
  archetype: string;
  latitude: number | null;
  longitude: number | null;
  accuracy_m: number | null;
  /** Tile 側の測位時刻（UTC ISO） */
  last_seen: string | null;
  lost: boolean;
  dead: boolean;
}

export class TileError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "TileError";
  }
}

export class TileAuthError extends TileError {
  override name = "TileAuthError";
}

type FetchFn = typeof fetch;

export interface TileClientOptions {
  credentials(): Promise<{ email: string; password: string } | undefined>;
  /** 同じ端末として扱われるよう、一度決めた ID を使い続ける */
  clientUuid?: string;
  onClientUuid?(uuid: string): void;
  /** 一覧の使い回し時間 */
  cacheTtlMs?: number;
  fetch?: FetchFn;
}

export class TileClient {
  private cookies = new Map<string, string>();
  private sessionExpiry: number | undefined;
  private clientEstablished = false;
  private loggedInAs: string | undefined;
  private cache: { at: number; tiles: Map<string, TileInfo> } | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  private uuid: string;

  constructor(private readonly opts: TileClientOptions) {
    this.uuid = opts.clientUuid || randomUUID();
    if (!opts.clientUuid) opts.onClientUuid?.(this.uuid);
  }

  get clientUuid(): string {
    return this.uuid;
  }

  /** 取り込んだ端末 ID に切り替える（次の取得でログインし直す） */
  useClientUuid(id: string): void {
    if (id === this.uuid) return;
    this.uuid = id;
    this.clientEstablished = false;
    this.reset();
  }

  /** 設定が変わったときに、ログインし直させる */
  reset(): void {
    this.cookies.clear();
    this.sessionExpiry = undefined;
    this.loggedInAs = undefined;
    this.cache = undefined;
  }

  /** 全 Tile（uuid ごと）。force でなければ cacheTtlMs の間は前の結果を返す */
  tiles(force = false): Promise<Map<string, TileInfo>> {
    // 同時に呼ばれても、ログインや取得を重ねない
    const run = this.queue.then(() => this.fetchTiles(force));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async fetchTiles(force: boolean): Promise<Map<string, TileInfo>> {
    const ttl = this.opts.cacheTtlMs ?? 60_000;
    if (!force && this.cache && Date.now() - this.cache.at < ttl) return this.cache.tiles;
    await this.ensureSession();
    let tiles: Map<string, TileInfo>;
    try {
      tiles = await this.getTiles();
    } catch (e) {
      if (!(e instanceof TileAuthError)) throw e;
      this.reset();
      await this.ensureSession();
      tiles = await this.getTiles();
    }
    this.cache = { at: Date.now(), tiles };
    return tiles;
  }

  private async ensureSession(): Promise<void> {
    const cred = await this.opts.credentials();
    if (!cred?.email || !cred.password) throw new TileAuthError("Tile のメールアドレスとパスワードが設定されていません");
    if (this.loggedInAs !== cred.email) this.reset();
    if (this.sessionExpiry && this.sessionExpiry > Date.now() + 60_000) return;
    if (!this.clientEstablished) {
      await this.request("PUT", `clients/${this.clientUuid}`, { app_id: APP_ID, app_version: APP_VERSION, locale: LOCALE });
      this.clientEstablished = true;
    }
    const resp = await this.request("POST", `clients/${this.clientUuid}/sessions`, { email: cred.email, password: cred.password });
    const result = (resp as { result?: { session_expiration_timestamp?: number } }).result;
    this.sessionExpiry = typeof result?.session_expiration_timestamp === "number" ? result.session_expiration_timestamp : Date.now() + 3_600_000;
    this.loggedInAs = cred.email;
  }

  private async getTiles(): Promise<Map<string, TileInfo>> {
    const states = (await this.request("GET", "tiles/tile_states")) as { result?: { tile_id: string }[] };
    const ids = (states.result ?? []).map((s) => s.tile_id);
    const details = await Promise.allSettled(ids.map((id) => this.request("GET", `tiles/${id}`)));
    const out = new Map<string, TileInfo>();
    for (const d of details) {
      if (d.status === "rejected") {
        // ラベル型の Tile は 412 を返す。ほかの失敗も、その 1 つだけ飛ばす
        if (d.reason instanceof TileAuthError) throw d.reason;
        continue;
      }
      const info = parseTile((d.value as { result?: unknown }).result);
      if (info) out.set(info.uuid, info);
    }
    return out;
  }

  private async request(method: string, endpoint: string, form?: Record<string, string>): Promise<unknown> {
    const headers: Record<string, string> = {
      "User-Agent": USER_AGENT,
      tile_api_version: API_VERSION,
      tile_app_id: APP_ID,
      tile_app_version: APP_VERSION,
      tile_client_uuid: this.clientUuid,
    };
    if (this.cookies.size) headers.Cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
    let body: string | undefined;
    if (form) {
      headers["Content-Type"] = "application/x-www-form-urlencoded";
      body = new URLSearchParams(form).toString();
    }
    const f = this.opts.fetch ?? fetch;
    let res: Response;
    try {
      res = await f(`${API_URL}/${endpoint}`, { method, headers, body, signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (e) {
      throw new TileError(`Tile に接続できません: ${e instanceof Error ? e.message : String(e)}`);
    }
    for (const c of res.headers.getSetCookie?.() ?? []) {
      const [pair] = c.split(";");
      const eq = pair?.indexOf("=") ?? -1;
      if (pair && eq > 0) this.cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
    if (res.status === 401) throw new TileAuthError("Tile にログインできません（メールアドレスかパスワードが違うか、セッションが切れました）", 401);
    if (!res.ok) throw new TileError(`Tile の API がエラーを返しました（${endpoint}: HTTP ${res.status}）`, res.status);
    try {
      return await res.json();
    } catch {
      throw new TileError(`Tile の API の応答を読めません（${endpoint}）`, res.status);
    }
  }
}

export function parseTile(r: unknown): TileInfo | undefined {
  if (!r || typeof r !== "object") return undefined;
  const t = r as Record<string, unknown>;
  if (typeof t.tile_uuid !== "string") return undefined;
  const s = (t.last_tile_state ?? null) as Record<string, unknown> | null;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  const ts = s ? num(s.timestamp) : null;
  return {
    uuid: t.tile_uuid,
    name: typeof t.name === "string" ? t.name : "",
    kind: typeof t.tile_type === "string" ? t.tile_type : "",
    archetype: typeof t.archetype === "string" ? t.archetype : "",
    latitude: s ? num(s.latitude) : null,
    longitude: s ? num(s.longitude) : null,
    accuracy_m: s ? num(s.h_accuracy) : null,
    last_seen: ts != null ? new Date(ts).toISOString() : null,
    lost: s ? !!s.is_lost : true,
    dead: !!t.is_dead,
  };
}
