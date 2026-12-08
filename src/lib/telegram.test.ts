import { afterEach, describe, expect, it, vi } from "vitest";
import { checkTelegram } from "./telegram";

describe("Telegram destination check", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("reports an inaccessible destination even when the bot token works", async () => {
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "test-token");
    vi.stubEnv("TELEGRAM_MANAGER_CHAT_ID", "test-chat");
    const request = vi.fn(async (url: string) => {
      if (url.endsWith("/getMe")) return Response.json({ ok: true, result: { username: "test_bot" } });
      if (url.endsWith("/getChat?chat_id=test-chat")) return Response.json({ ok: false }, { status: 400 });
      throw new Error("Unexpected Telegram call");
    });
    vi.stubGlobal("fetch", request);

    expect(await checkTelegram()).toEqual({
      configured: true, reachable: false, detail: "destination check: HTTP 400", botUsername: "test_bot",
    });
    expect(request).toHaveBeenCalledTimes(2);
  });
});
