-- Rebase completed work from the old cache schedule. Pending work, including
-- in-flight leases and retries, will acquire the new interval upon completion.
UPDATE wpp_runtime_contact_avatars
SET refresh_at = CASE
        WHEN image_version IS NOT NULL AND hard_expires_at > UTC_TIMESTAMP(3)
            THEN GREATEST(refresh_at, TIMESTAMPADD(DAY, 6, hard_expires_at))
        ELSE GREATEST(refresh_at, TIMESTAMPADD(DAY, 7, updated_at))
    END,
    hard_expires_at = CASE
        WHEN image_version IS NOT NULL AND hard_expires_at > UTC_TIMESTAMP(3)
            THEN TIMESTAMPADD(DAY, 7, hard_expires_at)
        ELSE hard_expires_at
    END,
    pending = 1
WHERE pending = 0;
