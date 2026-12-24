-- Earlier confirmations have no read-back identity. Keep their reservation for reconciliation.
ALTER TABLE public.candidate_registrations
  ADD COLUMN confirmed_entry_id text,
  ADD COLUMN confirmed_project_version bigint,
  ADD CHECK ((confirmed_entry_id IS NULL AND confirmed_project_version IS NULL) OR
             (state = 'confirmed' AND confirmed_entry_id IS NOT NULL AND confirmed_project_version IS NOT NULL
              AND confirmed_project_version > 0));
