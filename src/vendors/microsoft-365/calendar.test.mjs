import assert from 'node:assert/strict';
import test from 'node:test';
import { jsonResponse } from '../../../tests/helpers.mjs';
import { fx, graphError, setup } from './testing.mjs';

// The Outlook calendar: free times of several people, and events listed, read,
// made, moved and cancelled. The module's clock stands on Thursday 24 December
// 2026, 12:00 in Istanbul (UTC+3 all year).

const NOW = '2026-12-24T09:00:00Z';
const EVENT = 'AAMkAGIAAAoZDOFAAA=';
const at = (routes, options = {}) => setup(routes, { now: NOW, ...options });

const ME = { 'GET /me': { mail: 'adele@example.com', userPrincipalName: 'adele@example.com' } };
/** The working hours of a zone, as Outlook gives them. */
const hours = (timeZone, startTime = '09:00:00.0000000', endTime = '18:00:00.0000000', daysOfWeek = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday']) => (
  { daysOfWeek, startTime, endTime, timeZone: typeof timeZone === 'string' ? { name: timeZone } : timeZone }
);
/** getSchedule's answer with these people. */
const schedules = (...people) => ({ value: people.map(([scheduleId, workingHours, scheduleItems = []]) => ({ scheduleId, workingHours, scheduleItems })) });
const busy = (from, to, status = 'busy') => ({ status, start: { dateTime: `${from}:00.0000000`, timeZone: 'UTC' }, end: { dateTime: `${to}:00.0000000`, timeZone: 'UTC' } });
/** The person's calendar is in Turkey's zone. */
const TURKEY = { ...ME, 'POST /me/calendar/getSchedule': schedules(['adele@example.com', hours('Turkey Standard Time')]) };
const starts = (slots) => slots.map((slot) => slot.start);

// --- Free times --------------------------------------------------------------------

test('find_free_slots finds when everyone is free and at work, in the person\'s own zone', async () => {
  const { fetch, sent, ok } = at({ ...ME, 'POST /me/calendar/getSchedule': fx('schedule.json') });
  const found = await ok('find_free_slots', { attendees: ['Alex Wilber <alex@example.com>', 'guest@example.net'], start: '2026-12-28', end: '2026-12-28', slot_minutes: 60 });
  assert.deepEqual(sent(), ['GET /me', 'POST /me/calendar/getSchedule']);
  // The zone is not known before the answer, so hours around the day come along.
  assert.deepEqual(fetch.calls[1].json, {
    schedules: ['adele@example.com', 'alex@example.com', 'guest@example.net'],
    startTime: { dateTime: '2026-12-27T10:00:00', timeZone: 'UTC' },
    endTime: { dateTime: '2026-12-29T14:00:00', timeZone: 'UTC' },
    availabilityViewInterval: 60,
  });
  assert.deepEqual(found, {
    timeZone: 'Europe/Istanbul',
    slotMinutes: 60,
    from: '2026-12-28T00:00:00+03:00',
    to: '2026-12-29T00:00:00+03:00',
    people: [
      {
        email: 'adele@example.com',
        workingHours: 'mon, tue, wed, thu, fri 09:00-18:00 (Europe/Istanbul)',
        busy: [{ start: '2026-12-28T09:00:00+03:00', end: '2026-12-28T10:00:00+03:00' }, { start: '2026-12-28T14:00:00+03:00', end: '2026-12-28T15:30:00+03:00' }],
      },
      { email: 'alex@example.com', workingHours: 'mon, tue, wed, thu, fri 08:00-16:00 (Europe/Berlin)', busy: [{ start: '2026-12-28T13:00:00+03:00', end: '2026-12-28T13:30:00+03:00' }] },
      { email: 'guest@example.net', error: 'The free/busy data for the mailbox could not be read: the mailbox was not found.' },
    ],
    // Berlin works from 10:00 to 18:00 in Istanbul's time.
    slots: [
      { start: '2026-12-28T10:00:00+03:00', end: '2026-12-28T11:00:00+03:00' },
      { start: '2026-12-28T11:00:00+03:00', end: '2026-12-28T12:00:00+03:00' },
      { start: '2026-12-28T12:00:00+03:00', end: '2026-12-28T13:00:00+03:00' },
      { start: '2026-12-28T16:00:00+03:00', end: '2026-12-28T17:00:00+03:00' },
      { start: '2026-12-28T17:00:00+03:00', end: '2026-12-28T18:00:00+03:00' },
    ],
    note: 'The slots do not count the people with an error above: their calendars could not be read.',
  });
});

test('slots go on with the cursor, once each, and none is in the past', async () => {
  const { ok } = at(TURKEY);
  const args = { days: 4, slot_minutes: 45, min_notice_minutes: 60 };
  const all = await ok('find_free_slots', { ...args, max_slots: 100 });
  // From 13:00 today; the weekend is no working time; until 12:00 on Monday.
  assert.equal(all.slots[0].start, '2026-12-24T13:30:00+03:00');
  assert.equal(all.slots.at(-1).end, '2026-12-28T12:00:00+03:00');
  assert.ok(starts(all.slots).every((start) => !/2026-12-2[67]/.test(start)));
  assert.equal(all.nextCursor, undefined);

  const pages = [];
  for (let cursor; ;) {
    const page = await ok('find_free_slots', { ...args, max_slots: 5, ...(cursor ? { cursor } : {}) });
    pages.push(...starts(page.slots));
    cursor = page.nextCursor;
    if (!cursor) break;
  }
  assert.deepEqual(pages, starts(all.slots));
});

