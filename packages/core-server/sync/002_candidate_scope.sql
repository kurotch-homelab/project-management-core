-- The owner scope is assigned by trusted provisioning when the device is created.
-- Existing registrations continue to receive batches with all scope fields NULL.
ALTER TABLE public.sync_devices
  ADD COLUMN owner_issuer text,
  ADD COLUMN owner_subject text,
  ADD COLUMN connection_id text,
  ADD COLUMN organization_id text,
  ADD COLUMN user_id text,
  ADD COLUMN member_id text,
  ADD COLUMN display_number integer CHECK (display_number > 0),
  ADD CHECK (num_nonnulls(owner_issuer, owner_subject, connection_id, organization_id, user_id, member_id, display_number) IN (0, 7)),
  ADD UNIQUE (owner_issuer, owner_subject, connection_id, organization_id, user_id, member_id, display_number);

-- Rebinding would attribute queued or previously unscoped observations to a different owner.
CREATE FUNCTION public.keep_device_scope() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF ROW(OLD.device_id, OLD.owner_issuer, OLD.owner_subject, OLD.connection_id, OLD.organization_id, OLD.user_id, OLD.member_id)
     IS DISTINCT FROM
     ROW(NEW.device_id, NEW.owner_issuer, NEW.owner_subject, NEW.connection_id, NEW.organization_id, NEW.user_id, NEW.member_id) THEN
    RAISE EXCEPTION 'Device registration scope is immutable';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER keep_device_scope BEFORE UPDATE OF device_id, owner_issuer, owner_subject, connection_id, organization_id, user_id, member_id
  ON public.sync_devices FOR EACH ROW EXECUTE FUNCTION public.keep_device_scope();

CREATE INDEX device_capture_time ON public.device_events (device_id, captured_at COLLATE "C") INCLUDE (position);
