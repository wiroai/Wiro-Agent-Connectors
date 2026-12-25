import { ToolFailure, truncate, type ToolDefinition, type ToolHelpers } from '../../core/index.js';
import { compact, cursorNumber, cursorText, graph, graphPath, listPage, queryText, requirePart, text } from './graph.js';
import { hasWords, htmlToText, person, recipients, textToHtml } from './text.js';
import {
  addDays,
  closedTimes,
  dateText,
  DAY_MS,
  findFreeSlots,
  formatInZone,
  formatUtc,
  instantOf,
  isTimeZone,
  localText,
  mergeIntervals,
  MINUTE_MS,
  minutesOfDay,
  parseTime,
  TIME_PATTERN,
  toInstant,
  wallTime,
  WEEKDAYS,
  weekdayOf,
  type CalendarDate,
  type HoursRule,
  type ParsedTime,
} from './time.js';
import { ianaZone, windowsZone } from './zones.js';

// The Outlook calendar: times when the person and their colleagues are free,
// and events read, made, moved and cancelled. Outlook answers in UTC; results
// carry the offset of the time zone people think in.

type Schema = ToolDefinition['inputSchema'];

const ID = '^[A-Za-z0-9_=+/-]{1,1024}$';
const ZONE = '^[A-Za-z][A-Za-z0-9_+/-]{0,63}$';
/** Outlook tells the busy times of at most 20 people and less than 62 days at once. */
const MAX_COLLEAGUES = 19;
const MAX_SEARCH_DAYS = 60;
/** How far the time zones of two places can be apart, and how much a clock change can add to a number of days. */
const ZONE_MARGIN_MS = 14 * 60 * MINUTE_MS;
const CLOCK_CHANGE_MS = 3 * 60 * MINUTE_MS;
const MAX_LIST_DAYS = 366;
const MAX_BUSY_RETURNED = 150;
const MAX_BODY_CHARS = 8000;
const DEFAULT_MINUTES = 30;
/** Events read at once when a query decides which are shown. */
const FILTERED_PAGE = 100;
const DAY_NAMES = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const WORKDAYS: HoursRule[] = [{ days: [1, 2, 3, 4, 5], start: 9 * 60, end: 18 * 60 }];
/** What Outlook calls the times a person can still be asked for. */
const FREE = new Set(['free', 'workingElsewhere']);
const ROW = 'id,subject,start,end,isAllDay,location,showAs,isCancelled,organizer,isOrganizer,attendees,responseStatus,type,seriesMasterId,'
  + 'isOnlineMeeting,onlineMeeting,onlineMeetingUrl';
const EVENT = `${ROW},body,recurrence,sensitivity,categories,hasAttachments,isReminderOn,reminderMinutesBeforeStart,webLink`;
const NO_EVENT = { 404: 'Outlook found no event with that id in the calendar' };

const EVENT_ID: Schema = {
  type: 'string',
  pattern: ID,
  description: 'The event id, from list_events. Of a repeating event, it is one date; its seriesMasterId is the whole series.',
};
const TIME_ZONE: Schema = {
  type: 'string',
  maxLength: 64,
  description:
    'Only when the person names another place or zone: its IANA name, such as America/New_York. Otherwise leave it out and never give UTC: Outlook '
    + 'knows the zone of the person\'s calendar. If they say UTC themselves, write the time with a Z (2026-12-28T14:00:00Z).',
};
/** A time of an event as timeOf reads it: also one counted from now. */
const EVENT_TIME = `^now\\+\\d{1,5}m$|${TIME_PATTERN}`;
/** Measured with several models, large and small: these words keep an agent's own UTC out of the times it writes. Measure again before changing them. */
const EVENT_START = 'on the person\'s own clock: 2026-12-28T14:00:00. With an offset, 2026-12-28T14:00:00+03:00 or 2026-12-28T14:00:00Z, only when they '
  + 'name one. A date makes an all-day event. For a time counted from now, such as "in two hours": now+120m.';
const PEOPLE: Schema = {
  type: 'array',
  items: { type: 'string', minLength: 3, maxLength: 320, pattern: '^[^\\r\\n]*@[^\\r\\n]*$' },
  maxItems: 100,
  uniqueItems: true,
};
const SHOW_AS: Schema = {
  type: 'string',
  enum: ['busy', 'free', 'tentative', 'oof', 'workingElsewhere'],
  description: 'What colleagues see for the time (oof: out of office). Default: busy.',
};
const REMINDER: Schema = { type: 'integer', minimum: 0, maximum: 40320, description: 'Remind the person this many minutes before the start.' };
const DURATION: Schema = { type: 'integer', minimum: 5, maximum: 1440, description: `The length in minutes, instead of end (default ${DEFAULT_MINUTES}).` };
const HOURS: Schema = {
  type: 'array',
  minItems: 1,
  maxItems: 14,
  items: {
    type: 'object',
    properties: {
      days: { type: 'array', items: { type: 'string', enum: [...WEEKDAYS] }, minItems: 1, uniqueItems: true, description: 'Weekdays: mon, tue, wed, thu, fri, sat, sun.' },
      start: { type: 'string', pattern: '^([01]\\d|2[0-3]):[0-5]\\d$', description: 'From, HH:MM.' },
      end: { type: 'string', pattern: '^(([01]\\d|2[0-3]):[0-5]\\d|24:00)$', description: 'Until, HH:MM (24:00 for midnight).' },
    },
    required: ['days', 'start', 'end'],
    additionalProperties: false,
  },
  description: 'Search these hours in time_zone instead of everyone\'s working hours, e.g. [{"days": ["mon", "tue"], "start": "10:00", "end": "16:00"}].',
};
const REPEAT: Schema = {
  type: 'object',
  properties: {
    every: { type: 'string', enum: ['day', 'week', 'month', 'year'], description: 'What it repeats every one of.' },
    interval: { type: 'integer', minimum: 1, maximum: 99, description: 'Every how many of them: 2 with week is every other week (default 1).' },
    days: { type: 'array', items: { type: 'string', enum: [...WEEKDAYS] }, minItems: 1, uniqueItems: true, description: 'With week: its weekdays, the one of start included. Default: that one.' },
    until: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: 'The last date it may fall on.' },
    count: { type: 'integer', minimum: 1, maximum: 999, description: 'How many times in all, instead of until.' },
  },
  required: ['every'],
  additionalProperties: false,
  description: 'Make a series, e.g. {"every": "week", "days": ["mon", "wed"], "until": "2027-03-31"}. Without until and count it has no end.',
};