test('hours given replace everyone\'s working hours, and a buffer keeps meetings apart', async () => {
  const { fetch, ok } = at({ ...ME, 'POST /me/calendar/getSchedule': schedules(['adele@example.com', hours('Turkey Standard Time'), [busy('2026-12-26T09:00', '2026-12-26T10:00')]], ['alex@example.com', hours('W. Europe Standard Time')]) });
  const found = await ok('find_free_slots', {
    attendees: ['alex@example.com', 'ADELE@example.com'], start: '2026-12-26T08:00:00', end: '2026-12-26T16:00:00+03:00', time_zone: 'Europe/Istanbul', step_minutes: 30, buffer_minutes: 30,
    hours: [{ days: ['sat'], start: '10:00', end: '15:00' }],
  });
  // With a zone given, only the window itself is asked for; and the person counts once.
  assert.deepEqual(fetch.calls[1].json, { schedules: ['adele@example.com', 'alex@example.com'], startTime: { dateTime: '2026-12-26T05:00:00', timeZone: 'UTC' }, endTime: { dateTime: '2026-12-26T13:00:00', timeZone: 'UTC' }, availabilityViewInterval: 60 });
  assert.deepEqual(starts(found.slots).map((start) => start.slice(11, 16)), ['10:00', '10:30', '11:00', '13:30', '14:00', '14:30']);
});

test('without working hours in Outlook, a normal working day in UTC is searched', async () => {
  const { ok } = at({ ...ME, 'POST /me/calendar/getSchedule': schedules(['adele@example.com']) });
  const found = await ok('find_free_slots', { start: '2026-12-28', days: 1, slot_minutes: 240 });
  assert.deepEqual([found.timeZone, starts(found.slots), found.note], ['UTC', ['2026-12-28T09:00:00+00:00', '2026-12-28T13:00:00+00:00'], IN_UTC]);
});

test('a customized time zone, as Outlook describes one, is understood', async () => {
  // Microsoft's own example: Pacific time with rules of its own.
  const pacific = {
    '@odata.type': '#microsoft.graph.customTimeZone', bias: 480, name: 'Customized Time Zone',
    standardOffset: { time: '02:00:00.0000000', dayOccurrence: 1, dayOfWeek: 'sunday', month: 11, year: 0 },
    daylightOffset: { daylightBias: -60, time: '02:00:00.0000000', dayOccurrence: 2, dayOfWeek: 'sunday', month: 3, year: 0 },
  };
  const zoneOf = async (timeZone) => (await at({ ...ME, 'POST /me/calendar/getSchedule': schedules(['adele@example.com', hours(timeZone)]) }).ok('find_free_slots', { days: 1 })).timeZone;
  assert.equal(await zoneOf(pacific), 'America/Los_Angeles');
  assert.equal(await zoneOf({ name: 'Customized Time Zone', bias: -180, standardOffset: { month: 0 }, daylightOffset: { month: 0, daylightBias: 0 } }), 'Europe/Istanbul');
  assert.equal(await zoneOf('romance standard time'), 'Europe/Paris');
  assert.equal(await zoneOf('Alberta Standard Time'), 'America/Edmonton');
  assert.equal(await zoneOf('No Such Time'), 'UTC');
});

test('a search that can not be made is refused before anything is sent', async () => {
  const { fetch, fails } = at({});
  assert.match((await fails('find_free_slots', { time_zone: 'Mars/Base' })).error, /^"Mars\/Base" is not an IANA time zone such as Europe\/Istanbul or America\/New_York\. Nothing was sent\.$/);
  assert.match((await fails('find_free_slots', { start: '2026-12-28', end: '2027-03-28' })).error, /at most 60 days per call/);
  assert.match((await fails('find_free_slots', { start: '2026-12-28T10:00:00', end: '2026-12-28T10:00:00' })).error, /^end must be after start/);
  assert.match((await fails('find_free_slots', { hours: [{ days: ['mon'], start: '12:00', end: '10:00' }] })).error, /must end after it starts/);
  assert.match((await fails('find_free_slots', { attendees: ['a@b@c'] })).error, /^attendees has an address that is not one/);
  assert.equal(fetch.calls.length, 0);
});

test('the longest search stays under the 62 days Outlook allows, also around a clock change', async () => {
  const { fetch, ok } = at({ ...ME, 'POST /me/calendar/getSchedule': schedules(['adele@example.com', hours('Eastern Standard Time')]) });
  for (const args of [{ days: 60 }, { start: '2027-01-20', end: '2027-03-20' }, { start: '2026-10-01', end: '2026-11-29' }]) {
    await ok('find_free_slots', args);
    const { startTime, endTime } = fetch.calls.at(-1).json;
    const days = (Date.parse(`${endTime.dateTime}Z`) - Date.parse(`${startTime.dateTime}Z`)) / 86_400_000;
    assert.ok(days >= 60 && days < 62, `${JSON.stringify(args)}: ${days} days`);
  }
});

