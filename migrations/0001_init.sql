-- Ledger for the notification pipeline. See DESIGN.md §2, §3, §7.
-- Message history itself lives in SendGrid and Twilio; this is only what the
-- Worker needs to dedupe, retry and explain what it did.

-- One row per notifiable record (incident or incident update). The UNIQUE key
-- is the claim: whichever trigger inserts first owns the event.
CREATE TABLE events (
	id               INTEGER PRIMARY KEY,
	tenant           TEXT    NOT NULL,
	kind             TEXT    NOT NULL CHECK (kind IN ('incident', 'update')),
	global_id        TEXT    NOT NULL,           -- normalized: upper case, no braces
	object_id        INTEGER,
	claimed_by       TEXT    NOT NULL,           -- direct | poller | webhook
	-- queued -> processing -> done | skipped | failed
	-- (resolved: recipients found, sending not built yet; removed with sending)
	status           TEXT    NOT NULL DEFAULT 'queued',
	status_detail    TEXT,                       -- skip reason or last error
	event_type       TEXT,                       -- new_incident | incident_update
	incident_class   TEXT,                       -- real | test | automated_test
	recipient_count  INTEGER,
	attempts         INTEGER NOT NULL DEFAULT 0,
	record_created   INTEGER,                    -- record CreationDate, epoch ms
	claimed_at       INTEGER NOT NULL,           -- epoch ms
	updated_at       INTEGER NOT NULL,
	UNIQUE (tenant, kind, global_id)
);
CREATE INDEX events_status ON events (status, updated_at);

-- One row per recipient and channel of an event. A retry sends only rows that
-- are not 'sent'. No PII: the contact is identified by GlobalID; the address
-- is read from ArcGIS at send time and never stored here.
CREATE TABLE deliveries (
	id            INTEGER PRIMARY KEY,
	event_id      INTEGER NOT NULL REFERENCES events (id),
	contact_id    TEXT    NOT NULL,              -- contact GlobalID, normalized
	channel       TEXT    NOT NULL CHECK (channel IN ('email', 'sms')),
	status        TEXT    NOT NULL DEFAULT 'pending', -- pending | sent | failed
	provider_id   TEXT,                          -- SendGrid message id / Studio execution sid
	error         TEXT,
	updated_at    INTEGER NOT NULL,
	UNIQUE (event_id, contact_id, channel)
);

-- Every arrival from every trigger, claimed or not. Source data for the
-- webhook reliability experiment (DESIGN.md §8).
CREATE TABLE trigger_log (
	id             INTEGER PRIMARY KEY,
	tenant         TEXT    NOT NULL,
	kind           TEXT    NOT NULL,
	global_id      TEXT    NOT NULL,
	source         TEXT    NOT NULL,             -- direct | poller | webhook
	received_at    INTEGER NOT NULL,             -- epoch ms
	record_created INTEGER,                      -- when known at arrival
	claimed        INTEGER NOT NULL              -- 1 if this arrival claimed the event
);
CREATE INDEX trigger_log_record ON trigger_log (tenant, global_id);

-- Poller high-water marks, per tenant and layer.
CREATE TABLE poll_state (
	tenant              TEXT    NOT NULL,
	layer_id            INTEGER NOT NULL,
	last_seen_object_id INTEGER NOT NULL,
	updated_at          INTEGER NOT NULL,
	PRIMARY KEY (tenant, layer_id)
);