/** UTC, by any of its names. */
const UTC_NAME = /^(etc\/)?(utc|uct|gmt|zulu|universal|greenwich)([+-]?0)?$/i;

/**
 * The time zone given, or undefined when that is to be the calendar's own. UTC
 * counts as not given: an agent nobody told where the person is works in UTC
 * and hands that on, while the person means the time on their own clock.
 */
function givenZone(zone: string | undefined): string | undefined {
  if (!zone?.trim() || UTC_NAME.test(zone)) return undefined;
  if (!isTimeZone(zone)) throw new ToolFailure(`"${truncate(zone, 64)}" is not an IANA time zone such as Europe/Istanbul or America/New_York. Nothing was sent.`);
  return zone;
}

/**
 * A date, a time of day or an instant. now+120m, which only the times of an
 * event may be, is an instant too: an agent nobody told where the person is
 * works "in two hours" out on its own clock, which is not theirs.
 */
function timeOf(value: string, field: string): ParsedTime {
  const minutes = /^now\+(\d+)m$/.exec(value)?.[1];
  if (minutes !== undefined) return { kind: 'instant', ms: (Math.floor(Date.now() / MINUTE_MS) + Number(minutes)) * MINUTE_MS, text: value };
  const parsed = parseTime(value);
  if (!parsed) throw new ToolFailure(`${field} is not a date or a time such as 2026-12-28 or 2026-12-28T09:00:00. Nothing was sent.`);
  return parsed;
}

/** The end a search or a list reaches: a date means the end of that day. */
function endOf(time: ParsedTime, zone: string): number {
  return toInstant(time.kind === 'date' ? { kind: 'date', ...addDays(time, 1) } : time, zone);
}

/** An instant as Graph takes it. */
function utc(ms: number): { dateTime: string; timeZone: string } {
  return { dateTime: formatUtc(ms).slice(0, 19), timeZone: 'UTC' };
}

/** The instant of a time in Graph's answers, in the zone it names: UTC as a rule, but a new event comes back in the zone it was sent in. */
function msOf(value: any): number {
  const wall = String(value?.dateTime ?? '').slice(0, 19);
  const inUtc = Date.parse(`${wall}Z`);
  const zone = value?.timeZone === 'UTC' ? undefined : ianaZone({ name: value?.timeZone }, inUtc);
  const time = zone === undefined ? null : parseTime(wall);
  return zone !== undefined && time ? toInstant(time, zone) : inUtc;
}

// --- People's schedules ------------------------------------------------------

interface Hours {
  rules: HoursRule[];
  zone: string;
}

interface Schedule {
  email: string;
  busy: Array<[number, number]>;
  hours?: Hours;
  error?: string;
}

/** Working hours as Outlook gives them, or undefined when it gives none that can be used. */
function hoursOf(value: any): Hours | undefined {
  const zone = ianaZone(value?.timeZone, Date.now());
  const days = (Array.isArray(value?.daysOfWeek) ? value.daysOfWeek : []).map((day: unknown) => DAY_NAMES.indexOf(String(day).toLowerCase())).filter((day: number) => day >= 0);
  const [start, end] = [value?.startTime, value?.endTime].map((time) => (/^\d{2}:\d{2}/.test(String(time)) ? minutesOfDay(String(time).slice(0, 5)) : NaN)) as [number, number];
  return zone && days.length && end > start ? { rules: [{ days, start, end }], zone } : undefined;
}

/** When people are busy between two instants, and the hours they work. */
async function schedulesOf(h: ToolHelpers, emails: string[], from: number, to: number): Promise<Schedule[]> {
  const { data } = await graph(h, {
    method: 'POST',
    path: graphPath('me', 'calendar', 'getSchedule'),
    json: { schedules: emails, startTime: utc(from), endTime: utc(to), availabilityViewInterval: 60 },
    // A question sent by POST: it changes nothing.
    safe: true,
  });
  const answers: any[] = Array.isArray(data?.value) ? data.value : [];
  return emails.map((email) => {
    const answer = answers.find((item) => String(item?.scheduleId).toLowerCase() === email.toLowerCase());
    if (!answer || answer.error) {
      return { email, busy: [], error: text(answer?.error?.message, 200) ?? text(answer?.error?.responseCode, 80) ?? 'Outlook gave no answer for this address' };
    }
    const busy = (Array.isArray(answer.scheduleItems) ? answer.scheduleItems : [])
      .filter((item: any) => !FREE.has(item?.status))
      .map((item: any): [number, number] => [msOf(item?.start), msOf(item?.end)]);
    const hours = hoursOf(answer.workingHours);
    return { email, busy: mergeIntervals(busy), ...(hours ? { hours } : {}) };
  });
}

async function ownAddress(h: ToolHelpers): Promise<string> {
  const { data } = await graph(h, { path: `${graphPath('me')}?${queryText({ $select: 'mail,userPrincipalName' })}` });
  const address = data?.mail || data?.userPrincipalName;
  if (typeof address !== 'string') throw new ToolFailure('Microsoft 365 gave no mail address for the connected account.');
  return address;
}

