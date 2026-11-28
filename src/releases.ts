import type { Env } from "./env";

const LATEST = "latest.json";
const MAP_TABLE = /^maps\/osu-maps-v\d{1,3}\.bin$/;
const FILE = /^v\d{1,4}\.\d{1,4}\.\d{1,4}(?:-[0-9A-Za-z.]{1,32})?\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export async function release(request: Request, env: Env, path: string): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response(null, { status: 405, headers: { allow: "GET, HEAD" } });
  }
  const table = MAP_TABLE.test(path);
  const key = path === LATEST || table || FILE.test(path) ? path : null;
  if (!key) {
    return new Response("not found", { status: 404 });
  }
  const object = await env.RELEASES.get(key, { range: request.headers, onlyIf: request.headers });
  if (!object) {
    return new Response("not found", { status: 404 });
  }
  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set("etag", object.httpEtag);
  headers.set("accept-ranges", "bytes");
  headers.set(
    "cache-control",
    key === LATEST ? "public, max-age=300" : table ? "public, max-age=86400" : "public, max-age=31536000, immutable",
  );
  headers.set("x-content-type-options", "nosniff");
  if (key !== LATEST) {
    headers.set("content-disposition", `attachment; filename="${key.slice(key.indexOf("/") + 1)}"`);
  } else {
    headers.set("access-control-allow-origin", "*");
  }
  if (!("body" in object)) {
    return new Response(null, { status: 304, headers });
  }
  const range = object.range as { offset?: number; length?: number } | undefined;
  if (range && request.headers.has("range")) {
    const offset = range.offset ?? 0;
    const length = range.length ?? object.size - offset;
    headers.set("content-range", `bytes ${offset}-${offset + length - 1}/${object.size}`);
    headers.set("content-length", String(length));
    return new Response(request.method === "HEAD" ? null : object.body, { status: 206, headers });
  }
  headers.set("content-length", String(object.size));
  return new Response(request.method === "HEAD" ? null : object.body, { headers });
}
