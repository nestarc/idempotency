-- Only the ticket lock is mutable. Rounds and their Actions IDs are retained.
ALTER TABLE manual_reviews ADD COLUMN lock_marker boolean;
CREATE TABLE review_rounds (
  tenant text NOT NULL,
  command text NOT NULL,
  review_id uuid REFERENCES manual_reviews(review_id),
  epoch integer CHECK (epoch > 0),
  action_id text NOT NULL,
  reason text NOT NULL CHECK (reason IN ('initial','expired','withdrawn','reissued')),
  CHECK ((epoch=1) = (reason='initial')),
  PRIMARY KEY (review_id, epoch),
  UNIQUE (tenant, command, epoch),
  UNIQUE (tenant, action_id),
  FOREIGN KEY (tenant, command) REFERENCES manual_reviews,
  FOREIGN KEY (tenant, action_id) REFERENCES nestarc_actions
);

-- The fixture owner chooses short lifetimes before a proposal is issued.
-- The HTTP client cannot supply or extend an action deadline.
CREATE TABLE review_windows (
  review_id uuid REFERENCES manual_reviews(review_id),
  epoch integer CHECK (epoch > 0),
  ttl_ms integer NOT NULL CHECK (ttl_ms > 0),
  PRIMARY KEY (review_id, epoch)
);