/**
 * The time zone of a call: the one given, or the one of the person's working
 * hours in Outlook. When Outlook does not tell it, results are in UTC, and a
 * change that depends on it (`needed`) is refused. So is a change with times in
 * UTC for a calendar that is on another zone: it would be hours off, and the
 * invitations are out by then.
 */
async function zoneFor(h: ToolHelpers, asked: string | undefined, needed: boolean): Promise<string> {
  const given = givenZone(asked);
  if (given !== undefined) return given;
  let zone: string | undefined;
  try {
    const now = Date.now();
    zone = (await schedulesOf(h, [await ownAddress(h)], now, now + DAY_MS))[0]?.hours?.zone;
  } catch (error) {
    if (!(error instanceof ToolFailure)) throw error;
  }
  if (needed && !zone) {
    throw new ToolFailure('Outlook did not tell the person\'s time zone. Ask them for it and give it as time_zone, such as Europe/Istanbul. Nothing was changed.');
  }
  if (needed && asked?.trim() && !UTC_NAME.test(zone as string)) {
    throw new ToolFailure(`The person's Outlook calendar is on ${zone}, not on UTC: leave time_zone out, and the times are read on their clock. Only if they said UTC themselves, end each time in Z. Nothing was changed.`);
  }
  return zone ?? 'UTC';
}

/** What a result in UTC says about it: Outlook tells no zone for a mailbox its owner has never set one in. */
function utcNote(zone: string): string | undefined {
  return UTC_NAME.test(zone) ? 'These times are in UTC: Outlook names no other zone for this calendar. If the person is elsewhere, ask for their time zone and give it as time_zone.' : undefined;
}

function hoursText(hours: Hours): string {
  const clock = (minutes: number): string => `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
  return `${hours.rules.map((rule) => `${rule.days.map((day) => WEEKDAYS[day]).join(', ')} ${clock(rule.start)}-${clock(rule.end)}`).join('; ')} (${hours.zone})`;
}

// --- Events ------------------------------------------------------------------

/** When an event is: two instants, or whole days from the first to the last, both included. */
type Span = { allDay: false; from: number; to: number } | { allDay: true; first: CalendarDate; last: CalendarDate };

/** The date an all-day event starts or ends on: Outlook gives its midnight, or that moment in UTC. */
function dateOf(value: any, zone: string): CalendarDate {
  const at = String(value?.dateTime ?? '');
  return at.includes('T00:00') ? wallTime(Date.parse(at.slice(0, 10)), 'UTC') : wallTime(msOf(value), zone);
}

function spanOfEvent(event: any, zone: string): Span | undefined {
  const [from, to] = [msOf(event?.start), msOf(event?.end)];
  if (!Number.isFinite(from) || !Number.isFinite(to)) return undefined;
  // Outlook ends an all-day event on the midnight after its last day.
  return event.isAllDay === true ? { allDay: true, first: dateOf(event.start, zone), last: addDays(dateOf(event.end, zone), -1) } : { allDay: false, from, to };
}

interface TimeArgs {
  start?: string;
  end?: string;
  duration_minutes?: number;
}

/** When an event is to be, from the times given. What they leave out comes from the event as it was; a new one lasts 30 minutes, or its one day. */
function spanOf(args: TimeArgs, zone: string, old?: Span): Span {
  const refuse = (message: string): never => {
    throw new ToolFailure(`${message} Nothing was changed.`);
  };
  const start = args.start !== undefined ? timeOf(args.start, 'start') : undefined;
  const end = args.end !== undefined ? timeOf(args.end, 'end') : undefined;
  if (end && args.duration_minutes !== undefined) refuse('Give end or duration_minutes, not both.');
  const allDay = start ? start.kind === 'date' : old?.allDay === true;
  if (end && (end.kind === 'date') !== allDay) refuse('start and end must both be dates (an all-day event) or both have a time of day.');
  if (allDay) {
    if (args.duration_minutes !== undefined) refuse('duration_minutes needs a start with a time of day.');
    const was = old?.allDay ? old : undefined;
    const first = start?.kind === 'date' ? start : was?.first as CalendarDate;
    const days = (date: CalendarDate): number => Date.UTC(date.year, date.month - 1, date.day) / DAY_MS;
    const last = end?.kind === 'date' ? end : addDays(first, was ? days(was.last) - days(was.first) : 0);
    if (days(last) < days(first)) refuse('end must not be before start.');
    return { allDay: true, first, last };
  }
  const was = old && !old.allDay ? old : undefined;
  const from = start ? toInstant(start, zone) : was?.from as number;
  const length = args.duration_minutes !== undefined ? args.duration_minutes * MINUTE_MS : was ? was.to - was.from : DEFAULT_MINUTES * MINUTE_MS;
  const to = end ? toInstant(end, zone) : from + length;
  if (to <= from) refuse('end must be after start.');
  return { allDay: false, from, to };
}

/** The first day of an event, in a zone. */
function firstDay(span: Span, zone: string): CalendarDate {
  return span.allDay ? span.first : wallTime(span.from, zone);
}

/** An event's times as Graph takes them: wall-clock times in the zone, by the name Outlook has for it, else in UTC. */
function timesBody(span: Span, zone: string): Record<string, unknown> {
  const windows = windowsZone(zone, span.allDay ? Date.UTC(span.first.year, span.first.month - 1, span.first.day) : span.from);
  if (span.allDay) {
    const midnight = (date: CalendarDate): Record<string, string> => ({ dateTime: `${dateText(date)}T00:00:00`, timeZone: windows ?? 'UTC' });
    return { isAllDay: true, start: midnight(span.first), end: midnight(addDays(span.last, 1)) };
  }
  const at = (ms: number): Record<string, string> => (windows ? { dateTime: localText(ms, zone), timeZone: windows } : utc(ms));
  return { isAllDay: false, start: at(span.from), end: at(span.to) };
}

interface Repeat {
  every: 'day' | 'week' | 'month' | 'year';
  interval?: number;
  days?: string[];
  until?: string;
  count?: number;
}

/** A series as Graph describes one, starting on the event's first day. */
function recurrenceBody(repeat: Repeat, first: CalendarDate): Record<string, unknown> {
  const refuse = (message: string): never => {
    throw new ToolFailure(`${message} Nothing was sent.`);
  };
  const weekday = weekdayOf(first);
  if (repeat.days && repeat.every !== 'week') refuse('repeat.days goes with every "week".');
  if (repeat.until && repeat.count) refuse('Give repeat.until or repeat.count, not both.');
  const days = repeat.days?.map((day) => (WEEKDAYS as readonly string[]).indexOf(day)) ?? [weekday];
  if (!days.includes(weekday)) refuse(`start is on a ${DAY_NAMES[weekday]}, which is not one of repeat.days: give the first meeting's date as start.`);
  const startDate = dateText(first);
  if (repeat.until && (timeOf(repeat.until, 'repeat.until').kind !== 'date' || repeat.until < startDate)) refuse('repeat.until must be a date on or after start.');
  const interval = repeat.interval ?? 1;
  const pattern = {
    day: { type: 'daily', interval },
    week: { type: 'weekly', interval, daysOfWeek: days.map((day) => DAY_NAMES[day]), firstDayOfWeek: 'monday' },
    month: { type: 'absoluteMonthly', interval, dayOfMonth: first.day },
    year: { type: 'absoluteYearly', interval, dayOfMonth: first.day, month: first.month },
  }[repeat.every];
  const range = repeat.until
    ? { type: 'endDate', startDate, endDate: repeat.until }
    : repeat.count ? { type: 'numbered', startDate, numberOfOccurrences: repeat.count } : { type: 'noEnd', startDate };
  return { pattern, range };
}

