CREATE TABLE outlook_inbound (
    tenant text NOT NULL,
    mailbox_id text NOT NULL,
    inbound_id text NOT NULL,
    directory_id text NOT NULL,
    provider_id text NOT NULL,
    actor text NOT NULL,
    received_at timestamptz NOT NULL DEFAULT now(),
    envelope jsonb NOT NULL,
    review jsonb,
    PRIMARY KEY (tenant, mailbox_id, inbound_id),
    UNIQUE (tenant, mailbox_id, provider_id)
);
CREATE INDEX outlook_inbound_rate ON outlook_inbound (tenant, received_at, actor);
