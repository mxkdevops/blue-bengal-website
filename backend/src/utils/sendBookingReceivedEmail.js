const pool = require("../db/pool");
const { sendAndLogEmail } = require("./emailSender");
const { formatDate, formatTime } = require("./formatters");
const { emailLayout, detailsTable, button, frontendUrl, escapeHtml } = require("./emailTemplate");

// Sent straight away when a booking needs manual review (auto-accept off), so
// the guest isn't left with no email at all until staff confirm it. The real
// confirmation email follows once the booking is accepted.
async function sendBookingReceivedEmail(bookingId) {
    const result = await pool.query(
        `SELECT b.booking_code, b.booking_date, b.booking_time, b.guests, b.notes, c.name, c.email
         FROM bookings b
         JOIN customers c ON c.id = b.customer_id
         WHERE b.id = $1`,
        [bookingId]
    );
    if (result.rows.length === 0) return null;
    const b = result.rows[0];

    const manageUrl = frontendUrl(`/manage-booking.html?code=${encodeURIComponent(b.booking_code)}`);
    const subject = `We've received your booking request — Blue Bengal, ${formatDate(b.booking_date)}`;
    const body = `Hi ${b.name},\n\nThank you for your booking request. We'll check it and email you again as soon as it's confirmed.\n\n` +
        `Booking Code: ${b.booking_code}\n` +
        `Date: ${formatDate(b.booking_date)}\n` +
        `Time: ${formatTime(b.booking_time.slice(0, 5))}\n` +
        `Guests: ${b.guests}\n` +
        `${b.notes ? `Your request: ${b.notes}\n` : ""}\n` +
        `View or change your booking: ${manageUrl}\n\n` +
        `Questions? Call us on 020 8647 0286.`;

    const html = emailLayout({
        heading: "Booking request received",
        bodyHtml: `
            <p style="margin:0 0 6px;">Hi ${escapeHtml(b.name)},</p>
            <p style="margin:0 0 6px; line-height:1.6;">Thank you for your booking request. We'll check it and email you again as soon as it's confirmed.</p>
            ${detailsTable([
                ["Booking Code", b.booking_code],
                ["Date", formatDate(b.booking_date)],
                ["Time", formatTime(b.booking_time.slice(0, 5))],
                ["Guests", b.guests],
                ["Status", "Awaiting confirmation"],
            ])}
            ${b.notes ? `<p style="margin:16px 0 0; line-height:1.6;"><strong>Your request:</strong> ${escapeHtml(b.notes)}</p>` : ""}
            ${button("View Your Booking", manageUrl)}
            <p style="margin:20px 0 0; font-size:13px; color:#6b5a4e; text-align:center;">Questions? Call us on 020 8647 0286.</p>
        `,
    });

    return sendAndLogEmail({ bookingId, emailType: "booking_received", to: b.email, subject, body, html });
}

module.exports = { sendBookingReceivedEmail };
