import type { Env } from "./env";
import { gateOf } from "./gate";

const PAGES_PER_RUN = 6;

export async function crawlCatalog(env: Env): Promise<void> {
  for (let page = 0; page < PAGES_PER_RUN; page++) {
    if ((await gateOf(env).crawl()).kind !== "ran") {
      return;
    }
  }
}
