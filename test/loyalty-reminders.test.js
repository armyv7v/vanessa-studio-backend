const test = require('node:test');
const assert = require('node:assert/strict');
const { DateTime } = require('luxon');

const loyalty = require('../netlify/functions/loyalty-reminders');

function withEnv(overrides, fn) {
  const prev = {};
  for (const key of Object.keys(overrides)) {
    prev[key] = process.env[key];
    if (overrides[key] === undefined) delete process.env[key];
    else process.env[key] = overrides[key];
  }
  return Promise.resolve().then(fn).finally(() => {
    for (const key of Object.keys(overrides)) {
      if (prev[key] === undefined) delete process.env[key];
      else process.env[key] = prev[key];
    }
  });
}

test('loyalty-reminders HTTP auth fails closed (503) without env vars, rejects 401, accepts valid secret/PIN', async () => {
  await withEnv({ LOYALTY_REMINDER_SECRET: undefined, ADMIN_VALIDATION_PIN: undefined }, async () => {
    const res = await loyalty.handler({ httpMethod: 'POST', headers: {} });
    assert.equal(res.statusCode, 503);
  });

  await withEnv({ LOYALTY_REMINDER_SECRET: 'loy-sec', ADMIN_VALIDATION_PIN: '4321' }, async () => {
    assert.equal(loyalty._internal.checkHttpAuthorization({ httpMethod: 'GET', headers: {} }).statusCode, 401);
    assert.equal(loyalty._internal.checkHttpAuthorization({ httpMethod: 'POST', headers: { 'X-Reminder-Secret': 'wrong' } }).statusCode, 401);
    assert.equal(loyalty._internal.checkHttpAuthorization({ httpMethod: 'POST', headers: { 'X-Reminder-Secret': 'loy-sec' } }).ok, true);
    assert.equal(loyalty._internal.checkHttpAuthorization({ httpMethod: 'POST', headers: { 'X-Admin-Pin': '4321' } }).ok, true);
    // Scheduled invocation (no httpMethod) is allowed
    assert.equal(loyalty._internal.checkHttpAuthorization({}).ok, true);
  });
});

test('runLoyaltyReminders isolates Brevo failures, deduplicates sent emails, and retries failed ones', async () => {
  const now = DateTime.fromISO('2026-05-21T10:00:00', { zone: 'America/Santiago' });
  const day20Date = now.minus({ days: 20 }).toISO();
  const deadline = now.plus({ days: 10 }).toISO();

  const mockSheets = {
    spreadsheets: {
      values: {
        get: async () => ({
          data: {
            values: [
              ['email', 'name', 'stamps', 'lastApptDate', 'deadlineDate', 'rewardAvailable', 'inPenalty', 'history'],
              ['a@example.test', 'Ana', '2', day20Date, deadline, 'NO', 'NO', day20Date],
              ['b@example.test', 'Bea', '3', day20Date, deadline, 'NO', 'NO', day20Date],
              ['c@example.test', 'Caro', '4', day20Date, deadline, 'NO', 'NO', day20Date],
            ],
          },
        }),
      },
    },
  };

  let persistedLog = {};
  const dedupeStore = {
    async load() { return { ...persistedLog }; },
    async save(log) { persistedLog = { ...log }; },
  };

  // First run: a@example.test fails, b and c succeed
  const sentRun1 = [];
  let failA = true;
  const emailApi = {
    async sendTransacEmail(payload) {
      const target = payload.to[0].email;
      if (target === 'a@example.test' && failA) {
        throw new Error('Brevo 502 Bad Gateway');
      }
      sentRun1.push(target);
    },
  };

  const res1 = await loyalty._internal.runLoyaltyReminders({ sheets: mockSheets, emailApi, dedupeStore, now });
  assert.deepEqual(res1, { remindersSent: 2, remindersFailed: 1, remindersSkipped: 0 });
  assert.deepEqual(sentRun1, ['b@example.test', 'c@example.test']);

  // Second run same day: b and c are skipped (deduped), a is retried and succeeds
  failA = false;
  const sentRun2 = [];
  const res2 = await loyalty._internal.runLoyaltyReminders({
    sheets: mockSheets,
    emailApi: { async sendTransacEmail(p) { sentRun2.push(p.to[0].email); } },
    dedupeStore,
    now,
  });
  assert.deepEqual(res2, { remindersSent: 1, remindersFailed: 0, remindersSkipped: 2 });
  assert.deepEqual(sentRun2, ['a@example.test']);

  // Third run same day: all 3 skipped
  const res3 = await loyalty._internal.runLoyaltyReminders({
    sheets: mockSheets,
    emailApi: { async sendTransacEmail() { throw new Error('should not send'); } },
    dedupeStore,
    now,
  });
  assert.deepEqual(res3, { remindersSent: 0, remindersFailed: 0, remindersSkipped: 3 });
});
