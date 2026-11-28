const express = require("express");
const pool = require("../db/pool");
const adminAuth = require("../middleware/adminAuth");
const { checkAvailability } = require("../utils/checkAvailability");
const { sendBookingConfirmationEmail } = require("../utils/sendConfirmationEmail");
const { sendBookingUpdatedEmail } = require("../utils/sendBookingUpdatedEmail");
const { sendBookingReceivedEmail } = require("../utils/sendBookingReceivedEmail");
const { getWeeklyHours, getUpcomingSpecialHours } = require("../utils/openingHours");

const router = express.Router();
router.use(adminAuth);

const VALID_STATUSES = ["pending", "confirmed", "rejected", "cancelled"];

// GET /api/admin/bookings?status=&date=
router.get("/bookings", async (req, res, next) => {
    try {
        const { status, date } = req.query;
        const conditions = [];
        const params = [];

        if (status) {
            if (!VALID_STATUSES.includes(status)) {
                return res.status(400).json({ success: false, message: "Invalid status filter." });
            }
            params.push(status);
            conditions.push(`b.status = $${params.length}`);
        }
        if (date) {
            params.push(date);
            conditions.push(`b.booking_date = $${params.length}`);
        }

        const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
        const result = await pool.query(
            `SELECT b.id, b.booking_code, b.booking_date, b.booking_time, b.guests, b.status,
                    b.notes, b.cancellation_reason, b.created_at,
                    c.id AS customer_id, c.name, c.email, c.phone, c.marketing_consent,
                    (SELECT COUNT(*) FROM bookings b2 WHERE b2.customer_id = c.id)::int AS customer_booking_count
             FROM bookings b
             JOIN customers c ON c.id = b.customer_id
             ${where}
             ORDER BY b.booking_date ASC, b.booking_time ASC`,
            params
        );

        res.json({ success: true, bookings: result.rows });
    } catch (err) {
        next(err);
    }
});

// GET /api/admin/bookings/:id
router.get("/bookings/:id", async (req, res, next) => {
    try {
        const result = await pool.query(
            `SELECT b.id, b.booking_code, b.booking_date, b.booking_time, b.guests, b.status,
                    b.notes, b.cancellation_reason, b.created_at,
                    c.id AS customer_id, c.name, c.email, c.phone, c.marketing_consent,
                    (SELECT COUNT(*) FROM bookings b2 WHERE b2.customer_id = c.id)::int AS customer_booking_count
             FROM bookings b
             JOIN customers c ON c.id = b.customer_id
             WHERE b.id = $1`,
            [req.params.id]
        );
        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, message: "Booking not found." });
        }
        res.json({ success: true, booking: result.rows[0] });
    } catch (err) {
        next(err);
    }
});

// PATCH /api/admin/bookings/:id/status  { status: "confirmed" | "rejected" | "cancelled" | "pending" }
router.patch("/bookings/:id/status", async (req, res, next) => {
    try {
        const { status } = req.body;
        if (!VALID_STATUSES.includes(status)) {
            return res.status(400).json({ success: false, message: "Invalid status." });
        }

        const existing = await pool.query("SELECT status FROM bookings WHERE id = $1", [req.params.id]);
        if (existing.rows.length === 0) {
            return res.status(404).json({ success: false, message: "Booking not found." });
        }
        const wasConfirmed = existing.rows[0].status === "confirmed";

        const result = await pool.query(
            `UPDATE bookings SET status = $1, updated_at = now() WHERE id = $2
             RETURNING id, booking_code, booking_date, booking_time, guests, status`,
            [status, req.params.id]
        );
        res.json({ success: true, booking: result.rows[0] });

        if (status === "confirmed" && !wasConfirmed) {
            sendBookingConfirmationEmail(req.params.id).catch((err) =>
                console.error("Failed to send booking confirmation email:", err)
            );
        }
    } catch (err) {
        next(err);
    }
});