test('when the person\'s own calendar can not be read, no slot is offered', async () => {
  const { fails } = at({ ...ME, 'POST /me/calendar/getSchedule': { value: [{ scheduleId: 'adele@example.com', error: { message: 'The mailbox is on another server.', responseCode: 'ErrorX' } }] } });
  assert.equal((await fails('find_free_slots')).error, 'Outlook did not tell the person\'s own busy times: The mailbox is on another server.');
});

// --- Listing and reading -----------------------------------------------------------------

test('list_events lists a week in the person\'s zone', async () => {
  const { fetch, sent, ok } = at({ ...TURKEY, 'GET /me/calendarView': fx('events.json') });
  const list = await ok('list_events', { start: '2026-12-28' });
  assert.deepEqual(sent(), ['GET /me', 'POST /me/calendar/getSchedule', 'GET /me/calendarView']);
  const { $select, ...query } = fetch.calls[2].query;
  assert.deepEqual(query, { startDateTime: '2026-12-27T21:00:00Z', endDateTime: '2027-01-03T21:00:00Z', $orderby: 'start/dateTime', $top: '50' });
  assert.ok($select.includes('onlineMeeting'));
  assert.deepEqual(list, {
    timeZone: 'Europe/Istanbul',
    from: '2026-12-28T00:00:00+03:00',
    to: '2027-01-04T00:00:00+03:00',
    events: [
      {
        id: EVENT, subject: 'Campaign review', start: '2026-12-28T14:00:00+03:00', end: '2026-12-28T14:45:00+03:00', location: 'Room 4', organizer: 'Adele Vance <adele@example.com>', isOrganizer: true,
        attendees: ['Alex Wilber <alex@example.com>', 'Megan Bowen <megan@example.com>'], joinUrl: 'https://teams.microsoft.com/l/meetup-join/19%3ameeting_example%40thread.v2/0',
      },
      {
        id: 'AAMkAGIAAAoZDOFBBB=', subject: 'Stand-up', start: '2026-12-29T09:30:00+03:00', end: '2026-12-29T09:45:00+03:00', organizer: 'Megan Bowen <megan@example.com>', isOrganizer: false,
        attendees: ['Adele Vance <adele@example.com>'], myAnswer: 'tentativelyAccepted', showAs: 'tentative', seriesMasterId: 'AAMkAGIAAAoZDOFmaster=',
      },
      // Outlook ends it on the midnight after 1 January.
      { id: 'AAMkAGIAAAoZDOFCCC=', subject: 'New Year holiday', start: '2026-12-31', end: '2027-01-01', isAllDay: true, organizer: 'Adele Vance <adele@example.com>', isOrganizer: true, showAs: 'oof' },
    ],
  });
});

test('a query keeps the events whose words match, and the cursor keeps the range', async () => {
  const { fetch, ok } = at({ ...TURKEY, 'GET /me/calendarView': fx('events.json') });
  const subjects = async (query) => (await ok('list_events', { query })).events.map((event) => event.subject);
  assert.deepEqual(await subjects('campaign'), ['Campaign review']);
  assert.deepEqual(await subjects('megan'), ['Campaign review', 'Stand-up']);
  assert.deepEqual(await subjects('room ALEX@example.com'), ['Campaign review']);
  assert.deepEqual(await subjects('nobody'), []);
  assert.equal(fetch.calls.at(-1).query.$top, '100');

  const one = await ok('list_events', { query: 'megan', max_results: 1, start: '2026-12-28', days: 3 });
  const before = fetch.calls.length;
  const two = await ok('list_events', { cursor: one.nextCursor });
  assert.deepEqual([one, two].map((page) => page.events.map((event) => event.subject)), [['Campaign review'], ['Stand-up']]);
  assert.deepEqual([two.from, two.to, two.timeZone], [one.from, one.to, one.timeZone]);
  assert.equal(fetch.calls.length, before + 1, 'the zone is not asked again');
});

test('all-day events read right whichever midnight Outlook gives', async () => {
  const day = (start, end) => ({ id: 'e1', isAllDay: true, isOrganizer: true, start: { dateTime: start, timeZone: 'UTC' }, end: { dateTime: end, timeZone: 'UTC' } });
  for (const event of [day('2026-12-31T00:00:00.0000000', '2027-01-01T00:00:00.0000000'), day('2026-12-30T21:00:00.0000000', '2026-12-31T21:00:00.0000000')]) {
    const { ok } = at({ 'GET /me/events/e1': event });
    const read = await ok('get_event', { event_id: 'e1', time_zone: 'Europe/Istanbul' });
    assert.deepEqual([read.start, read.end], ['2026-12-31', '2026-12-31'], event.start.dateTime);
  }
});

