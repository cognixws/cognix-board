CREATE TABLE unlinked_nudges (
  workspace TEXT NOT NULL,
  branch TEXT NOT NULL,
  attempted_at INTEGER NOT NULL,
  retry INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (workspace, branch)
);

CREATE INDEX unlinked_nudges_attempted_at ON unlinked_nudges (attempted_at);

CREATE TABLE unlinked_nudge_starts (
  workspace TEXT NOT NULL,
  branch TEXT NOT NULL,
  agent TEXT NOT NULL,
  observed_at INTEGER NOT NULL,
  PRIMARY KEY (workspace, branch, agent)
);
