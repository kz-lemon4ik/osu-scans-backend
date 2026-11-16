import type { Env } from "./env";

export async function notify(env: Env, text: string): Promise<boolean> {
  try {
    const response = await env.TGBOT.fetch("https://telegram-bot/notify", {
      method: "POST",
      headers: { "content-type": "application/json", "X-Notify-Secret": env.NOTIFY_SECRET },
      body: JSON.stringify({ text }),
    });
    return response.ok;
  } catch {
    return false;
  }
}