test('get_event shows the answers, the text, the reminder and how it repeats', async () => {
  const series = { pattern: { type: 'weekly', interval: 2, month: 0, dayOfMonth: 0, daysOfWeek: ['monday', 'wednesday'], firstDayOfWeek: 'monday', index: 'first' }, range: { type: 'endDate', startDate: '2026-12-28', endDate: '2027-03-31', recurrenceTimeZone: 'Turkey Standard Time', numberOfOccurrences: 0 } };
  const { fetch, ok } = at({ ...TURKEY, [`GET /me/events/${EVENT}`]: { ...fx('event.json'), type: 'seriesMaster', recurrence: series } });
  const event = await ok('get_event', { event_id: EVENT });
  assert.equal(fetch.calls.at(-1).headers.prefer, 'outlook.body-content-type="text"');
  assert.deepEqual(event.attendees, [
    { name: 'Alex Wilber', email: 'alex@example.com', answer: 'accepted' },
    { name: 'Megan Bowen', email: 'megan@example.com', optional: true, answer: 'notResponded' },
  ]);
  assert.deepEqual(event.repeat, { every: 'week', interval: 2, days: ['mon', 'wed'], from: '2026-12-28', until: '2027-03-31' });
  assert.deepEqual([event.body, event.reminderMinutes, event.timeZone, event.start], ['Agenda:\n1. Numbers\n2. Next steps', 15, 'Europe/Istanbul', '2026-12-28T14:00:00+03:00']);

  const repeats = async (pattern, range = { type: 'noEnd', startDate: '2026-12-29' }) => (await at({ 'GET /me/events/e1': { id: 'e1', recurrence: { pattern, range } } }).ok('get_event', { event_id: 'e1', time_zone: 'UTC' })).repeat;
  assert.deepEqual(await repeats({ type: 'relativeMonthly', interval: 1, daysOfWeek: ['tuesday'], index: 'last' }), { every: 'month', days: ['tue'], week: 'last', from: '2026-12-29' });
  assert.deepEqual(await repeats({ type: 'absoluteYearly', interval: 1, dayOfMonth: 29, month: 12, daysOfWeek: [] }, { type: 'numbered', startDate: '2026-12-29', numberOfOccurrences: 5 }), { every: 'year', dayOfMonth: 29, month: 12, from: '2026-12-29', count: 5 });
  assert.deepEqual(await repeats({ type: 'daily', interval: 1 }), { every: 'day', from: '2026-12-29' });
});

const IN_UTC = 'These times are in UTC: Outlook names no other zone for this calendar. If the person is elsewhere, ask for their time zone and give it as time_zone.';

test('when Outlook does not tell the zone, reading goes on in UTC and says so, and a change asks for it', async () => {
  const { sent, ok, fails } = at({
    ...ME, 'POST /me/calendar/getSchedule': () => graphError(403, 'ErrorAccessDenied', 'Access is denied.'), [`GET /me/events/${EVENT}`]: fx('event.json'), 'GET /me/calendarView': fx('events.json'),
  });
  const event = await ok('get_event', { event_id: EVENT });
  assert.deepEqual([event.start, event.note], ['2026-12-28T11:00:00+00:00', IN_UTC]);
  const list = await ok('list_events', { start: '2026-12-28' });
  assert.deepEqual([list.timeZone, list.note], ['UTC', IN_UTC]);
  // An agent's own UTC is no answer to the question.
  for (const zone of [{}, { time_zone: 'UTC' }]) {
    assert.equal((await fails('create_event', { subject: 'Hi', start: '2026-12-28T14:00:00', ...zone })).error, 'Outlook did not tell the person\'s time zone. Ask them for it and give it as time_zone, such as Europe/Istanbul. Nothing was changed.');
  }
  assert.ok(!sent().includes('POST /me/events'));
});

// --- An agent that works in UTC ------------------------------------------------------------

// An agent nobody has told where the person is works in UTC, and some models
// hand that on as time_zone while the person means the time on their own clock.

const UTC_NAMES = ['UTC', 'utc', 'Etc/UTC', 'GMT', 'Etc/GMT', 'Etc/GMT+0', 'GMT0', 'Zulu', 'Universal', 'Etc/UCT', 'Etc/Greenwich', '', ' '];

test('what is read in UTC comes back in the person\'s zone', async () => {
  const { ok } = at({ ...TURKEY, 'GET /me/calendarView': fx('events.json'), [`GET /me/events/${EVENT}`]: fx('event.json') });
  const plain = { event: await ok('get_event', { event_id: EVENT }), list: await ok('list_events', { start: '2026-12-28' }), slots: await ok('find_free_slots', { start: '2026-12-28', days: 1 }) };
  assert.deepEqual([plain.event.start, plain.event.note, plain.list.from, plain.list.note, plain.slots.slots[0].start, plain.slots.note], [
    '2026-12-28T14:00:00+03:00', undefined, '2026-12-28T00:00:00+03:00', undefined, '2026-12-28T09:00:00+03:00', undefined,
  ]);
  for (const time_zone of UTC_NAMES) {
    assert.deepEqual(await ok('get_event', { event_id: EVENT, time_zone }), plain.event, time_zone);
    assert.deepEqual(await ok('list_events', { start: '2026-12-28', time_zone }), plain.list, time_zone);
    assert.deepEqual(await ok('find_free_slots', { start: '2026-12-28', days: 1, time_zone }), plain.slots, time_zone);
  }
  // The hours of a search are the person's too.
  const { slots } = await ok('find_free_slots', { start: '2026-12-28', days: 1, slot_minutes: 60, time_zone: 'UTC', hours: [{ days: ['mon'], start: '10:00', end: '12:00' }] });
  assert.deepEqual(starts(slots), ['2026-12-28T10:00:00+03:00', '2026-12-28T11:00:00+03:00']);
  // A zone somewhere else is taken as given.
  assert.equal((await ok('get_event', { event_id: EVENT, time_zone: 'Etc/GMT-5' })).start, '2026-12-28T16:00:00+05:00');
});

