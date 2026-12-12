const test = require('node:test');
const assert = require('node:assert/strict');
const {
  normalizeCalendarEventId,
  toICalUid,
  isSameCalendarEvent,
  patchOrReplaceCalendarEvent,
  deleteCalendarEventById,
} = require('../netlify/functions/lib/calendar-events');

function makeHttpError(status, message) {
  const err = new Error(message);
  err.code = status;
  return err;
}

test('normalizeCalendarEventId strips @google.com suffix and whitespace', () => {
  assert.equal(normalizeCalendarEventId('abc123@google.com'), 'abc123');
  assert.equal(normalizeCalendarEventId('  abc123@GOOGLE.COM  '), 'abc123');
  assert.equal(normalizeCalendarEventId('vbc6nfrhdqcngk8ekk32rdmaok'), 'vbc6nfrhdqcngk8ekk32rdmaok');
  assert.equal(normalizeCalendarEventId(''), '');
  assert.equal(normalizeCalendarEventId(null), '');
});

test('toICalUid produces canonical @google.com UID', () => {
  assert.equal(toICalUid('abc123'), 'abc123@google.com');
  assert.equal(toICalUid('abc123@google.com'), 'abc123@google.com');
  assert.equal(toICalUid(''), '');
});

test('isSameCalendarEvent matches GAS @google.com IDs against Calendar v3 id and iCalUID', () => {
  assert.equal(
    isSameCalendarEvent({ id: 'henn3g9g25laddpqguaqu17k7k' }, 'henn3g9g25laddpqguaqu17k7k@google.com'),
    true,
  );
  assert.equal(
    isSameCalendarEvent(
      { id: 'different-id', iCalUID: 'henn3g9g25laddpqguaqu17k7k@google.com' },
      'henn3g9g25laddpqguaqu17k7k@google.com',
    ),
    true,
  );
  assert.equal(
    isSameCalendarEvent(
      { id: 'other-event', iCalUID: 'other-event@google.com' },
      'henn3g9g25laddpqguaqu17k7k@google.com',
    ),
    false,
  );
});

test('patchOrReplaceCalendarEvent patches GAS event in-place after normalizing @google.com without inserting duplicate', async () => {
  const calls = [];
  const calendar = {
    events: {
      patch: async (args) => {
        calls.push({ op: 'patch', args });
        return { data: { id: args.eventId, htmlLink: 'https://calendar.google.com/event?eid=1' } };
      },
      insert: async () => {
        calls.push({ op: 'insert' });
        return { data: { id: 'duplicate-id', htmlLink: 'https://calendar.google.com/dup' } };
      },
      list: async () => {
        calls.push({ op: 'list' });
        return { data: { items: [] } };
      },
    },
  };

  const result = await patchOrReplaceCalendarEvent({
    calendar,
    calendarId: 'cal-1',
    rawEventId: 'qp75opa8mbifqqkcbf570lko40@google.com',
    existingHtmlLink: 'https://old',
    eventPayload: { summary: 'Cita: Test' },
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].op, 'patch');
  assert.equal(calls[0].args.eventId, 'qp75opa8mbifqqkcbf570lko40');
  assert.deepEqual(result, {
    eventId: 'qp75opa8mbifqqkcbf570lko40',
    htmlLink: 'https://calendar.google.com/event?eid=1',
  });
});

test('patchOrReplaceCalendarEvent falls back to iCalUID lookup on 404 and patches resolved ID without duplicating', async () => {
  const calls = [];
  const calendar = {
    events: {
      patch: async (args) => {
        calls.push({ op: 'patch', eventId: args.eventId });
        if (args.eventId === 'legacy-raw-id') {
          throw makeHttpError(404, 'Not Found');
        }
        return { data: { id: args.eventId, htmlLink: 'https://calendar.google.com/resolved' } };
      },
      list: async (args) => {
        calls.push({ op: 'list', iCalUID: args.iCalUID });
        return { data: { items: [{ id: 'resolved-v3-id', status: 'confirmed' }] } };
      },
      insert: async () => {
        calls.push({ op: 'insert' });
        return { data: { id: 'duplicate-id', htmlLink: '' } };
      },
    },
  };

  const result = await patchOrReplaceCalendarEvent({
    calendar,
    calendarId: 'cal-1',
    rawEventId: 'legacy-raw-id@google.com',
    eventPayload: { summary: 'Cita: Test' },
  });

  assert.deepEqual(calls, [
    { op: 'patch', eventId: 'legacy-raw-id' },
    { op: 'list', iCalUID: 'legacy-raw-id@google.com' },
    { op: 'patch', eventId: 'resolved-v3-id' },
  ]);
  assert.deepEqual(result, {
    eventId: 'resolved-v3-id',
    htmlLink: 'https://calendar.google.com/resolved',
  });
});

