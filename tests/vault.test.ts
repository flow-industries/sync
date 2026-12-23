import { describe, expect, mock, test } from "bun:test";
import type { App } from "obsidian";

/** The parts of Obsidian's runtime `src/obsidian/vault.ts` uses; the npm package holds only types. */
class FileView {
  constructor(
    readonly file: { path: string },
    private readonly type: string,
  ) {}
  getViewType() {
    return this.type;
  }
}
class EditableFileView extends FileView {}
class MarkdownView extends EditableFileView {
  constructor(
    file: { path: string },
    private readonly text: string,
  ) {
    super(file, "markdown");
  }
  getViewData() {
    return this.text;
  }
}
void mock.module("obsidian", () => ({
  EditableFileView,
  MarkdownView,
  normalizePath: (path: string) => path,
  Platform: {},
}));
const { obsidianVault } = await import("../src/obsidian/vault");

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function obsidian(contents: Record<string, string>) {
  const files = new Map(
    Object.entries(contents).map(([path, text]) => [
      path,
      { path, bytes: encoder.encode(text) },
    ]),
  );
  type File = { path: string; bytes: Uint8Array };
  const views: unknown[] = [];
  const workspace = {
    activeEditor: null as unknown,
    iterateAllLeaves: (visit: (leaf: { view: unknown }) => void) => {
      for (const view of views) visit({ view });
    },
  };
  const app = {
    workspace,
    vault: {
      getFileByPath: (path: string) => files.get(path) ?? null,
      read: async (file: File) => decoder.decode(file.bytes),
      readBinary: async (file: File) => file.bytes.slice().buffer,
      modifyBinary: async (file: File, next: ArrayBuffer) => {
        file.bytes = new Uint8Array(next);
      },
      process: async (file: File, change: (text: string) => string) => {
        file.bytes = encoder.encode(change(decoder.decode(file.bytes)));
      },
    },
    fileManager: {
      trashFile: async (file: File) => void files.delete(file.path),
    },
  };
  return {
    vault: obsidianVault(app as unknown as App),
    views,
    workspace,
    text: (path: string) => {
      const file = files.get(path);
      return file && decoder.decode(file.bytes);
    },
  };
}
type Obsidian = ReturnType<typeof obsidian>;

/** Whether NOTE's change to `path` gets through, by every way one could: replaced as text, as bytes, or trashed. */
async function reaches(open: (o: Obsidian) => void, path: string) {
  const outcomes = [];
  for (const write of [
    (o: Obsidian) => o.vault.replace(path, "saved", "from NOTE"),
    (o: Obsidian) =>
      o.vault.overwrite(
        path,
        encoder.encode("saved"),
        encoder.encode("from NOTE"),
      ),
    (o: Obsidian) =>
      o.vault.trash(path).then(
        () => true,
        () => false,
      ),
  ]) {
    const o = obsidian({ [path]: "saved" });
    open(o);
    const held = await o.vault.editing(path);
    const wrote = await write(o);
    expect(wrote).toBe(!held);
    if (!wrote) expect(o.text(path)).toBe("saved");
    outcomes.push(wrote);
  }
  expect(new Set(outcomes).size).toBe(1);
  return outcomes[0];
}

describe("Obsidian's open views", () => {
  test("a file no view edits takes NOTE's change", async () => {
    expect(await reaches(() => {}, "Board.canvas")).toBe(true);
    expect(
      await reaches(
        ({ views }) =>
          views.push(new EditableFileView({ path: "Other.canvas" }, "canvas")),
        "Board.canvas",
      ),
    ).toBe(true);
  });

  test("an open canvas, or another plugin's editor, holds its file", async () => {
    for (const [path, type] of [
      ["Board.canvas", "canvas"],
      ["Tasks.md", "kanban"],
      ["Sheet.bin", "some-plugin"],
    ] as const)
      expect(
        await reaches(
          ({ views }) => views.push(new EditableFileView({ path }, type)),
          path,
        ),
      ).toBe(false);
  });

  test("views that only show a file, and side panes about it, hold nothing", async () => {
    for (const type of ["image", "pdf", "audio", "video"])
      expect(
        await reaches(
          ({ views }) =>
            views.push(new EditableFileView({ path: "a.png" }, type)),
          "a.png",
        ),
      ).toBe(true);
    expect(
      await reaches(
        ({ views }) => views.push(new FileView({ path: "A.md" }, "backlink")),
        "A.md",
      ),
    ).toBe(true);
  });

  test("a note open in a Markdown view is held only while its text isn't saved", async () => {
    const open =
      (text: string) =>
      ({ views }: Obsidian) =>
        views.push(new MarkdownView({ path: "A.md" }, text));
    expect(await reaches(open("saved"), "A.md")).toBe(true);
    expect(await reaches(open("saved, typing"), "A.md")).toBe(false);
  });

  test("other line endings in the editor don't read as typing", async () => {
    const o = obsidian({ "A.md": "one\r\ntwo" });
    o.views.push(new MarkdownView({ path: "A.md" }, "one\ntwo"));
    expect(await o.vault.editing("A.md")).toBe(false);
  });

  test("a note being edited inside a canvas card is held while its text isn't saved", async () => {
    const editing =
      (text: string) =>
      ({ workspace }: Obsidian) => {
        workspace.activeEditor = {
          file: { path: "A.md" },
          editor: { getValue: () => text },
        };
      };
    expect(await reaches(editing("saved"), "A.md")).toBe(true);
    expect(await reaches(editing("saved, typing"), "A.md")).toBe(false);
  });

  test("an attachment edited since it was read is never replaced", async () => {
    const o = obsidian({ "a.png": "edited" });
    expect(
      await o.vault.overwrite(
        "a.png",
        encoder.encode("saved"),
        encoder.encode("from NOTE"),
      ),
    ).toBe(false);
    expect(o.text("a.png")).toBe("edited");
  });
});
