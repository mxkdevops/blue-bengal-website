CREATE TABLE IF NOT EXISTS customers (
    id SERIAL PRIMARY KEY,
    name VARCHAR(120) NOT NULL,
    email VARCHAR(255) NOT NULL,
    phone VARCHAR(20) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (email)
);

-- Explicit opt-in for promotional/voucher emails (UK GDPR/PECR marketing consent).
-- Defaults to false; only set true when the guest actively ticks the box at booking time.
ALTER TABLE customers ADD COLUMN IF NOT EXISTS marketing_consent BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS bookings (
    id SERIAL PRIMARY KEY,
    booking_code VARCHAR(12) NOT NULL UNIQUE,
    customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
    booking_date DATE NOT NULL,
    booking_time TIME NOT NULL,
    guests INTEGER NOT NULL CHECK (guests > 0 AND guests <= 20),
    status VARCHAR(20) NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'confirmed', 'rejected', 'cancelled')),
    notes TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE bookings ADD COLUMN IF NOT EXISTS reminder_sent_at TIMESTAMPTZ;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS feedback_sent_at TIMESTAMPTZ;

-- Optional free-text reason a guest gives when cancelling their own booking
-- (e.g. "double booked", "feeling unwell") so staff can see why.
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS cancellation_reason TEXT;

-- Secret, per-booking token that lets a one-click "Confirm/Reject" link in the
-- admin notification email act on this specific booking without needing to
-- log into the admin panel. Never shown to the guest.
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS admin_action_token VARCHAR(64);

CREATE INDEX IF NOT EXISTS idx_bookings_date ON bookings(booking_date);
CREATE INDEX IF NOT EXISTS idx_bookings_status ON bookings(status);
CREATE INDEX IF NOT EXISTS idx_bookings_customer ON bookings(customer_id);

CREATE TABLE IF NOT EXISTS settings (
    id SMALLINT PRIMARY KEY DEFAULT 1,
    auto_accept_bookings BOOLEAN NOT NULL DEFAULT false,
    max_guests_per_booking INTEGER NOT NULL DEFAULT 20,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT settings_singleton CHECK (id = 1)
);

ALTER TABLE settings ADD COLUMN IF NOT EXISTS opening_time TIME NOT NULL DEFAULT '17:30';
ALTER TABLE settings ADD COLUMN IF NOT EXISTS closing_time TIME NOT NULL DEFAULT '21:00';
ALTER TABLE settings ADD COLUMN IF NOT EXISTS min_guests_per_booking INTEGER NOT NULL DEFAULT 1;
ALTER TABLE settings ADD COLUMN IF NOT EXISTS min_advance_notice_minutes INTEGER NOT NULL DEFAULT 0;
ALTER TABLE settings ADD COLUMN IF NOT EXISTS slot_interval_minutes INTEGER NOT NULL DEFAULT 30;
ALTER TABLE settings ADD COLUMN IF NOT EXISTS confirmation_message TEXT NOT NULL
    DEFAULT 'Your reservation has been received. We look forward to welcoming you!';
