CREATE TABLE owner_mail_preferences (
  issuer text NOT NULL,
  subject text NOT NULL,
  weekly boolean NOT NULL DEFAULT false,
  monthly boolean NOT NULL DEFAULT false,
  version bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (issuer, subject)
);

CREATE TABLE owner_mail_deliveries (
  issuer text NOT NULL,
  subject text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('weekly', 'monthly')),
  start_date date NOT NULL,
  state text NOT NULL CHECK (state IN ('pending', 'accepted')),
  PRIMARY KEY (issuer, subject, kind, start_date),
  FOREIGN KEY (issuer, subject) REFERENCES owner_mail_preferences
);
