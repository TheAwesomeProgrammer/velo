import { useState, type ReactNode } from "react";
import {
  DndContext,
  PointerSensor,
  useSensor,
  useSensors,
  DragOverlay,
  type DragStartEvent,
  type DragEndEvent,
} from "@dnd-kit/core";
import { useThreadStore } from "@/stores/threadStore";
import { useAccountStore } from "@/stores/accountStore";
import {
  addThreadLabel,
  removeThreadLabel,
  archiveThread,
  trashThread,
  spamThread,
  starThread,
  moveThread,
} from "@/services/emailActions";
import { getThreadAccountId } from "@/utils/threadAccount";
import { ALL_INBOXES_LABEL } from "@/constants/unifiedInbox";

// Map sidebar IDs to Gmail label IDs (same as EmailList)
const LABEL_MAP: Record<string, string> = {
  inbox: "INBOX",
  starred: "STARRED",
  sent: "SENT",
  drafts: "DRAFT",
  trash: "TRASH",
  spam: "SPAM",
  snoozed: "SNOOZED",
  all: "",
  // Cross-account "All inboxes" view: its threads are inbox threads
  [ALL_INBOXES_LABEL]: "INBOX",
};

/** Sidebar targets that exist in every account (as opposed to per-account user labels). */
const SYSTEM_TARGETS = new Set(Object.keys(LABEL_MAP));

export interface DragData {
  threadIds: string[];
  sourceLabel: string;
}

/**
 * Determine which Gmail labels to add/remove when moving threads between labels.
 * Returns null if no change should be made (same label, or invalid).
 */
export function resolveLabelChange(
  targetSidebarId: string,
  sourceLabel: string,
): { addLabelIds: string[]; removeLabelIds: string[] } | null {
  const targetGmailId = LABEL_MAP[targetSidebarId] ?? targetSidebarId;
  const sourceGmailId = LABEL_MAP[sourceLabel] ?? sourceLabel;

  // No-op if same label
  if (targetGmailId === sourceGmailId) return null;

  // Dragging to trash: add TRASH, remove source (if specific)
  if (targetGmailId === "TRASH") {
    const removeLabelIds = sourceGmailId && sourceGmailId !== "" ? [sourceGmailId] : [];
    return { addLabelIds: ["TRASH"], removeLabelIds };
  }

  // Dragging from "all mail": only add target (don't remove anything)
  if (sourceLabel === "all" || sourceGmailId === "") {
    if (!targetGmailId) return null;
    return { addLabelIds: [targetGmailId], removeLabelIds: [] };
  }

  // Normal case: add target, remove source
  if (!targetGmailId) return null;
  return { addLabelIds: [targetGmailId], removeLabelIds: [sourceGmailId] };
}

/**
 * IMAP has no labels: adding/removing one is a no-op on the server, so a drop
 * must become a real folder move (or flag). Returns whether the thread left
 * the current view.
 */
export async function applyImapDrop(
  accountId: string,
  threadId: string,
  targetSidebarId: string,
  sourceLabel: string,
): Promise<boolean> {
  const target = LABEL_MAP[targetSidebarId] ?? targetSidebarId;
  const source = LABEL_MAP[sourceLabel] ?? sourceLabel;
  if (!target || target === source) return false;
  switch (target) {
    case "TRASH":
      await trashThread(accountId, threadId, []);
      return true;
    case "SPAM":
      await spamThread(accountId, threadId, [], true);
      return true;
    case "STARRED":
      await starThread(accountId, threadId, [], true);
      return false;
    case "archive":
      await archiveThread(accountId, threadId, []);
      return true;
    case "SENT":
    case "DRAFT":
    case "SNOOZED":
      return false; // not a destination for existing mail
    default:
      // INBOX or a user folder (label id "folder-…"; resolved to its path)
      await moveThread(accountId, threadId, [], target);
      return true;
  }
}

interface DndProviderProps {
  children: ReactNode;
}

export function DndProvider({ children }: DndProviderProps) {
  const [dragData, setDragData] = useState<DragData | null>(null);
  const removeThreads = useThreadStore((s) => s.removeThreads);
  const activeAccountId = useAccountStore((s) => s.activeAccountId);
  const accounts = useAccountStore((s) => s.accounts);

  const sensors = useSensors(
    useSensor(PointerSensor, {
      activationConstraint: { distance: 8 },
    }),
  );

  const handleDragStart = (event: DragStartEvent) => {
    const data = event.active.data.current as DragData | undefined;
    if (data) {
      setDragData(data);
    }
  };

  const handleDragEnd = async (event: DragEndEvent) => {
    const { over } = event;
    setDragData(null);

    if (!over || !dragData || !activeAccountId) return;

    const targetLabel = over.id as string;
    const change = resolveLabelChange(targetLabel, dragData.sourceLabel);
    if (!change) return;

    try {
      const moved: string[] = [];
      for (const threadId of dragData.threadIds) {
        // Apply the change in the thread's own account (threads dragged from
        // the cross-account "All inboxes" view can belong to any account).
        const accountId: string = getThreadAccountId(threadId, activeAccountId) ?? activeAccountId;
        // User labels in the sidebar belong to the active account only.
        if (accountId !== activeAccountId && !SYSTEM_TARGETS.has(targetLabel)) continue;
        if (accounts.find((a) => a.id === accountId)?.provider === "imap") {
          if (await applyImapDrop(accountId, threadId, targetLabel, dragData.sourceLabel)) {
            moved.push(threadId);
          }
          continue;
        }
        for (const labelId of change.addLabelIds) {
          await addThreadLabel(accountId, threadId, labelId);
        }
        for (const labelId of change.removeLabelIds) {
          await removeThreadLabel(accountId, threadId, labelId);
        }
        moved.push(threadId);
      }
      // Remove from current view
      removeThreads(moved);
    } catch (err) {
      console.error("Failed to move threads:", err);
    }
  };

  return (
    <DndContext
      sensors={sensors}
      onDragStart={handleDragStart}
      onDragEnd={handleDragEnd}
    >
      {children}
      <DragOverlay dropAnimation={null}>
        {dragData && (
          <div className="bg-accent text-white text-sm font-medium px-3 py-1.5 rounded-lg shadow-lg pointer-events-none">
            {dragData.threadIds.length === 1
              ? "1 conversation"
              : `${dragData.threadIds.length} conversations`}
          </div>
        )}
      </DragOverlay>
    </DndContext>
  );
}
