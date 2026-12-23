import { useThreadStore, type Thread } from "@/stores/threadStore";
import { useUIStore } from "@/stores/uiStore";
import { markThreadsRead } from "@/services/emailActions";
import { groupThreadIdsByAccount } from "@/utils/threadAccount";

/**
 * Mark the given threads read (or unread) as one action. Shared by the
 * multi-select bar and the thread context menu so both behave the same.
 *
 * Only threads whose state actually changes are written. When `isMultiSelect`
 * and the active Read/Unread filter hides the threads that just changed, the
 * selection is cleared so a later bulk action cannot hit hidden threads.
 */
export async function markSelectionRead(
  targets: Pick<Thread, "id" | "isRead">[],
  read: boolean,
  isMultiSelect: boolean,
): Promise<void> {
  const ids = targets.filter((t) => t.isRead !== read).map((t) => t.id);
  if (ids.length === 0) return;
  // Resolve each thread's own account before anything changes (the selection
  // can span accounts in "All inboxes").
  const groups = groupThreadIdsByAccount(ids);
  if (isMultiSelect) {
    const { readFilter } = useUIStore.getState();
    if ((readFilter === "unread" && read) || (readFilter === "read" && !read)) {
      useThreadStore.getState().clearMultiSelect();
    }
  }
  await markThreadsRead(groups, read);
}
