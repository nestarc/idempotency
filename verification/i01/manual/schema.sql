-- Host tables for the I01-8 experiment. Only the fixture administrator
-- issues or removes grants. A new grant always gets a fresh issuance.
CREATE TABLE operator_grants (
  tenant text, command text, operator text,
  issuance uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  lock_marker boolean,
  PRIMARY KEY (tenant, command, operator)
);

-- Keep the I01-7 terminal answer unchanged. An executed manual action
-- separately records how the operator resolved the review.
CREATE TABLE review_resolutions (
  tenant text, command text,
  review_id uuid NOT NULL UNIQUE REFERENCES manual_reviews(review_id),
  action_id text NOT NULL,
  operator text NOT NULL,
  decision text NOT NULL CHECK (decision IN ('inserted','recovered')),
  receipt uuid NOT NULL REFERENCES effects(receipt),
  PRIMARY KEY (tenant, command),
  FOREIGN KEY (tenant, action_id) REFERENCES nestarc_actions
);
