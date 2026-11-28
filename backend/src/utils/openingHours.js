// Single source of truth for "is the restaurant open on this date, and when?".
// Weekly hours come from opening_hours; a row in special_hours for a specific
// date overrides the weekly hours for that day (e.g. open on a Tuesday before
// Christmas, or closed on Boxing Day).

const WEEKDAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

const hhmm = (t) => (t ? t.slice(0, 5) : null);

function weekdayOf(dateStr) {
    const [y, m, d] = dateStr.split("-").map(Number);
    return new Date(y, m - 1, d).getDay();
}

function mapWeeklyRow(r) {
    return {
        weekday: r.weekday,
        isOpen: r.is_open,
        openTime: hhmm(r.open_time),
        closeTime: hhmm(r.close_time),
        lastBookingTime: hhmm(r.last_booking_time),
    };
}

function mapSpecialRow(r) {
    return {
        id: r.id,
        date: r.special_date,
        isOpen: r.is_open,
        openTime: hhmm(r.open_time),
        closeTime: hhmm(r.close_time),
        lastBookingTime: hhmm(r.last_booking_time),
        note: r.note,
    };
}

async function getWeeklyHours(client) {
    const result = await client.query(
        "SELECT weekday, is_open, open_time, close_time, last_booking_time FROM opening_hours ORDER BY weekday"
    );
    return result.rows.map(mapWeeklyRow);
}

// Special hours from today (London time) onwards, optionally limited to the next `days` days.
async function getUpcomingSpecialHours(client, days = null) {
    const params = [];
    let limitClause = "";
    if (days) {
        params.push(days);
        limitClause = ` AND special_date <= (now() AT TIME ZONE 'Europe/London')::date + $1::int`;
    }
    const result = await client.query(
        `SELECT id, special_date, is_open, open_time, close_time, last_booking_time, note
         FROM special_hours
         WHERE special_date >= (now() AT TIME ZONE 'Europe/London')::date${limitClause}
         ORDER BY special_date`,
        params
    );
    return result.rows.map(mapSpecialRow);
}

// Hours that apply on one date: { isOpen, openTime, closeTime, lastBookingTime, note, isSpecial, closedMessage }
async function getHoursForDate(client, date) {
    const special = await client.query(
        `SELECT id, special_date, is_open, open_time, close_time, last_booking_time, note
         FROM special_hours WHERE special_date = $1`,
        [date]
    );
    const weekday = weekdayOf(date);

    let hours;
    if (special.rows.length > 0) {
        hours = { ...mapSpecialRow(special.rows[0]), isSpecial: true };
    } else {
        const weekly = await client.query(
            "SELECT weekday, is_open, open_time, close_time, last_booking_time FROM opening_hours WHERE weekday = $1",
            [weekday]
        );
        hours = weekly.rows.length
            ? { ...mapWeeklyRow(weekly.rows[0]), note: null, isSpecial: false }
            : { isOpen: false, openTime: null, closeTime: null, lastBookingTime: null, note: null, isSpecial: false };
    }

    if (!hours.isOpen) {
        hours.closedMessage = hours.isSpecial
            ? `Sorry, we're closed on this date${hours.note ? ` (${hours.note})` : ""}. Please choose another date.`
            : `We're closed on ${WEEKDAY_NAMES[weekday]}s. Please choose another date.`;
    }
    return hours;
}

module.exports = { WEEKDAY_NAMES, weekdayOf, getWeeklyHours, getUpcomingSpecialHours, getHoursForDate };
