-- ============================================================
-- Heatmap Tracker — PostgreSQL Schema
-- ============================================================

-- Registered Shopify stores.
-- collect_token is a server-generated secret issued at install
-- time; the pixel includes it as: Authorization: Bearer <token>
CREATE TABLE IF NOT EXISTS stores (
  id                   VARCHAR(255) PRIMARY KEY,
  shopify_access_token TEXT         NOT NULL,
  collect_token        VARCHAR(64)  NOT NULL UNIQUE,
  created_at           TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

-- One row per pixel transmission.
-- grid_data stores the ORIGINAL compressed binary (the exact
-- Uint8Array from get_grid_data()) — never expanded in the DB.
-- grid_width / grid_height are calculated server-side from the
-- reported viewport dimensions; clients cannot forge them.
CREATE TABLE IF NOT EXISTS heatmap_sessions (
  id               UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id         VARCHAR(255) NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  session_id       UUID         NOT NULL,
  grid_data        BYTEA        NOT NULL,
  grid_width       INTEGER      NOT NULL,
  grid_height      INTEGER      NOT NULL,
  viewport_width   INTEGER      NOT NULL,
  viewport_height  INTEGER      NOT NULL,
  event_count      BIGINT       NOT NULL DEFAULT 0,
  received_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  ip_address       INET,
  user_agent       TEXT,

  CONSTRAINT chk_grid_positive
    CHECK (grid_width > 0 AND grid_height > 0),
  CONSTRAINT chk_viewport_range
    CHECK (
      viewport_width  BETWEEN 1 AND 4096 AND
      viewport_height BETWEEN 1 AND 4096
    )
);

-- Look up all sessions for a store, most recent first.
CREATE INDEX IF NOT EXISTS idx_heatmap_sessions_store_received
  ON heatmap_sessions (store_id, received_at DESC);

-- Look up a specific browser session across stores.
CREATE INDEX IF NOT EXISTS idx_heatmap_sessions_session_id
  ON heatmap_sessions (session_id);
