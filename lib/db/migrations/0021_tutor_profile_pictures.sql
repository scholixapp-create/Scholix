-- Tutor profile pictures with staged admin approval.
-- Pending photos are stored separately and never served publicly until an admin approves them.

BEGIN;

ALTER TABLE tutors
  ADD COLUMN IF NOT EXISTS profile_picture_path text,
  ADD COLUMN IF NOT EXISTS profile_picture_mime_type text,
  ADD COLUMN IF NOT EXISTS pending_profile_picture_path text,
  ADD COLUMN IF NOT EXISTS pending_profile_picture_mime_type text,
  ADD COLUMN IF NOT EXISTS profile_picture_review_status text NOT NULL DEFAULT 'none',
  ADD COLUMN IF NOT EXISTS profile_picture_review_notes text,
  ADD COLUMN IF NOT EXISTS profile_picture_submitted_at timestamp(3);

ALTER TABLE tutors
  DROP CONSTRAINT IF EXISTS tutors_profile_picture_review_status_check;

ALTER TABLE tutors
  ADD CONSTRAINT tutors_profile_picture_review_status_check
  CHECK (profile_picture_review_status IN ('none', 'pending', 'approved', 'rejected'));

ALTER TABLE admin_user_actions
  DROP CONSTRAINT IF EXISTS admin_user_actions_action_check;

ALTER TABLE admin_user_actions
  ADD CONSTRAINT admin_user_actions_action_check
  CHECK (action IN (
    'deactivated',
    'reactivated',
    'deleted',
    'parent_approved',
    'education_approved',
    'education_rejected',
    'commission_waiver_granted',
    'commission_waiver_revoked',
    'parent_information_requested',
    'parent_information_closed',
    'profile_picture_approved',
    'profile_picture_rejected'
  ));

COMMIT;