test('a change with times in UTC is refused before anything is sent when the calendar is on another zone', async () => {
  const { sent, fails } = at(TURKEY);
  const words = 'The person\'s Outlook calendar is on Europe/Istanbul, not on UTC: leave time_zone out, and the times are read on their clock. Only if they said UTC themselves, end each time in Z. Nothing was changed.';
  const cases = [
    ...UTC_NAMES.filter((name) => name.trim()).map((time_zone) => ['create_event', { start: '2026-12-30T15:00:00', time_zone }]),
    ['create_event', { start: '2026-12-30T15:00:00Z', end: '2026-12-30T16:00:00', time_zone: 'UTC' }],
    ['create_event', { start: '2026-12-30', time_zone: 'UTC' }],
    // A series follows a clock through the year, so its zone counts for an instant too.
    ['create_event', { start: '2026-12-30T15:00:00Z', time_zone: 'UTC', repeat: { every: 'week' } }],
    ['update_event', { event_id: EVENT, start: '2026-12-30T15:00:00', time_zone: 'UTC' }],
    ['update_event', { event_id: EVENT, end: '2026-12-30T15:00:00', time_zone: 'Etc/UTC' }],
  ];
  for (const [tool, args] of cases) assert.equal((await fails(tool, { subject: 'Hi', ...args })).error, words, JSON.stringify(args));
  assert.deepEqual([...new Set(sent())], ['GET /me', 'POST /me/calendar/getSchedule']);
});

test('a moment in UTC, and a calendar on UTC, are taken as they are', async () => {
  const moment = await created({ start: '2026-12-30T15:00:00Z', time_zone: 'UTC' });
  assert.deepEqual(moment.body.start, { dateTime: '2026-12-30T18:00:00', timeZone: 'Turkey Standard Time' });
  assert.deepEqual(moment.times, ['2026-12-30T18:00:00+03:00', '2026-12-30T18:30:00+03:00']);
  const inUtc = await created({ start: '2026-12-30T15:00:00', time_zone: 'UTC' }, { ...ME, 'POST /me/calendar/getSchedule': schedules(['adele@example.com', hours('UTC')]) });
  assert.deepEqual(inUtc.body.start, { dateTime: '2026-12-30T15:00:00', timeZone: 'UTC' });
  // What does not touch the times needs no zone.
  assert.deepEqual((await updated({ subject: 'New', time_zone: 'UTC' })).body, { subject: 'New' });
});

test('a time counted from now is the same moment on every clock', async () => {
  const late = { now: '2026-12-24T09:00:40Z' };
  const soon = await created({ start: 'now+120m', duration_minutes: 15 }, TURKEY, late);
  assert.deepEqual([soon.body.start, soon.times], [{ dateTime: '2026-12-24T14:00:00', timeZone: 'Turkey Standard Time' }, ['2026-12-24T14:00:00+03:00', '2026-12-24T14:15:00+03:00']]);
  assert.deepEqual((await created({ start: 'now+30m', end: 'now+90m', time_zone: 'America/New_York' }, TURKEY, late)).times, ['2026-12-24T04:30:00-05:00', '2026-12-24T05:30:00-05:00']);
  assert.equal((await created({ start: 'now+0m', repeat: { every: 'day', count: 3 } }, TURKEY, { now: '2026-12-24T22:15:00Z' })).body.recurrence.range.startDate, '2026-12-25');
  const moved = await updated({ start: 'now+60m' });
  assert.deepEqual([moved.result.start, moved.result.end], ['2026-12-24T13:00:00+03:00', '2026-12-24T13:45:00+03:00']);
  const { fetch, fails } = at(TURKEY);
  for (const [tool, args] of [['create_event', { subject: 'Hi', start: 'now+2h' }], ['create_event', { subject: 'Hi', start: 'now-30m' }], ['list_events', { start: 'now+60m' }], ['find_free_slots', { start: 'now+60m' }]]) {
    assert.match((await fails(tool, args)).error, /^Invalid arguments/, JSON.stringify(args));
  }
  assert.equal(fetch.calls.length, 0);
});

// --- Making -----------------------------------------------------------------------------

