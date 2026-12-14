-- Backfill missing download artwork from a playlist entry with the same URL.
CREATE INDEX IF NOT EXISTS idx_playlist_thumbnail_url
    ON playlist_items(media_url) WHERE thumbnail_url IS NOT NULL;

-- Find the most recent completed copy of each playlist item.
CREATE INDEX IF NOT EXISTS idx_completed_download_url
    ON downloads(url, created_at DESC) WHERE status = 'completed';
