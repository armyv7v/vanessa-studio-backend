function normalizeCalendarEventId(rawEventId) {
  if (rawEventId == null) return '';
  const trimmed = String(rawEventId).trim();
  if (!trimmed) return '';
  return trimmed.replace(/@google\.com$/i, '');
}

function toICalUid(rawEventId) {
  if (rawEventId == null) return '';
  const trimmed = String(rawEventId).trim();
  if (!trimmed) return '';
  return trimmed.includes('@') ? trimmed : `${trimmed}@google.com`;
}

function isDeletedCalendarResourceError(error) {
  const status = error?.code || error?.status || error?.response?.status;
  const message = String(error?.message || error?.response?.data?.error?.message || '').toLowerCase();
  return status === 404 || status === 410 || message.includes('resource has been deleted') || message.includes('deleted');
}

function isSameCalendarEvent(calendarItem, rawEventId) {
  const normalizedTarget = normalizeCalendarEventId(rawEventId);
  if (!normalizedTarget || !calendarItem) return false;

  if (calendarItem.id && calendarItem.id === normalizedTarget) {
    return true;
  }

  const targetUid = toICalUid(rawEventId);
  if (calendarItem.iCalUID && targetUid) {
    return String(calendarItem.iCalUID).trim().toLowerCase() === targetUid.toLowerCase();
  }

  return false;
}

async function findCalendarEventIdByICalUid(calendar, calendarId, rawEventId) {
  const iCalUID = toICalUid(rawEventId);
  if (!iCalUID) return '';

  const listRes = await calendar.events.list({
    calendarId,
    iCalUID,
    showDeleted: false,
    maxResults: 5,
  });

  const liveMatch = (listRes?.data?.items || []).find(
    (item) => item && item.id && item.status !== 'cancelled',
  );

  return liveMatch ? liveMatch.id : '';
}

async function patchOrReplaceCalendarEvent({
  calendar,
  calendarId,
  rawEventId,
  existingHtmlLink = '',
  eventPayload,
}) {
  const createReplacementEvent = async () => {
    const inserted = await calendar.events.insert({
      calendarId,
      sendUpdates: 'all',
      requestBody: eventPayload,
    });
    return {
      eventId: inserted?.data?.id || '',
      htmlLink: inserted?.data?.htmlLink || '',
    };
  };

  const patchById = async (eventId) => {
    const updated = await calendar.events.patch({
      calendarId,
      eventId,
      sendUpdates: 'all',
      requestBody: eventPayload,
    });
    return {
      eventId: updated?.data?.id || eventId,
      htmlLink: updated?.data?.htmlLink || existingHtmlLink || '',
    };
  };

  const normalizedId = normalizeCalendarEventId(rawEventId);
  if (!normalizedId) {
    return createReplacementEvent();
  }

  try {
    return await patchById(normalizedId);
  } catch (error) {
    if (!isDeletedCalendarResourceError(error)) {
      throw error;
    }

    const resolvedId = await findCalendarEventIdByICalUid(calendar, calendarId, rawEventId);
    if (resolvedId && resolvedId !== normalizedId) {
      try {
        return await patchById(resolvedId);
      } catch (resolvedError) {
        if (!isDeletedCalendarResourceError(resolvedError)) {
          throw resolvedError;
        }
      }
    }

    return createReplacementEvent();
  }
}

async function deleteCalendarEventById({ calendar, calendarId, rawEventId }) {
  const normalizedId = normalizeCalendarEventId(rawEventId);
  if (!normalizedId) {
    return { deleted: false, eventId: '' };
  }

  try {
    await calendar.events.delete({
      calendarId,
      eventId: normalizedId,
      sendUpdates: 'all',
    });
    return { deleted: true, eventId: normalizedId };
  } catch (error) {
    if (!isDeletedCalendarResourceError(error)) {
      throw error;
    }

    const resolvedId = await findCalendarEventIdByICalUid(calendar, calendarId, rawEventId);
    if (resolvedId && resolvedId !== normalizedId) {
      try {
        await calendar.events.delete({
          calendarId,
          eventId: resolvedId,
          sendUpdates: 'all',
        });
        return { deleted: true, eventId: resolvedId };
      } catch (resolvedError) {
        if (!isDeletedCalendarResourceError(resolvedError)) {
          throw resolvedError;
        }
      }
    }

    return { deleted: false, eventId: normalizedId };
  }
}

module.exports = {
  normalizeCalendarEventId,
  toICalUid,
  isDeletedCalendarResourceError,
  isSameCalendarEvent,
  findCalendarEventIdByICalUid,
  patchOrReplaceCalendarEvent,
  deleteCalendarEventById,
};
