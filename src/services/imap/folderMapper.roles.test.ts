import { describe, it, expect } from "vitest";
import { mapFolderToLabel, getSyncableFolders } from "./folderMapper";
import { createMockImapFolder } from "@/test/mocks";

describe("special-use roles vs. name guesses", () => {
  it("a folder merely named 'spam' does not steal SPAM from the real \\Junk folder", () => {
    const folders = getSyncableFolders([
      createMockImapFolder({ path: "Junk", raw_path: "Junk", name: "Junk", special_use: "\\Junk" }),
      createMockImapFolder({ path: "INBOX.spam", raw_path: "INBOX.spam", name: "spam", special_use: null }),
    ]);
    const labels = folders.map((f) => mapFolderToLabel(f).labelId);
    expect(labels).toEqual(["SPAM", "folder-INBOX.spam"]);
  });

  it("order does not matter (guess listed before the real folder)", () => {
    const folders = getSyncableFolders([
      createMockImapFolder({ path: "INBOX.spam", raw_path: "INBOX.spam", name: "spam", special_use: null }),
      createMockImapFolder({ path: "Junk", raw_path: "Junk", name: "Junk", special_use: "\\Junk" }),
    ]);
    expect(folders.map((f) => mapFolderToLabel(f).labelId)).toEqual(["folder-INBOX.spam", "SPAM"]);
  });

  it("still guesses by name when no folder advertises the role", () => {
    const folders = getSyncableFolders([
      createMockImapFolder({ path: "Spam", raw_path: "Spam", name: "Spam", special_use: null }),
      createMockImapFolder({ path: "Junk", raw_path: "Junk", name: "Junk", special_use: null }),
    ]);
    // first guess wins, the second becomes a user folder
    expect(folders.map((f) => mapFolderToLabel(f).labelId)).toEqual(["SPAM", "folder-Junk"]);
  });

  it("keeps INBOX detection by name", () => {
    const folders = getSyncableFolders([
      createMockImapFolder({ path: "INBOX", raw_path: "INBOX", name: "INBOX", special_use: null }),
    ]);
    expect(mapFolderToLabel(folders[0]!).labelId).toBe("INBOX");
  });
});
