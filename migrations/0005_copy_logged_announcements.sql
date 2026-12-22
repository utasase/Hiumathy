-- Custom SQL migration file, put your code below! --
-- Keep announcement approvals recorded before the shared action log existed.
INSERT INTO "action_log" ("actor_id", "action", "target_id", "created_at")
SELECT "approver_id", 'announcement.approve', "draft_id"::text, "created_at"
FROM "logged_announcements"
ORDER BY "id";
