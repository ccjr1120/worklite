ALTER TABLE bg_tasks ADD COLUMN mode TEXT NOT NULL DEFAULT 'silent' CONSTRAINT bg_tasks_mode_check CHECK (mode IN ('call_back', 'silent'));
