CREATE INDEX IF NOT EXISTS idx_completed_download_post
    ON downloads(service, creator_id, post_id, created_at DESC)
    WHERE status = 'completed';

CREATE INDEX IF NOT EXISTS idx_active_downloads
    ON downloads(created_at DESC) WHERE status IN ('queued', 'downloading');
