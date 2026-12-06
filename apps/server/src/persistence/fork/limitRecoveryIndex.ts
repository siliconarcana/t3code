/**
 * The usage limit recovery sweep reads only threads waiting to auto-resume. Its query and the
 * partial index must use this exact text, or SQLite scans every thread payload each sweep. The
 * json_valid guard keeps a malformed payload from failing the migration or a later write.
 */
export const LIMIT_RECOVERY_AUTO_RESUME_CONDITION =
  "(CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.limitRecovery.autoResume') = 1 ELSE 0 END)";
