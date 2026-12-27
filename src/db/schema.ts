export const schema = `
CREATE TABLE IF NOT EXISTS users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  role          text NOT NULL CHECK (role IN ('customer','restaurant','rider','admin')),
  name          text NOT NULL,
  email         text UNIQUE,
  password_hash text,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS restaurants (
  id  uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  lat double precision NOT NULL,
  lng double precision NOT NULL
);

CREATE TABLE IF NOT EXISTS riders (
  id            uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  capacity      int NOT NULL DEFAULT 2 CHECK (capacity BETWEEN 1 AND 10),
  active_orders int NOT NULL DEFAULT 0,
  -- last line of defence: the database itself refuses an over-loaded rider
  CONSTRAINT rider_within_capacity CHECK (active_orders >= 0 AND active_orders <= capacity)
);

CREATE TABLE IF NOT EXISTS orders (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id    uuid NOT NULL REFERENCES users(id),
  restaurant_id  uuid NOT NULL REFERENCES restaurants(id),
  rider_id       uuid REFERENCES riders(id),
  status         text NOT NULL DEFAULT 'PLACED'
                 CHECK (status IN ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')),
  payment_status text NOT NULL DEFAULT 'PENDING'
                 CHECK (payment_status IN ('PENDING','PAID','REFUND_PENDING')),
  items          jsonb NOT NULL DEFAULT '[]',
  total          numeric(12,2) NOT NULL CHECK (total >= 0),
  pickup_lat     double precision NOT NULL,
  pickup_lng     double precision NOT NULL,
  drop_lat       double precision NOT NULL,
  drop_lng       double precision NOT NULL,
  promised_at    timestamptz NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS orders_customer_idx ON orders (customer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS orders_restaurant_idx ON orders (restaurant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS orders_rider_active_idx ON orders (rider_id) WHERE status IN ('READY','PICKED_UP');
CREATE INDEX IF NOT EXISTS orders_open_idx ON orders (created_at) WHERE status NOT IN ('DELIVERED','CANCELLED');

CREATE TABLE IF NOT EXISTS idempotency_keys (
  customer_id  uuid NOT NULL,
  key          text NOT NULL,
  request_hash text NOT NULL,
  order_id     uuid,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (customer_id, key)
);

CREATE TABLE IF NOT EXISTS offers (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id   uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  rider_id   uuid NOT NULL REFERENCES riders(id),
  status     text NOT NULL DEFAULT 'PENDING'
             CHECK (status IN ('PENDING','ACCEPTED','EXPIRED','REJECTED','CANCELLED')),
  round      int NOT NULL DEFAULT 0,
  distance_m int NOT NULL DEFAULT 0,
  batched    boolean NOT NULL DEFAULT false,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
-- at most one live offer and at most one accepted offer per order, enforced by Postgres
CREATE UNIQUE INDEX IF NOT EXISTS one_pending_offer_per_order ON offers (order_id) WHERE status = 'PENDING';
CREATE UNIQUE INDEX IF NOT EXISTS one_accepted_offer_per_order ON offers (order_id) WHERE status = 'ACCEPTED';
CREATE INDEX IF NOT EXISTS offers_rider_pending_idx ON offers (rider_id) WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS offers_order_idx ON offers (order_id);

-- the dispatch queue: a durable, delayed job table consumed with FOR UPDATE SKIP LOCKED
CREATE TABLE IF NOT EXISTS dispatch_jobs (
  order_id uuid PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE,
  run_at   timestamptz NOT NULL DEFAULT now(),
  attempts int NOT NULL DEFAULT 0,
  round    int NOT NULL DEFAULT 0,
  waiting  boolean NOT NULL DEFAULT true
);
CREATE INDEX IF NOT EXISTS dispatch_jobs_due_idx ON dispatch_jobs (run_at);

CREATE TABLE IF NOT EXISTS order_events (
  id         bigserial PRIMARY KEY,
  order_id   uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  type       text NOT NULL,
  data       jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS order_events_order_idx ON order_events (order_id, id);

CREATE TABLE IF NOT EXISTS payment_events (
  event_id   text PRIMARY KEY,
  signature  text NOT NULL UNIQUE,
  order_id   uuid,
  amount     numeric(12,2),
  created_at timestamptz NOT NULL DEFAULT now()
);
`;
