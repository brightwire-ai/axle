CREATE TABLE outlook_reply_claim (
    tenant text NOT NULL,
    mailbox_id text NOT NULL,
    inbound_id text NOT NULL,
    conversation_id text NOT NULL,
    owner uuid NOT NULL,
    phase text NOT NULL CHECK (phase IN ('preparing', 'sending', 'accepted')),
    acquired_at timestamptz NOT NULL DEFAULT now(),
    draft_id text,
    PRIMARY KEY (tenant, mailbox_id, inbound_id),
    CHECK ((phase = 'preparing') = (draft_id IS NULL))
);
CREATE INDEX outlook_reply_conversation ON outlook_reply_claim
    (tenant, mailbox_id, conversation_id, acquired_at);
