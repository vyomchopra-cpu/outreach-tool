/**
 * Pure scheduling math — no SpreadsheetApp, no Session, nothing Apps-Script-only
 * except where explicitly noted. Kept separate from admin/Schedule.gs (which
 * does the Store reads/writes) so it can be exercised directly in test/qa.mjs,
 * the same pattern as shared/Renderer.gs.
 */

/** Deterministic sender assignment: same prospect always gets the same sender, across campaigns. */
function stickySenderForEmail_(email, senderPool) {
  if (!senderPool || senderPool.length === 0) throw new Error('senderPool is empty');
  let hash = 0;
  const s = (email || '').toLowerCase().trim();
  for (let i = 0; i < s.length; i++) {
    hash = (hash * 31 + s.charCodeAt(i)) | 0;
  }
  const idx = Math.abs(hash) % senderPool.length;
  return senderPool[idx];
}

/**
 * Ramp cap per docs/SCHEMA.md Senders.ramp_start_date: 10 -> 15 -> 20 by day
 * offsets in DAILY_CAP_RAMP (shared/Config.gs). override, if set, wins but is
 * still clamped to the ramp's max — the ramp ceiling is a hard governance
 * rule, not a suggestion (README strict-governance decision).
 */
function capForSenderToday_(rampStartDate, now, ramp, override) {
  const daysSince = Math.floor((now - new Date(rampStartDate)) / (24 * 60 * 60 * 1000));
  let cap = ramp[0].cap;
  ramp.forEach(function (tier) { if (daysSince >= tier.afterDays) cap = tier.cap; });
  // An admin's own limit for this sender wins over the ramp, up or down, but never above the hard maximum.
  // Anything that is not a whole number of at least 1 (a blank cell, a typo in the Sheet) is ignored.
  const n = Math.floor(Number(override));
  if (override != null && override !== '' && n >= 1) cap = Math.min(n, GOVERNANCE.maxDailyCapOverride);
  return cap;
}

/** True for Mon-Fri. Holiday calendar is a known gap — see docs/BUILD_ORDER.md Stage 6. */
function isBusinessDay_(date) {
  const day = date.getDay();
  return day !== 0 && day !== 6;
}

/** Advances from startDate by offsetDays *business* days (offsetDays=0 returns startDate itself if it's a business day, else the next one). */
function businessDayOffset_(startDate, offsetDays) {
  let d = new Date(startDate.getTime());
  d.setHours(0, 0, 0, 0);
  while (!isBusinessDay_(d)) d = addDays_(d, 1);
  let remaining = offsetDays;
  while (remaining > 0) {
    d = addDays_(d, 1);
    if (isBusinessDay_(d)) remaining--;
  }
  return d;
}

/**
 * A date as YYYY-MM-DD in the script's own time zone (India). Never use toISOString() for a calendar date: it converts
 * to UTC first, so midnight on a Monday in India is formatted as the Sunday before it.
 */
function localDate_(date) {
  const two = function (n) { return (n < 10 ? '0' : '') + n; };
  return date.getFullYear() + '-' + two(date.getMonth() + 1) + '-' + two(date.getDate());
}

function addDays_(date, n) {
  const d = new Date(date.getTime());
  d.setDate(d.getDate() + n);
  return d;
}

/**
 * Minute offset for the nth send within a sender's daily window, spaced
 * evenly across the window with jitter so spacing doesn't look metronomic.
 * randomFn is injected (defaults to Math.random) purely for deterministic tests.
 */
function jitteredSlotMinutes_(slotIndex, windowMinutes, dailyCap, jitterFraction, randomFn) {
  const rand = randomFn || Math.random;
  const spacing = windowMinutes / dailyCap;
  const base = slotIndex * spacing + spacing / 2; // center of its slot, not the edge
  const jitter = (rand() * 2 - 1) * jitterFraction * spacing;
  const minutes = base + jitter;
  return Math.max(0, Math.min(windowMinutes - 1, minutes));
}

