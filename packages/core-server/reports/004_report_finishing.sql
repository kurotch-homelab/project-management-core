-- Automatic drafts only cover periods that end after the owner turned them on. Existing choices count from now.
ALTER TABLE public.client_extensions ADD COLUMN enabled_at timestamptz;
UPDATE public.client_extensions SET enabled_at = public.report_clock() WHERE enabled;
CREATE FUNCTION public.note_extension_enabled() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.enabled AND (TG_OP = 'INSERT' OR NOT OLD.enabled) THEN NEW.enabled_at := public.report_clock(); END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER note_extension_enabled BEFORE INSERT OR UPDATE OF enabled ON public.client_extensions
  FOR EACH ROW EXECUTE FUNCTION public.note_extension_enabled();

-- NULL while the owner has never turned automatic drafts off and on again.
ALTER TABLE public.report_automation ADD COLUMN enabled_at timestamptz;
ALTER TABLE public.report_generators ADD COLUMN first_at timestamptz NOT NULL DEFAULT public.report_clock();

-- What an extension needs to finish the text, while its run is going on. It can quote approved reports.
ALTER TABLE public.report_runs ADD COLUMN context jsonb;

-- The versions of the daily reports a monthly report is made from, chosen once for all of its texts.
ALTER TABLE public.report_jobs ADD COLUMN report_versions jsonb;
