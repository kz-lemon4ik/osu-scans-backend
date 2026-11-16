import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { sweep } from "../src/sweep";

const nowS = () => Math.floor(Date.now() / 1000);

describe("the daily sweep", () => {
  it("removes expired sessions and logins and keeps the live ones", async () => {
    const now = nowS();
    await env.DB.batch([
      env.DB.prepare("INSERT INTO sessions (token_hash, osu_id, kind, created_at, expires_at) VALUES ('old', 7, 'app', 0, ?)").bind(now - 1),
      env.DB.prepare("INSERT INTO sessions (token_hash, osu_id, kind, created_at, expires_at) VALUES ('live', 7, 'app', 0, ?)").bind(now + 3600),
      env.DB.prepare("INSERT INTO logins (state, kind, browser, created_at) VALUES ('stale', 'app', 'b', ?)").bind(now - 3600),
      env.DB.prepare("INSERT INTO logins (state, kind, browser, created_at) VALUES ('fresh', 'app', 'b', ?)").bind(now - 60),
    ]);
    await sweep(env, now);
    expect(await env.DB.prepare("SELECT token_hash FROM sessions").all()).toMatchObject({ results: [{ token_hash: "live" }] });
    expect(await env.DB.prepare("SELECT state FROM logins").all()).toMatchObject({ results: [{ state: "fresh" }] });
  });
});