/**
 * Builds { dayOffset, slotIndex, minuteOffset } for the i-th recipient (0-indexed)
 * assigned to one sender, given that sender's cap-for-that-day. Cap can differ
 * by day under the ramp, so this walks day by day rather than doing simple division.
 */
function scheduleSlotForIndex_(i, capLookupFn) {
  let remaining = i;
  let dayOffset = 0;
  for (;;) {
    const capThatDay = capLookupFn(dayOffset);
    if (remaining < capThatDay) return { dayOffset: dayOffset, slotIndex: remaining, capThatDay: capThatDay };
    remaining -= capThatDay;
    dayOffset++;
    if (dayOffset > 3650) throw new Error('scheduleSlotForIndex_ did not converge — capLookupFn likely returns 0');
  }
}

/**
 * Converts a wall-clock time in an arbitrary IANA zone to a UTC Date.
 * Apps Script's V8 runtime has no direct "construct Date from zoned wall
 * time" API, so this uses the standard round-trip idiom: format a naive-UTC
 * instant as if it were `timeZone`'s wall clock, diff against the original,
 * and apply that offset. Accurate outside DST-transition instants; the
 * agent's ±5-minute poll tolerance (docs/ARCHITECTURE.md §1) absorbs the
 * rare edge-of-transition error.
 *
 * formatInZone is injected so this is testable in plain Node (via
 * Intl.DateTimeFormat in test/qa.mjs) without a real Apps Script runtime;
 * in production, agent/admin code passes a wrapper around
 * Utilities.formatDate(date, timeZone, "yyyy-MM-dd'T'HH:mm:ss").
 */
function zonedTimeToUtc_(year, month, day, hour, minute, timeZone, formatInZone) {
  const naiveUtc = new Date(Date.UTC(year, month, day, hour, minute, 0));
  const zonedString = formatInZone(naiveUtc, timeZone); // "yyyy-MM-ddTHH:mm:ss", zone's wall-clock reading of naiveUtc
  const asIfUtc = new Date(zonedString + 'Z');
  const offsetMs = naiveUtc.getTime() - asIfUtc.getTime();
  return new Date(naiveUtc.getTime() + offsetMs);
}

/** dateOnly supplies Y/M/D (from businessDayOffset_); startHour+minuteOffset supply the wall-clock time. */
function dueAtUtcForSlot_(dateOnly, startHour, minuteOffset, timeZone, formatInZone) {
  const totalMinutes = startHour * 60 + minuteOffset;
  const hour = Math.floor(totalMinutes / 60);
  const minute = Math.round(totalMinutes % 60);
  return zonedTimeToUtc_(dateOnly.getFullYear(), dateOnly.getMonth(), dateOnly.getDate(), hour, minute, timeZone, formatInZone);
}

/**
 * The due time for one slot, never earlier than a few minutes from `now`.
 *
 * Slots are laid across the whole 09:00-17:00 window. A campaign launched at 15:14 used to get slots from 10:02, all in the past: the
 * "more than an hour late" alert fired the moment it was scheduled, and every row was handed over at once on the next poll, so the
 * "jittered, spread out" sending became one burst. Today's slots are now squeezed, in the same order, into what is left of today's
 * window; if almost none is left, the slot moves to the next business day. A slot on a day that has not started is left alone.
 */
function dueAtNotInPast_(sendDate, minuteOffset, windowMinutes, timeZone, now, startHour) {
  const start = startHour === undefined || startHour === null ? SEND_WINDOW.startHour : startHour;
  const at = function (minutes) { return dueAtUtcForSlot_(sendDate, start, minutes, timeZone, formatInZoneViaUtilities_); };
  const due = at(minuteOffset);
  const dayStart = at(0).getTime();
  const dayEnd = at(windowMinutes).getTime();
  const earliest = now.getTime() + 3 * 60000;
  if (earliest <= dayStart) return due; // the window has not opened yet on this day
  if (earliest >= dayEnd - 15 * 60000) {  // today is (nearly) over
    return dueAtUtcForSlot_(businessDayOffset_(sendDate, 1), start, minuteOffset, timeZone, formatInZoneViaUtilities_);
  }
  return new Date(earliest + ((due.getTime() - dayStart) / (dayEnd - dayStart)) * (dayEnd - earliest));
}
/** Production formatInZone implementation — lives here so admin/Schedule.gs just passes it through. */
function formatInZoneViaUtilities_(date, timeZone) {
  return Utilities.formatDate(date, timeZone, "yyyy-MM-dd'T'HH:mm:ss");
}

