-- Price Tracker home server: initial schema.
--
-- Synced tables mirror the extension's IndexedDB stores. Each row keeps the whole
-- record in `data` (same shape as in the extension), and the columns that are
-- queried are generated from it, so a write only ever sets `data`.
--
-- `rev` comes from one global sequence and changes on every insert/update.
-- Sync asks for "everything with rev > N". Deletes are tombstones (deleted = true),
-- so a delete also reaches every device.

CREATE SEQUENCE change_rev;

CREATE FUNCTION touch_row() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.rev := nextval('change_rev');
  NEW.updated_at := now();
  RETURN NEW;
END $$;

-- Columns every synced table has.
--   id text, data jsonb, rev bigint, updated_at timestamptz, deleted boolean

CREATE TABLE stores (
  id         text PRIMARY KEY,
  data       jsonb NOT NULL,
  rev        bigint NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted    boolean NOT NULL DEFAULT false,
  domain     text GENERATED ALWAYS AS (data->>'domain') STORED,
  -- Who checks this store: auto (server first, extension when blocked), server, extension.
  checker    text GENERATED ALWAYS AS (COALESCE(data->>'checker', 'auto')) STORED
);

CREATE TABLE products (
  id           text PRIMARY KEY,
  data         jsonb NOT NULL,
  rev          bigint NOT NULL DEFAULT 0,
  updated_at   timestamptz NOT NULL DEFAULT now(),
  deleted      boolean NOT NULL DEFAULT false,
  store_id     text GENERATED ALWAYS AS (data->>'storeId') STORED,
  url          text GENERATED ALWAYS AS (data->>'url') STORED,
  title        text GENERATED ALWAYS AS (data->>'title') STORED,
  status       text GENERATED ALWAYS AS (data->>'status') STORED,
  price        numeric GENERATED ALWAYS AS ((data->>'price')::numeric) STORED,
  target_price numeric GENERATED ALWAYS AS ((data->>'targetPrice')::numeric) STORED,
  favorite     boolean GENERATED ALWAYS AS (COALESCE((data->>'favorite')::boolean, false)) STORED,
  paused       boolean GENERATED ALWAYS AS (COALESCE((data->>'paused')::boolean, false)) STORED,
  last_checked bigint GENERATED ALWAYS AS ((data->>'lastCheckedAt')::bigint) STORED
);
CREATE UNIQUE INDEX products_url_live ON products (url) WHERE NOT deleted;
CREATE INDEX products_store ON products (store_id);
CREATE INDEX products_lists ON products USING gin ((data->'listIds'));
CREATE INDEX products_categories ON products USING gin ((data->'categoryIds'));

CREATE TABLE history (
  id         text PRIMARY KEY,
  data       jsonb NOT NULL,
  rev        bigint NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted    boolean NOT NULL DEFAULT false,
  product_id text GENERATED ALWAYS AS (data->>'productId') STORED,
  t          bigint GENERATED ALWAYS AS ((data->>'t')::bigint) STORED,
  price      numeric GENERATED ALWAYS AS ((data->>'price')::numeric) STORED,
  in_stock   boolean GENERATED ALWAYS AS ((data->>'inStock')::boolean) STORED
);
CREATE INDEX history_product_t ON history (product_id, t);

CREATE TABLE categories (
  id         text PRIMARY KEY,
  data       jsonb NOT NULL,
  rev        bigint NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted    boolean NOT NULL DEFAULT false,
  store_id   text GENERATED ALWAYS AS (data->>'storeId') STORED,
  url        text GENERATED ALWAYS AS (data->>'url') STORED
);
CREATE INDEX categories_store ON categories (store_id);

-- "My categories" (user-made groups of products).
CREATE TABLE lists (
  id         text PRIMARY KEY,
  data       jsonb NOT NULL,
  rev        bigint NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted    boolean NOT NULL DEFAULT false
);

