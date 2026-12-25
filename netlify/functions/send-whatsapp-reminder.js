// vanessa-studio-backend/netlify/functions/send-whatsapp-reminder.js
// Función para enviar recordatorios de mantenimiento por WhatsApp

const crypto = require('crypto');

const DEFAULT_ALLOWED_ORIGINS = [
    'https://nailsvanessa.cl',
    'https://www.nailsvanessa.cl',
    'https://vanessa-studio.vercel.app',
    'http://localhost:3000',
    'http://127.0.0.1:3000',
];

const MAX_CLIENT_NAME_LENGTH = 100;
const MAX_TYPE_LENGTH = 40;

function getAllowedOrigins() {
    const configured = [
        process.env.FRONTEND_URL,
        process.env.NEXT_PUBLIC_SITE_URL,
        process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : '',
        process.env.ADMIN_ALLOWED_ORIGINS,
    ]
        .flatMap((value) => String(value || '').split(','))
        .map((value) => value.trim())
        .filter(Boolean);

    return Array.from(new Set([...DEFAULT_ALLOWED_ORIGINS, ...configured]));
}

function isAllowedOrigin(origin) {
    return !origin || getAllowedOrigins().includes(origin);
}

function getCorsHeaders(event) {
    const origin = getHeaderCaseInsensitive(event?.headers, 'origin');
    const headers = {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Headers': 'Content-Type, X-Reminder-Secret, X-Admin-Pin',
        'Access-Control-Allow-Methods': 'POST, OPTIONS',
        'Vary': 'Origin',
    };

    if (origin && isAllowedOrigin(origin)) {
        headers['Access-Control-Allow-Origin'] = origin;
    }

    return headers;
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
 * Exige autenticación por secret compartido (X-Reminder-Secret = WHATSAPP_REMINDER_SECRET)
 * o PIN admin (X-Admin-Pin / body.adminPin = ADMIN_VALIDATION_PIN). Falla cerrado sin env vars.
 */
function checkAuthorization(event, body) {
    const reminderSecret = (process.env.WHATSAPP_REMINDER_SECRET || '').trim();
    const adminPin = (process.env.ADMIN_VALIDATION_PIN || '').trim();

    if (!reminderSecret && !adminPin) {
        return { ok: false, statusCode: 503, error: 'Reminder authentication not configured' };
    }

    const providedSecret = getHeaderCaseInsensitive(event?.headers, 'x-reminder-secret').trim();
    if (reminderSecret && providedSecret && safeEqual(providedSecret, reminderSecret)) {
        return { ok: true };
    }

    const providedPinHeader = getHeaderCaseInsensitive(event?.headers, 'x-admin-pin').trim();
    const providedPinBody =
        typeof body?.adminPin === 'string' || typeof body?.adminPin === 'number'
            ? String(body.adminPin).trim()
            : '';
    const providedPin = providedPinHeader || providedPinBody;
    if (adminPin && providedPin && safeEqual(providedPin, adminPin)) {
        return { ok: true };
    }

    return { ok: false, statusCode: 401, error: 'Unauthorized' };
}

function validateReminderPayload(body) {
    if (!body || typeof body !== 'object') {
        return { ok: false, error: 'Invalid request body' };
    }

    const rawPhone = typeof body.phone === 'string' ? body.phone.trim() : '';
    const digits = rawPhone.replace(/^whatsapp:/i, '').replace(/\D/g, '');
    if (digits.length < 8 || digits.length > 15) {
        return { ok: false, error: 'Invalid phone number' };
    }

    const rawName = typeof body.clientName === 'string'
        ? body.clientName.replace(/[\r\n]+/g, ' ').trim()
        : '';
    if (!rawName || rawName.length > MAX_CLIENT_NAME_LENGTH) {
        return { ok: false, error: `clientName must be 1-${MAX_CLIENT_NAME_LENGTH} characters` };
    }

    const diffDays = Number(body.diffDays);
    if (!Number.isInteger(diffDays) || diffDays < 1 || diffDays > 365) {
        return { ok: false, error: 'diffDays must be an integer between 1 and 365' };
    }

    const type = typeof body.type === 'string' ? body.type.trim() : '';
    if (!type || type.length > MAX_TYPE_LENGTH) {
        return { ok: false, error: 'Invalid reminder type' };
    }

    let formattedPhone = rawPhone;
    if (!formattedPhone.startsWith('whatsapp:')) {
        if (!formattedPhone.startsWith('+')) {
            formattedPhone = '+' + formattedPhone;
        }
        formattedPhone = 'whatsapp:' + formattedPhone;
    }

    return {
        ok: true,
        value: {
            formattedPhone,
            clientName: rawName,
            diffDays,
            type,
            loyaltyData: body.loyaltyData,
        },
    };
}

/**
 * Formatea un mensaje de recordatorio para WhatsApp
 * @param {Object} params - Parámetros del recordatorio
 * @returns {string} Mensaje formateado
 */
function formatReminderMessage({ clientName, diffDays, type, loyaltyData }) {
    const isUrgent = type === 'REMINDER28';

    const whatsappNumber = '56991744464';
    const whatsappMessage = encodeURIComponent(`Hola Vanessa 💖 Quiero agendar mi mantenimiento. Soy ${clientName}.`);
    const whatsappLink = `https://wa.me/${whatsappNumber}?text=${whatsappMessage}`;

    let message = `🤖 _Este es un mensaje automático_\n\n`;
    message += `💅 ¡Hola ${clientName}!\n\n`;

    if (isUrgent) {
        message += `Ya van *${diffDays} días* desde tu última visita. Nos encantaría volver a verte pronto 💗\n\n`;
        message += `⚠️ Después de 30 días debemos retirar y reconstruir para cuidar la salud de tus uñas.\n\n`;
    } else {
        message += `Han pasado *${diffDays} días* desde tu última visita. ¡Tus uñas te están esperando! ✨\n\n`;
        message += `🎯 Mantenimiento ideal: cada *21 días*\n`;
        message += `⚠️ Máximo: *30 días*\n\n`;
    }

    if (loyaltyData && loyaltyData.currentStamps > 0) {
        const { currentStamps, daysRemaining, rewardAvailable } = loyaltyData;

        if (rewardAvailable) {
            message += `🎉 *¡Felicitaciones!* Has completado tu tarjeta de fidelidad.\n`;
            message += `Tienes un *25% de descuento* esperándote 💝\n\n`;
        } else if (daysRemaining <= 5) {
            message += `⏰ Solo te quedan *${daysRemaining} días* para mantener tu progreso de *${currentStamps}/6 sellos*\n\n`;
        } else {
            message += `✨ Llevas *${currentStamps} de 6 sellos* completados. ¡Sigue así!\n\n`;
        }
    }

    message += `📱 *Agenda tu cita a nuestro WhatsApp de siempre aquí:*\n`;
    message += `${whatsappLink}\n\n`;
    message += `_- Vanessa Nails Studio_`;

    return message;
}

/**
 * Envía un mensaje de WhatsApp usando Twilio API
 */
async function sendWhatsAppMessage(to, message) {
    const TWILIO_ACCOUNT_SID = process.env.TWILIO_ACCOUNT_SID;
    const TWILIO_AUTH_TOKEN = process.env.TWILIO_AUTH_TOKEN;
    const TWILIO_WHATSAPP_NUMBER = process.env.TWILIO_WHATSAPP_NUMBER;

    if (!TWILIO_ACCOUNT_SID || !TWILIO_AUTH_TOKEN || !TWILIO_WHATSAPP_NUMBER) {
        throw new Error('Missing Twilio credentials');
    }

    const auth = Buffer.from(`${TWILIO_ACCOUNT_SID}:${TWILIO_AUTH_TOKEN}`).toString('base64');

    const response = await fetch(
        `https://api.twilio.com/2010-04-01/Accounts/${TWILIO_ACCOUNT_SID}/Messages.json`,
        {
            method: 'POST',
            headers: {
                'Authorization': `Basic ${auth}`,
                'Content-Type': 'application/x-www-form-urlencoded',
            },
            body: new URLSearchParams({
                From: `whatsapp:${TWILIO_WHATSAPP_NUMBER}`,
                To: to,
                Body: message,
            }),
        }
    );

    if (!response.ok) {
        const error = await response.text();
        console.error('Twilio API error:', error);
        throw new Error(`Twilio API error: ${response.status}`);
    }

    return await response.json();
}

exports.handler = async (event) => {
    const corsHeaders = getCorsHeaders(event);
    const origin = getHeaderCaseInsensitive(event?.headers, 'origin');

    if (event.httpMethod === 'OPTIONS') {
        return {
            statusCode: isAllowedOrigin(origin) ? 204 : 403,
            headers: corsHeaders,
            body: '',
        };
    }

    if (!isAllowedOrigin(origin)) {
        return {
            statusCode: 403,
            headers: corsHeaders,
            body: JSON.stringify({ error: 'Forbidden origin' }),
        };
    }

    if (event.httpMethod !== 'POST') {
        return {
            statusCode: 405,
            headers: corsHeaders,
            body: JSON.stringify({ error: 'Method not allowed' }),
        };
    }

    let body;
    try {
        body = JSON.parse(event.body || '{}');
    } catch {
        return {
            statusCode: 400,
            headers: corsHeaders,
            body: JSON.stringify({ error: 'Invalid JSON body' }),
        };
    }

    const authCheck = checkAuthorization(event, body);
    if (!authCheck.ok) {
        return {
            statusCode: authCheck.statusCode,
            headers: corsHeaders,
            body: JSON.stringify({ error: authCheck.error }),
        };
    }

    const validation = validateReminderPayload(body);
    if (!validation.ok) {
        return {
            statusCode: 400,
            headers: corsHeaders,
            body: JSON.stringify({ error: validation.error }),
        };
    }

    try {
        const { formattedPhone, clientName, diffDays, type, loyaltyData } = validation.value;
        const message = formatReminderMessage({ clientName, diffDays, type, loyaltyData });
        const result = await sendWhatsAppMessage(formattedPhone, message);

        console.log('WhatsApp reminder sent:', result.sid);

        return {
            statusCode: 200,
            headers: corsHeaders,
            body: JSON.stringify({
                success: true,
                messageSid: result.sid,
                to: formattedPhone,
            }),
        };
    } catch (error) {
        console.error('Error sending WhatsApp reminder:', error);
        return {
            statusCode: 500,
            headers: corsHeaders,
            body: JSON.stringify({
                error: 'Failed to send WhatsApp reminder',
                message: error.message,
            }),
        };
    }
};

exports._internal = {
    checkAuthorization,
    validateReminderPayload,
    formatReminderMessage,
};
