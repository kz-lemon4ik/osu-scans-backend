CREATE TABLE scan_reports (
    id INTEGER PRIMARY KEY,
    at INTEGER NOT NULL,
    account INTEGER,
    detail TEXT NOT NULL
);
CREATE INDEX scan_reports_time ON scan_reports (at);
CREATE INDEX scan_reports_account ON scan_reports (account, at);