/** How an event repeats, in the words of the repeat argument (and week, for "the second Tuesday"). */
function repeatOf(recurrence: any): Record<string, unknown> | undefined {
  const { pattern, range } = recurrence ?? {};
  const type = String(pattern?.type ?? '').toLowerCase();
  const every = (['day', 'week', 'month', 'year'] as const).find((unit) => type.endsWith(unit === 'day' ? 'daily' : `${unit}ly`));
  if (!every) return undefined;
  const days = (Array.isArray(pattern.daysOfWeek) ? pattern.daysOfWeek : []).map((day: unknown) => WEEKDAYS[DAY_NAMES.indexOf(String(day).toLowerCase())]).filter(Boolean);
  return compact({
    every,
    interval: pattern.interval > 1 ? pattern.interval : undefined,
    days: days.length ? days : undefined,
    week: type.startsWith('relative') ? pattern.index : undefined,
    dayOfMonth: pattern.dayOfMonth || undefined,
    month: pattern.month || undefined,
    from: range?.startDate,
    until: range?.type === 'endDate' ? range.endDate : undefined,
    count: range?.type === 'numbered' ? range.numberOfOccurrences : undefined,
  });
}

function attendeesOf(event: any): any[] {
  return Array.isArray(event?.attendees) ? event.attendees : [];
}

function trimEvent(event: any, zone: string): Record<string, unknown> {
  const span = spanOfEvent(event, zone);
  const attendees = attendeesOf(event);
  const answer = event?.responseStatus?.response;
  return compact({
    id: event?.id,
    subject: text(event?.subject, 300),
    start: span && (span.allDay ? dateText(span.first) : formatInZone(span.from, zone)),
    end: span && (span.allDay ? dateText(span.last) : formatInZone(span.to, zone)),
    isAllDay: span?.allDay ? true : undefined,
    location: text(event?.location?.displayName, 300),
    organizer: person(event?.organizer),
    isOrganizer: event?.isOrganizer,
    attendees: attendees.length ? attendees.slice(0, 10).map(person) : undefined,
    attendeeCount: attendees.length > 10 ? attendees.length : undefined,
    myAnswer: event?.isOrganizer === false && answer !== 'none' ? answer : undefined,
    showAs: event?.showAs !== 'busy' ? event?.showAs : undefined,
    isCancelled: event?.isCancelled === true ? true : undefined,
    seriesMasterId: event?.seriesMasterId,
    joinUrl: event?.onlineMeeting?.joinUrl ?? event?.onlineMeetingUrl,
  });
}

/** An event with everything a person asks about it. */
function trimWholeEvent(event: any, zone: string): Record<string, unknown> {
  const attendees = attendeesOf(event);
  const content = typeof event?.body?.content === 'string' ? event.body.content : '';
  const body = (event?.body?.contentType === 'html' ? htmlToText(content) : content.replace(/\r\n?/g, '\n')).trim();
  return compact({
    ...trimEvent(event, zone),
    timeZone: zone,
    attendees: attendees.length
      ? attendees.slice(0, 60).map((one) => compact({
        name: text(one?.emailAddress?.name, 100),
        email: one?.emailAddress?.address,
        optional: one?.type === 'optional' ? true : undefined,
        answer: one?.status?.response !== 'none' ? one?.status?.response : 'notResponded',
      }))
      : undefined,
    attendeeCount: attendees.length > 60 ? attendees.length : undefined,
    repeat: repeatOf(event?.recurrence),
    sensitivity: event?.sensitivity !== 'normal' ? event?.sensitivity : undefined,
    categories: Array.isArray(event?.categories) && event.categories.length ? event.categories.slice(0, 10) : undefined,
    hasAttachments: event?.hasAttachments === true ? true : undefined,
    reminderMinutes: event?.isReminderOn === true ? event?.reminderMinutesBeforeStart : undefined,
    webLink: event?.webLink,
    body: text(body, MAX_BODY_CHARS),
  });
}

async function readEvent(h: ToolHelpers, id: string): Promise<any> {
  const { data } = await graph(h, {
    path: `${graphPath('me', 'events', id)}?${queryText({ $select: EVENT })}`,
    headers: { prefer: 'outlook.body-content-type="text"' },
    errors: NO_EVENT,
  });
  return data;
}