test('patchOrReplaceCalendarEvent inserts replacement only when patch and iCalUID lookup find no live event', async () => {
  const calls = [];
  const calendar = {
    events: {
      patch: async () => {
        calls.push('patch');
        throw makeHttpError(404, 'Not Found');
      },
      list: async () => {
        calls.push('list');
        return { data: { items: [{ id: 'gone-id', status: 'cancelled' }] } };
      },
      insert: async () => {
        calls.push('insert');
        return { data: { id: 'new-v3-id', htmlLink: 'https://calendar.google.com/new' } };
      },
    },
  };

  const result = await patchOrReplaceCalendarEvent({
    calendar,
    calendarId: 'cal-1',
    rawEventId: 'missing@google.com',
    eventPayload: { summary: 'Cita: Test' },
  });

  assert.deepEqual(calls, ['patch', 'list', 'insert']);
  assert.deepEqual(result, {
    eventId: 'new-v3-id',
    htmlLink: 'https://calendar.google.com/new',
  });
});

test('patchOrReplaceCalendarEvent rethrows non-404/410 errors without inserting', async () => {
  let inserted = false;
  const calendar = {
    events: {
      patch: async () => {
        throw makeHttpError(403, 'Forbidden');
      },
      list: async () => ({ data: { items: [] } }),
      insert: async () => {
        inserted = true;
        return { data: {} };
      },
    },
  };

  await assert.rejects(
    () =>
      patchOrReplaceCalendarEvent({
        calendar,
        calendarId: 'cal-1',
        rawEventId: 'abc@google.com',
        eventPayload: { summary: 'Cita: Test' },
      }),
    /Forbidden/,
  );
  assert.equal(inserted, false);
});

test('deleteCalendarEventById strips @google.com and deletes with bare ID', async () => {
  const deletedIds = [];
  const calendar = {
    events: {
      delete: async (args) => {
        deletedIds.push(args.eventId);
      },
      list: async () => ({ data: { items: [] } }),
    },
  };

  const result = await deleteCalendarEventById({
    calendar,
    calendarId: 'cal-1',
    rawEventId: 'qp75opa8mbifqqkcbf570lko40@google.com',
  });

  assert.deepEqual(deletedIds, ['qp75opa8mbifqqkcbf570lko40']);
  assert.deepEqual(result, { deleted: true, eventId: 'qp75opa8mbifqqkcbf570lko40' });
});

test('deleteCalendarEventById falls back to iCalUID on 404 and returns deleted:false when already gone', async () => {
  const calls = [];
  const calendarWithFallback = {
    events: {
      delete: async (args) => {
        calls.push({ op: 'delete', eventId: args.eventId });
        if (args.eventId === 'raw-1') {
          throw makeHttpError(404, 'Not Found');
        }
      },
      list: async (args) => {
        calls.push({ op: 'list', iCalUID: args.iCalUID });
        return { data: { items: [{ id: 'resolved-1', status: 'confirmed' }] } };
      },
    },
  };

  const resolvedResult = await deleteCalendarEventById({
    calendar: calendarWithFallback,
    calendarId: 'cal-1',
    rawEventId: 'raw-1@google.com',
  });
  assert.deepEqual(resolvedResult, { deleted: true, eventId: 'resolved-1' });
  assert.deepEqual(calls, [
    { op: 'delete', eventId: 'raw-1' },
    { op: 'list', iCalUID: 'raw-1@google.com' },
    { op: 'delete', eventId: 'resolved-1' },
  ]);

  const calendarAlreadyGone = {
    events: {
      delete: async () => {
        throw makeHttpError(410, 'Resource has been deleted');
      },
      list: async () => ({ data: { items: [] } }),
    },
  };

  const goneResult = await deleteCalendarEventById({
    calendar: calendarAlreadyGone,
    calendarId: 'cal-1',
    rawEventId: 'gone@google.com',
  });
  assert.deepEqual(goneResult, { deleted: false, eventId: 'gone' });
});