// PATCH /api/admin/bookings/:id  { date?, time?, guests? }
// Lets staff amend an existing booking (e.g. party size changing from 4 to 6).
// Re-checks the same availability rules guests are held to, but not the
// minimum-advance-notice window, since staff are knowingly rescheduling.
router.patch("/bookings/:id", async (req, res, next) => {
    const client = await pool.connect();
    try {
        const existingResult = await client.query(
            "SELECT booking_date, booking_time, guests FROM bookings WHERE id = $1",
            [req.params.id]
        );
        if (existingResult.rows.length === 0) {
            return res.status(404).json({ success: false, message: "Booking not found." });
        }
        const existing = existingResult.rows[0];

        const date = DATE_RE.test(req.body.date || "") ? req.body.date : existing.booking_date;
        const time = TIME_RE.test(req.body.time || "") ? req.body.time : existing.booking_time.slice(0, 5);
        const guests = Number.isInteger(req.body.guests) && req.body.guests > 0 ? req.body.guests : existing.guests;

        const settingsResult = await client.query(
            `SELECT max_guests_per_booking, min_guests_per_booking,
                    slot_interval_minutes, max_covers_per_slot
             FROM settings WHERE id = 1`
        );
        const settings = settingsResult.rows[0];

        if (guests < settings.min_guests_per_booking || guests > settings.max_guests_per_booking) {
            return res.status(400).json({
                success: false,
                message: `Guests must be between ${settings.min_guests_per_booking} and ${settings.max_guests_per_booking}.`,
            });
        }

        const availabilityError = await checkAvailability(client, settings, date, time, guests, req.params.id);
        if (availabilityError) {
            return res.status(400).json({ success: false, message: availabilityError });
        }

        const result = await client.query(
            `UPDATE bookings SET booking_date = $1, booking_time = $2, guests = $3, updated_at = now()
             WHERE id = $4
             RETURNING id, booking_code, booking_date, booking_time, guests, status`,
            [date, time, guests, req.params.id]
        );

        res.json({ success: true, booking: result.rows[0] });

        sendBookingUpdatedEmail(result.rows[0].id).catch((err) =>
            console.error("Failed to send booking-updated email:", err)
        );
    } catch (err) {
        next(err);
    } finally {
        client.release();
    }
});

const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const VALID_SLOT_INTERVALS = [15, 30, 45, 60];

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Opening hours live in opening_hours / special_hours now (see /opening-hours below).
const SETTINGS_COLUMNS = `auto_accept_bookings, max_guests_per_booking, min_guests_per_booking,
    min_advance_notice_minutes, slot_interval_minutes,
    confirmation_message, max_covers_per_slot,
    reminder_enabled, reminder_hours_before, feedback_enabled, feedback_hours_after, feedback_link,
    admin_notification_enabled, admin_notification_email,
    updated_at`;

// GET /api/admin/settings
router.get("/settings", async (req, res, next) => {
    try {
        const result = await pool.query(`SELECT ${SETTINGS_COLUMNS} FROM settings WHERE id = 1`);
        res.json({ success: true, settings: result.rows[0] });
    } catch (err) {
        next(err);
    }
});