interface EventArgs extends TimeArgs {
  subject?: string;
  time_zone?: string;
  location?: string;
  body?: string;
  online_meeting?: boolean;
  show_as?: string;
  reminder_minutes?: number;
}

/** The fields an event takes as they are given. */
function plainFields(args: EventArgs): Record<string, unknown> {
  return {
    ...(args.subject !== undefined ? { subject: args.subject } : {}),
    ...(args.location !== undefined ? { location: { displayName: args.location } } : {}),
    ...(args.body !== undefined ? { body: { contentType: 'html', content: textToHtml(args.body) } } : {}),
    ...(args.online_meeting ? { isOnlineMeeting: true, onlineMeetingProvider: 'teamsForBusiness' } : {}),
    ...(args.show_as !== undefined ? { showAs: args.show_as } : {}),
    ...(args.reminder_minutes !== undefined ? { isReminderOn: true, reminderMinutesBeforeStart: args.reminder_minutes } : {}),
  };
}

/** true when a time given carries no offset, so its zone decides when it is. Refuses a time that is none. */
function needsZone(args: TimeArgs): boolean {
  const kinds = (['start', 'end'] as const).map((field) => (args[field] === undefined ? 'instant' : timeOf(args[field], field).kind));
  return kinds.some((kind) => kind !== 'instant');
}

/** The same time of day some days later. */
function daysLater(ms: number, days: number, zone: string): number {
  const wall = wallTime(ms, zone);
  const date = addDays(wall, days);
  return instantOf(date.year, date.month, date.day, wall.hour, wall.minute, wall.second, zone);
}

/** What a changed or new event looks like, and what Outlook does about it. */
function changed(event: any, zone: string, told: string | undefined, online: boolean): Record<string, unknown> {
  const joinUrl = event?.onlineMeeting?.joinUrl ?? event?.onlineMeetingUrl;
  const noLink = event?.isOnlineMeeting === false
    // Outlook saves the event all the same, and says so only here.
    ? 'Outlook saved the event without a Teams meeting: Teams is off for this account, or still being set up.'
    : 'The Teams link is not ready yet: get_event shows it in a moment.';
  const notes = [told, online && !joinUrl ? noLink : undefined].filter(Boolean);
  const { body: _body, ...shown } = trimWholeEvent(event, zone);
  return { ...shown, ...(notes.length ? { note: notes.join(' ') } : {}) };
}

