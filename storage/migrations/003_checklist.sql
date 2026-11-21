-- A card's checklist (0.12.0, plan board-cards C2): steps as JSON
-- [{id, text, done, by, at, doneBy?, doneAt?}], ids s1, s2, … never reused
-- on a card (its next number is kept in extra as stepSeq).
ALTER TABLE cards ADD COLUMN checklist TEXT;
