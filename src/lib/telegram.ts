import "server-only";

import type { Lead } from "@/lib/lead-types";

function telegramConfig() {
  const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
  const chatId = process.env.TELEGRAM_MANAGER_CHAT_ID?.trim();
  return token && chatId ? { api: `https://api.telegram.org/bot${token}/`, chatId } : null;
}

export async function checkTelegram() {
  const config = telegramConfig();
  if (!config) return { configured: false, reachable: false, detail: "not configured" };

  try {
    const options = { cache: "no-store" as const, signal: AbortSignal.timeout(8_000) };
    const chat = new URLSearchParams({ chat_id: config.chatId });
    const [botResponse, chatResponse] = await Promise.all([
      fetch(`${config.api}getMe`, options),
      fetch(`${config.api}getChat?${chat}`, options),
    ]);
    const bot = await botResponse.json().catch(() => null) as { ok?: boolean; result?: { username?: string } } | null;
    if (!botResponse.ok || !bot?.ok) {
      return { configured: true, reachable: false, detail: `bot check: HTTP ${botResponse.status}` };
    }
    const destination = await chatResponse.json().catch(() => null) as { ok?: boolean; result?: { type?: string } } | null;
    if (!chatResponse.ok || !destination?.ok) {
      return { configured: true, reachable: false, detail: `destination check: HTTP ${chatResponse.status}`, botUsername: bot.result?.username };
    }
    return { configured: true, reachable: true, detail: "destination reachable", botUsername: bot.result?.username, chatType: destination.result?.type };
  } catch {
    return { configured: true, reachable: false, detail: "unreachable" };
  }
}

export function telegramMessage(lead: Lead) {
  const contact = lead.phone ?? lead.telegram ?? "не уточнено";
  const slot = lead.selectedSlot ? `${lead.selectedSlot.label}, МСК` : "не уточнено";
  return [
    "Новая запись",
    `Имя: ${lead.name ?? "не уточнено"}`,
    `Компания / деятельность: ${lead.companyActivity ?? "не уточнено"}`,
    `Запрос клиента: ${lead.need ?? "не уточнено"}`,
    `Желаемый результат: ${lead.desiredResult ?? "не уточнено"}`,
    `Телефон / Telegram: ${contact}`,
    `Email: ${lead.workEmail ?? "не уточнено"}`,
    `Встреча: ${slot}`,
    `Заявок в месяц: ${lead.leadsPerMonth ?? "не уточнено"}`,
    `Менеджеров: ${lead.salesManagersCount ?? "не уточнено"}`,
    `ID заявки: ${lead.id}`,
    `Ссылка на встречу: ${lead.meetingUrl ?? "ещё не получена"}`,
  ].join("\n");
}

export async function notifyTelegram(lead: Lead) {
  const config = telegramConfig();
  if (!config) return { configured: false as const };
  const response = await fetch(`${config.api}sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: config.chatId, text: telegramMessage(lead) }),
    cache: "no-store",
    signal: AbortSignal.timeout(10_000),
  });
  const json = (await response.json().catch(() => null)) as {
    ok?: boolean; description?: string; result?: { message_id?: number };
  } | null;
  if (!response.ok || !json?.ok || typeof json.result?.message_id !== "number") {
    const detail = json?.description ?? `HTTP ${response.status}`;
    console.error("Telegram notification rejected", {
      status: response.status,
      message: detail,
      leadId: lead.id,
    });
    throw new Error(`Telegram API: ${detail}`);
  }
  console.info("Telegram accepted booking notification", { leadId: lead.id, messageId: json.result.message_id });
  return { configured: true as const, messageId: String(json.result.message_id) };
}