CREATE TABLE events (
  id         text PRIMARY KEY,
  data       jsonb NOT NULL,
  rev        bigint NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted    boolean NOT NULL DEFAULT false,
  t          bigint GENERATED ALWAYS AS ((data->>'t')::bigint) STORED,
  product_id text GENERATED ALWAYS AS (data->>'productId') STORED,
  type       text GENERATED ALWAYS AS (data->>'type') STORED,
  read       boolean GENERATED ALWAYS AS (COALESCE(data->>'read' IN ('1', 'true'), false)) STORED
);
CREATE INDEX events_t ON events (t);
CREATE INDEX events_product ON events (product_id);
CREATE INDEX events_unread ON events (t) WHERE NOT read AND NOT deleted;

-- Screenshots. The image is a file under SHOTS_DIR; `file` is its path relative to it.
CREATE TABLE shots (
  id         text PRIMARY KEY,
  data       jsonb NOT NULL,
  rev        bigint NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted    boolean NOT NULL DEFAULT false,
  file       text,
  product_id text GENERATED ALWAYS AS (data->>'productId') STORED,
  t          bigint GENERATED ALWAYS AS ((data->>'t')::bigint) STORED
);
CREATE INDEX shots_product_t ON shots (product_id, t);

-- Extension settings (one row, id = 'settings').
CREATE TABLE settings (
  id         text PRIMARY KEY,
  data       jsonb NOT NULL,
  rev        bigint NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted    boolean NOT NULL DEFAULT false
);

CREATE TRIGGER stores_touch     BEFORE INSERT OR UPDATE ON stores     FOR EACH ROW EXECUTE FUNCTION touch_row();
CREATE TRIGGER products_touch   BEFORE INSERT OR UPDATE ON products   FOR EACH ROW EXECUTE FUNCTION touch_row();
CREATE TRIGGER history_touch    BEFORE INSERT OR UPDATE ON history    FOR EACH ROW EXECUTE FUNCTION touch_row();
CREATE TRIGGER categories_touch BEFORE INSERT OR UPDATE ON categories FOR EACH ROW EXECUTE FUNCTION touch_row();
CREATE TRIGGER lists_touch      BEFORE INSERT OR UPDATE ON lists      FOR EACH ROW EXECUTE FUNCTION touch_row();
CREATE TRIGGER events_touch     BEFORE INSERT OR UPDATE ON events     FOR EACH ROW EXECUTE FUNCTION touch_row();
CREATE TRIGGER shots_touch      BEFORE INSERT OR UPDATE ON shots      FOR EACH ROW EXECUTE FUNCTION touch_row();
CREATE TRIGGER settings_touch   BEFORE INSERT OR UPDATE ON settings   FOR EACH ROW EXECUTE FUNCTION touch_row();

CREATE INDEX stores_rev     ON stores (rev);
CREATE INDEX products_rev   ON products (rev);
CREATE INDEX history_rev    ON history (rev);
CREATE INDEX categories_rev ON categories (rev);
CREATE INDEX lists_rev      ON lists (rev);
CREATE INDEX events_rev     ON events (rev);
CREATE INDEX shots_rev      ON shots (rev);
CREATE INDEX settings_rev   ON settings (rev);

-- API tokens, one per device. Only the SHA-256 of the token is stored.
CREATE TABLE tokens (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name         text NOT NULL,
  hash         text NOT NULL UNIQUE,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  revoked_at   timestamptz
);

-- One row per check run (by the extension now, by the server checker later).
-- A finished batch with backup_status = 'pending' makes the backup service take a dump.
CREATE TABLE batches (
  id            text PRIMARY KEY,
  source        text NOT NULL CHECK (source IN ('extension', 'server')),
  reason        text,
  started_at    timestamptz NOT NULL DEFAULT now(),
  finished_at   timestamptz,
  summary       jsonb,
  backup_status text NOT NULL DEFAULT 'waiting' CHECK (backup_status IN ('waiting', 'pending', 'done', 'failed')),
  backup_id     bigint
);
CREATE INDEX batches_backup_pending ON batches (finished_at) WHERE backup_status = 'pending';

-- Every backup the backup service took.
CREATE TABLE backups (
  id          bigserial PRIMARY KEY,
  kind        text NOT NULL CHECK (kind IN ('batch', 'daily', 'manual')),
  file        text,
  started_at  timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  ok          boolean,
  size_bytes  bigint,
  error       text,
  removed_at  timestamptz
);
CREATE INDEX backups_kind_started ON backups (kind, started_at DESC);
