/**
 * Route label for the cross-account "All inboxes" view (`/mail/all-inboxes`).
 *
 * Not to be confused with `inboxViewMode: "unified"`, which only merges the
 * category tabs of a single account's inbox.
 */
export const ALL_INBOXES_LABEL = "all-inboxes";

/** Human-readable name used in the sidebar and list header. */
export const ALL_INBOXES_TITLE = "All inboxes";

/** Distinct, readable-on-light-and-dark colours used to tag rows by account. */
export const ACCOUNT_COLORS = [
  "#6366f1", // indigo
  "#10b981", // emerald
  "#f59e0b", // amber
  "#ec4899", // pink
  "#0ea5e9", // sky
  "#8b5cf6", // violet
  "#f97316", // orange
  "#14b8a6", // teal
] as const;
