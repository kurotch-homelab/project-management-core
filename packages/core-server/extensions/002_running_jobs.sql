ALTER TABLE public.extension_history
  DROP CONSTRAINT extension_history_state_check,
  ADD CONSTRAINT extension_history_state_check CHECK (state IN ('queued', 'running', 'completed', 'denied', 'failed'));