test('create_event invites people to a Teams meeting in the person\'s zone', async () => {
  const { fetch, ok } = at({ ...TURKEY, 'POST /me/events': () => jsonResponse(201, fx('event.json')) });
  const made = await ok('create_event', {
    subject: 'Campaign review', start: '2026-12-28T14:00:00', duration_minutes: 45, attendees: ['Alex Wilber <alex@example.com>'], optional_attendees: ['megan@example.com'],
    location: 'Room 4', body: 'Agenda:\n1. Numbers <draft>', online_meeting: true, show_as: 'busy', reminder_minutes: 15,
  });
  assert.deepEqual(fetch.calls.at(-1).json, {
    subject: 'Campaign review',
    location: { displayName: 'Room 4' },
    body: { contentType: 'html', content: 'Agenda:<br>1. Numbers &lt;draft&gt;' },
    isOnlineMeeting: true,
    onlineMeetingProvider: 'teamsForBusiness',
    showAs: 'busy',
    isReminderOn: true,
    reminderMinutesBeforeStart: 15,
    isAllDay: false,
    start: { dateTime: '2026-12-28T14:00:00', timeZone: 'Turkey Standard Time' },
    end: { dateTime: '2026-12-28T14:45:00', timeZone: 'Turkey Standard Time' },
    attendees: [{ emailAddress: { address: 'alex@example.com', name: 'Alex Wilber' }, type: 'required' }, { emailAddress: { address: 'megan@example.com' }, type: 'optional' }],
  });
  assert.deepEqual([made.id, made.start, made.joinUrl, made.note], [EVENT, '2026-12-28T14:00:00+03:00', 'https://teams.microsoft.com/l/meetup-join/19%3ameeting_example%40thread.v2/0', 'Outlook sent the attendees an invitation.']);
  assert.equal(made.body, undefined);
});

/** What create_event sends for these arguments, and what it tells. Outlook answers a new event in the zone it was sent in. */
async function created(args, routes = TURKEY, options = {}) {
  const { fetch, ok } = at({ ...routes, 'POST /me/events': (request) => ({ id: 'e1', ...request.json }) }, options);
  const result = await ok('create_event', { subject: 'Hi', ...args });
  return { body: fetch.calls.at(-1).json, result, times: [result.start, result.end], requests: fetch.calls.length };
}

test('times of every kind end up at the moment they mean', async () => {
  const plain = await created({ start: '2026-12-28T09:15' });
  assert.deepEqual([plain.body.start, plain.body.end], [{ dateTime: '2026-12-28T09:15:00', timeZone: 'Turkey Standard Time' }, { dateTime: '2026-12-28T09:45:00', timeZone: 'Turkey Standard Time' }]);
  assert.deepEqual(plain.times, ['2026-12-28T09:15:00+03:00', '2026-12-28T09:45:00+03:00']);
  assert.equal(plain.result.note, undefined, 'nobody was invited');

  const offset = await created({ start: '2026-12-28T09:00:00+01:00', end: '2026-12-28T10:00:00Z' });
  assert.deepEqual([offset.body.start.dateTime, offset.body.end.dateTime], ['2026-12-28T11:00:00', '2026-12-28T13:00:00']);
  assert.deepEqual(offset.times, ['2026-12-28T11:00:00+03:00', '2026-12-28T13:00:00+03:00']);

  const elsewhere = await created({ start: '2027-07-01T09:00:00', time_zone: 'Europe/Amsterdam' });
  assert.deepEqual(elsewhere.body.start, { dateTime: '2027-07-01T09:00:00', timeZone: 'W. Europe Standard Time' });
  assert.deepEqual(elsewhere.times, ['2027-07-01T09:00:00+02:00', '2027-07-01T09:30:00+02:00']);
  assert.equal(elsewhere.requests, 1, 'a zone given is not looked up');

  // No Windows zone keeps Troll's clock (UTC, and two hours more in summer), so the moment goes in UTC.
  const odd = await created({ start: '2026-12-28T09:00:00', time_zone: 'Antarctica/Troll' });
  assert.deepEqual(odd.body.start, { dateTime: '2026-12-28T09:00:00', timeZone: 'UTC' });
  assert.deepEqual(odd.times, ['2026-12-28T09:00:00+00:00', '2026-12-28T09:30:00+00:00']);
});

test('dates make an all-day event that ends on its last day', async () => {
  const one = await created({ start: '2026-12-31', show_as: 'oof' });
  assert.deepEqual([one.body.isAllDay, one.body.start, one.body.end], [true, { dateTime: '2026-12-31T00:00:00', timeZone: 'Turkey Standard Time' }, { dateTime: '2027-01-01T00:00:00', timeZone: 'Turkey Standard Time' }]);
  const three = await created({ start: '2026-12-31', end: '2027-01-02' });
  assert.equal(three.body.end.dateTime, '2027-01-03T00:00:00');
  assert.deepEqual([one.times, three.times], [['2026-12-31', '2026-12-31'], ['2026-12-31', '2027-01-02']]);
});