// PATCH /api/admin/settings
router.patch("/settings", async (req, res, next) => {
    try {
        const {
            autoAcceptBookings,
            maxGuestsPerBooking,
            minGuestsPerBooking,
            minAdvanceNoticeMinutes,
            slotIntervalMinutes,
            confirmationMessage,
            maxCoversPerSlot,
            reminderEnabled,
            reminderHoursBefore,
            feedbackEnabled,
            feedbackHoursAfter,
            feedbackLink,
            adminNotificationEnabled,
            adminNotificationEmail,
        } = req.body;
        const updates = [];
        const params = [];

        if (typeof autoAcceptBookings === "boolean") {
            params.push(autoAcceptBookings);
            updates.push(`auto_accept_bookings = $${params.length}`);
        }
        if (Number.isInteger(maxGuestsPerBooking) && maxGuestsPerBooking > 0) {
            params.push(maxGuestsPerBooking);
            updates.push(`max_guests_per_booking = $${params.length}`);
        }
        if (Number.isInteger(minGuestsPerBooking) && minGuestsPerBooking > 0) {
            params.push(minGuestsPerBooking);
            updates.push(`min_guests_per_booking = $${params.length}`);
        }
        if (Number.isInteger(minAdvanceNoticeMinutes) && minAdvanceNoticeMinutes >= 0) {
            params.push(minAdvanceNoticeMinutes);
            updates.push(`min_advance_notice_minutes = $${params.length}`);
        }
        if (VALID_SLOT_INTERVALS.includes(slotIntervalMinutes)) {
            params.push(slotIntervalMinutes);
            updates.push(`slot_interval_minutes = $${params.length}`);
        }
        if (typeof confirmationMessage === "string" && confirmationMessage.trim()) {
            params.push(confirmationMessage.trim());
            updates.push(`confirmation_message = $${params.length}`);
        }
        if (maxCoversPerSlot === null) {
            updates.push("max_covers_per_slot = NULL");
        } else if (Number.isInteger(maxCoversPerSlot) && maxCoversPerSlot > 0) {
            params.push(maxCoversPerSlot);
            updates.push(`max_covers_per_slot = $${params.length}`);
        }
        if (typeof reminderEnabled === "boolean") {
            params.push(reminderEnabled);
            updates.push(`reminder_enabled = $${params.length}`);
        }
        if (Number.isInteger(reminderHoursBefore) && reminderHoursBefore > 0) {
            params.push(reminderHoursBefore);
            updates.push(`reminder_hours_before = $${params.length}`);
        }
        if (typeof feedbackEnabled === "boolean") {
            params.push(feedbackEnabled);
            updates.push(`feedback_enabled = $${params.length}`);
        }
        if (Number.isInteger(feedbackHoursAfter) && feedbackHoursAfter > 0) {
            params.push(feedbackHoursAfter);
            updates.push(`feedback_hours_after = $${params.length}`);
        }
        if (typeof feedbackLink === "string" && feedbackLink.trim()) {
            params.push(feedbackLink.trim());
            updates.push(`feedback_link = $${params.length}`);
        }
        if (typeof adminNotificationEnabled === "boolean") {
            params.push(adminNotificationEnabled);
            updates.push(`admin_notification_enabled = $${params.length}`);
        }
        if (typeof adminNotificationEmail === "string" && EMAIL_RE.test(adminNotificationEmail.trim())) {
            params.push(adminNotificationEmail.trim());
            updates.push(`admin_notification_email = $${params.length}`);
        }

        if (updates.length === 0) {
            return res.status(400).json({ success: false, message: "No valid settings provided." });
        }

        const current = await pool.query(
            "SELECT min_guests_per_booking, max_guests_per_booking FROM settings WHERE id = 1"
        );
        const nextMin = Number.isInteger(minGuestsPerBooking) && minGuestsPerBooking > 0
            ? minGuestsPerBooking : current.rows[0].min_guests_per_booking;
        const nextMax = Number.isInteger(maxGuestsPerBooking) && maxGuestsPerBooking > 0
            ? maxGuestsPerBooking : current.rows[0].max_guests_per_booking;
        if (nextMin > nextMax) {
            return res.status(400).json({ success: false, message: "Minimum guests cannot be greater than maximum guests." });
        }

        updates.push("updated_at = now()");
        const result = await pool.query(
            `UPDATE settings SET ${updates.join(", ")} WHERE id = 1 RETURNING ${SETTINGS_COLUMNS}`,
            params
        );

        res.json({ success: true, settings: result.rows[0] });
    } catch (err) {
        next(err);
    }
});

// GET /api/admin/blocked-slots
router.get("/blocked-slots", async (req, res, next) => {
    try {
        const result = await pool.query(
            "SELECT id, block_date, start_time, end_time, reason, created_at FROM blocked_slots ORDER BY block_date ASC, start_time ASC"
        );
        res.json({ success: true, blockedSlots: result.rows });
    } catch (err) {
        next(err);
    }
});

