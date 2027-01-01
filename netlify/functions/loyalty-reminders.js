const crypto = require('crypto');
const { google } = require('googleapis');
const { DateTime } = require('luxon');
const { getStore } = require('@netlify/blobs');
const SibApiV3Sdk = require('sib-api-v3-sdk');

const SHEET_ID = '1aE4dnWZQjEJWAMaDEfDRpACVUDU8_F9-fzd_2mSQQeM';
const LOYALTY_SHEET_NAME = 'TarjetasFidelidad';
const TZ = 'America/Santiago';
const LOYALTY_GOAL = 6;
const LOYALTY_MAX_DAYS = 30;
const BOOKING_URL = process.env.FRONTEND_URL || 'https://nailsvanessa.cl';
const BLOB_STORE_NAME = 'vanessa-studio-loyalty-reminders';
const DEDUPE_BLOB_KEY = 'sent-log.json';
const DEDUPE_RETENTION_DAYS = 60;

const getGoogleClient = () => {
    const {
        GOOGLE_OAUTH_CLIENT_ID,
        GOOGLE_OAUTH_CLIENT_SECRET,
        GOOGLE_OAUTH_REFRESH_TOKEN,
    } = process.env;

    const oauthClient = new google.auth.OAuth2(
        GOOGLE_OAUTH_CLIENT_ID,
        GOOGLE_OAUTH_CLIENT_SECRET,
    );
    oauthClient.setCredentials({ refresh_token: GOOGLE_OAUTH_REFRESH_TOKEN });
    return oauthClient;
};

const brevoClient = SibApiV3Sdk.ApiClient.instance;
const apiKey = brevoClient.authentications['api-key'];
apiKey.apiKey = process.env.BREVO_API_KEY;
const brevoApi = new SibApiV3Sdk.TransactionalEmailsApi();
const BREVO_SENDER_EMAIL = process.env.BREVO_SENDER_EMAIL || 'nailsvanessacl@gmail.com';
const BREVO_SENDER_NAME = process.env.BREVO_SENDER_NAME || 'Vanessa Nails Studio';

function extractBrevoErrorDetails(error) {
    const response = error?.response || error?.response?.res || null;
    const status = response?.status || error?.statusCode || error?.status || null;
    const body = response?.text || response?.body || error?.body || error?.message || String(error);

    return {
        status,
        body: typeof body === 'string' ? body : JSON.stringify(body),
        message: error?.message || null,
        stack: error?.stack || null,
    };
}

function getHeaderCaseInsensitive(headers, name) {
    if (!headers || typeof headers !== 'object') return '';
    const target = name.toLowerCase();
    for (const [key, value] of Object.entries(headers)) {
        if (key.toLowerCase() === target && typeof value === 'string') {
            return value;
        }
    }
    return '';
}

