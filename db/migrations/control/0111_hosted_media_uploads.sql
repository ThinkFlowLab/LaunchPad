-- Personal Agent API image uploads reuse hosted_pr_media and trajectory_blobs. Bot-published media keeps these columns
-- NULL; token ids are plain text without a foreign key because revoking a token deletes its row while existing images
-- must remain readable.
ALTER TABLE hosted_pr_media
  ADD COLUMN IF NOT EXISTS uploader_user_id text,
  ADD COLUMN IF NOT EXISTS uploader_token_id text,
  ADD COLUMN IF NOT EXISTS uploaded_at timestamptz;

CREATE INDEX IF NOT EXISTS hosted_pr_media_uploader_uploaded_at
  ON hosted_pr_media (uploader_user_id, uploaded_at);
