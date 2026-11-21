-- Links on a card (0.11.0, plan board-cards C1): what the work produced,
-- as JSON [{kind, ref, title, by, at}], kind one of artifact, branch,
-- merge, url. An artifact is named by its id; the Board read its title
-- through the Host API (artifacts:read) when it was linked.
ALTER TABLE cards ADD COLUMN links TEXT;
