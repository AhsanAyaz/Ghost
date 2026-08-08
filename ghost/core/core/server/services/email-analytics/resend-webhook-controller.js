const logging = require('@tryghost/logging');
const verifyResendWebhookSignature = require('./lib/resend-webhook-verifier');
const mapResendEvent = require('./lib/resend-event-mapper');

/**
 * Receives Resend email event webhooks (POST /members/webhooks/resend) and
 * feeds them into the same processing pipeline the Mailgun polling provider
 * uses: EmailAnalyticsService#processEvent + #aggregateStats. Resend has no
 * polling API — without this receiver, opens are never recorded
 * (email-analytics-provider-resend is deliberately a no-op).
 */
module.exports = class ResendWebhookController {
    #config;
    #analyticsServiceWrapper;
    #verify;
    #mapEvent;
    #warnedDisabled = false;

    /**
     * @param {object} deps
     * @param {object} deps.config - Ghost config (shared/config)
     * @param {import('./email-analytics-service-wrapper')} deps.analyticsServiceWrapper
     * @param {Function} [deps.verify] - Signature verifier (injectable for tests)
     * @param {Function} [deps.mapEvent] - Payload mapper (injectable for tests)
     */
    constructor({config, analyticsServiceWrapper, verify = verifyResendWebhookSignature, mapEvent = mapResendEvent}) {
        this.#config = config;
        this.#analyticsServiceWrapper = analyticsServiceWrapper;
        this.#verify = verify;
        this.#mapEvent = mapEvent;
    }

    getSigningSecret() {
        return this.#config.get('bulkEmail')?.resend?.webhookSigningSecret || null;
    }

    /**
     * @param {import('express').Request} req - Must carry the raw body (bodyParser.raw), signature is computed over the exact bytes
     * @param {import('express').Response} res
     * @returns {Promise<void>}
     */
    async handle(req, res) {
        const secret = this.getSigningSecret();
        if (!secret) {
            if (!this.#warnedDisabled) {
                this.#warnedDisabled = true;
                logging.warn('[ResendWebhook] Webhook received but endpoint is disabled — set bulkEmail.resend.webhookSigningSecret (whsec_...) to enable Resend email analytics');
            }
            res.writeHead(404);
            return res.end();
        }

        const verification = this.#verify({
            secret,
            headers: req.headers,
            rawBody: req.body
        });

        if (!verification.valid) {
            logging.warn(`[ResendWebhook] Rejected webhook: ${verification.reason}`);
            res.writeHead(401);
            return res.end();
        }

        let payload;
        try {
            payload = JSON.parse(Buffer.isBuffer(req.body) ? req.body.toString('utf8') : req.body);
        } catch (err) {
            logging.warn('[ResendWebhook] Rejected webhook: invalid JSON body');
            res.writeHead(400);
            return res.end();
        }

        const event = this.#mapEvent(payload);
        if (!event) {
            // Valid webhook for an event type we don't process (email.sent,
            // email.clicked — clicks are tracked Ghost-side via redirects)
            res.writeHead(200);
            return res.end(JSON.stringify({received: true}));
        }

        try {
            // Idempotent (each wrapper's init() early-returns once its service
            // exists); covers webhooks arriving before boot-time init completes.
            this.#analyticsServiceWrapper.init();

            // Ghost 6.5x runs TWO analytics wrappers — `newsletters` and
            // `automations` — where 6.37 exported a single wrapper with `.service`
            // directly on the module. Newsletter opens/deliveries belong to the
            // newsletters one. Reading `.service` off the module instead silently
            // yields undefined and every webhook 500s, which is exactly how this
            // broke on the 6.57 upgrade.
            //
            // Automated-email events would need routing by email type to the
            // automations wrapper; not implemented, so they fall here too.
            const service = this.#analyticsServiceWrapper.newsletters.service;

            const result = await service.processEvent(event);
            if (result.unprocessable) {
                logging.warn(`[ResendWebhook] Could not correlate ${payload.type} event to a recipient (emailId=${event.emailId}, providerId=${event.providerId})`);
            } else {
                // The polling pipeline aggregates after each fetch; webhooks
                // arrive one at a time, so aggregate the affected email +
                // member immediately or opened_count never updates
                await service.aggregateStats(result, event.type === 'opened');
            }

            res.writeHead(200);
            return res.end(JSON.stringify({received: true}));
        } catch (err) {
            logging.error(`[ResendWebhook] Error processing ${payload.type} event`, err);
            // 5xx so Resend retries the delivery
            res.writeHead(500);
            return res.end();
        }
    }
};
