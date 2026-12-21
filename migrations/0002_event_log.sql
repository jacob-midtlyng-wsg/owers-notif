-- Per-event timeline: every step the Worker took for an event, and every error
-- with full detail. Kept in D1 (not only Workers Logs, which expire after days)
-- so a developer or GIS analyst can reconstruct exactly what happened to an
-- incident's notifications long after the fact. DESIGN.md §9.
CREATE TABLE event_log (
	id         INTEGER PRIMARY KEY,
	event_id   INTEGER REFERENCES events (id),  -- null for tenant-level entries
	tenant     TEXT    NOT NULL,
	at         INTEGER NOT NULL,                -- epoch ms
	level      TEXT    NOT NULL CHECK (level IN ('info', 'warn', 'error')),
	step       TEXT    NOT NULL,                -- claim | attempt | load | classify | recipients | alert | retry | final
	message    TEXT    NOT NULL,                -- one plain-English sentence
	detail     TEXT                             -- JSON: ids, values, error name/code/url/stack
);
CREATE INDEX event_log_event ON event_log (event_id, at);
CREATE INDEX event_log_tenant ON event_log (tenant, level, at);