-- Days of the week that are fully closed to booking, every week.
-- 0 = Sunday ... 6 = Saturday (matches JS Date#getDay()). Defaults to Tuesday, matching
-- the current published opening hours.
ALTER TABLE settings ADD COLUMN IF NOT EXISTS closed_weekdays INTEGER[] NOT NULL DEFAULT '{2}';

-- Automated reminder / post-visit feedback emails (sending itself is stubbed
-- until a real email provider API key is configured — see emailSender.js).
ALTER TABLE settings ADD COLUMN IF NOT EXISTS reminder_enabled BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE settings ADD COLUMN IF NOT EXISTS reminder_hours_before INTEGER NOT NULL DEFAULT 24;
ALTER TABLE settings ADD COLUMN IF NOT EXISTS feedback_enabled BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE settings ADD COLUMN IF NOT EXISTS feedback_hours_after INTEGER NOT NULL DEFAULT 3;
ALTER TABLE settings ADD COLUMN IF NOT EXISTS feedback_link TEXT NOT NULL DEFAULT 'https://www.google.com/maps/search/?api=1&query=Blue+Bengal+Restaurant%2C+140-142+High+Street%2C+Carshalton+SM5+3AE';
ALTER TABLE settings ALTER COLUMN feedback_link SET DEFAULT 'https://www.google.com/maps/search/?api=1&query=Blue+Bengal+Restaurant%2C+140-142+High+Street%2C+Carshalton+SM5+3AE';
-- Existing rows still on the old Facebook default get switched to the Google review link too.
UPDATE settings SET feedback_link = 'https://www.google.com/maps/search/?api=1&query=Blue+Bengal+Restaurant%2C+140-142+High+Street%2C+Carshalton+SM5+3AE'
    WHERE feedback_link = 'https://www.facebook.com/bluebengal';

-- Total covers (guests) allowed across all bookings in a single time slot. NULL = unlimited.
ALTER TABLE settings ADD COLUMN IF NOT EXISTS max_covers_per_slot INTEGER;

-- Notify the restaurant by email whenever a new booking comes in, with a
-- one-click confirm/reject link.
ALTER TABLE settings ADD COLUMN IF NOT EXISTS admin_notification_enabled BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE settings ADD COLUMN IF NOT EXISTS admin_notification_email VARCHAR(255);

INSERT INTO settings (id, auto_accept_bookings)
VALUES (1, false)
ON CONFLICT (id) DO NOTHING;

-- start_time/end_time both NULL means the whole day is blocked (e.g. Christmas Day).
-- Otherwise both must be set, blocking just that time range on that date.
CREATE TABLE IF NOT EXISTS blocked_slots (
    id SERIAL PRIMARY KEY,
    block_date DATE NOT NULL,
    start_time TIME,
    end_time TIME,
    reason VARCHAR(255),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK ((start_time IS NULL) = (end_time IS NULL)),
    CHECK (start_time IS NULL OR end_time > start_time)
);

CREATE INDEX IF NOT EXISTS idx_blocked_slots_date ON blocked_slots(block_date);

-- Loosen start_time/end_time to nullable for installs where blocked_slots was created
-- before whole-day blocks were supported (CREATE TABLE IF NOT EXISTS above won't retrofit this).
ALTER TABLE blocked_slots ALTER COLUMN start_time DROP NOT NULL;
ALTER TABLE blocked_slots ALTER COLUMN end_time DROP NOT NULL;

-- Record of reminder/feedback/voucher emails the scheduler or admin has triggered, so they
-- can be reviewed in the admin panel even while actual delivery is stubbed (no provider configured yet).
CREATE TABLE IF NOT EXISTS email_log (
    id SERIAL PRIMARY KEY,
    booking_id INTEGER REFERENCES bookings(id) ON DELETE CASCADE,
    email_type VARCHAR(20) NOT NULL CHECK (email_type IN ('reminder', 'feedback')),
    recipient VARCHAR(255) NOT NULL,
    subject VARCHAR(255) NOT NULL,
    body TEXT NOT NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'stub',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_email_log_created ON email_log(created_at DESC);

-- Admin-managed discount/voucher codes (e.g. "WELCOME10", "first 10 customers", "Wednesday 10% off").
-- Redemption is manual/in-person, tracked here — there's no online payment on this site.
CREATE TABLE IF NOT EXISTS vouchers (
    id SERIAL PRIMARY KEY,
    code VARCHAR(30) NOT NULL UNIQUE,
    description VARCHAR(255) NOT NULL,
    discount_type VARCHAR(20) NOT NULL CHECK (discount_type IN ('percentage', 'fixed')),
    discount_value NUMERIC(10, 2) NOT NULL CHECK (discount_value > 0),
    max_redemptions INTEGER CHECK (max_redemptions IS NULL OR max_redemptions > 0),
    times_redeemed INTEGER NOT NULL DEFAULT 0,
    expires_at DATE,
    active BOOLEAN NOT NULL DEFAULT true,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE email_log ADD COLUMN IF NOT EXISTS voucher_id INTEGER REFERENCES vouchers(id) ON DELETE CASCADE;

-- Widen the email_type check to include voucher sends. Named explicitly so this ALTER is
-- idempotent across both fresh installs and databases that already had the narrower check.
ALTER TABLE email_log DROP CONSTRAINT IF EXISTS email_log_email_type_check;
ALTER TABLE email_log DROP CONSTRAINT IF EXISTS email_log_type_check;
ALTER TABLE email_log ADD CONSTRAINT email_log_type_check CHECK (email_type IN ('reminder', 'feedback', 'voucher', 'confirmation', 'cancellation', 'admin_notification', 'booking_update', 'booking_received'));

-- Bare-bones, cookie-free pageview counter for the admin Analytics tab.
-- Deliberately anonymous: just a page path and a timestamp, no visitor
-- identifier, IP, or user agent, so no cookie-consent notice is needed.
CREATE TABLE IF NOT EXISTS page_views (
    id SERIAL PRIMARY KEY,
    path VARCHAR(255) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_page_views_created ON page_views(created_at);

-- ---------------------------------------------------------------------------
-- Opening hours, per weekday. Replaces the single opening_time/closing_time/
-- closed_weekdays settings (those columns are kept only so older cached pages
-- keep working). open/close are what the website shows; bookings are allowed
-- from open_time up to and including last_booking_time.
CREATE TABLE IF NOT EXISTS opening_hours (
    weekday SMALLINT PRIMARY KEY CHECK (weekday BETWEEN 0 AND 6), -- 0 = Sunday ... 6 = Saturday
    is_open BOOLEAN NOT NULL DEFAULT true,
    open_time TIME NOT NULL DEFAULT '17:30',
    close_time TIME NOT NULL DEFAULT '21:30',
    last_booking_time TIME NOT NULL DEFAULT '21:00',
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK (open_time <= last_booking_time AND last_booking_time <= close_time)
);

-- Seed once from the old settings and the hours that were on the website
-- (Fri/Sat until 10:30pm, other days until 9:30pm). Does nothing after the first run.
INSERT INTO opening_hours (weekday, is_open, open_time, close_time, last_booking_time)
SELECT d,
       NOT (d = ANY (s.closed_weekdays)),
       s.opening_time,
       GREATEST(CASE WHEN d IN (5, 6) THEN TIME '22:30' ELSE TIME '21:30' END, s.closing_time),
       s.closing_time
FROM settings s CROSS JOIN generate_series(0, 6) AS d
WHERE s.id = 1
ON CONFLICT (weekday) DO NOTHING;

-- One-off hours for a specific date, overriding the weekly hours for that day.
-- e.g. open on a normally-closed Tuesday before Christmas, or closed on Boxing Day.
CREATE TABLE IF NOT EXISTS special_hours (
    id SERIAL PRIMARY KEY,
    special_date DATE NOT NULL UNIQUE,
    is_open BOOLEAN NOT NULL,
    open_time TIME,
    close_time TIME,
    last_booking_time TIME,
    note VARCHAR(255),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK (
        is_open = false
        OR (open_time IS NOT NULL AND close_time IS NOT NULL AND last_booking_time IS NOT NULL
            AND open_time <= last_booking_time AND last_booking_time <= close_time)
    )
);

-- Email delivery details, so failed emails can be spotted and re-sent from the admin panel.
ALTER TABLE email_log ADD COLUMN IF NOT EXISTS error_message TEXT;
ALTER TABLE email_log ADD COLUMN IF NOT EXISTS provider_id VARCHAR(100);
ALTER TABLE email_log ADD COLUMN IF NOT EXISTS attempts SMALLINT NOT NULL DEFAULT 1;
CREATE INDEX IF NOT EXISTS idx_email_log_booking ON email_log(booking_id);