// POST /api/admin/blocked-slots  { date, wholeDay?: boolean, startTime?, endTime?, reason? }
// Omit startTime/endTime (or set wholeDay: true) to block the entire date, e.g. Christmas Day.
router.post("/blocked-slots", async (req, res, next) => {
    try {
        const { date, wholeDay, startTime, endTime, reason } = req.body;

        if (!DATE_RE.test(date || "")) {
            return res.status(400).json({ success: false, message: "A valid date (YYYY-MM-DD) is required." });
        }

        let start = null;
        let end = null;
        if (!wholeDay) {
            if (!TIME_RE.test(startTime || "") || !TIME_RE.test(endTime || "")) {
                return res.status(400).json({ success: false, message: "Valid start and end times are required, or mark this as a whole-day closure." });
            }
            if (startTime >= endTime) {
                return res.status(400).json({ success: false, message: "End time must be after start time." });
            }
            start = startTime;
            end = endTime;
        }

        const result = await pool.query(
            `INSERT INTO blocked_slots (block_date, start_time, end_time, reason)
             VALUES ($1, $2, $3, $4)
             RETURNING id, block_date, start_time, end_time, reason, created_at`,
            [date, start, end, (reason || "").toString().trim() || null]
        );

        res.status(201).json({ success: true, blockedSlot: result.rows[0] });
    } catch (err) {
        next(err);
    }
});

// DELETE /api/admin/blocked-slots/:id
router.delete("/blocked-slots/:id", async (req, res, next) => {
    try {
        const result = await pool.query("DELETE FROM blocked_slots WHERE id = $1 RETURNING id", [req.params.id]);
        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, message: "Blocked slot not found." });
        }
        res.json({ success: true });
    } catch (err) {
        next(err);
    }
});

// --- Opening hours ---

const WEEKDAY_LABELS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

// Validates one day's hours from the admin form. Returns an error string or null.
function validateHours({ isOpen, openTime, closeTime, lastBookingTime }, label) {
    if (typeof isOpen !== "boolean") return `${label}: choose open or closed.`;
    if (!isOpen) return null;
    if (![openTime, closeTime, lastBookingTime].every((t) => typeof t === "string" && TIME_RE.test(t))) {
        return `${label}: opening, closing and last booking times are all required.`;
    }
    if (openTime >= closeTime) return `${label}: opening time must be before closing time.`;
    if (lastBookingTime < openTime || lastBookingTime > closeTime) {
        return `${label}: last booking time must be between opening and closing time.`;
    }
    return null;
}

// GET /api/admin/opening-hours - weekly hours + all special dates from today onwards
router.get("/opening-hours", async (req, res, next) => {
    try {
        const [weeklyHours, specialHours] = await Promise.all([getWeeklyHours(pool), getUpcomingSpecialHours(pool)]);
        res.json({ success: true, weeklyHours, specialHours });
    } catch (err) {
        next(err);
    }
});

