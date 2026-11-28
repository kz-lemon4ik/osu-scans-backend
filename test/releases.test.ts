import { SELF, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

const FILE = "v1.2.3/lost-scores-1.2.3-windows-x64.exe";
const BYTES = new TextEncoder().encode("0123456789abcdef");

describe("release mirror", () => {
  it("serves the manifest and release files with download headers", async () => {
    await env.RELEASES.put("latest.json", JSON.stringify({ tag_name: "v1.2.3" }), { httpMetadata: { contentType: "application/json" } });
    await env.RELEASES.put(FILE, BYTES, { httpMetadata: { contentType: "application/octet-stream" } });
    const latest = await SELF.fetch("https://api.test/dl/latest.json");
    expect(latest.status).toBe(200);
    expect(latest.headers.get("cache-control")).toBe("public, max-age=300");
    expect(await latest.json()).toEqual({ tag_name: "v1.2.3" });
    const file = await SELF.fetch(`https://api.test/dl/${FILE}`);
    expect(file.status).toBe(200);
    expect(file.headers.get("content-disposition")).toBe('attachment; filename="lost-scores-1.2.3-windows-x64.exe"');
    expect(file.headers.get("cache-control")).toContain("immutable");
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(BYTES);
  });

  it("resumes a download from a byte range and answers head requests without a body", async () => {
    await env.RELEASES.put(FILE, BYTES);
    const part = await SELF.fetch(`https://api.test/dl/${FILE}`, { headers: { range: "bytes=10-" } });
    expect(part.status).toBe(206);
    expect(part.headers.get("content-range")).toBe("bytes 10-15/16");
    expect(await part.text()).toBe("abcdef");
    const head = await SELF.fetch(`https://api.test/dl/${FILE}`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("content-length")).toBe("16");
  });

  it("serves every format of the map table for a day at a time", async () => {
    for (const name of ["osu-maps-v1.bin", "osu-maps-v12.bin"]) {
      await env.RELEASES.put(`maps/${name}`, BYTES, { httpMetadata: { contentType: "application/octet-stream" } });
      const table = await SELF.fetch(`https://api.test/dl/maps/${name}`);
      expect(table.status, name).toBe(200);
      expect(table.headers.get("cache-control")).toBe("public, max-age=86400");
      expect(new Uint8Array(await table.arrayBuffer())).toEqual(BYTES);
    }
    for (const name of ["other.bin", "osu-maps.bin", "osu-maps-v.bin", "osu-maps-v1.bin.bak", "osu-maps-v1234.bin"]) {
      await env.RELEASES.put(`maps/${name}`, BYTES);
      expect((await SELF.fetch(`https://api.test/dl/maps/${name}`)).status, name).toBe(404);
    }
  });

  it("refuses odd paths, missing files and writes", async () => {
    await env.RELEASES.put("secret.txt", "no");
    for (const path of ["secret.txt", "v1.2.3/../secret.txt", "v1.2.3/sub/file", "../latest.json", "v1.2/x.exe", "v1.2.3/.hidden"]) {
      expect((await SELF.fetch(`https://api.test/dl/${path}`)).status, path).toBe(404);
    }
    expect((await SELF.fetch("https://api.test/dl/v9.9.9/missing.exe")).status).toBe(404);
    expect((await SELF.fetch(`https://api.test/dl/${FILE}`, { method: "PUT", body: "x" })).status).toBe(405);
  });
});
