import { env } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import { rankOf } from "../src/osudaily";

const keyed = { ...env, OSUDAILY_KEY: "test-key" } as Env;

function daily(reply: (url: URL, signal: AbortSignal | null) => Response | Promise<Response>) {
  const asked: URL[] = [];
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input as RequestInfo, init);
    const url = new URL(request.url);
    asked.push(url);
    return reply(url, init?.signal ?? null);
  });
  return { asked, restore: () => spy.mockRestore() };
}

describe("the osu!daily rank of a pp total", () => {
  it("reads the rank osu!daily gives for the potential pp", async () => {
    const site = daily(() => Response.json({ rank: 17120, pp: 8533.1 }));
    try {
      expect(await rankOf(keyed, 8533.0849)).toBe(17120);
      expect(site.asked).toHaveLength(1);
      expect(`${site.asked[0].origin}${site.asked[0].pathname}`).toBe("https://osudaily.net/api/pp.php");
      expect(Object.fromEntries(site.asked[0].searchParams)).toEqual({ k: "test-key", t: "pp", v: "8533.08", m: "0" });
    } finally {
      site.restore();
    }
  });

  it("gives null when osu!daily fails, answers nonsense, or there is no key", async () => {
    const replies = [
      () => new Response("down", { status: 503 }),
      () => new Response("<html>"),
      () => Response.json({ rank: 0 }),
      () => Response.json({}),
      () => Promise.reject(new TypeError("network")),
    ];
    for (const reply of replies) {
      const site = daily(reply);
      try {
        expect(await rankOf(keyed, 8533)).toBeNull();
      } finally {
        site.restore();
      }
    }
    const site = daily(() => Response.json({ rank: 5 }));
    try {
      expect(await rankOf(env as Env, 8533)).toBeNull();
      expect(await rankOf(keyed, 0)).toBeNull();
      expect(site.asked).toHaveLength(0);
    } finally {
      site.restore();
    }
  });

  it("gives up after three seconds", async () => {
    const site = daily(
      (_url, signal) =>
        new Promise<Response>((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(signal.reason));
        }),
    );
    try {
      const started = Date.now();
      expect(await rankOf(keyed, 8533)).toBeNull();
      expect(Date.now() - started).toBeGreaterThanOrEqual(2900);
      expect(Date.now() - started).toBeLessThan(4500);
    } finally {
      site.restore();
    }
  });
});
