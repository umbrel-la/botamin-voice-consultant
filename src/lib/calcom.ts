import "server-only";

import { formatInTimeZone, toZonedTime } from "date-fns-tz";
import { addDays, getDay } from "date-fns";
import { ru } from "date-fns/locale";
import { SALES_MANAGER_CONFIG } from "@/lib/manager-config";
import type { Slot } from "@/lib/lead-types";
import type { Lead } from "@/lib/lead-types";
import { usableMeetingUrl } from "@/lib/meeting-url";

const CAL_API = "https://api.cal.com/v2";
const zone = SALES_MANAGER_CONFIG.schedule.timeZone;

function validSlot(start: Date, end: Date) {
  const local = toZonedTime(start, zone);
  const day = getDay(local);
  const hour = local.getHours();
  return (
    SALES_MANAGER_CONFIG.schedule.weekdays.includes(day as 1 | 2 | 3 | 4 | 5) &&
    hour >= SALES_MANAGER_CONFIG.schedule.startHour &&
    hour <= SALES_MANAGER_CONFIG.schedule.latestStartHour &&
    (hour !== SALES_MANAGER_CONFIG.schedule.latestStartHour || local.getMinutes() === 0) &&
    end.getTime() - start.getTime() >= SALES_MANAGER_CONFIG.schedule.durationMinutes * 60_000
  );
}

function toSlot(start: string, end: string): Slot {
  const startDate = new Date(start);
  const text = formatInTimeZone(startDate, zone, "EEEE, d MMMM 'в' HH:mm", {
    locale: ru,
  });
  return {
    id: `${startDate.toISOString()}_${end}`,
    startAtUtc: startDate.toISOString(),
    endAtUtc: new Date(end).toISOString(),
    label: text.charAt(0).toUpperCase() + text.slice(1),
    date: formatInTimeZone(startDate, zone, "yyyy-MM-dd"),
    time: formatInTimeZone(startDate, zone, "HH:mm"),
    timeZone: zone,
    durationMinutes: SALES_MANAGER_CONFIG.schedule.durationMinutes,
  };
}

export async function getCalcomSlots(): Promise<
  { configured: true; slots: Slot[] } | { configured: false; reason: string }
> {
  const apiKey = process.env.CALCOM_API_KEY;
  if (!apiKey) return { configured: false, reason: "Календарная интеграция не настроена." };

  const now = new Date();
  const tomorrow = addDays(now, 1);
  const start = formatInTimeZone(tomorrow, zone, "yyyy-MM-dd");
  const end = formatInTimeZone(
    addDays(tomorrow, SALES_MANAGER_CONFIG.schedule.daysToSearch),
    zone,
    "yyyy-MM-dd",
  );
  const params = new URLSearchParams({
    username: SALES_MANAGER_CONFIG.integrations.calcom.username,
    eventTypeSlug: SALES_MANAGER_CONFIG.integrations.calcom.eventTypeSlug,
    start,
    end,
    timeZone: zone,
    format: "range",
  });
  const response = await fetch(`${CAL_API}/slots?${params}`, {
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "cal-api-version": "2024-09-04",
    },
    cache: "no-store",
  });
  if (!response.ok) throw new Error("Календарь временно недоступен.");
  const json = (await response.json()) as {
    data?: Record<string, Array<{ start: string; end: string }>>;
  };
  const slots = Object.values(json.data ?? {})
    .flat()
    .map(({ start, end: slotEnd }) => ({ start: new Date(start), end: new Date(slotEnd), rawStart: start, rawEnd: slotEnd }))
    .filter(({ start: slotStart, end: slotEnd }) => validSlot(slotStart, slotEnd))
    .sort((a, b) => a.start.getTime() - b.start.getTime())
    .map(({ rawStart, rawEnd }) => toSlot(rawStart, rawEnd));
  return { configured: true, slots };
}

export function buildCalcomBookingPayload(lead: Lead) {
  if (!lead.selectedSlot || !lead.name || !lead.workEmail) return null;
  return {
    start: new Date(lead.selectedSlot.startAtUtc).toISOString(),
    eventTypeSlug: SALES_MANAGER_CONFIG.integrations.calcom.eventTypeSlug,
    username: SALES_MANAGER_CONFIG.integrations.calcom.username,
    attendee: {
      name: lead.name,
      email: lead.workEmail,
      timeZone: zone,
    },
  };
}

function calcomDiagnostic(response: Response, payload: NonNullable<ReturnType<typeof buildCalcomBookingPayload>>, body: unknown) {
  const error = typeof body === "object" && body
    ? {
        code: "code" in body ? String(body.code) : undefined,
        message: "message" in body ? String(body.message) : "Cal.com returned an error response",
      }
    : { message: "Unparseable error response" };
  console.error("Cal.com booking rejected", {
    status: response.status,
    requestId: response.headers.get("x-request-id") ?? response.headers.get("request-id"),
    retryAfter: response.headers.get("retry-after"),
    error,
    request: {
      start: payload.start,
      eventTypeSlug: payload.eventTypeSlug,
      username: payload.username,
      attendee: { hasName: Boolean(payload.attendee.name), hasEmail: Boolean(payload.attendee.email), timeZone: payload.attendee.timeZone },
    },
  });
}

export async function createCalcomBooking(lead: Lead) {
  const apiKey = process.env.CALCOM_API_KEY;
  const payload = buildCalcomBookingPayload(lead);
  if (!apiKey || !payload) {
    return { configured: false as const };
  }
  const response = await fetch(`${CAL_API}/bookings`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      "cal-api-version": "2026-02-25",
      "Idempotency-Key": `botamin-${lead.id}-${payload.start}`,
    },
    body: JSON.stringify(payload),
    cache: "no-store",
  });
  if (response.status === 409) return { configured: true as const, conflict: true as const };
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    calcomDiagnostic(response, payload, body);
    if (response.status === 400 && body?.message === "email_domain_cannot_receive_mail") {
      return { configured: true as const, conflict: false as const, emailRejected: true as const };
    }
    if (response.status === 429) {
      return { configured: true as const, conflict: false as const, rateLimited: true as const };
    }
    throw new Error("Не удалось создать бронирование.");
  }
  type BookingDetails = { uid?: string; meetingUrl?: string; metadata?: { videoCallUrl?: string } };
  const { data } = (await response.json()) as { data?: BookingDetails };
  const bookingId = data?.uid ?? null;
  let meetingUrl = usableMeetingUrl(data?.meetingUrl) ?? usableMeetingUrl(data?.metadata?.videoCallUrl);
  if (bookingId && !meetingUrl) {
    try {
      const lookup = await fetch(`${CAL_API}/bookings/${encodeURIComponent(bookingId)}`, {
        headers: { Authorization: `Bearer ${apiKey}`, "cal-api-version": "2026-02-25" },
        cache: "no-store",
        signal: AbortSignal.timeout(3_000),
      });
      if (lookup.ok) {
        const { data: details } = (await lookup.json()) as { data?: BookingDetails };
        meetingUrl = usableMeetingUrl(details?.meetingUrl) ?? usableMeetingUrl(details?.metadata?.videoCallUrl);
      }
    } catch {
      // The booking response already has an ID. A failed link lookup must not trigger another booking.
    }
  }
  return { configured: true as const, conflict: false as const, bookingId, meetingUrl };
}