test('repeat makes a series', async () => {
  const series = async (repeat, start = '2026-12-28T10:00:00') => (await created({ start, repeat })).body.recurrence;
  assert.deepEqual(await series({ every: 'week', days: ['mon', 'wed'], until: '2027-03-31' }), {
    pattern: { type: 'weekly', interval: 1, daysOfWeek: ['monday', 'wednesday'], firstDayOfWeek: 'monday' },
    range: { type: 'endDate', startDate: '2026-12-28', endDate: '2027-03-31' },
  });
  assert.deepEqual(await series({ every: 'week', interval: 2, count: 6 }), { pattern: { type: 'weekly', interval: 2, daysOfWeek: ['monday'], firstDayOfWeek: 'monday' }, range: { type: 'numbered', startDate: '2026-12-28', numberOfOccurrences: 6 } });
  assert.deepEqual(await series({ every: 'day' }), { pattern: { type: 'daily', interval: 1 }, range: { type: 'noEnd', startDate: '2026-12-28' } });
  assert.deepEqual((await series({ every: 'month' })).pattern, { type: 'absoluteMonthly', interval: 1, dayOfMonth: 28 });
  assert.deepEqual((await series({ every: 'year' }, '2026-12-31')).pattern, { type: 'absoluteYearly', interval: 1, dayOfMonth: 31, month: 12 });
  // An instant with an offset falls on the day it has in the person's zone.
  assert.equal((await series({ every: 'day' }, '2026-12-28T22:30:00Z')).range.startDate, '2026-12-29');
});

test('an event that makes no sense is refused before anything is sent', async () => {
  const { sent, fails } = at(TURKEY);
  const refusals = [
    [{ start: '2026-12-28T10:00:00', end: '2026-12-28T09:00:00' }, /^end must be after start\. Nothing was changed\.$/],
    [{ start: '2026-12-28', end: '2026-12-27' }, /^end must not be before start/],
    [{ start: '2026-12-28', end: '2026-12-28T10:00:00' }, /^start and end must both be dates/],
    [{ start: '2026-12-28T10:00:00', end: '2026-12-28T11:00:00', duration_minutes: 30 }, /^Give end or duration_minutes, not both/],
    [{ start: '2026-12-28', duration_minutes: 30 }, /^duration_minutes needs a start with a time of day/],
    [{ start: '2026-02-30T10:00:00' }, /^start is not a date or a time/],
    [{ start: '2026-12-28T10:00:00', repeat: { every: 'day', days: ['mon'] } }, /^repeat\.days goes with every "week"/],
    [{ start: '2026-12-28T10:00:00', repeat: { every: 'week', days: ['tue'] } }, /^start is on a monday, which is not one of repeat\.days/],
    [{ start: '2026-12-28T10:00:00', repeat: { every: 'day', until: '2026-12-27' } }, /^repeat\.until must be a date on or after start/],
    [{ start: '2026-12-28T10:00:00', repeat: { every: 'day', until: '2026-12-30', count: 2 } }, /^Give repeat\.until or repeat\.count, not both/],
    [{ start: '2026-12-28T10:00:00', time_zone: 'Antarctica/Troll', repeat: { every: 'day' } }, /^Outlook has no time zone that keeps the time of Antarctica\/Troll/],
    [{ start: '2026-12-28T10:00:00', attendees: ['nobody'] }, /^Invalid arguments/],
  ];
  for (const [args, words] of refusals) assert.match((await fails('create_event', { subject: 'Hi', ...args })).error, words, JSON.stringify(args));
  assert.ok(!sent().includes('POST /me/events'));
});

// --- Changing ----------------------------------------------------------------------------

/** What update_event sends for these arguments, on this event. */
async function updated(args, event = fx('event.json')) {
  const { fetch, ok } = at({ ...TURKEY, 'GET /me/events/e1': event, 'PATCH /me/events/e1': (request) => ({ ...event, ...request.json }) });
  const result = await ok('update_event', { event_id: 'e1', ...args });
  return { body: fetch.calls.at(-1).json, result };
}

test('moving an event keeps its length', async () => {
  const { body, result } = await updated({ start: '2026-12-29T10:00:00' });
  assert.deepEqual(body, { isAllDay: false, start: { dateTime: '2026-12-29T10:00:00', timeZone: 'Turkey Standard Time' }, end: { dateTime: '2026-12-29T10:45:00', timeZone: 'Turkey Standard Time' } });
  assert.deepEqual([result.start, result.end, result.note], ['2026-12-29T10:00:00+03:00', '2026-12-29T10:45:00+03:00', 'Outlook tells the attendees about the change.']);
  assert.equal((await updated({ duration_minutes: 90 })).body.end.dateTime, '2026-12-28T15:30:00');
  assert.equal((await updated({ end: '2026-12-28T15:00:00' })).body.start.dateTime, '2026-12-28T14:00:00');
  const holiday = fx('events.json').value[2];
  assert.deepEqual((await updated({ start: '2027-02-01' }, holiday)).body, { isAllDay: true, start: { dateTime: '2027-02-01T00:00:00', timeZone: 'Turkey Standard Time' }, end: { dateTime: '2027-02-03T00:00:00', timeZone: 'Turkey Standard Time' } });
});

