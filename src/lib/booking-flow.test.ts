import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { createFakeSupabase } from "@/test/fake-supabase-rest";
import { createLead, getLead, updateLead } from "./lead-store";
import { runLeadTool } from "./lead-tools";

const meetingUrl = "https://meet.google.com/test-link";
const starts = ["06:00", "06:20", "06:40", "07:00"];
const ends = ["06:20", "06:40", "07:00", "07:20"];
const calendarResponse = {
  data: {
    "2026-12-09": starts.map((start, index) => ({
      start: `2026-12-09T${start}:00Z`, end: `2026-12-09T${ends[index]}:00Z`,
    })),
  },
};

describe("booking and notification", () => {
  let supabase: ReturnType<typeof createFakeSupabase>;
  let calcom: Mock<(init?: RequestInit) => Promise<Response>>;
  let telegram: Mock<(init?: RequestInit) => Promise<Response>>;
  let failReceiptWrite: boolean;

  beforeEach(() => {
    vi.setSystemTime(new Date("2026-12-08T10:00:00Z"));
    vi.stubEnv("SUPABASE_URL", "https://fake.supabase.test");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "test-role");
    vi.stubEnv("CALCOM_API_KEY", "test-calendar-key");
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "test-token");
    vi.stubEnv("TELEGRAM_MANAGER_CHAT_ID", "test-chat");
    supabase = createFakeSupabase();
    calcom = vi.fn(async () => Response.json({ data: { uid: "test-booking", meetingUrl } }, { status: 201 }));
    telegram = vi.fn(async () => Response.json({ ok: true, result: { message_id: 123 } }));
    failReceiptWrite = false;
    vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
      if (input.startsWith("https://fake.supabase.test/")) {
        if (failReceiptWrite && input.includes("/notification_jobs?") && init?.method === "POST"
          && JSON.parse(String(init.body)).status === "sent") {
          return new Response(null, { status: 503 });
        }
        return supabase.fetch(input, init);
      }
      if (input.startsWith("https://api.cal.com/v2/slots?")) return Response.json(calendarResponse);
      if (input === "https://api.cal.com/v2/bookings") return calcom(init);
      if (input === "https://api.cal.com/v2/bookings/test-booking") return new Response(null, { status: 404 });
      if (input === "https://api.telegram.org/bottest-token/sendMessage") return telegram(init);
      throw new Error("Unexpected destination in booking test");
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  async function prepareBooking() {
    const lead = await createLead();
    const call = (tool: string, args: Record<string, unknown> = {}) => runLeadTool(lead.id, lead.sessionSecret, tool, args);
    const first = await call("get_available_slots");
    const next = await call("get_available_slots", { more: true });
    expect(first.slots?.map(({ time }) => time)).toEqual(["09:00", "09:20"]);
    expect(next.slots?.map(({ time }) => time)).toEqual(["09:40", "10:00"]);
    const selected = await call("select_slot", { slot: next.slots?.[0] });
    expect(selected.success).toBe(true);
    await call("save_name", { name: "Тестовая заявка" });
    await call("save_contact", { type: "telegram", value: "@test_contact" });
    await call("save_work_email", { email: "test@example.com" });
    return { lead, call };
  }

  it("books a later slot after consent, saves the Telegram receipt and keeps qualification", async () => {
    const { lead, call } = await prepareBooking();
    expect((await call("confirm_booking")).success).toBe(false);
    expect(calcom).not.toHaveBeenCalled();
    const [booked, repeated] = await Promise.all([
      call("confirm_booking", { consent: true }), call("confirm_booking", { consent: true }),
    ]);
    expect(booked.booking).toMatchObject({ status: "confirmed", meetingUrl });
    expect(repeated.booking).toMatchObject({ status: "confirmed", meetingUrl });
    expect(booked.lead?.notificationStatus).toBe("sent");
    expect(calcom).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(calcom.mock.calls[0][0]?.body))).toMatchObject({
      start: "2026-12-09T06:40:00.000Z",
      attendee: { email: "test@example.com", timeZone: "Europe/Moscow" },
    });
    expect(telegram).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(telegram.mock.calls[0][0]?.body))).toMatchObject({
      chat_id: "test-chat", text: expect.stringContaining(meetingUrl),
    });
    expect(supabase.db.jobs.get(lead.id)).toMatchObject({
      status: "sent", attempts: 1, next_attempt_at: null, telegram_message_id: "123",
    });
    expect((await call("select_slot", { slot: booked.booking?.slot })).success).toBe(false);
    await call("save_qualification", { leadsPerMonth: "50", salesManagersCount: "3" });
    expect(await getLead(lead.id, lead.sessionSecret)).toMatchObject({
      bookingId: "test-booking", bookingStatus: "confirmed", leadsPerMonth: "50", salesManagersCount: "3",
    });
  });

  it("preserves a confirmed booking if Telegram fails", async () => {
    const { lead, call } = await prepareBooking();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    telegram.mockImplementation(async () => Response.json({ ok: false, description: "chat not found" }, { status: 400 }));
    const booked = await call("confirm_booking", { consent: true });
    expect(booked.lead).toMatchObject({ bookingStatus: "confirmed", notificationStatus: "failed" });
    expect(supabase.db.jobs.get(lead.id)).toMatchObject({ status: "failed", last_error: "Telegram API: chat not found" });
  });

  it("discards a Cal.com integration marker instead of sending it as a meeting link", async () => {
    const { call } = await prepareBooking();
    const marker = "integrations:google:meet";
    calcom.mockResolvedValueOnce(Response.json({ data: { uid: "test-booking", meetingUrl: marker } }, { status: 201 }));
    const booked = await call("confirm_booking", { consent: true });
    expect(booked.booking).toMatchObject({ status: "confirmed", meetingUrl: null });
    expect(String(telegram.mock.calls[0][0]?.body)).not.toContain(marker);
    expect(String(telegram.mock.calls[0][0]?.body)).toContain("ещё не получена");
  });

  it("keeps the selected slot and requests a different email when Cal.com cannot deliver mail", async () => {
    const { call } = await prepareBooking();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    calcom.mockResolvedValueOnce(Response.json({ message: "email_domain_cannot_receive_mail" }, { status: 400 }));
    const rejected = await call("confirm_booking", { consent: true });
    expect(rejected).toMatchObject({ success: false, missing: ["рабочая почта"], lead: { bookingStatus: "pending_consent", workEmail: null, selectedSlot: { time: "09:40" } } });
    expect(telegram).not.toHaveBeenCalled();
    await call("save_work_email", { email: "updated@example.com" });
    expect((await call("confirm_booking", { consent: true })).booking?.status).toBe("confirmed");
    expect(telegram).toHaveBeenCalledTimes(1);
  });

  it("preserves the booking and avoids sending Telegram again when receipt storage fails", async () => {
    const { lead, call } = await prepareBooking();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    failReceiptWrite = true;
    expect((await call("confirm_booking", { consent: true })).booking?.status).toBe("confirmed");
    expect((await call("confirm_booking", { consent: true })).booking?.status).toBe("confirmed");
    expect((await getLead(lead.id, lead.sessionSecret))?.bookingStatus).toBe("confirmed");
    expect(telegram).toHaveBeenCalledTimes(1);
  });

  it("allows only one write for the same booking version", async () => {
    const lead = await createLead();
    const writes = await Promise.all([
      updateLead(lead.id, lead.sessionSecret, { bookingStatus: "booking" }, lead.updatedAt),
      updateLead(lead.id, lead.sessionSecret, { bookingStatus: "booking" }, lead.updatedAt),
    ]);
    expect(writes.filter(Boolean)).toHaveLength(1);
  });
});
