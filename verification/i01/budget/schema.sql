-- I01-7 adds recovery metadata only. I01-5 owns receipts and effects.
CREATE TABLE read_grants (
  tenant text, command text, reader text,
  PRIMARY KEY (tenant, command, reader)
);

CREATE TABLE recovery_cases (
  tenant text, command text,
  fingerprint text NOT NULL,
  cap integer NOT NULL CHECK (cap > 0),
  remaining integer NOT NULL CHECK (remaining BETWEEN 0 AND cap),
  opened timestamptz NOT NULL,
  deadline timestamptz NOT NULL CHECK (deadline > opened),
  phase text NOT NULL DEFAULT 'ready' CHECK (phase IN ('ready','checking','solved','manual')),
  answer jsonb,
  CHECK ((phase IN ('solved','manual')) = (answer IS NOT NULL)),
  PRIMARY KEY (tenant, command)
);

-- Append-only reservations survive a crash even when the actual read never ran.
CREATE TABLE reservations (
  tenant text, command text, request_id text,
  ordinal integer NOT NULL CHECK (ordinal > 0),
  PRIMARY KEY (tenant, command, request_id),
  UNIQUE (tenant, command, ordinal),
  FOREIGN KEY (tenant, command) REFERENCES recovery_cases
);

CREATE TABLE manual_reviews (
  tenant text, command text, review_id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  reason text NOT NULL CHECK (reason IN ('limit','deadline')),
  PRIMARY KEY (tenant, command),
  FOREIGN KEY (tenant, command) REFERENCES recovery_cases
);

-- Test evidence committed with each decision, including no-op reconciliation.
CREATE TABLE decisions (
  seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant text, command text,
  operation text NOT NULL, decided timestamptz NOT NULL, evidence text, conclusive boolean NOT NULL,
  phase text NOT NULL, remaining integer NOT NULL, deadline timestamptz NOT NULL,
  FOREIGN KEY (tenant, command) REFERENCES recovery_cases
);
