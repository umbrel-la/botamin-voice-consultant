import { describe, expect, it } from "vitest";
import { buildConversationSummary, buildRealtimeResumeInstructions, buildRealtimeTurnInstructions, recentVoiceTranscripts } from "./resume-context";
import type { Lead } from "./lead-types";

const lead: Lead = {
  id: "lead-1", sessionSecret: "secret", name: null,
  companyActivity: "Интернет-магазин мебели", currentProcess: null,
  need: "Хотим быстрее отвечать на обращения", desiredResult: null,
  summaryConfirmed: null, phone: null, telegram: null, workEmail: null,
  leadsPerMonth: null, salesManagersCount: null, selectedSlot: null,
  bookingStatus: "none", bookingId: null, meetingUrl: null,
  notificationStatus: "not_configured",
  lastUserMessage: "Нам важно сократить время первого ответа",
  conversationSummary: "", createdAt: "", updatedAt: "",
  stages: ["conversation_started"],
};

describe("Realtime resume context", () => {
  it("continues from saved lead data without restarting the discovery", () => {
    const summary = buildConversationSummary(lead);
    const instructions = buildRealtimeResumeInstructions("BASE", {
      ...lead,
      conversationSummary: summary,
    });

    expect(instructions).toContain("Не здоровайся заново");
    expect(instructions).toContain(lead.companyActivity);
    expect(instructions).toContain(lead.lastUserMessage);
  });

  it("keeps the full instructions and asks only for the missing contact after slot and email", () => {
    const instructions = buildRealtimeTurnInstructions("BASE RULES", {
      ...lead, companyActivity: "Мы продаём подсвечники для B2B", name: "Дмитрий", workEmail: "test@example.com",
      selectedSlot: { id: "slot", startAtUtc: "", endAtUtc: "", label: "Среда в 09:20", date: "", time: "09:20", timeZone: "Europe/Moscow", durationMinutes: 20 },
      bookingStatus: "selected",
    }, [], { kind: "tool", transcript: "Меня зовут Дмитрий" });
    expect(instructions).toContain("BASE RULES");
    expect(instructions).toContain("подсвечники");
    expect(instructions).toContain("Следующее недостающее поле — телефон или Telegram");
    expect(instructions).not.toContain("test@example.com");
  });

  it("keeps exact company wording across consecutive fragments from speech recognition", () => {
    const parts = ["Мы продаём подсвечники для бизнеса.", "Конверсия 5%, хотим 10%.", "Запишите меня на консультацию."];
    const recent = parts.reduce<string[]>(recentVoiceTranscripts, []);
    const instructions = buildRealtimeTurnInstructions("BASE", null, [], { kind: "user", transcript: recent.join("\n") });
    for (const part of parts) expect(instructions).toContain(part);
  });
});