// PUT /api/admin/opening-hours  { weeklyHours: [{ weekday, isOpen, openTime, closeTime, lastBookingTime } x7] }
router.put("/opening-hours", async (req, res, next) => {
    const { weeklyHours } = req.body;
    if (!Array.isArray(weeklyHours) || weeklyHours.length !== 7
        || !weeklyHours.every((d) => Number.isInteger(d.weekday) && d.weekday >= 0 && d.weekday <= 6)
        || new Set(weeklyHours.map((d) => d.weekday)).size !== 7) {
        return res.status(400).json({ success: false, message: "Hours for all seven days are required." });
    }
    for (const d of weeklyHours) {
        const error = validateHours(d, WEEKDAY_LABELS[d.weekday]);
        if (error) return res.status(400).json({ success: false, message: error });
    }

    const client = await pool.connect();
    try {
        await client.query("BEGIN");
        for (const d of weeklyHours) {
            // Closed days keep their previous times, so re-opening the day restores them.
            await client.query(
                `INSERT INTO opening_hours (weekday, is_open, open_time, close_time, last_booking_time, updated_at)
                 VALUES ($1, $2, COALESCE($3::time, '17:30'), COALESCE($4::time, '21:30'), COALESCE($5::time, '21:00'), now())
                 ON CONFLICT (weekday) DO UPDATE SET
                    is_open = EXCLUDED.is_open,
                    open_time = COALESCE($3::time, opening_hours.open_time),
                    close_time = COALESCE($4::time, opening_hours.close_time),
                    last_booking_time = COALESCE($5::time, opening_hours.last_booking_time),
                    updated_at = now()`,
                [d.weekday, d.isOpen, d.isOpen ? d.openTime : null, d.isOpen ? d.closeTime : null, d.isOpen ? d.lastBookingTime : null]
            );
        }
        // Keep the old column in step for any cached page still reading it.
        await client.query(
            "UPDATE settings SET closed_weekdays = $1, updated_at = now() WHERE id = 1",
            [weeklyHours.filter((d) => !d.isOpen).map((d) => d.weekday)]
        );
        await client.query("COMMIT");
        res.json({ success: true, weeklyHours: await getWeeklyHours(pool) });
    } catch (err) {
        await client.query("ROLLBACK");
        next(err);
    } finally {
        client.release();
    }
});

const MAX_SPECIAL_RANGE_DAYS = 120;

// POST /api/admin/special-hours
// { startDate, endDate?, weekdays?: [0-6], isOpen, openTime?, closeTime?, lastBookingTime?, note? }
// Sets custom hours for every date from startDate to endDate (inclusive), optionally only
// on the given weekdays, e.g. "open on Tuesdays 15–29 December, 5:30pm–9:30pm".
// Replaces any special hours already set for those dates.
router.post("/special-hours", async (req, res, next) => {
    try {
        const { startDate, endDate, weekdays, isOpen, openTime, closeTime, lastBookingTime, note } = req.body;
        if (!DATE_RE.test(startDate || "")) {
            return res.status(400).json({ success: false, message: "A valid start date is required." });
        }
        const end = endDate && DATE_RE.test(endDate) ? endDate : startDate;
        if (end < startDate) {
            return res.status(400).json({ success: false, message: "End date must be on or after the start date." });
        }
        const hoursError = validateHours({ isOpen, openTime, closeTime, lastBookingTime }, "Special hours");
        if (hoursError) return res.status(400).json({ success: false, message: hoursError });

        const weekdayFilter = Array.isArray(weekdays) && weekdays.length
            ? weekdays.filter((d) => Number.isInteger(d) && d >= 0 && d <= 6)
            : null;

        const [sy, sm, sd] = startDate.split("-").map(Number);
        const [ey, em, ed] = end.split("-").map(Number);
        const cursor = new Date(Date.UTC(sy, sm - 1, sd));
        const last = new Date(Date.UTC(ey, em - 1, ed));
        if ((last - cursor) / 86400000 + 1 > MAX_SPECIAL_RANGE_DAYS) {
            return res.status(400).json({ success: false, message: `Please choose a range of ${MAX_SPECIAL_RANGE_DAYS} days or fewer.` });
        }
        const dates = [];
        while (cursor <= last) {
            if (!weekdayFilter || weekdayFilter.includes(cursor.getUTCDay())) {
                dates.push(cursor.toISOString().slice(0, 10));
            }
            cursor.setUTCDate(cursor.getUTCDate() + 1);
        }
        if (dates.length === 0) {
            return res.status(400).json({ success: false, message: "None of the dates in that range fall on the chosen days." });
        }

        const cleanNote = typeof note === "string" && note.trim() ? note.trim().slice(0, 255) : null;
        await pool.query(
            `INSERT INTO special_hours (special_date, is_open, open_time, close_time, last_booking_time, note)
             SELECT d::date, $2, $3, $4, $5, $6 FROM unnest($1::text[]) AS d
             ON CONFLICT (special_date) DO UPDATE SET
                is_open = EXCLUDED.is_open, open_time = EXCLUDED.open_time, close_time = EXCLUDED.close_time,
                last_booking_time = EXCLUDED.last_booking_time, note = EXCLUDED.note, created_at = now()`,
            [dates, isOpen, isOpen ? openTime : null, isOpen ? closeTime : null, isOpen ? lastBookingTime : null, cleanNote]
        );

        // Existing bookings that now fall outside the hours, so staff know to contact those guests.
        const affected = await pool.query(
            `SELECT COUNT(*)::int AS count FROM bookings
             WHERE booking_date = ANY($1::date[]) AND status IN ('pending', 'confirmed')
               AND ($2::boolean = false OR booking_time < $3::time OR booking_time > $4::time)`,
            [dates, isOpen, isOpen ? openTime : "00:00", isOpen ? lastBookingTime : "23:59"]
        );

        res.status(201).json({
            success: true,
            datesSet: dates.length,
            affectedBookings: affected.rows[0].count,
            specialHours: await getUpcomingSpecialHours(pool),
        });
    } catch (err) {
        next(err);
    }
});

