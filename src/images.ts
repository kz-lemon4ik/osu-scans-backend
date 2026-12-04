import { accountOf, bearerOf, randomToken, settings, sha256Hex, webSessionOf } from "./auth";
import { countPut, pausedFor, takeWrite, warn } from "./budget";
import type { Env } from "./env";
import { readBytes } from "./maps";
import { removeObjects } from "./objects";
import { json } from "./submissions";

export const KINDS = ["badge", "lost", "potential", "unranked", "milestones", "account", "stars"] as const;
export type Kind = (typeof KINDS)[number];

const MAX_PICTURE = 4 * 1024 * 1024;
const MAX_SIDE = 16383;
const MAX_WIDTH = 2048;
const ANIMATED = 0x02;
const IMAGES = new Set(["VP8 ", "VP8L"]);
const EXTRAS = new Set(["ALPH", "ICCP", "EXIF", "XMP "]);
const TAG_CHARS = 12;
const KEY_BYTES = 9;

function chunkNames(bytes: Uint8Array, view: DataView, text: (start: number, end: number) => string): string[] | null {
  const names: string[] = [];
  let at = 12;
  while (at < bytes.length) {
    if (at + 8 > bytes.length) {
      return null;
    }
    const size = view.getUint32(at + 4, true);
    names.push(text(at, at + 4));
    at += 8 + size + (size % 2);
  }
  return at === bytes.length ? names : null;
}

function wellFormed(names: string[]): boolean {
  const [first, ...rest] = names;
  if (IMAGES.has(first)) {
    return rest.length === 0;
  }
  return first === "VP8X" && rest.filter((name) => IMAGES.has(name)).length === 1 && rest.every((name) => IMAGES.has(name) || EXTRAS.has(name));
}

export function webpSize(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 30) {
    return null;
  }
  const text = (start: number, end: number) => String.fromCharCode(...bytes.subarray(start, end));
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (text(0, 4) !== "RIFF" || text(8, 12) !== "WEBP" || view.getUint32(4, true) + 8 !== bytes.length) {
    return null;
  }
  const names = chunkNames(bytes, view, text);
  if (names === null || !wellFormed(names)) {
    return null;
  }
  let width: number;
  let height: number;
  switch (text(12, 16)) {
    case "VP8 ":
      if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) {
        return null;
      }
      width = view.getUint16(26, true) & 0x3fff;
      height = view.getUint16(28, true) & 0x3fff;
      break;
    case "VP8L": {
      if (bytes[20] !== 0x2f) {
        return null;
      }
      const packed = view.getUint32(21, true);
      width = (packed & 0x3fff) + 1;
      height = ((packed >>> 14) & 0x3fff) + 1;
      break;
    }
    case "VP8X":
      if (bytes[20] & ANIMATED) {
        return null;
      }
      width = (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16)) + 1;
      height = (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16)) + 1;
      break;
    default:
      return null;
  }
  return width >= 1 && height >= 1 && width <= MAX_WIDTH && height <= MAX_SIDE ? { width, height } : null;
}

function contentOrigin(env: Env, request: Request): string {
  return env.REPLAYS_ORIGIN ? new URL(env.REPLAYS_ORIGIN).origin : new URL(request.url).origin;
}

function pictureUrl(origin: string, osuId: number, kind: string, tag: string): string {
  return `${origin}/i/${osuId}/${kind}-${tag}.webp`;
}

