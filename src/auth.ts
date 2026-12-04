import type { Env } from "./env";
import type { OsuUser } from "./osu";

export const COOKIE = "__Host-lost_scores_session";
export const SESSION_S = 90 * 86_400;
const RENEW_S = 86_400;

export function settings(env: Env): { site: string; redirect: string } {
  if (!env.SITE_URL || !env.OSU_REDIRECT_URI) {
    throw new Error("SITE_URL and OSU_REDIRECT_URI must be set");
  }
  return { site: env.SITE_URL.replace(/\/+$/, ""), redirect: env.OSU_REDIRECT_URI };
}

export function randomToken(size = 32): string {
  const bytes = crypto.getRandomValues(new Uint8Array(size));
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

export async function sha256Hex(data: string | Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", typeof data === "string" ? new TextEncoder().encode(data) : data);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function createSession(db: D1Database, osuId: number, kind: "app" | "web", nowS: number): Promise<string> {
  const token = randomToken();
  await db
    .prepare("INSERT INTO sessions (token_hash, osu_id, kind, created_at, expires_at) VALUES (?, ?, ?, ?, ?)")
    .bind(await sha256Hex(token), osuId, kind, nowS, nowS + SESSION_S)
    .run();
  return token;
}

export function cookieOf(request: Request, name: string): string | null {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const [key, ...value] = part.trim().split("=");
    if (key === name) {
      return value.join("=") || null;
    }
  }
  return null;
}

export function bearerOf(request: Request): string | null {
  const header = request.headers.get("authorization") ?? "";
  return header.startsWith("Bearer ") ? header.slice(7).trim() || null : null;
}

function tokenOf(request: Request): string | null {
  return bearerOf(request) ?? cookieOf(request, COOKIE);
}

export function sessionOf(request: Request, db: D1Database, nowS: number): Promise<number | null> {
  return accountOf(tokenOf(request), db, nowS);
}

export async function webSessionOf(request: Request, db: D1Database, nowS: number): Promise<number | null> {
  const token = cookieOf(request, COOKIE);
  if (!token || request.headers.has("authorization")) {
    return null;
  }
  const row = await db
    .prepare("SELECT osu_id FROM sessions WHERE token_hash = ? AND kind = 'web' AND expires_at > ?")
    .bind(await sha256Hex(token), nowS)
    .first<{ osu_id: number }>();
  return row?.osu_id ?? null;
}

export async function accountOf(token: string | null, db: D1Database, nowS: number, scan = true): Promise<number | null> {
  if (!token) {
    return null;
  }
  const hash = await sha256Hex(token);
  const row = await db
    .prepare("SELECT osu_id, kind, expires_at FROM sessions WHERE token_hash = ?")
    .bind(hash)
    .first<{ osu_id: number; kind: string; expires_at: number }>();
  if (!row || row.expires_at <= nowS || (!scan && row.kind === "scan")) {
    return null;
  }
  if (row.kind !== "scan" && row.expires_at < nowS + SESSION_S - RENEW_S) {
    await db.prepare("UPDATE sessions SET expires_at = ? WHERE token_hash = ?").bind(nowS + SESSION_S, hash).run();
  }
  return row.osu_id;
}

export async function revokeSession(request: Request, db: D1Database): Promise<void> {
  const token = tokenOf(request);
  if (token) {
    await db.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(await sha256Hex(token)).run();
  }
}

export async function saveAccount(db: D1Database, user: OsuUser, nowS: number): Promise<void> {
  await db
    .prepare(
      "INSERT INTO accounts (osu_id, username, previous_names, created_at, seen_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(osu_id) DO UPDATE SET username = excluded.username, previous_names = excluded.previous_names, seen_at = excluded.seen_at",
    )
    .bind(user.id, user.username, JSON.stringify(user.previous_usernames ?? []), nowS, nowS)
    .run();
}

export function sessionCookie(token: string): string {
  return `${COOKIE}=${token}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${SESSION_S}`;
}

export function clearedCookie(): string {
  return `${COOKIE}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`;
}