// DELETE /api/admin/special-hours/:id - that date goes back to the normal weekly hours
router.delete("/special-hours/:id", async (req, res, next) => {
    try {
        const result = await pool.query("DELETE FROM special_hours WHERE id = $1 RETURNING id", [req.params.id]);
        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, message: "Special hours not found." });
        }
        res.json({ success: true });
    } catch (err) {
        next(err);
    }
});

// --- Email delivery health ---

// GET /api/admin/email-health?days=14
// Sent/failed counts by email type, recent failures, and active bookings whose guest
// has no successfully sent email for their booking (confirmation, or "request received"
// while pending).
router.get("/email-health", async (req, res, next) => {
    try {
        const days = Math.min(Math.max(parseInt(req.query.days, 10) || 14, 1), 90);
        const [byType, failures, missing] = await Promise.all([
            pool.query(
                `SELECT email_type, status, COUNT(*)::int AS count
                 FROM email_log WHERE created_at >= now() - make_interval(days => $1)
                 GROUP BY email_type, status ORDER BY email_type, status`,
                [days]
            ),
            pool.query(
                `SELECT e.id, e.email_type, e.recipient, e.subject, e.status, e.error_message, e.attempts,
                        e.created_at, e.booking_id, b.booking_code, b.status AS booking_status
                 FROM email_log e LEFT JOIN bookings b ON b.id = e.booking_id
                 WHERE e.status = 'failed' AND e.created_at >= now() - make_interval(days => $1)
                 ORDER BY e.created_at DESC LIMIT 100`,
                [days]
            ),
            pool.query(
                `SELECT b.id, b.booking_code, b.booking_date, b.booking_time, b.guests, b.status, b.created_at,
                        c.name, c.email,
                        (SELECT e.error_message FROM email_log e
                          WHERE e.booking_id = b.id AND e.email_type IN ('confirmation', 'booking_received')
                          ORDER BY e.created_at DESC LIMIT 1) AS last_error
                 FROM bookings b JOIN customers c ON c.id = b.customer_id
                 WHERE b.created_at >= now() - make_interval(days => $1)
                   -- skip the last couple of minutes, while the email may still be sending/retrying
                   AND b.updated_at < now() - interval '2 minutes'
                   AND (
                       -- confirmed, but no confirmation email ever went out
                       (b.status = 'confirmed' AND NOT EXISTS (
                           SELECT 1 FROM email_log e
                           WHERE e.booking_id = b.id AND e.email_type = 'confirmation' AND e.status = 'sent'))
                       OR
                       -- pending, and the "request received" email was tried but never sent
                       (b.status = 'pending'
                        AND EXISTS (SELECT 1 FROM email_log e
                                    WHERE e.booking_id = b.id AND e.email_type = 'booking_received' AND e.status = 'failed')
                        AND NOT EXISTS (SELECT 1 FROM email_log e
                                        WHERE e.booking_id = b.id AND e.email_type IN ('booking_received', 'confirmation')
                                          AND e.status = 'sent'))
                   )
                 ORDER BY b.created_at DESC`,
                [days]
            ),
        ]);

        const totals = { sent: 0, failed: 0, stub: 0 };
        for (const r of byType.rows) totals[r.status] = (totals[r.status] || 0) + r.count;

        res.json({
            success: true,
            days,
            emailProviderConfigured: Boolean(process.env.RESEND_API_KEY),
            totals,
            byType: byType.rows,
            failures: failures.rows,
            bookingsWithoutEmail: missing.rows,
        });
    } catch (err) {
        next(err);
    }
});

