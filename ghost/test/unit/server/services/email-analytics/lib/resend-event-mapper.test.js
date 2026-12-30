const assert = require('node:assert/strict');

const mapResendEvent = require('../../../../../../core/server/services/email-analytics/lib/resend-event-mapper');

const EMAIL_ID = '62f3aebaaa887b504a40519f';
const RESEND_ID = '56761188-7520-42d8-8898-ff6fc54ce618';

function buildPayload(type, data = {}) {
    return {
        type,
        created_at: '2026-08-01T10:00:00.000Z',
        data: {
            email_id: RESEND_ID,
            to: ['member@example.com'],
            created_at: '2026-08-01T09:59:59.000Z',
            tags: {'ghost-email-id': EMAIL_ID},
            ...data
        }
    };
}

describe('mapResendEvent', function () {
    it('maps email.delivered', function () {
        const event = mapResendEvent(buildPayload('email.delivered'));
        assert.equal(event.type, 'delivered');
        assert.equal(event.recipientEmail, 'member@example.com');
        assert.equal(event.emailId, EMAIL_ID);
        assert.equal(event.providerId, RESEND_ID);
        assert.deepEqual(event.timestamp, new Date('2026-08-01T10:00:00.000Z'));
        assert.equal(event.error, null);
    });

    it('maps email.opened', function () {
        const event = mapResendEvent(buildPayload('email.opened'));
        assert.equal(event.type, 'opened');
        assert.equal(event.emailId, EMAIL_ID);
    });

    it('maps email.bounced (Permanent) to a permanent failure', function () {
        const event = mapResendEvent(buildPayload('email.bounced', {
            bounce: {type: 'Permanent', subType: 'Suppressed', message: 'The recipient is on the suppression list'}
        }));
        assert.equal(event.type, 'failed');
        assert.equal(event.severity, 'permanent');
        assert.equal(event.error.message, 'The recipient is on the suppression list');
    });

    it('maps email.bounced (Transient) to a temporary failure', function () {
        const event = mapResendEvent(buildPayload('email.bounced', {
            bounce: {type: 'Transient', subType: 'MailboxFull'}
        }));
        assert.equal(event.type, 'failed');
        assert.equal(event.severity, 'temporary');
        assert.equal(event.error.message, 'Transient bounce (MailboxFull)');
    });

    it('maps email.bounced (Undetermined) to a permanent failure', function () {
        const event = mapResendEvent(buildPayload('email.bounced', {
            bounce: {type: 'Undetermined', subType: 'Undetermined'}
        }));
        assert.equal(event.severity, 'permanent');
    });

    it('maps email.delivery_delayed to a temporary failure', function () {
        const event = mapResendEvent(buildPayload('email.delivery_delayed'));
        assert.equal(event.type, 'failed');
        assert.equal(event.severity, 'temporary');
    });

    it('maps email.failed to a permanent failure with the failure reason', function () {
        const event = mapResendEvent(buildPayload('email.failed', {
            failed: {reason: 'Sending domain is not verified'}
        }));
        assert.equal(event.type, 'failed');
        assert.equal(event.severity, 'permanent');
        assert.equal(event.error.message, 'Sending domain is not verified');
    });

    it('maps email.complained', function () {
        const event = mapResendEvent(buildPayload('email.complained'));
        assert.equal(event.type, 'complained');
    });

    it('reads the ghost-email-id tag in array form', function () {
        const event = mapResendEvent(buildPayload('email.opened', {
            tags: [{name: 'ghost-email-id', value: EMAIL_ID}]
        }));
        assert.equal(event.emailId, EMAIL_ID);
    });

    it('falls back to the X-Ghost-Email-Id header when tags are missing', function () {
        const event = mapResendEvent(buildPayload('email.opened', {
            tags: undefined,
            headers: [{name: 'X-Ghost-Email-Id', value: EMAIL_ID}]
        }));
        assert.equal(event.emailId, EMAIL_ID);
    });

    it('keeps providerId as the only key when no Ghost email id is present', function () {
        const event = mapResendEvent(buildPayload('email.opened', {tags: undefined}));
        assert.equal(event.emailId, null);
        assert.equal(event.providerId, RESEND_ID);
    });

    it('returns null for event types we do not process', function () {
        assert.equal(mapResendEvent(buildPayload('email.sent')), null);
        assert.equal(mapResendEvent(buildPayload('email.clicked')), null);
        assert.equal(mapResendEvent({type: 'contact.created', data: {}}), null);
    });

    it('returns null when the payload has no recipient', function () {
        assert.equal(mapResendEvent(buildPayload('email.opened', {to: undefined})), null);
        assert.equal(mapResendEvent(buildPayload('email.opened', {to: []})), null);
    });

    it('returns null when there is no join key at all', function () {
        assert.equal(mapResendEvent(buildPayload('email.opened', {tags: undefined, email_id: undefined})), null);
    });

    it('accepts a bare string recipient', function () {
        const event = mapResendEvent(buildPayload('email.opened', {to: 'member@example.com'}));
        assert.equal(event.recipientEmail, 'member@example.com');
    });
});