export const calendarTools: ToolDefinition[] = [
  {
    name: 'find_free_slots',
    kind: 'read',
    title: 'Find free times in Outlook calendars',
    description:
      'Finds times when the person and the colleagues given as attendees are all free: it reads their busy times and returns the free slots of '
      + 'slot_minutes inside everyone\'s working hours (or the hours given), with each person\'s busy times and working hours. Past slots are '
      + 'left out. The calendar of someone outside the company usually cannot be read, and the result then says so. '
      + `Up to ${MAX_SEARCH_DAYS} days per call; for more slots, pass nextCursor back as cursor with the same other arguments.`,
    inputSchema: {
      type: 'object',
      properties: {
        attendees: { ...PEOPLE, maxItems: MAX_COLLEAGUES, description: `The mail addresses of up to ${MAX_COLLEAGUES} colleagues who must be free too.` },
        start: { type: 'string', pattern: TIME_PATTERN, description: 'Search from: a date (its midnight) or a time such as 2026-12-28T09:00:00. Default: now.' },
        end: { type: 'string', pattern: TIME_PATTERN, description: 'Search until (a date means the end of that day). Default: start plus days.' },
        days: { type: 'integer', minimum: 1, maximum: MAX_SEARCH_DAYS, default: 7, description: 'Days to search when end is not given (default 7).' },
        slot_minutes: { type: 'integer', minimum: 5, maximum: 480, default: DEFAULT_MINUTES, description: `The meeting's length in minutes (default ${DEFAULT_MINUTES}).` },
        step_minutes: { type: 'integer', minimum: 5, maximum: 480, description: 'Minutes between slot starts. Default: the slot length.' },
        buffer_minutes: { type: 'integer', minimum: 0, maximum: 240, default: 0, description: 'Free minutes to keep before and after other meetings (default 0).' },
        min_notice_minutes: { type: 'integer', minimum: 0, maximum: 43200, default: 0, description: 'Leave out slots starting sooner than this many minutes from now (default 0).' },
        hours: HOURS,
        time_zone: TIME_ZONE,
        max_slots: { type: 'integer', minimum: 1, maximum: 100, default: 50, description: 'Slots to return, 1 to 100 (default 50).' },
        cursor: { type: 'string', description: 'nextCursor from the previous result.' },
      },
      additionalProperties: false,
    },
    async run(args: {
      attendees?: string[]; start?: string; end?: string; days: number; slot_minutes: number; step_minutes?: number; buffer_minutes: number;
      min_notice_minutes: number; hours?: Array<{ days: string[]; start: string; end: string }>; time_zone?: string; max_slots: number; cursor?: string;
    }, h) {
      requirePart(h, 'calendar');
      const state = h.cursor(args.cursor);
      const given = givenZone(args.time_zone);
      const now = Date.now();
      const start = args.start !== undefined ? timeOf(args.start, 'start') : undefined;
      const end = args.end !== undefined ? timeOf(args.end, 'end') : undefined;
      const resumed = typeof state?.['s'] === 'number' && typeof state?.['e'] === 'number' ? [state['s'], state['e']] as const : undefined;
      const windowIn = (zone: string): readonly [number, number] => {
        const from = start ? toInstant(start, zone) : now;
        const range = resumed ?? [from, end ? endOf(end, zone) : daysLater(from, args.days, zone)] as const;
        if (range[1] <= range[0]) throw new ToolFailure('end must be after start. Nothing was sent.');
        if (range[1] - range[0] > MAX_SEARCH_DAYS * DAY_MS + CLOCK_CHANGE_MS) throw new ToolFailure(`The search can cover at most ${MAX_SEARCH_DAYS} days per call. Nothing was sent.`);
        return range;
      };
      const asked = args.hours?.map((rule) => ({
        days: rule.days.map((day) => (WEEKDAYS as readonly string[]).indexOf(day)),
        start: minutesOfDay(rule.start),
        end: minutesOfDay(rule.end),
      }));
      if (asked?.some((rule) => rule.end <= rule.start)) throw new ToolFailure('Each entry of hours must end after it starts. Nothing was sent.');
      const [guessFrom, guessTo] = windowIn(given ?? 'UTC');
      const others = (recipients(args.attendees, 'attendees') ?? []).map((one) => one.emailAddress.address);

      const own = await ownAddress(h);
      const people = [own, ...others.filter((address) => address.toLowerCase() !== own.toLowerCase())];
      // Without a time zone given, the person's own comes with this answer: hours around the window make up for the difference.
      const margin = given || resumed ? 0 : ZONE_MARGIN_MS;
      const schedules = await schedulesOf(h, people, guessFrom - margin, guessTo + margin);
      const mine = schedules[0] as Schedule;
      if (mine.error) throw new ToolFailure(`Outlook did not tell the person's own busy times: ${mine.error}`);
      const zone = given ?? mine.hours?.zone ?? 'UTC';
      const [from, to] = windowIn(zone);
      const working = mine.hours ?? { rules: WORKDAYS, zone };
      const found = findFreeSlots({
        from,
        to,
        earliest: now + args.min_notice_minutes * MINUTE_MS,
        busy: schedules.flatMap((one) => one.busy),
        closed: asked ? [] : schedules.slice(1).flatMap((one) => (one.hours ? closedTimes(one.hours.rules, one.hours.zone, from, to) : [])),
        rules: asked ?? working.rules,
        zone: asked ? zone : working.zone,
        slotMs: args.slot_minutes * MINUTE_MS,
        stepMs: (args.step_minutes ?? args.slot_minutes) * MINUTE_MS,
        bufferMs: args.buffer_minutes * MINUTE_MS,
        max: args.max_slots,
      });
      const shown = (intervals: Array<[number, number]>): Array<Record<string, string>> => intervals.map(([a, b]) => ({ start: formatInZone(a, zone), end: formatInZone(b, zone) }));
      const most = Math.max(5, Math.floor(MAX_BUSY_RETURNED / people.length));
      return compact({
        timeZone: zone,
        slotMinutes: args.slot_minutes,
        from: formatInZone(from, zone),
        to: formatInZone(to, zone),
        people: schedules.map((one) => {
          const busy = one.busy.filter(([a, b]) => b > from && a < to);
          return compact({
            email: one.email,
            error: one.error,
            workingHours: one.hours ? hoursText(one.hours) : undefined,
            busy: one.error ? undefined : shown(busy.slice(0, most)),
            busyCount: busy.length > most ? busy.length : undefined,
          });
        }),
        slots: shown(found.slots),
        nextCursor: found.next !== undefined ? h.makeCursor({ s: found.next, e: to }) : undefined,
        note: [
          schedules.some((one) => one.error) ? 'The slots do not count the people with an error above: their calendars could not be read.' : undefined,
          utcNote(zone),
        ].filter(Boolean).join(' ') || undefined,
      });
    },
  },
  {
    name: 'list_events',
    kind: 'read',
    title: 'List Outlook calendar events',
    description:
      'Lists the events of the person\'s calendar from start (default now) on, in time order, each date of a repeating event by itself: id, subject, '
      + 'times on the person\'s own clock, place, organizer, attendees, the person\'s answer and the Teams link. query keeps the events whose subject, '
      + 'place or people match, to find a meeting. Pass nextCursor back as cursor for more; it keeps the range and the query.',
    inputSchema: {
      type: 'object',
      properties: {
        start: { type: 'string', pattern: TIME_PATTERN, description: 'From: a date (its midnight) or a time such as 2026-12-28T09:00:00. Default: now.' },
        end: { type: 'string', pattern: TIME_PATTERN, description: 'Until (a date means the end of that day). Default: start plus days.' },
        days: { type: 'integer', minimum: 1, maximum: MAX_LIST_DAYS, default: 7, description: 'Days to list when end is not given (default 7).' },
        query: { type: 'string', minLength: 1, maxLength: 200, pattern: '\\S', description: 'Only events with all of these words in the subject, the place or the names and addresses of the people.' },
        time_zone: TIME_ZONE,
        max_results: { type: 'integer', minimum: 1, maximum: 100, default: 50, description: 'Events per page, 1 to 100 (default 50).' },
        cursor: { type: 'string', description: 'nextCursor from the previous result.' },
      },
      additionalProperties: false,
    },
    async run(args: { start?: string; end?: string; days: number; query?: string; time_zone?: string; max_results: number; cursor?: string }, h) {
      requirePart(h, 'calendar');
      const state = h.cursor(args.cursor);
      const start = args.start !== undefined ? timeOf(args.start, 'start') : undefined;
      const end = args.end !== undefined ? timeOf(args.end, 'end') : undefined;
      const kept = cursorText(state, 'z', ZONE);
      const zone = kept && isTimeZone(kept) ? kept : await zoneFor(h, args.time_zone, false);
      const from = typeof state?.['a'] === 'number' ? state['a'] : start ? toInstant(start, zone) : Date.now();
      const to = typeof state?.['b'] === 'number' ? state['b'] : end ? endOf(end, zone) : daysLater(from, args.days, zone);
      if (to <= from) throw new ToolFailure('end must be after start. Nothing was sent.');
      if (to - from > (MAX_LIST_DAYS + 1) * DAY_MS) throw new ToolFailure(`A list can cover at most ${MAX_LIST_DAYS} days. Nothing was sent.`);
      const words = state ? cursorText(state, 'w', '^[^]{1,200}$') : args.query;
      const max = cursorNumber(state, 'n', args.max_results, 1, 100);
      return listPage(h, {
        path: graphPath('me', 'calendarView'),
        query: queryText({
          startDateTime: formatUtc(from),
          endDateTime: formatUtc(to),
          $orderby: 'start/dateTime',
          $top: words === undefined ? max : FILTERED_PAGE,
          $select: ROW,
        }),
        state,
        keep: { z: zone, a: from, b: to, n: max, ...(words !== undefined ? { w: words } : {}) },
        key: 'events',
        extra: compact({ timeZone: zone, from: formatInZone(from, zone), to: formatInZone(to, zone), note: utcNote(zone) }),
        max,
        pages: 3,
        row: (event) => {
          const people = [event?.organizer, ...attendeesOf(event)].map(person);
          return words !== undefined && !hasWords(words, [event?.subject, event?.location?.displayName, ...people]) ? undefined : trimEvent(event, zone);
        },
      });
    },
  },
  {
    name: 'get_event',
    kind: 'read',
    title: 'Get an Outlook calendar event',
    description:
      'Returns one event: subject, times, place, its text, the organizer, each attendee with their answer, the Teams link, the reminder, and how it repeats.',
    inputSchema: {
      type: 'object',
      properties: { event_id: EVENT_ID, time_zone: TIME_ZONE },
      required: ['event_id'],
      additionalProperties: false,
    },
    async run(args: { event_id: string; time_zone?: string }, h) {
      requirePart(h, 'calendar');
      const zone = await zoneFor(h, args.time_zone, false);
      return compact({ ...trimWholeEvent(await readEvent(h, args.event_id), zone), note: utcNote(zone) });
    },
  },
  {
    name: 'create_event',
    kind: 'create',
    check: 'list_events',
    title: 'Create an Outlook calendar event',
    description:
      'Creates an event in the person\'s calendar: a meeting whose attendees get an invitation at once, or an entry without anyone. Times without an '
      + 'offset are on the person\'s own clock; dates make an all-day event. online_meeting adds a Teams link, repeat makes a series. find_free_slots '
      + 'finds a time that suits everyone first. Returns the event with its id and Teams link.',
    inputSchema: {
      type: 'object',
      properties: {
        subject: { type: 'string', minLength: 1, maxLength: 255, description: 'The title.' },
        start: { type: 'string', pattern: EVENT_TIME, description: `When it starts, ${EVENT_START}` },
        end: { type: 'string', pattern: EVENT_TIME, description: 'When it ends, in the same form. Of an all-day event, the last day, itself included (default: the day of start).' },
        duration_minutes: DURATION,
        time_zone: TIME_ZONE,
        attendees: { ...PEOPLE, description: 'Who is invited, as "name@example.com" or "Name <name@example.com>".' },
        optional_attendees: { ...PEOPLE, description: 'Who is invited but need not come.' },
        location: { type: 'string', maxLength: 255, description: 'A room, a place or an address.' },
        body: { type: 'string', maxLength: 32000, description: 'The text of the invitation, such as an agenda, as plain text.' },
        online_meeting: { type: 'boolean', default: false, description: 'Make it a Teams meeting with a link to join (default false).' },
        repeat: REPEAT,
        show_as: SHOW_AS,
        reminder_minutes: REMINDER,
      },
      required: ['subject', 'start'],
      additionalProperties: false,
    },
    async run(args: EventArgs & { attendees?: string[]; optional_attendees?: string[]; repeat?: Repeat }, h) {
      requirePart(h, 'calendar');
      const attendees = [
        ...(recipients(args.attendees, 'attendees') ?? []).map((one) => ({ ...one, type: 'required' })),
        ...(recipients(args.optional_attendees, 'optional_attendees') ?? []).map((one) => ({ ...one, type: 'optional' })),
      ];
      const zone = await zoneFor(h, args.time_zone, needsZone(args) || args.repeat !== undefined);
      const span = spanOf(args, zone);
      const times = timesBody(span, zone);
      const recurrence = args.repeat ? recurrenceBody(args.repeat, firstDay(span, zone)) : undefined;
      // A series follows its zone's clock through the year, so it cannot be kept in UTC instead.
      if (recurrence && zone !== 'UTC' && (times['start'] as { timeZone: string }).timeZone === 'UTC') {
        throw new ToolFailure(`Outlook has no time zone that keeps the time of ${zone}, so a repeating event cannot follow it: give another time_zone. Nothing was sent.`);
      }
      const { data } = await graph(h, {
        method: 'POST',
        path: graphPath('me', 'events'),
        json: { ...plainFields(args), ...times, ...(attendees.length ? { attendees } : {}), ...(recurrence ? { recurrence } : {}) },
        write: true,
      });
      return changed(data, zone, attendees.length ? 'Outlook sent the attendees an invitation.' : undefined, args.online_meeting === true);
    },
  },
  {
    name: 'update_event',
    kind: 'update',
    check: 'get_event',
    title: 'Move or change an Outlook calendar event',
    description:
      'Moves or changes an event: only what is given changes, and a new start keeps the length. An id from list_events is one date of a repeating '
      + 'event, its seriesMasterId the whole series. Outlook tells the attendees about the change. Only the organizer can move a meeting or change '
      + 'who is invited; find_free_slots finds a time that suits everyone first.',
    inputSchema: {
      type: 'object',
      properties: {
        event_id: EVENT_ID,
        subject: { type: 'string', minLength: 1, maxLength: 255, description: 'The new title.' },
        start: { type: 'string', pattern: EVENT_TIME, description: `The new start, ${EVENT_START}` },
        end: { type: 'string', pattern: EVENT_TIME, description: 'The new end, in the same form (of an all-day event, its last day). Default: the length stays.' },
        duration_minutes: { ...DURATION, description: 'The new length in minutes, instead of end.' },
        time_zone: TIME_ZONE,
        add_attendees: { ...PEOPLE, description: 'Who to invite as well.' },
        remove_attendees: { ...PEOPLE, description: 'Whose invitation to take back.' },
        location: { type: 'string', maxLength: 255, description: 'The new place.' },
        body: { type: 'string', maxLength: 32000, description: 'The new text. Not for a Teams meeting, whose text holds the link to join.' },
        online_meeting: { type: 'boolean', default: false, description: 'true adds a Teams link to an event that has none; Outlook cannot take one away.' },
        show_as: { ...SHOW_AS, description: 'What colleagues see for the time (oof: out of office).' },
        reminder_minutes: REMINDER,
      },
      required: ['event_id'],
      additionalProperties: false,
    },
    async run(args: EventArgs & { event_id: string; add_attendees?: string[]; remove_attendees?: string[] }, h) {
      requirePart(h, 'calendar');
      const refuse = (message: string): never => {
        throw new ToolFailure(`${message} Nothing was changed.`);
      };
      const moves = args.start !== undefined || args.end !== undefined || args.duration_minutes !== undefined;
      const fields = plainFields(args);
      const added = recipients(args.add_attendees, 'add_attendees') ?? [];
      const removed = recipients(args.remove_attendees, 'remove_attendees') ?? [];
      if (!moves && !Object.keys(fields).length && !added.length && !removed.length) refuse('Give at least one thing to change.');
      const zone = await zoneFor(h, args.time_zone, moves && needsZone(args));
      const event = await readEvent(h, args.event_id);

      // How the time shows and the reminder are each person's own; the rest belongs to the organizer.
      const { show_as: _showAs, reminder_minutes: _reminder, event_id: _id, time_zone: _zone, online_meeting, ...shared } = args;
      if (event?.isOrganizer === false && (online_meeting || Object.values(shared).some((value) => value !== undefined))) {
        refuse(`Only the organizer, ${person(event?.organizer) ?? 'someone else'}, can change this meeting for everyone: ask them, by mail for example. show_as and reminder_minutes can be changed here.`);
      }
      if (args.body !== undefined && event?.isOnlineMeeting === true) refuse('The text of this Teams meeting holds the link to join, which a new text would remove: change it in Outlook.');
      if (moves) {
        const old = spanOfEvent(event, zone);
        const span = spanOf(args, zone, old);
        if (event?.type === 'seriesMaster' && old && dateText(firstDay(span, zone)) !== dateText(firstDay(old, zone))) {
          refuse(`This is a whole series, and its first date is ${dateText(firstDay(old, zone))}: only its time of day changes here, with that date in start. To move one meeting, give that date's own id from list_events.`);
        }
        Object.assign(fields, timesBody(span, zone));
      }
      if (added.length || removed.length) {
        const key = (one: any): string => String(one?.emailAddress?.address).toLowerCase();
        const current = attendeesOf(event);
        const stranger = removed.find((one) => !current.some((other) => key(other) === key(one)));
        if (stranger) refuse(`${stranger.emailAddress.address} is not invited to this event.`);
        const kept = current.filter((one) => !removed.some((other) => key(other) === key(one)));
        // Outlook takes the whole list, and tells only the people it changes for.
        fields['attendees'] = [
          ...kept.map((one) => ({ emailAddress: one?.emailAddress, type: one?.type ?? 'required' })),
          ...added.filter((one) => !kept.some((other) => key(other) === key(one))).map((one) => ({ ...one, type: 'required' })),
        ];
      }
      const { data } = await graph(h, { method: 'PATCH', path: graphPath('me', 'events', args.event_id), json: fields, write: true, errors: NO_EVENT });
      const told = event?.isOrganizer === false || !attendeesOf(data).length
        ? undefined
        : Object.keys(fields).join() === 'attendees' ? 'Outlook writes only to the people added or removed.' : 'Outlook tells the attendees about the change.';
      return changed(data, zone, told, args.online_meeting === true);
    },
  },
  {
    name: 'delete_event',
    kind: 'delete',
    check: 'list_events',
    title: 'Delete or cancel an Outlook calendar event',
    description:
      'Deletes an event. For a meeting the person organizes, the attendees get a cancellation, with message as its text. An id from list_events '
      + 'removes one date of a repeating event, its seriesMasterId the whole series. Someone else\'s meeting is only taken off this calendar.',
    inputSchema: {
      type: 'object',
      properties: {
        event_id: EVENT_ID,
        message: { type: 'string', minLength: 1, maxLength: 4000, description: 'A few words to the attendees with the cancellation, such as why.' },
      },
      required: ['event_id'],
      additionalProperties: false,
    },
    async run(args: { event_id: string; message?: string }, h) {
      requirePart(h, 'calendar');
      const event = await readEvent(h, args.event_id);
      const theirs = event?.isOrganizer === false;
      const cancels = !theirs && attendeesOf(event).length > 0;
      if (theirs && args.message !== undefined) {
        throw new ToolFailure('message goes to the attendees of a meeting the person organizes, and this one is someone else\'s: write to its organizer by mail. Nothing was changed.');
      }
      const path = graphPath('me', 'events', args.event_id);
      if (cancels && args.message !== undefined) {
        await graph(h, { method: 'POST', path: `${path}/cancel`, json: { Comment: args.message }, write: true, errors: NO_EVENT });
      } else {
        await graph(h, { method: 'DELETE', path, write: true, errors: NO_EVENT });
      }
      return compact({
        deleted: true,
        eventId: args.event_id,
        subject: text(event?.subject, 300),
        note: cancels ? 'Outlook sent the attendees a cancellation.' : theirs ? 'It is off this calendar; the meeting itself goes on with its organizer.' : undefined,
      });
    },
  },
];