// POST /api/admin/bookings/:id/resend-confirmation - re-sends the confirmation email
// (or the "request received" email if the booking is still pending).
router.post("/bookings/:id/resend-confirmation", async (req, res, next) => {
    try {
        const existing = await pool.query("SELECT status FROM bookings WHERE id = $1", [req.params.id]);
        if (existing.rows.length === 0) {
            return res.status(404).json({ success: false, message: "Booking not found." });
        }
        const { status } = existing.rows[0];
        if (status !== "confirmed" && status !== "pending") {
            return res.status(400).json({ success: false, message: `This booking is ${status}, so no confirmation is sent.` });
        }
        const result = status === "confirmed"
            ? await sendBookingConfirmationEmail(req.params.id)
            : await sendBookingReceivedEmail(req.params.id);
        if (!result || result.status !== "sent") {
            return res.status(502).json({
                success: false,
                message: result && result.status === "stub"
                    ? "No email provider is configured on the server (RESEND_API_KEY missing)."
                    : `Email could not be sent${result && result.error ? `: ${result.error}` : "."}`,
            });
        }
        res.json({ success: true });
    } catch (err) {
        next(err);
    }
});

// GET /api/admin/email-log - recent reminder/feedback emails the scheduler has triggered
router.get("/email-log", async (req, res, next) => {
    try {
        const result = await pool.query(
            `SELECT e.id, e.email_type, e.recipient, e.subject, e.status, e.error_message, e.created_at, e.booking_id,
                    b.booking_code
             FROM email_log e
             LEFT JOIN bookings b ON b.id = e.booking_id
             ORDER BY e.created_at DESC
             LIMIT 100`
        );
        res.json({ success: true, emailLog: result.rows });
    } catch (err) {
        next(err);
    }
});

// GET /api/admin/analytics - last 30 days of pageviews + bookings created, for
// the admin Analytics tab. Anonymous, aggregate counts only (see page_views).
router.get("/analytics", async (req, res, next) => {
    try {
        const [byDay, byPath, bookingsByDay] = await Promise.all([
            pool.query(
                `SELECT (created_at AT TIME ZONE 'Europe/London')::date AS day, COUNT(*)::int AS views
                 FROM page_views
                 WHERE created_at >= now() - interval '30 days'
                 GROUP BY day ORDER BY day`
            ),
            pool.query(
                `SELECT path, COUNT(*)::int AS views
                 FROM page_views
                 WHERE created_at >= now() - interval '30 days'
                 GROUP BY path ORDER BY views DESC LIMIT 20`
            ),
            pool.query(
                `SELECT (created_at AT TIME ZONE 'Europe/London')::date AS day, COUNT(*)::int AS bookings
                 FROM bookings
                 WHERE created_at >= now() - interval '30 days'
                 GROUP BY day ORDER BY day`
            ),
        ]);

        res.json({
            success: true,
            analytics: {
                viewsByDay: byDay.rows,
                viewsByPath: byPath.rows,
                bookingsByDay: bookingsByDay.rows,
                totalViews: byDay.rows.reduce((sum, r) => sum + r.views, 0),
                totalBookings: bookingsByDay.rows.reduce((sum, r) => sum + r.bookings, 0),
            },
        });
    } catch (err) {
        next(err);
    }
});

module.exports = router;
