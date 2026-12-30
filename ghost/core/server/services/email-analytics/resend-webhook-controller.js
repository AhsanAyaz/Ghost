const logging = require('@tryghost/logging');
const verifyResendWebhookSignature = require('./lib/resend-webhook-verifier');
const mapResendEvent = require('./lib/resend-event-mapper');
const {EventProcessingResult} = require('./event-processing-result');

/**
 * Receives Resend email event webhooks (POST /members/webhooks/resend) and
 * feeds them into the same batch pipeline the Mailgun polling provider uses:
 * NewsletterEmailAnalyticsBatchProcessor#processBatch + #aggregate. Resend has
 * no polling API — without this receiver, opens are never recorded.
 */
module.exports = class ResendWebhookController {
    #config;
    #analyticsServiceWrapper;
    #verify;
    #mapEvent;
    #createEventProcessor;
    #eventProcessor = null;
    #warnedDisabled = false;

    /**
     * @param {object} deps
     * @param {object} deps.config - Ghost config (shared/config)
     * @param {object} deps.analyticsServiceWrapper - services/email-analytics module
     * @param {Function} [deps.verify] - Signature verifier (injectable for tests)
     * @param {Function} [deps.mapEvent] - Payload mapper (injectable for tests)
     * @param {Function} [deps.createEventProcessor] - Batch processor factory (injectable for tests)
     */
    constructor({config, analyticsServiceWrapper, verify = verifyResendWebhookSignature, mapEvent = mapResendEvent, createEventProcessor}) {
        this.#config = config;
        this.#analyticsServiceWrapper = analyticsServiceWrapper;
        this.#verify = verify;
        this.#mapEvent = mapEvent;
        this.#createEventProcessor = createEventProcessor || (() => this.#analyticsServiceWrapper.createNewsletterEventProcessor());
    }

    // Built lazily and reused: constructing it at require-time would pull in
    // models and the members service before Ghost has finished booting.
    #getEventProcessor() {
        if (!this.#eventProcessor) {
            this.#eventProcessor = this.#createEventProcessor();
        }
        return this.#eventProcessor;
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
            // Ghost 6.5x moved processEvent/aggregateStats OFF EmailAnalyticsService
            // and into NewsletterEmailAnalyticsBatchProcessor as PRIVATE methods
            // (#processEvent / #aggregateStats), reachable only via processBatch()
            // and aggregate(). In 6.37 the service exposed both directly. Calling
            // the old names 500s every webhook — that is how the 6.57 upgrade broke
            // this, twice: first `.service` was undefined, then the methods were gone.
            //
            // So we drive the same batch pipeline the polling path uses, with a
            // batch of exactly one event.
            const processor = this.#getEventProcessor();

            const result = new EventProcessingResult();
            // fetchData is only a mutable cursor holder for the polling loop
            // (it records lastEventTimestamp); a webhook has no cursor, so {} is fine.
            await processor.processBatch([event], result, {});

            if (result.unprocessable > 0) {
                logging.warn(`[ResendWebhook] Could not correlate ${payload.type} event to a recipient (emailId=${event.emailId}, providerId=${event.providerId})`);
            } else {
                // The polling pipeline aggregates after each fetch; webhooks
                // arrive one at a time, so aggregate the affected email +
                // member immediately or opened_count never updates.
                // isFinal:true because this batch of one is complete.
                await processor.aggregate({
                    includeOpenedEvents: event.type === 'opened',
                    processingResult: result,
                    isFinal: true
                });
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
