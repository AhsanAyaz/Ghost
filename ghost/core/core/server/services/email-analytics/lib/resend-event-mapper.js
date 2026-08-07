// Maps Resend webhook payloads to the internal analytics event shape consumed
// by EmailAnalyticsService#processEvent (the same shape MailgunClient's
// normalizeEvent produces): {id, type, severity, recipientEmail, emailId,
// providerId, timestamp, error}.
//
// Join key: the send path (resend-email-provider) attaches a
// `ghost-email-id` tag to every email, which Resend echoes back in webhook
// payloads — the exact analogue of Mailgun's `user-variables.email-id`. The
// per-recipient Resend id (`data.email_id`) is kept as `providerId` fallback,
// but it only matches `email_batches.provider_id` for the one recipient whose
// id the send path happened to record, so the tag is the reliable key.

const GHOST_EMAIL_ID_TAG = 'ghost-email-id';
const GHOST_EMAIL_ID_HEADER = 'x-ghost-email-id';

const EVENT_TYPE_MAP = {
    'email.delivered': {type: 'delivered'},
    'email.opened': {type: 'opened'},
    'email.bounced': {type: 'failed'},
    'email.delivery_delayed': {type: 'failed', severity: 'temporary'},
    'email.failed': {type: 'failed', severity: 'permanent'},
    'email.complained': {type: 'complained'}
};

/**
 * Resend has emitted tags both as an object ({name: value}) and as an array
 * ([{name, value}]) across payload versions, so accept both.
 */
function extractGhostEmailId(data) {
    const tags = data?.tags;
    if (Array.isArray(tags)) {
        const tag = tags.find(t => t?.name === GHOST_EMAIL_ID_TAG);
        if (tag?.value) {
            return String(tag.value);
        }
    } else if (tags && typeof tags === 'object' && tags[GHOST_EMAIL_ID_TAG]) {
        return String(tags[GHOST_EMAIL_ID_TAG]);
    }

    // Older sends carried the id only as a custom header; some payloads echo
    // headers as [{name, value}]
    const headers = data?.headers;
    if (Array.isArray(headers)) {
        const header = headers.find(h => typeof h?.name === 'string' && h.name.toLowerCase() === GHOST_EMAIL_ID_HEADER);
        if (header?.value) {
            return String(header.value);
        }
    }

    return null;
}

/**
 * @param {object} data - The `data` object of an `email.bounced` / `email.failed` payload
 * @returns {{code: number|null, message: string, enhancedCode: string|null}|null}
 */
function extractError(data) {
    const bounce = data?.bounce;
    if (bounce) {
        const message = bounce.message || `${bounce.type || 'Unknown'} bounce${bounce.subType ? ` (${bounce.subType})` : ''}`;
        return {
            code: null,
            message: String(message).substring(0, 2000),
            enhancedCode: null
        };
    }

    const failed = data?.failed;
    if (failed?.reason) {
        return {
            code: null,
            message: String(failed.reason).substring(0, 2000),
            enhancedCode: null
        };
    }

    return null;
}

/**
 * @param {object} payload - Parsed Resend webhook payload ({type, created_at, data})
 * @returns {{id: string, type: string, severity?: string, recipientEmail: string, emailId: string|null, providerId: string|null, timestamp: Date, error: object|null}|null}
 *   null when the event type is not one we process, or the payload is missing
 *   the fields needed to correlate it to a recipient
 */
function mapResendEvent(payload) {
    const mapping = EVENT_TYPE_MAP[payload?.type];
    if (!mapping) {
        return null;
    }

    const data = payload.data;
    const recipientEmail = Array.isArray(data?.to) ? data.to[0] : data?.to;
    if (!recipientEmail || typeof recipientEmail !== 'string') {
        return null;
    }

    const emailId = extractGhostEmailId(data);
    const providerId = data.email_id ? String(data.email_id) : null;
    if (!emailId && !providerId) {
        // EmailEventProcessor#getRecipient can't resolve a recipient without
        // at least one of these
        return null;
    }

    let severity = mapping.severity;
    if (payload.type === 'email.bounced') {
        // Resend bounce types: Permanent | Transient | Undetermined — treat
        // anything not explicitly transient as a permanent failure
        severity = data.bounce?.type === 'Transient' ? 'temporary' : 'permanent';
    }

    const timestampSource = payload.created_at || data.created_at;
    const timestamp = timestampSource ? new Date(timestampSource) : new Date();

    return {
        id: providerId || `${emailId}:${payload.type}`,
        type: mapping.type,
        severity,
        recipientEmail,
        emailId,
        providerId,
        timestamp: isNaN(timestamp.getTime()) ? new Date() : timestamp,
        error: mapping.type === 'failed' ? extractError(data) : null
    };
}

module.exports = mapResendEvent;