export async function putPicture(request: Request, env: Env, nowS: number, kind: Kind, ctx: ExecutionContext): Promise<Response> {
  const osuId = await accountOf(bearerOf(request), env.DB, nowS);
  if (osuId === null) {
    return json({ error: "login_required" }, 401);
  }
  if (await env.DB.prepare("SELECT 1 FROM picture_blocks WHERE osu_id = ?").bind(osuId).first()) {
    return json({ error: "pictures_blocked" }, 403);
  }
  if (!(await env.DB.prepare("SELECT 1 FROM submissions WHERE osu_id = ? LIMIT 1").bind(osuId).first())) {
    return json({ error: "no_scan" }, 403);
  }
  const bytes = await readBytes(request, MAX_PICTURE);
  if (bytes === null) {
    return json({ error: "too_big" }, 413);
  }
  const size = webpSize(bytes);
  if (!size) {
    return json({ error: "not_webp" }, 400);
  }
  const tag = (await sha256Hex(bytes)).slice(0, TAG_CHARS);
  const answer = () =>
    json({ url: pictureUrl(contentOrigin(env, request), osuId, kind, tag), page: `${settings(env).site}/pictures/${osuId}` });
  const current = await env.DB.prepare("SELECT tag, object_key FROM images WHERE osu_id = ? AND kind = ?").bind(osuId, kind).first<{ tag: string; object_key: string }>();
  if (current?.tag === tag && (await env.SUBMISSIONS.head(current.object_key))) {
    return answer();
  }
  const wait = await pausedFor(env, nowS, bytes.length);
  if (wait > 0) {
    await warn(env, nowS, ctx, true);
    return json({ error: "images_paused", retry_after: wait }, 503);
  }
  if (!(await takeWrite(env, osuId, nowS))) {
    return json({ error: "quota" }, 409);
  }
  const key = `images/${osuId}/${kind}/${randomToken(KEY_BYTES)}.webp`;
  await env.SUBMISSIONS.put(key, bytes, { httpMetadata: { contentType: "image/webp" } });
  await countPut(env, nowS);
  const [replaced, inserted] = await env.DB.batch<{ object_key: string }>([
    env.DB.prepare("DELETE FROM images WHERE osu_id = ? AND kind = ? RETURNING object_key").bind(osuId, kind),
    env.DB.prepare(
      "INSERT INTO images (osu_id, kind, object_key, tag, size, width, height, created_at) SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM picture_blocks WHERE osu_id = ?) RETURNING object_key",
    ).bind(osuId, kind, key, tag, bytes.length, size.width, size.height, nowS, osuId),
  ]).catch(async (error: unknown) => {
    await removeObjects(env, [key]);
    throw error;
  });
  await removeObjects(env, replaced.results.map((row) => row.object_key));
  if (inserted.results.length === 0) {
    await removeObjects(env, [key]);
    return json({ error: "pictures_blocked" }, 403);
  }
  await warn(env, nowS, ctx);
  return answer();
}

export async function listPictures(env: Env, request: Request, osuId: number): Promise<Response> {
  const [account, pictures] = await env.DB.batch<Record<string, unknown>>([
    env.DB.prepare("SELECT username FROM accounts WHERE osu_id = ?").bind(osuId),
    env.DB.prepare("SELECT kind, tag, width, height, created_at FROM images WHERE osu_id = ?").bind(osuId),
  ]);
  const origin = contentOrigin(env, request);
  const images = (pictures.results as { kind: Kind; tag: string; width: number; height: number; created_at: number }[])
    .sort((a, b) => KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind))
    .map((row) => ({ kind: row.kind, url: pictureUrl(origin, osuId, row.kind, row.tag), width: row.width, height: row.height, created_at: row.created_at }));
  const username = images.length > 0 ? ((account.results[0] as { username: string } | undefined)?.username ?? null) : null;
  return new Response(JSON.stringify({ username, images }), { headers: { "content-type": "application/json", "cache-control": "no-cache" } });
}

export async function servePicture(env: Env, osuId: number, kind: string, tag: string, download: boolean, head: boolean): Promise<Response> {
  const row = await env.DB.prepare("SELECT object_key FROM images WHERE osu_id = ? AND kind = ? AND tag = ?")
    .bind(osuId, kind, tag)
    .first<{ object_key: string }>();
  const object = row ? await env.SUBMISSIONS.get(row.object_key) : null;
  if (!object) {
    return json({ error: "not_found" }, 404);
  }
  const headers: Record<string, string> = {
    "content-type": "image/webp",
    "content-length": String(object.size),
    "cache-control": "public, max-age=86400",
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'; sandbox",
  };
  if (download) {
    headers["content-disposition"] = `attachment; filename="osu-scans-${kind}.webp"`;
  }
  return new Response(head ? null : object.body, { headers });
}

export async function removePictures(env: Env, osuId: number): Promise<number> {
  const { results } = await env.DB.prepare("SELECT object_key FROM images WHERE osu_id = ?").bind(osuId).all<{ object_key: string }>();
  const keys = results.map((row) => row.object_key);
  if (keys.length === 0) {
    return 0;
  }
  await removeObjects(env, keys);
  const removed = await env.DB.prepare(`DELETE FROM images WHERE osu_id = ? AND object_key IN (${keys.map(() => "?").join(", ")}) RETURNING kind`)
    .bind(osuId, ...keys)
    .all();
  return removed.results.length;
}

async function removeAll(env: Env, osuId: number): Promise<Response> {
  return json({ removed: await removePictures(env, osuId) });
}

export async function removeFromApp(request: Request, env: Env, nowS: number): Promise<Response> {
  const osuId = await accountOf(bearerOf(request), env.DB, nowS, false);
  return osuId === null ? json({ error: "login_required" }, 401) : removeAll(env, osuId);
}

export async function removeFromSite(request: Request, env: Env, nowS: number): Promise<Response> {
  if (request.headers.get("origin") !== settings(env).site || request.headers.has("authorization")) {
    return json({ error: "forbidden" }, 403);
  }
  const osuId = await webSessionOf(request, env.DB, nowS);
  return osuId === null ? json({ error: "login_required" }, 401) : removeAll(env, osuId);
}
