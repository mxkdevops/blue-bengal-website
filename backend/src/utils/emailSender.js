const pool = require("../db/pool");

// Thin email-sending wrapper around Resend. With no RESEND_API_KEY configured
// it just logs and returns "stub" (handy for local development).
//
// Temporary problems (network errors, timeouts, Resend rate limits or 5xx
// errors) are retried a few times with a short back-off, so a brief blip at
// Resend doesn't mean a guest silently never gets their confirmation.
// Permanent errors (bad address, unverified domain, invalid key) aren't retried.
// It never throws: the result says what happened.
const MAX_ATTEMPTS = 3;
const RETRY_DELAYS_MS = [2000, 8000];
const REQUEST_TIMEOUT_MS = 15000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function sendEmail({ to, subject, body, html }) {
    if (!process.env.RESEND_API_KEY) {
        console.log(`[email:stub] to=${to} subject="${subject}"`);
        return { status: "stub", attempts: 0, error: null, providerId: null };
    }

    let lastError = null;
    let attempts = 0;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        attempts = attempt;
        let retryable = false;
        try {
            const response = await fetch("https://api.resend.com/emails", {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    from: process.env.EMAIL_FROM || "Blue Bengal <onboarding@resend.dev>",
                    to,
                    subject,
                    text: body,
                    ...(html ? { html } : {}),
                }),
                signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            });

            if (response.ok) {
                const data = await response.json().catch(() => ({}));
                return { status: "sent", attempts: attempt, error: null, providerId: data.id || null };
            }

            const errorText = await response.text().catch(() => "");
            lastError = `HTTP ${response.status}: ${errorText}`.slice(0, 1000);
            retryable = response.status === 429 || response.status >= 500;
        } catch (err) {
            // Network failure or timeout: always worth another try.
            lastError = `${err.name || "Error"}: ${err.message}`.slice(0, 1000);
            retryable = true;
        }

        console.error(`[email:failed] attempt ${attempt}/${MAX_ATTEMPTS} to=${to} subject="${subject}" — ${lastError}`);
        if (!retryable || attempt === MAX_ATTEMPTS) break;
        await sleep(RETRY_DELAYS_MS[attempt - 1]);
    }

    return { status: "failed", attempts, error: lastError, providerId: null };
}

// Sends an email and records the outcome in email_log (including the error
// when it fails), so the admin panel can show failures and offer a re-send.
async function sendAndLogEmail({ bookingId = null, voucherId = null, emailType, to, subject, body, html }) {
    const result = await sendEmail({ to, subject, body, html });
    try {
        await pool.query(
            `INSERT INTO email_log (booking_id, voucher_id, email_type, recipient, subject, body, status, error_message, provider_id, attempts)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
            [bookingId, voucherId, emailType, to, subject, body, result.status, result.error, result.providerId, result.attempts]
        );
    } catch (err) {
        console.error(`[email:log-failed] could not record ${emailType} email to ${to}:`, err);
    }
    return result;
}

module.exports = { sendEmail, sendAndLogEmail };