/**
 * How many more jobs a sender may be handed *this poll*, so an agent that
 * was offline and comes back to a backlog of overdue jobs cannot blow past
 * the daily cap by catching up all at once (README hard rule 6).
 */
function remainingCapToday_(capToday, sentToday) {
  return Math.max(0, capToday - sentToday);
}

/** Exponential backoff in minutes for a failed send, capped at ~4h so a stuck job doesn't vanish for days. */
function backoffMinutes_(attempts) {
  return Math.min(240, Math.pow(2, attempts) * 2);
}

/**
 * Fixed spacing, for a campaign with an explicit interval. Returns minutes
 * from the campaign's anchor rather than from the window start, so "two mails
 * five minutes apart" launched at 10:20 sends at 10:20 and 10:25 — not at
 * 09:00 and 09:05, both already in the past, which would fire both at once and
 * defeat the entire point of asking for an interval.
 */
function fixedIntervalMinutes_(slotIndex, intervalMinutes, anchorMinutes) {
  return (anchorMinutes || 0) + slotIndex * intervalMinutes;
}

/** How many sends an interval physically allows inside one window — the cap can't exceed this. */
function slotsPerWindow_(intervalMinutes, windowMinutes) {
  return Math.max(1, Math.floor(windowMinutes / intervalMinutes) + 1);
}

/** Minutes past midnight, local to timeZone. */
function localMinutes_(now, timeZone, formatInZone) {
  const s = formatInZone(now, timeZone); // "yyyy-MM-ddTHH:mm:ss"
  return parseInt(s.slice(11, 13), 10) * 60 + parseInt(s.slice(14, 16), 10);
}

/** Local wall-clock hour in timeZone for `now` — used for the agent's own independent window check. */
function localHour_(now, timeZone, formatInZone) {
  const s = formatInZone(now, timeZone); // "yyyy-MM-ddTHH:mm:ss"
  return parseInt(s.slice(11, 13), 10);
}

function isWithinSendWindow_(now, timeZone, sendWindow, formatInZone) {
  const hour = localHour_(now, timeZone, formatInZone);
  return hour >= sendWindow.startHour && hour < sendWindow.endHour;
}

/**
 * A campaign's own sending hours, from Campaigns.send_window ("9:00-17:00"). An admin can set them per campaign;
 * anything blank or unreadable means the standard hours. Whole hours only, the end after the start, inside one day.
 */
function campaignSendWindow_(campaign) {
  const m = /^(\d{1,2}):00-(\d{1,2}):00$/.exec(String((campaign && campaign.send_window) || '').trim());
  if (m) {
    const start = parseInt(m[1], 10);
    const end = parseInt(m[2], 10);
    if (start >= 0 && end <= 24 && start < end) return { startHour: start, endHour: end };
  }
  return { startHour: SEND_WINDOW.startHour, endHour: SEND_WINDOW.endHour };
}

/** { startHour, endHour } from the page -> the text kept in Campaigns.send_window; '' when it is not a usable pair. */
function sendWindowText_(value) {
  if (!value || typeof value !== 'object') return '';
  const start = Number(value.startHour);
  const end = Number(value.endHour);
  if (Math.floor(start) !== start || Math.floor(end) !== end || start < 0 || end > 24 || start >= end) return '';
  return start + ':00-' + end + ':00';
}

/**
 * True once today's sending hours are (all but) over in that time zone. Scheduling then starts from the next working
 * day. Without this, today's share and tomorrow's share were both placed on tomorrow: twice the daily number on one day.
 */
function sendingOverForToday_(now, timeZone, sendWindow, formatInZone) {
  return localMinutes_(now, timeZone, formatInZone) >= sendWindow.endHour * 60 - 15;
}
