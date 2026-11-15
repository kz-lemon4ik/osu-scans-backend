export const MAX_IDS = 500;
export const MAX_MD5S = 200;
export const MAX_BODY = 64 * 1024;

const MD5 = /^[0-9a-f]{32}$/;
const FINAL = new Set(["ranked", "approved", "loved"]);
const STALE_STATUS_S = 7 * 86_400;
const STALE_MISSING_S = 30 * 86_400;
const PARAMS = 100;

export interface MapsRequest {
  ids: number[];
  md5s: string[];
  oddIds: number[];
  oddMd5s: string[];
}

export interface Lookup {
  bodies: string[];
  missingIds: number[];
  missingMd5s: string[];
  pendingIds: number[];
  pendingMd5s: string[];
}

interface MapRow {
  beatmap_id: number;
  md5: string;
  status: string;
  body: string;
  checked_at: number;
}

export function parseMapsRequest(text: string): MapsRequest | null {
  if (text.length > MAX_BODY) {
    return null;
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof data !== "object" || data === null) {
    return null;
  }
  const { ids, md5s } = data as Record<string, unknown>;
  if (!Array.isArray(ids) || ids.length > MAX_IDS || !ids.every((id) => Number.isInteger(id))) {
    return null;
  }
  if (!Array.isArray(md5s) || md5s.length > MAX_MD5S || !md5s.every((md5) => typeof md5 === "string")) {
    return null;
  }
  const good = new Set<number>();
  const oddIds = new Set<number>();
  for (const id of ids as number[]) {
    (id > 0 && id < 2 ** 31 ? good : oddIds).add(id);
  }
  const hashes = new Set<string>();
  const oddMd5s = new Set<string>();
  for (const md5 of md5s as string[]) {
    const lower = md5.toLowerCase();
    if (MD5.test(lower)) {
      hashes.add(lower);
    } else {
      oddMd5s.add(md5);
    }
  }
  return { ids: [...good], md5s: [...hashes], oddIds: [...oddIds], oddMd5s: [...oddMd5s] };
}

export async function readLimited(request: Request, limit: number): Promise<string | null> {
  if (Number(request.headers.get("content-length") ?? "0") > limit) {
    return null;
  }
  if (!request.body) {
    return "";
  }
  const reader = request.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      return null;
    }
    parts.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    all.set(part, at);
    at += part.byteLength;
  }
  return new TextDecoder().decode(all);
}

export function networkOf(address: string): string {
  if (!address.includes(":")) {
    return address;
  }
  const lower = address.toLowerCase();
  const mapped = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) {
    return mapped[1];
  }
  const [head, tail = ""] = lower.split("::");
  const left = head ? head.split(":") : [];
  const right = lower.includes("::") && tail ? tail.split(":") : [];
  const groups = lower.includes("::") ? [...left, ...Array(8 - left.length - right.length).fill("0"), ...right] : left;
  return groups
    .slice(0, 4)
    .map((group) => String(Number.parseInt(group || "0", 16).toString(16)))
    .join(":");
}

export async function sourceOf(request: Request): Promise<string> {
  const address = networkOf(request.headers.get("cf-connecting-ip") ?? "local");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`lost-scores:${address}`));
  return [...new Uint8Array(digest).slice(0, 8)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

function marks(count: number): string {
  return Array.from({ length: count }, () => "?").join(",");
}

export async function lookUp(db: D1Database, request: MapsRequest, nowS: number): Promise<Lookup> {
  const idChunks = chunks(request.ids, PARAMS);
  const md5Chunks = chunks(request.md5s, PARAMS);
  const statements = [
    ...idChunks.map((chunk) =>
      db.prepare(`SELECT beatmap_id, md5, status, body, checked_at FROM maps WHERE beatmap_id IN (${marks(chunk.length)})`).bind(...chunk),
    ),
    ...md5Chunks.map((chunk) =>
      db.prepare(`SELECT beatmap_id, md5, status, body, checked_at FROM maps WHERE md5 IN (${marks(chunk.length)})`).bind(...chunk),
    ),
    ...idChunks.map((chunk) =>
      db.prepare(`SELECT beatmap_id AS key, checked_at FROM missing_ids WHERE beatmap_id IN (${marks(chunk.length)})`).bind(...chunk),
    ),
    ...md5Chunks.map((chunk) =>
      db.prepare(`SELECT md5 AS key, checked_at FROM missing_md5s WHERE md5 IN (${marks(chunk.length)})`).bind(...chunk),
    ),
  ];
  const results = statements.length > 0 ? await db.batch(statements) : [];
  const maps = results.slice(0, idChunks.length + md5Chunks.length).flatMap((result) => result.results as unknown as MapRow[]);
  const missingRows = results.slice(idChunks.length + md5Chunks.length);
  const fresh = (row: MapRow) => FINAL.has(row.status) || nowS - row.checked_at < STALE_STATUS_S;
  const byId = new Map(maps.filter(fresh).map((row) => [row.beatmap_id, row]));
  const byMd5 = new Map(maps.filter(fresh).map((row) => [row.md5, row]));
  const missing = new Set(
    missingRows
      .flatMap((result) => result.results as unknown as { key: number | string; checked_at: number }[])
      .filter((row) => nowS - row.checked_at < STALE_MISSING_S)
      .map((row) => String(row.key)),
  );
  const bodies = new Map<number, string>();
  const lookup: Lookup = { bodies: [], missingIds: [], missingMd5s: [], pendingIds: [], pendingMd5s: [] };
  for (const id of request.ids) {
    const row = byId.get(id);
    if (row) {
      bodies.set(row.beatmap_id, row.body);
    } else if (missing.has(String(id))) {
      lookup.missingIds.push(id);
    } else {
      lookup.pendingIds.push(id);
    }
  }
  for (const md5 of request.md5s) {
    const row = byMd5.get(md5);
    if (row) {
      bodies.set(row.beatmap_id, row.body);
    } else if (missing.has(md5)) {
      lookup.missingMd5s.push(md5);
    } else {
      lookup.pendingMd5s.push(md5);
    }
  }
  lookup.bodies = [...bodies.values()];
  return lookup;
}

export function mapsBody(lookup: Lookup, retryAfter: number | null): string {
  return `{"beatmaps":[${lookup.bodies.join(",")}],"missing_ids":${JSON.stringify(lookup.missingIds)},"missing_md5s":${JSON.stringify(
    lookup.missingMd5s,
  )},"pending_ids":${JSON.stringify(lookup.pendingIds)},"pending_md5s":${JSON.stringify(lookup.pendingMd5s)},"retry_after":${JSON.stringify(retryAfter)}}`;
}
