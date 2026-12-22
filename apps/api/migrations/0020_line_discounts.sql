-- Discounts given at the till, per line, in cents off the line's price (tax-inclusive when the price is).
-- The line's net, tax and total are already after the discount; this keeps what was given away visible for reports and receipts.
ALTER TABLE document_lines ADD COLUMN discount_cents bigint NOT NULL DEFAULT 0 CHECK (discount_cents >= 0);