function safeEqual(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string') return false;
    const bufA = Buffer.from(a, 'utf8');
    const bufB = Buffer.from(b, 'utf8');
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Exige autenticación cuando se invoca vía HTTP (event.httpMethod presente).
 * Las invocaciones de Netlify Scheduled Functions no pasan por HTTP público.
 */
function checkHttpAuthorization(event) {
    if (!event || !event.httpMethod) {
        return { ok: true };
    }

    const reminderSecret = (process.env.LOYALTY_REMINDER_SECRET || '').trim();
    const adminPin = (process.env.ADMIN_VALIDATION_PIN || '').trim();

    if (!reminderSecret && !adminPin) {
        return { ok: false, statusCode: 503, error: 'Loyalty reminder auth not configured' };
    }

    const providedSecret = getHeaderCaseInsensitive(event.headers, 'x-reminder-secret').trim();
    if (reminderSecret && providedSecret && safeEqual(providedSecret, reminderSecret)) {
        return { ok: true };
    }

    let bodyPin = '';
    if (event.body) {
        try {
            const parsed = JSON.parse(event.body);
            if (typeof parsed?.adminPin === 'string' || typeof parsed?.adminPin === 'number') {
                bodyPin = String(parsed.adminPin).trim();
            }
        } catch {
            // Ignorar body no-JSON
        }
    }

    const headerPin = getHeaderCaseInsensitive(event.headers, 'x-admin-pin').trim();
    const providedPin = headerPin || bodyPin;
    if (adminPin && providedPin && safeEqual(providedPin, adminPin)) {
        return { ok: true };
    }

    return { ok: false, statusCode: 401, error: 'Unauthorized' };
}

function createDefaultDedupeStore() {
    let memoryFallback = {};
    return {
        async load() {
            try {
                const store = getStore({ name: BLOB_STORE_NAME });
                const raw = await store.get(DEDUPE_BLOB_KEY, { type: 'text' });
                if (raw) {
                    const parsed = JSON.parse(raw);
                    if (parsed && typeof parsed === 'object') {
                        return parsed;
                    }
                }
                return {};
            } catch (err) {
                console.warn('Falling back to in-memory dedupe log:', err.message);
                return { ...memoryFallback };
            }
        },
        async save(log) {
            memoryFallback = { ...log };
            try {
                const store = getStore({ name: BLOB_STORE_NAME });
                await store.set(DEDUPE_BLOB_KEY, JSON.stringify(log));
            } catch (err) {
                console.warn('Failed saving dedupe log to Netlify Blobs:', err.message);
            }
        },
    };
}

function pruneDedupeLog(log, now) {
    const cutoff = now.minus({ days: DEDUPE_RETENTION_DAYS });
    const pruned = {};
    for (const [key, sentAtIso] of Object.entries(log || {})) {
        const sentAt = DateTime.fromISO(String(sentAtIso || ''), { zone: TZ });
        if (sentAt.isValid && sentAt >= cutoff) {
            pruned[key] = sentAtIso;
        }
    }
    return pruned;
}

function buildDedupeKey(email, lastDateIsoDay, reminderType) {
    return `${String(email || '').trim().toLowerCase()}|${lastDateIsoDay}|${reminderType}`;
}

// Escapa datos ingresados por la clienta antes de interpolarlos en HTML de emails.
const escapeHtml = (value) => String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const buildReminderEmailHtml = ({ clientName, daysRemaining, currentStamps, deadlineDate, type }) => {
    const deadline = DateTime.fromISO(deadlineDate, { zone: TZ });
    const deadlineFormatted = deadline.toFormat('dd/MM/yyyy');

    let title = '';
    let message = '';
    let urgency = '';

    if (type === 'day_20') {
        title = '💅 ¡Es hora de renovar tus uñas!';
        message = 'Han pasado 20 días desde tu última visita. Tus uñas ya deben estar listas para un cambio de look.';
        urgency = `Además, tienes <b>${daysRemaining} días</b> para agendar y mantener tu progreso de fidelidad (${currentStamps}/${LOYALTY_GOAL} sellos).`;
    } else if (type === 'day_25') {
        title = '⚠️ ¡Tu progreso está por expirar!';
        message = `¡Cuidado! Solo te quedan <b>${daysRemaining} días</b> para agendar tu próxima cita.`;
        urgency = `Si no agendas antes del <b>${deadlineFormatted}</b>, tu siguiente cita NO sumará sello (penalidad de 1 turno). Mantienes tu progreso actual de ${currentStamps}/${LOYALTY_GOAL} sellos.`;
    }

    return `
  <div style="font-family:Arial,sans-serif;color:#333;line-height:1.6">
    <div style="max-width:560px;margin:auto;border:1px solid #f2d7e2;border-radius:12px;overflow:hidden">
      <div style="background:#fef0f5;padding:16px 20px">
        <h2 style="margin:0;color:#d63384">${title}</h2>
      </div>
      <div style="padding:20px">
        <p>Hola <b>${escapeHtml(clientName)}</b>,</p>
        <p>${message}</p>
        <div style="background:#fff5f8;padding:16px;border-radius:8px;margin:16px 0;border-left:4px solid #d63384">
          <p style="margin:0;font-size:15px">${urgency}</p>
        </div>
        <p style="text-align:center;margin:20px 0">
          <a href="${BOOKING_URL}" style="display:inline-block;background:#d63384;color:white;padding:12px 24px;text-decoration:none;border-radius:6px;font-weight:bold">
            Agendar mi próxima cita
          </a>
        </p>
        <p style="font-size:12px;color:#777;text-align:center">
          Recuerda que el mantenimiento ideal es cada 21 días para cuidar la salud de tus uñas.
        </p>
      </div>
    </div>
  </div>`;
};

const defaultDedupeStore = createDefaultDedupeStore();

async function runLoyaltyReminders({
    sheets,
    emailApi = brevoApi,
    dedupeStore = defaultDedupeStore,
    now = DateTime.now().setZone(TZ),
}) {
    const res = await sheets.spreadsheets.values.get({
        spreadsheetId: SHEET_ID,
        range: `${LOYALTY_SHEET_NAME}!A:H`,
    });

    const rows = res.data.values || [];
    if (rows.length <= 1) {
        return { remindersSent: 0, remindersFailed: 0, remindersSkipped: 0 };
    }

    const dedupeLog = pruneDedupeLog(await dedupeStore.load(), now);
    let dedupeDirty = false;

    let remindersSent = 0;
    let remindersFailed = 0;
    let remindersSkipped = 0;

    for (let i = 1; i < rows.length; i++) {
        const row = rows[i];
        const email = row[0];
        const name = row[1];
        const currentStamps = parseInt(row[2]) || 0;
        const lastAppointmentDate = row[3];
        const deadlineDate = row[4];
        const rewardAvailable = row[5] === 'SI';

        if (!email || !lastAppointmentDate || rewardAvailable) continue;

        const lastDate = DateTime.fromISO(lastAppointmentDate, { zone: TZ });
        if (!lastDate.isValid) continue;

        const daysSinceLast = Math.floor(now.diff(lastDate, 'days').days);
        const daysRemaining = LOYALTY_MAX_DAYS - daysSinceLast;

        let shouldSend = false;
        let reminderType = '';

        if (daysSinceLast === 20) {
            shouldSend = true;
            reminderType = 'day_20';
        }

        if (daysRemaining === 5) {
            shouldSend = true;
            reminderType = 'day_25';
        }

        if (!shouldSend) continue;

        const dedupeKey = buildDedupeKey(email, lastDate.toISODate(), reminderType);
        if (dedupeLog[dedupeKey]) {
            remindersSkipped++;
            continue;
        }

        const emailHtml = buildReminderEmailHtml({
            clientName: name,
            daysRemaining,
            currentStamps,
            deadlineDate,
            type: reminderType,
        });

        try {
            await emailApi.sendTransacEmail({
                sender: { name: BREVO_SENDER_NAME, email: BREVO_SENDER_EMAIL },
                to: [{ email, name }],
                subject: reminderType === 'day_20'
                    ? '💅 ¡Es hora de renovar tus uñas!'
                    : '⚠️ Tu progreso de fidelidad está por expirar',
                htmlContent: emailHtml,
            });

            dedupeLog[dedupeKey] = now.toISO();
            dedupeDirty = true;
            console.log(`Reminder sent (${reminderType})`);
            remindersSent++;
        } catch (sendError) {
            // Un fallo puntual de Brevo no debe dejar sin recordatorio al resto de clientas.
            console.error(`Error sending reminder (${reminderType}):`, extractBrevoErrorDetails(sendError));
            remindersFailed++;
        }
    }

    if (dedupeDirty) {
        await dedupeStore.save(dedupeLog);
    }

    return { remindersSent, remindersFailed, remindersSkipped };
}

exports.handler = async (event) => {
    const authCheck = checkHttpAuthorization(event);
    if (!authCheck.ok) {
        return {
            statusCode: authCheck.statusCode,
            body: JSON.stringify({ error: authCheck.error }),
        };
    }

    try {
        const authClient = getGoogleClient();
        const sheets = google.sheets({ version: 'v4', auth: authClient });

        const { remindersSent, remindersFailed, remindersSkipped } = await runLoyaltyReminders({ sheets });

        return {
            statusCode: 200,
            body: JSON.stringify({
                success: true,
                message: `Reminders processed. ${remindersSent} emails sent.`,
                remindersSent,
                remindersFailed,
                remindersSkipped,
            }),
        };
    } catch (error) {
        console.error('Error in loyalty reminders:', extractBrevoErrorDetails(error));
        return {
            statusCode: 500,
            body: JSON.stringify({ error: error.message }),
        };
    }
};

exports._internal = {
    checkHttpAuthorization,
    buildDedupeKey,
    pruneDedupeLog,
    runLoyaltyReminders,
};