test('people are added and taken off while the others stay', async () => {
  const { body, result } = await updated({ add_attendees: ['pradeep@example.com', 'ALEX@example.com'], remove_attendees: ['Megan@example.com'] });
  assert.deepEqual(body, { attendees: [{ emailAddress: { name: 'Alex Wilber', address: 'alex@example.com' }, type: 'required' }, { emailAddress: { address: 'pradeep@example.com' }, type: 'required' }] });
  assert.equal(result.note, 'Outlook writes only to the people added or removed.');
});

test('what only the organizer may change, or can not be changed here, is refused', async () => {
  const theirs = fx('events.json').value[1];
  const series = { ...fx('event.json'), type: 'seriesMaster' };
  const cases = [
    [{}, fx('event.json'), /^Give at least one thing to change\. Nothing was changed\.$/],
    [{ start: '2026-12-29T10:00:00' }, theirs, /^Only the organizer, Megan Bowen <megan@example\.com>, can change this meeting for everyone/],
    [{ online_meeting: true }, theirs, /^Only the organizer/],
    [{ body: 'New agenda' }, fx('event.json'), /^The text of this Teams meeting holds the link to join/],
    [{ start: '2026-12-29T10:00:00' }, series, /^This is a whole series, and its first date is 2026-12-28: only its time of day changes here/],
    [{ remove_attendees: ['stranger@example.com'] }, fx('event.json'), /^stranger@example\.com is not invited to this event\. Nothing was changed\.$/],
  ];
  for (const [args, event, words] of cases) {
    const { sent, fails } = at({ ...TURKEY, 'GET /me/events/e1': event });
    assert.match((await fails('update_event', { event_id: 'e1', ...args })).error, words, JSON.stringify(args));
    assert.ok(!sent().includes('PATCH /me/events/e1'));
  }
  // How someone else's meeting shows in one's own calendar can be changed, and so can a series' time of day.
  const { body, result } = await updated({ show_as: 'free', reminder_minutes: 0 }, theirs);
  assert.deepEqual([body, result.note], [{ showAs: 'free', isReminderOn: true, reminderMinutesBeforeStart: 0 }, undefined]);
  assert.equal((await updated({ start: '2026-12-28T16:00:00' }, series)).body.start.dateTime, '2026-12-28T16:00:00');
});

test('a Teams link that is still being made is said to be on its way', async () => {
  const bare = { ...fx('events.json').value[2], isAllDay: false };
  const { body, result } = await updated({ online_meeting: true }, bare);
  assert.deepEqual(body, { isOnlineMeeting: true, onlineMeetingProvider: 'teamsForBusiness' });
  assert.equal(result.note, 'The Teams link is not ready yet: get_event shows it in a moment.');
});

test('a Teams meeting that Outlook does not make is said to be missing', async () => {
  // What a mailbox without Teams meetings answers: no error, and an event without one.
  const saved = { ...fx('event.json'), isOnlineMeeting: false, onlineMeetingProvider: 'unknown', onlineMeeting: null, onlineMeetingUrl: null };
  const { ok } = at({ ...TURKEY, 'POST /me/events': saved, 'GET /me/events/e1': saved, 'PATCH /me/events/e1': saved });
  const none = /Outlook saved the event without a Teams meeting: Teams is off for this account, or still being set up\.$/;
  assert.match((await ok('create_event', { subject: 'Plan', start: '2026-12-28T14:00:00', online_meeting: true })).note, none);
  assert.match((await ok('update_event', { event_id: 'e1', online_meeting: true })).note, none);
  assert.doesNotMatch(String((await ok('create_event', { subject: 'Plan', start: '2026-12-28T14:00:00' })).note), /Teams/);
});

test('delete_event cancels the person\'s own meeting, with words or without, and only leaves someone else\'s', async () => {
  const run = async (args, event) => {
    const { fetch, sent, ok } = at({ 'GET /me/events/e1': event, 'DELETE /me/events/e1': () => new Response(null, { status: 204 }), 'POST /me/events/e1/cancel': () => new Response(null, { status: 202 }) });
    const result = await ok('delete_event', { event_id: 'e1', ...args });
    return { result, last: sent().at(-1), body: fetch.calls.at(-1).json };
  };
  const mine = fx('event.json');
  assert.deepEqual(await run({ message: 'The room is gone.' }, mine), { result: { deleted: true, eventId: 'e1', subject: 'Campaign review', note: 'Outlook sent the attendees a cancellation.' }, last: 'POST /me/events/e1/cancel', body: { Comment: 'The room is gone.' } });
  assert.deepEqual((await run({}, mine)).last, 'DELETE /me/events/e1');
  assert.deepEqual((await run({}, fx('events.json').value[2])).result, { deleted: true, eventId: 'e1', subject: 'New Year holiday' });
  const theirs = fx('events.json').value[1];
  assert.equal((await run({}, theirs)).result.note, 'It is off this calendar; the meeting itself goes on with its organizer.');
  const { sent, fails } = at({ 'GET /me/events/e1': theirs });
  assert.match((await fails('delete_event', { event_id: 'e1', message: 'Sorry' })).error, /this one is someone else's: write to its organizer by mail\. Nothing was changed\.$/);
  assert.deepEqual(sent(), ['GET /me/events/e1']);
});
