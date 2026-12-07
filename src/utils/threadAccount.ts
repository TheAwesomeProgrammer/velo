import { useThreadStore } from "@/stores/threadStore";
import { useAccountStore, type Account } from "@/stores/accountStore";
import { ACCOUNT_COLORS } from "@/constants/unifiedInbox";

/**
 * Resolve which account a thread in the current list belongs to.
 *
 * In single-account views every thread belongs to the active account, but in
 * the cross-account "All inboxes" view threads come from several accounts, so
 * actions must target the thread's own account rather than the account that
 * happens to be selected in the account switcher. Falls back to `fallback`
 * (default: the active account) when the thread is not in the loaded list.
 */
export function getThreadAccountId(threadId: string, fallback?: string | null): string | null {
  const state = useThreadStore.getState();
  const thread =
    state.threadMap?.get(threadId) ??
    state.threads?.find((t) => t.id === threadId);
  if (thread?.accountId) return thread.accountId;
  if (fallback !== undefined) return fallback;
  return useAccountStore.getState().activeAccountId ?? null;
}

/**
 * Group thread ids by their owning account (insertion order preserved), so
 * bulk actions that span accounts can be dispatched per account.
 */
export function groupThreadIdsByAccount(threadIds: Iterable<string>): Map<string, string[]> {
  const groups = new Map<string, string[]>();
  for (const id of threadIds) {
    const accountId = getThreadAccountId(id);
    if (!accountId) continue;
    const list = groups.get(accountId);
    if (list) list.push(id);
    else groups.set(accountId, [id]);
  }
  return groups;
}

/** Stable per-account colour, based on the account's position in the list. */
export function getAccountColor(accountId: string, accounts: Pick<Account, "id">[]): string {
  const idx = accounts.findIndex((a) => a.id === accountId);
  const safeIdx = idx < 0 ? 0 : idx;
  return ACCOUNT_COLORS[safeIdx % ACCOUNT_COLORS.length] ?? ACCOUNT_COLORS[0];
}
