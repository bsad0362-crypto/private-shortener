
CREATE TABLE IF NOT EXISTS links (
    code TEXT PRIMARY KEY,
    destination TEXT NOT NULL,
    link_type TEXT NOT NULL DEFAULT 'simple',
    clicks INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_links_created_at
ON links(created_at);
