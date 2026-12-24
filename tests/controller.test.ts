import { describe, expect, test } from "bun:test";
import {
  NoteError,
  SYNC_BLOCKED,
  SYNC_BUSY,
  SYNC_CONNECTION_FAILED,
  SYNC_HOST_SIZE,
  SYNC_PENDING,
  SYNC_QUOTA_REACHED,
  SYNC_RATE_LIMITED,
  SYNC_RECONNECT_REQUIRED,
  SYNC_TOO_LARGE,
  SYNC_UNDECIDED,
  SYNCED,
  type SyncListener,
} from "@flow-industries/seal";
import {
  type ControllerOptions,
  deviceName,
  KEPT,
  KEY_CHANGED,
  KEY_MISSING,
  LINK_ABANDONED,
  LOCKED_ELSEWHERE,
  messageOf,
  REMOVED,
  SyncController,
  UNLINKED_HERE_ONLY,
  UNVERIFIED_SYNC,
} from "../src/controller";
import { Custody, type SecretBackend } from "../src/custody";
import {
  ACCOUNT_CHANGED,
  actionNeeded,
  BUSY,
  CONFLICT,
  CONNECTION_FAILED,
  type DeviceCredentials,
  type DeviceOptions,
  type DeviceVault,
  followsRead,
  HOST_FULL,
  HOST_RATE,
  HOST_REFUSED,
  HOST_SIZE,
  HOST_UNAVAILABLE,
  LINK_ENDED,
  OUTDATED,
  RATE_LIMITED,
  REFUSED,
  RESTORED,
  SIGN_IN_AGAIN,
  statusWords,
  TOO_LARGE,
  UNAVAILABLE,
  UNDECIDED,
  UNREADABLE,
} from "../src/device";
import { sha256 } from "../src/hash";
import { isStale, MemoryIndexStore, MemoryRemote, MemoryVault } from "./fakes";

class Secrets implements SecretBackend {
  values = new Map<string, string>();
  get = (id: string) => this.values.get(id) ?? null;
  set = (id: string, value: string) => void this.values.set(id, value);
  delete = (id: string) => void this.values.delete(id);
}
const did = "did:plc:abcdefghijklmnopqrstuvwx";
const credentials = {
  accessToken: "fnd_a",
  refreshToken: "fndr_r",
  deviceId: "device",
  did,
  accessExpiresAt: 1,
};
const checkpoint = {
  vault: "vault",
  epoch: 1,
  pinned: {
    format: 4 as const,
    statement: "s",
    sequence: 1,
    admins: ["a"],
    recipients: ["a"],
  },
  trust: "handed" as const,
  runners: [],
};

/**
 * A device vault over `MemoryRemote` whose sync reads the vault once `pull`
 * lets it, and whose `stop()` settles once `stopping` does.
 */
function deviceVault(
  remote: MemoryRemote,
  stranded = false,
  stopping: Promise<void> = Promise.resolve(),
  hooks: { onDiscard?: () => Promise<void> } = {},
) {
  const listeners = new Set<SyncListener>();
  const state = {
    stopped: false,
    pull: true,
    syncs: 0,
    unreadable: 0,
    discarded: 0,
    restoredAt: undefined as number | undefined,
    undecided: [] as string[],
    kept: 0,
    /** What its syncs publish when they read the vault. */
    status: SYNCED as Parameters<SyncListener>[0],
    /** A status from one of the device's own syncs, as its schedule runs them. */
    emit: (status: Parameters<SyncListener>[0]) => {
      for (const listener of listeners) void listener(status);
    },
  };
  const vault = {
    read: () => remote.read().then((view) => ({ ...view, folders: [] })),
    saveNote: (note, options) => remote.saveNote(note, options),
    listAttachments: async () =>
      (await remote.listAttachments()).map((item) => ({
        ...item,
        mime: "application/octet-stream",
        size: 0,
      })),
    readAttachment: (id) => remote.readAttachment(id),
    saveAttachment: (attachment, options) =>
      remote.saveAttachment(attachment, options),
    rename: (id, path, base, options) => remote.rename(id, path, base, options),
    remove: (id, base) => remote.remove(id, base),
    compose: async () => ({ selectedId: "" }),
    sync: async () => {
      state.syncs++;
      for (const listener of listeners)
        await listener(state.pull ? state.status : SYNC_PENDING);
      return { read: state.pull, unreadable: state.unreadable };
    },
    unreadable: () => state.unreadable,
    restoredAt: () => state.restoredAt,
    undecided: () => [...state.undecided],
    keepBoth: async () => {
      state.kept++;
      return { read: true, unreadable: 0 };
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    refusalDetail: () => undefined,
    subscribeChanges: () => () => {},
    subscribeTrustLoss: () => () => {},
    stop: () => {
      state.stopped = true;
      return stopping;
    },
    ...(stranded && {
      stranded: {
        count: null,
        download: async () => new Blob(),
        discard: async () => {
          state.discarded++;
          await hooks.onDiscard?.();
        },
      },
    }),
  } as DeviceVault;
  return { vault, state };
}

async function harness(
  options: {
    opened?: Promise<void>;
    stranded?: boolean;
    held?: boolean;
    confirmed?: boolean;
    /** Starts with nothing linked. */
    unlinked?: boolean;
    linkDevice?: ControllerOptions["device"]["linkDevice"];
    hold?: ControllerOptions["hold"];
    /** What ending the device's tokens at NOTE does. */
    unlink?: () => Promise<void>;
    onOpen?: (options: DeviceOptions) => void;
    stopping?: Promise<void>;
  } = {},
) {
  const secrets = new Secrets();
  const custody = new Custody(secrets, "0123456789abcdef");
  custody.saveSeed(new Uint8Array(32).fill(1));
  await custody.credentials.write(credentials);
  await custody.checkpoints.write(checkpoint);
  if (options.confirmed ?? true) custody.confirmAccount({ did });
  if (options.unlinked) custody.wipe();
  const local = new MemoryVault();
  const remote = new MemoryRemote();
  const index = new MemoryIndexStore();
  const indexAtDiscard: MemoryIndexStore["stored"][] = [];
  const device = deviceVault(remote, options.stranded, options.stopping, {
    onDiscard: async () => {
      indexAtDiscard.push(structuredClone(index.stored));
      throw new Error("The old database is still in use.");
    },
  });
  const forgotten: string[] = [];
  const notices: string[] = [];
  const ended: (DeviceCredentials | null)[] = [];
  const opens = { count: 0 };
  const controllerOptions: ControllerOptions = {
    custody,
    device: {
      createDeviceSeed: () => new Uint8Array(32).fill(2),
      linkDevice: options.linkDevice ?? (() => new Promise(() => {})),
      openDeviceVault: async (_seed, deviceOptions) => {
        opens.count++;
        await options.opened;
        options.onOpen?.(deviceOptions);
        return device.vault;
      },
      unlinkDevice: async (unlinked) => {
        ended.push(await unlinked.credentials.read());
        await options.unlink?.();
      },
      locked: "Locked",
      followsRead,
      stale: isStale,
    },
    host: "https://note.example",
    fetch: async () => new Response(null, { status: 404 }),
    local,
    configDir: ".obsidian",
    updatesLinks: () => true,
    indexFor: () => index,
    forgetIndexes: async () => {
      index.stored = null;
    },
    hold: options.hold ?? (async () => (options.held ? null : () => {})),
    forgetDevice: async (seed) => {
      forgotten.push(`seed ${seed[0]}`);
    },
    confirmDeletions: async () => true,
    onChange: () => {},
    onTrustLoss: () => {},
    notify: (message) => notices.push(message),
  };
  const controller = new SyncController(controllerOptions);
  return {
    controller,
    custody,
    secrets,
    local,
    remote,
    index,
    indexAtDiscard,
    device,
    forgotten,
    notices,
    ended,
    opens,
  };
}

describe("controller", () => {
  test("plans nothing until a sync since it opened read the vault, as one offline doesn't", async () => {
    const h = await harness();
    h.device.state.pull = false;
    h.local.put("Here.md", "local");
    await h.controller.start();
    await h.controller.syncNow();
    expect(h.remote.items.size).toBe(0);
    h.device.state.pull = true;
    await h.controller.syncNow();
    expect(h.remote.text("Here.md")).toBe("local");
    h.controller.close();
  });

  test("an unconfirmed link stays unconfirmed across a restart", async () => {
    const h = await harness({ confirmed: false });
    h.local.put("Here.md", "local");
    await h.controller.start();
    expect(h.controller.phase.kind).toBe("confirm");
    await h.controller.syncNow();
    expect(h.remote.items.size).toBe(0);
  });

  test("a vault closed or unlinked while it opens never opens", async () => {
    for (const interrupt of ["close", "unlink"] as const) {
      const opened = Promise.withResolvers<void>();
      const h = await harness({ opened: opened.promise });
      h.local.put("Here.md", "local");
      const starting = h.controller.start();
      await Bun.sleep(0);
      // Unlink deletes the device's databases only once the open it interrupted settled and stopped.
      const interrupting =
        interrupt === "close" ? h.controller.close() : h.controller.unlink();
      opened.resolve();
      await interrupting;
      await starting;
      await Bun.sleep(5);
      expect(h.controller.phase.kind).not.toBe("open");
      expect(h.device.state.stopped).toBe(true);
      expect(h.remote.items.size).toBe(0);
      if (interrupt === "unlink") {
        expect(h.controller.phase.kind).toBe("unlinked");
        expect(h.custody.seed()).toBeNull();
      }
    }
  });

  test("a link started over a stored link is refused, and the stored link stays", async () => {
    const h = await harness({ confirmed: false });
    const restarting = h.controller.start();
    const linking = h.controller
      .link("Obsidian", new AbortController().signal)
      .then(
        () => "linked",
        (error: Error) => error.message,
      );
    await restarting;
    expect(
      await Promise.race([linking, Bun.sleep(500).then(() => "linking")]),
    ).toMatch(/still linked/u);
    expect(h.controller.phase.kind).toBe("confirm");
    expect(h.custody.seed()).not.toBeNull();
    expect(h.forgotten).toEqual([]);
  });

  test("a second window of the same vault doesn't open a second transport", async () => {
    const h = await harness({ held: true });
    await h.controller.start();
    expect(h.controller.phase).toEqual({
      kind: "stopped",
      message: LOCKED_ELSEWHERE,
    });
    expect(h.device.state.stopped).toBe(false);
  });

  test("unlinking forgets the device's databases, by its seed, and the sync index", async () => {
    const h = await harness();
    await h.controller.start();
    await h.controller.syncNow();
    h.index.stored = {
      epoch: 1,
      entries: [
        {
          id: "a",
          path: "A.md",
          revision: "r",
          digest: "d",
          hash: "h",
          mtime: 1,
          size: 1,
        },
      ],
    };
    await h.controller.unlink();
    expect(h.forgotten).toEqual(["seed 1"]);
    expect(h.index.stored).toBeNull();
    expect(h.secrets.values.has("flow-note-0123456789abcdef-tokens")).toBe(
      false,
    );
  });

  test("edits a key rotation stranded are kept as conflict copies, not overwritten", async () => {
    const h = await harness({ stranded: true });
    const edit = "edit the rotation stranded";
    h.local.put("A.md", edit);
    h.remote.put("a", "A.md", "NOTE's older text");
    // The index counts the edit as synced: it reached the device's outbox before the rotation.
    const [file] = await h.local.list();
    h.index.stored = {
      epoch: 1,
      entries: [
        {
          id: "a",
          path: "A.md",
          revision: "gone",
          digest: "gone",
          hash: await sha256(edit),
          mtime: file?.mtime ?? 0,
          size: file?.size ?? 0,
        },
      ],
    };
    await h.controller.start();
    await h.controller.syncNow();
    expect(h.notices).toEqual([KEY_CHANGED]);
    expect(h.local.text("A.md")).toBe("NOTE's older text");
    const copy = [...h.local.files.keys()].find((path) =>
      path.startsWith("A conflict "),
    );
    expect(h.local.text(copy ?? "")).toBe("edit the rotation stranded");
    // The device's copy goes only once the index that forgets the old base is saved.
    expect(h.device.state.discarded).toBe(1);
    expect(h.indexAtDiscard[0]?.entries).toMatchObject([
      { id: "a", hash: "", revision: "" },
    ]);
    h.controller.close();
  });

  test("a deletion held back by unreadable items goes through once the device's own sync reads them", async () => {
    const h = await harness();
    for (const name of ["A", "B"]) h.remote.put(name, `${name}.md`, name);
    await h.controller.start();
    await h.controller.syncNow();
    h.device.state.unreadable = 1;
    await h.remote.remove("A");
    await h.controller.syncNow();
    expect(h.controller.lastRound?.unreadable).toBe(1);
    expect(h.local.trashed).toEqual([]);
    h.device.state.unreadable = 0;
    h.device.state.emit(SYNCED);
    await Bun.sleep(700);
    expect(h.local.trashed).toEqual(["A.md"]);
    h.controller.close();
  });

  test("an index from an older key than the pin found at opening is never trusted", async () => {
    for (const epoch of [0, 1]) {
      const h = await harness();
      const edit = "an edit that may never have left";
      h.local.put("A.md", edit);
      h.remote.put("a", "A.md", "NOTE's text");
      const [file] = await h.local.list();
      const entry = {
        id: "a",
        path: "A.md",
        revision: "gone",
        digest: "gone",
        hash: await sha256(edit),
        mtime: file?.mtime ?? 0,
        size: file?.size ?? 0,
      };
      h.index.stored = { epoch, entries: [entry] };
      h.device.state.pull = false;
      await h.controller.start();
      await Bun.sleep(5);
      // Written before any read, so an open that ends here still leaves it untrusted.
      expect(h.index.stored).toEqual({
        epoch: 1,
        entries: [
          epoch === 1
            ? entry
            : {
                ...entry,
                hash: "",
                revision: "",
                digest: "",
                mtime: 0,
                size: 0,
              },
        ],
      });
      expect(h.notices).toEqual(epoch === 1 ? [] : [KEY_CHANGED]);
      h.device.state.pull = true;
      await h.controller.syncNow();
      const texts = [...h.local.files.keys()].map((path) => h.local.text(path));
      // At the same epoch the index is right that the edit was synced, so NOTE's text is newer.
      expect(texts.sort()).toEqual(
        epoch === 1 ? ["NOTE's text"] : ["NOTE's text", edit],
      );
      h.controller.close();
    }
  });

  test("a link whose key went missing stops with Unlink as the way out", async () => {
    const h = await harness({ confirmed: false });
    h.secrets.values.delete("flow-note-0123456789abcdef-seed");
    await h.controller.start();
    expect(h.controller.phase).toEqual({
      kind: "stopped",
      message: KEY_MISSING,
    });
    expect(h.controller.stored()).toBe(true);
    await h.controller.unlink();
    expect(h.controller.phase.kind).toBe("unlinked");
    expect(h.controller.stored()).toBe(false);
  });

  test("while the vault is unread, it syncs once and then follows the device's own schedule", async () => {
    const h = await harness();
    h.device.state.pull = false;
    h.local.put("Here.md", "local");
    await h.controller.start();
    await Bun.sleep(10);
    expect(h.device.state.syncs).toBe(1);
    // The device's own retries, refused or backing off, start nothing here.
    h.device.state.emit(SYNC_PENDING);
    await Bun.sleep(10);
    expect(h.device.state.syncs).toBe(1);
    // One of them goes through: a sync of ours learns it read the vault, and the round runs.
    h.device.state.pull = true;
    h.device.state.emit(SYNCED);
    await Bun.sleep(10);
    expect(h.remote.text("Here.md")).toBe("local");
    h.controller.close();
  });

  test("a vault whose uploads stay refused starts syncing once the device's own syncs read it", async () => {
    const h = await harness();
    h.device.state.pull = false;
    h.local.put("Typed.md", "typed here");
    await h.controller.start();
    await Bun.sleep(10);
    expect(h.device.state.syncs).toBe(1);
    // A full quota: the device's syncs now read the vault, but publish only the refusal's backoff.
    const quota = `${SYNC_QUOTA_REACHED} · Next sync 12:00` as const;
    h.device.state.pull = true;
    h.device.state.status = quota;
    h.device.state.emit(quota);
    await Bun.sleep(10);
    expect(h.remote.text("Typed.md")).toBe("typed here");
    h.controller.close();
    expect(followsRead(SYNC_PENDING)).toBe(false);
    // Nor can a read that never got an answer, or a blocked one.
    expect(followsRead(SYNC_CONNECTION_FAILED)).toBe(false);
    expect(followsRead(SYNC_BUSY)).toBe(false);
    expect(followsRead(SYNC_BLOCKED)).toBe(false);
    // Only a save needs the person's sign-in, or meets a limit.
    expect(followsRead(SYNC_RECONNECT_REQUIRED)).toBe(true);
    for (const refusal of [SYNC_TOO_LARGE, SYNC_HOST_SIZE, SYNC_RATE_LIMITED])
      expect(followsRead(`${refusal} · Next sync 12:00`)).toBe(true);
  });

  test("a refusal stops an open in words, never a code, and says the changes are kept", async () => {
    for (const [code, status, words] of [
      ["CONNECTION_LOST", 0, CONNECTION_FAILED],
      ["UPLOAD_INCOMPLETE", 408, CONNECTION_FAILED],
      ["INVALID_RESPONSE", 502, UNREADABLE],
      ["PDS_UNAVAILABLE", 503, HOST_UNAVAILABLE],
      ["UNAVAILABLE", 502, UNAVAILABLE],
      ["UPLOAD_BUSY", 429, BUSY],
      ["RATE_LIMITED", 429, `${RATE_LIMITED} Try again later.`],
      ["SIGN_IN_REQUIRED", 401, SIGN_IN_AGAIN],
      ["RECONNECT_REQUIRED", 403, SIGN_IN_AGAIN],
      ["ACCOUNT_CHANGED", 409, ACCOUNT_CHANGED],
      ["CONFLICT", 409, CONFLICT],
      ["TOO_LARGE", 413, TOO_LARGE],
      ["PROVIDER_LIMIT", 413, HOST_REFUSED],
      ["INVALID_GRANT", 400, LINK_ENDED],
      ["EXPIRED_TOKEN", 400, LINK_ENDED],
      ["DEVICE_NOT_FOUND", 404, LINK_ENDED],
      ["INVALID_BODY", 400, OUTDATED],
      ["PROOF_INVALID", 400, OUTDATED],
      ["ACCESS_CHANGE_FORBIDDEN", 403, OUTDATED],
      ["ORIGIN_DENIED", 403, REFUSED],
      ["A_CODE_FROM_A_NEWER_NOTE", 400, REFUSED],
      ["toString", 400, REFUSED],
    ] as const) {
      const refusal = new NoteError(code, status);
      const h = await harness({
        onOpen: () => {
          throw refusal;
        },
      });
      h.local.put("Here.md", "local");
      await h.controller.start();
      const stopped = `${words} ${KEPT}`;
      expect(h.controller.phase).toEqual({ kind: "stopped", message: stopped });
      expect(h.notices).toEqual([`Syncing stopped. ${stopped}`]);
      expect(h.local.text("Here.md")).toBe("local");
      expect(h.custody.seed()).not.toBeNull();
      // A link has no changes in play, so the link modal's words leave that out.
      expect(messageOf(refusal)).toBe(words);
      expect(messageOf(refusal)).not.toContain(code);
    }
    expect(messageOf(new Error(LOCKED_ELSEWHERE))).toBe(LOCKED_ELSEWHERE);
    expect(messageOf("plain")).toBe("plain");
  });

  test("a limit says which one it is, and when to try again", () => {
    const limit = (reason: "size" | "quota" | "rate", retryAfter?: number) =>
      messageOf(new NoteError("PROVIDER_LIMIT", 413, { reason, retryAfter }));
    expect(limit("size")).toBe(HOST_SIZE);
    expect(limit("quota")).toBe(HOST_FULL);
    expect(limit("rate")).toBe(`${HOST_RATE} Try again later.`);
    expect(limit("rate", 20)).toBe(`${HOST_RATE} Try again in a minute.`);
    expect(
      messageOf(new NoteError("RATE_LIMITED", 429, { retryAfter: 600 })),
    ).toBe(`${RATE_LIMITED} Try again in 10 minutes.`);
  });

  test("the status bar reads what the device retries as a wait, and passes every other status through", () => {
    expect(statusWords(SYNC_CONNECTION_FAILED)).toBe(
      "Connection failed; changes are kept and sync resumes once it's back",
    );
    expect(statusWords(SYNC_BUSY)).toBe("Syncing again in a moment");
    expect(statusWords(SYNC_BLOCKED)).toMatch(/changes are kept/u);
    expect(statusWords(SYNC_RECONNECT_REQUIRED)).toMatch(/sign in again/u);
    for (const status of [
      SYNCED,
      SYNC_PENDING,
      `${SYNC_RATE_LIMITED} · Next sync 12:00`,
    ])
      expect(statusWords(status)).toBe(status);
  });

  test("a status that needs the person is said once, and again only after a sync went through", async () => {
    const h = await harness();
    await h.controller.start();
    await h.controller.syncNow();
    const said = `${SIGN_IN_AGAIN} ${KEPT}`;
    for (const status of [
      SYNC_RECONNECT_REQUIRED,
      SYNC_CONNECTION_FAILED,
    ] as const)
      for (let time = 0; time < 2; time++) h.device.state.emit(status);
    h.device.state.emit(SYNC_RECONNECT_REQUIRED);
    expect(h.notices).toEqual([said]);
    expect(h.controller.phase).toEqual({
      kind: "open",
      status: SYNC_RECONNECT_REQUIRED,
    });
    h.device.state.emit(SYNCED);
    h.device.state.emit(SYNC_RECONNECT_REQUIRED);
    expect(h.notices).toEqual([said, said]);
    h.controller.close();
    for (const [refusal, action] of [
      [SYNC_QUOTA_REACHED, HOST_FULL],
      [SYNC_HOST_SIZE, HOST_SIZE],
      [SYNC_TOO_LARGE, TOO_LARGE],
      [SYNC_RATE_LIMITED, undefined],
    ] as const) {
      const needed = actionNeeded(`${refusal} · Next sync 12:00`);
      if (action) expect(needed).toContain(action);
      else expect(needed).toBeUndefined();
    }
  });

  test("putting newer files back is told once each time it happens", async () => {
    const h = await harness();
    await h.controller.start();
    await h.controller.syncNow();
    for (const at of [1, 1, 2]) {
      h.device.state.restoredAt = at;
      h.device.state.emit(SYNCED);
    }
    expect(h.notices).toEqual([RESTORED, RESTORED]);
    h.controller.close();
  });

  test("files the device can't decide about are named by where they are here, and counted when they have no file", async () => {
    const h = await harness();
    h.remote.put("a", "A.md", "text");
    await h.controller.start();
    await h.controller.syncNow();
    expect(h.controller.undecided()).toEqual({ ids: [], paths: [] });
    h.device.state.undecided = ["a", "a folder"];
    for (let time = 0; time < 2; time++) h.device.state.emit(SYNC_UNDECIDED);
    expect(h.controller.undecided()).toEqual({
      ids: ["a", "a folder"],
      paths: ["A.md"],
    });
    expect(h.notices).toEqual([`${UNDECIDED} ${KEPT}`]);
    // Only the files the person was shown: another one waiting by now is shown first.
    await h.controller.keepBoth(["a"]);
    expect(h.device.state.kept).toBe(0);
    await h.controller.keepBoth(["a folder", "a"]);
    expect(h.device.state.kept).toBe(1);
    h.controller.close();
  });

  test("a vault that locks again right after it reopened stops instead of looping", async () => {
    const h = await harness();
    h.local.put("Here.md", "local");
    await h.controller.start();
    await h.controller.syncNow();
    const lock = async () => {
      h.device.state.emit("Locked" as never);
      await Bun.sleep(10);
    };
    // One lock opens again, and a sync that goes through forgets it.
    await lock();
    expect(h.controller.phase.kind).toBe("open");
    expect(h.opens.count).toBe(2);
    h.device.state.status = SYNC_BLOCKED;
    await lock();
    expect(h.opens.count).toBe(3);
    await lock();
    expect(h.controller.phase).toEqual({
      kind: "stopped",
      message: `${UNVERIFIED_SYNC} ${KEPT}`,
    });
    expect(h.opens.count).toBe(3);
    expect(h.local.text("Here.md")).toBe("local");
    expect(h.local.trashed).toEqual([]);
    expect(h.custody.seed()).not.toBeNull();
    // Retry opens it again.
    h.device.state.status = SYNCED;
    await h.controller.syncNow();
    expect(h.controller.phase.kind).toBe("open");
    h.controller.close();
  });

  test("a lock from before the vault finished opening still opens it again", async () => {
    const h = await harness();
    const { vault } = h.device;
    const subscribe = vault.subscribe.bind(vault);
    let locked = true;
    vault.subscribe = (listener) => {
      // The device repeats its last status to whoever subscribes.
      if (locked) void listener("Locked" as never);
      locked = false;
      return subscribe(listener);
    };
    await h.controller.start();
    await Bun.sleep(10);
    expect(h.opens.count).toBe(2);
    expect(h.controller.phase).toEqual({ kind: "open", status: SYNCED });
    h.controller.close();
  });

  test("a round's writes wait for the device's own schedule, so typing never uploads each pause", async () => {
    const h = await harness();
    await h.controller.start();
    await Bun.sleep(10);
    const { syncs } = h.device.state;
    h.local.put("Typed.md", "typed");
    h.controller.localChanged();
    await Bun.sleep(1_600);
    expect(h.remote.text("Typed.md")).toBe("typed");
    expect(h.device.state.syncs).toBe(syncs);
    h.controller.close();
  });

  test("unlinking ends the device's tokens at NOTE, and says so when NOTE can't be told", async () => {
    const h = await harness();
    h.local.put("Here.md", "local");
    await h.controller.start();
    await h.controller.unlink();
    expect(h.ended).toEqual([credentials]);
    expect(h.notices).toEqual([]);
    const offline = await harness({
      unlink: async () => {
        throw new NoteError("CONNECTION_LOST", 0);
      },
    });
    await offline.controller.start();
    await offline.controller.unlink();
    expect(offline.notices).toEqual([UNLINKED_HERE_ONLY]);
    expect(offline.controller.phase.kind).toBe("unlinked");
    expect(offline.custody.seed()).toBeNull();
    expect(h.local.text("Here.md")).toBe("local");
  });

  test("a link that fails after NOTE handed out tokens ends them and says to check Access", async () => {
    const h = await harness({
      unlinked: true,
      linkDevice: async (_seed, { credentials: store }) => {
        await store.write(credentials);
        throw new Error("Linking was cancelled.");
      },
    });
    const failure = await h.controller
      .link("Obsidian", new AbortController().signal)
      .catch(messageOf);
    expect(failure).toBe("Linking was cancelled.");
    expect(h.ended).toEqual([credentials]);
    expect(h.notices).toEqual([LINK_ABANDONED]);
    expect(h.controller.phase.kind).toBe("unlinked");
    expect(h.controller.stored()).toBe(false);
  });

  test("a link that can't be verified ends its tokens and is told once", async () => {
    const h = await harness({
      unlinked: true,
      linkDevice: async (_seed, options) => {
        await options.credentials.write(credentials);
        await options.onRemoved?.("unverified");
        throw new Error("unverified");
      },
    });
    await h.controller
      .link("Obsidian", new AbortController().signal)
      .catch(messageOf);
    expect(h.ended).toEqual([credentials]);
    expect(h.notices).toEqual([REMOVED.unverified]);
    expect(h.controller.phase.kind).toBe("removed");
    expect(h.controller.stored()).toBe(false);
  });

  test("a link that fails before any token has nothing to end", async () => {
    const h = await harness({
      unlinked: true,
      linkDevice: async () => {
        throw new Error("declined");
      },
    });
    await h.controller
      .link("Obsidian", new AbortController().signal)
      .catch(messageOf);
    expect(h.ended).toEqual([]);
    expect(h.notices).toEqual([]);
  });

  test("a device name is cut to what NOTE accepts", () => {
    expect(deviceName("  Ana's Mac  ")).toBe("Ana's Mac");
    expect(deviceName("Work\nMac")).toBe("Work Mac");
    expect(deviceName("\u202eMac\u200b")).toBe("Mac");
    expect(deviceName(" \u200b ")).toBe("Obsidian");
    expect(deviceName("a".repeat(65))).toBe("a".repeat(64));
    expect(deviceName(`${"a".repeat(63)}\u{1f600}`)).toBe("a".repeat(63));
  });

  test("tokens for another account than the confirmed one sync nothing until the person confirms it", async () => {
    const h = await harness();
    h.local.put("Private.md", "for the first account only");
    h.remote.put("theirs", "Theirs.md", "another account's note");
    const other = "did:plc:zyxwvutsrqponmlkjihgfedc";
    await h.custody.credentials.write({ ...credentials, did: other });
    await h.controller.start();
    await h.controller.syncNow();
    expect(h.controller.phase).toEqual({
      kind: "confirm",
      account: { did: other },
    });
    expect(h.opens.count).toBe(0);
    expect(h.remote.byPath("Private.md")).toBeUndefined();
    expect([...h.local.files.keys()]).toEqual(["Private.md"]);
    expect(h.local.trashed).toEqual([]);
  });

  test("a close while the vault still opens keeps the lock until that open settles and stops", async () => {
    const opened = Promise.withResolvers<void>();
    let held = false;
    const h = await harness({
      opened: opened.promise,
      hold: async () => {
        held = true;
        return () => {
          held = false;
        };
      },
    });
    const starting = h.controller.start();
    await Bun.sleep(5);
    h.controller.close();
    await Bun.sleep(50);
    expect(held).toBe(true);
    opened.resolve();
    await starting;
    await Bun.sleep(5);
    expect(h.device.state.stopped).toBe(true);
    expect(held).toBe(false);
  });

  test("a stop or a removal is told once in a notice, since mobile has no status bar", async () => {
    const h = await harness({ held: true });
    await h.controller.start();
    await h.controller.syncNow();
    expect(h.notices).toEqual([`Syncing stopped. ${LOCKED_ELSEWHERE}`]);

    let removed: DeviceOptions["onRemoved"];
    const r = await harness({
      onOpen: (options) => {
        removed = (reason) => options.onRemoved?.(reason) ?? Promise.resolve();
      },
    });
    await r.controller.start();
    await removed?.("removed");
    expect(r.controller.phase.kind).toBe("removed");
    expect(r.notices).toEqual([REMOVED.removed]);
  });

  test("a reopen waits until the closed device stopped, a token refresh it sent included", async () => {
    const refreshed = Promise.withResolvers<void>();
    let opens = 0;
    let held = false;
    const h = await harness({
      stopping: refreshed.promise,
      hold: async () => {
        if (held) return null;
        held = true;
        return () => {
          held = false;
        };
      },
      onOpen: () => {
        opens++;
      },
    });
    await h.controller.start();
    h.controller.close();
    const reopening = h.controller.start();
    await Bun.sleep(100);
    expect(opens).toBe(1);
    expect(h.controller.phase.kind).not.toBe("stopped");
    refreshed.resolve();
    await reopening;
    expect(opens).toBe(2);
    expect(h.controller.phase.kind).toBe("open");
    h.controller.close();
  });
});

/** A device vault over `remote`; `beforeSave` can hold a save open mid-round. */
function deviceOver(
  remote: MemoryRemote,
  hooks: { beforeSave?: () => Promise<void> } = {},
) {
  const listeners = new Set<SyncListener>();
  return {
    read: () => remote.read().then((view) => ({ ...view, folders: [] })),
    saveNote: async (note, options) => {
      await hooks.beforeSave?.();
      return remote.saveNote(note, options);
    },
    listAttachments: async () =>
      (await remote.listAttachments()).map((item) => ({
        ...item,
        mime: "application/octet-stream",
        size: 0,
      })),
    readAttachment: (id) => remote.readAttachment(id),
    saveAttachment: (attachment, options) =>
      remote.saveAttachment(attachment, options),
    rename: (id, path, base, options) => remote.rename(id, path, base, options),
    remove: (id, base) => remote.remove(id, base),
    compose: async () => ({ selectedId: "" }),
    sync: async () => {
      for (const listener of listeners) await listener("Synced");
      return { read: true, unreadable: 0 };
    },
    unreadable: () => 0,
    restoredAt: () => undefined,
    undecided: () => [],
    keepBoth: async () => ({ read: true, unreadable: 0 }),
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    refusalDetail: () => undefined,
    subscribeChanges: () => () => {},
    subscribeTrustLoss: () => () => {},
    stop: async () => {},
  } as DeviceVault;
}

/**
 * A linked, confirmed vault whose opens answer from `opens` in turn, and
 * whose next link is device 2. Indexes are named by whatever the controller
 * passes, as the plugin names their databases.
 */
function linkedVault(local: MemoryVault, opens: (() => DeviceVault)[]) {
  const secrets = new Secrets();
  const custody = new Custody(secrets, "0123456789abcdef");
  const credentialsOf = (deviceId: string) => ({ ...credentials, deviceId });
  custody.saveSeed(new Uint8Array(32).fill(1));
  void custody.credentials.write(credentialsOf("device-1"));
  void custody.checkpoints.write(checkpoint);
  custody.confirmAccount({ did });
  const indexes = new Map<string, MemoryIndexStore>();
  const controller = new SyncController({
    custody,
    device: {
      createDeviceSeed: () => new Uint8Array(32).fill(2),
      linkDevice: async (_seed, options) => {
        await options.credentials.write(credentialsOf("device-2"));
        await options.checkpoints.write(checkpoint);
        return checkpoint;
      },
      openDeviceVault: async () => {
        const open = opens.shift();
        if (!open) throw new Error("No more opens");
        return open();
      },
      unlinkDevice: async () => {},
      locked: "Locked",
      followsRead,
      stale: isStale,
    },
    host: "https://note.example",
    fetch: async () => new Response(null, { status: 404 }),
    local,
    configDir: ".obsidian",
    updatesLinks: () => true,
    indexFor: (...key: unknown[]) => {
      const name = JSON.stringify(key);
      const index = indexes.get(name) ?? new MemoryIndexStore();
      indexes.set(name, index);
      return index;
    },
    forgetIndexes: async () => indexes.clear(),
    hold: async () => () => {},
    forgetDevice: async () => {},
    confirmDeletions: async () => true,
    onChange: () => {},
    onTrustLoss: () => {},
    notify: () => {},
  });
  return { controller, secrets, indexes };
}

describe("controller: linking again", () => {
  for (const way of ["over a stopped link", "after the secrets were lost"])
    test(`${way} never plans against the old device's index, so edits that never left it survive`, async () => {
      const local = new MemoryVault();
      // NOTE on the PDS, and device 1's own database, whose writes never got uploaded.
      const server = new MemoryRemote();
      const outbox = new MemoryRemote();
      server.put("a", "A.md", "v1");
      outbox.put("a", "A.md", "v1");
      local.put("A.md", "v1");
      const offline = () => {
        throw new Error("Failed to fetch");
      };
      const { controller, secrets } = linkedVault(
        local,
        way === "over a stopped link"
          ? [() => deviceOver(outbox), offline, () => deviceOver(server)]
          : [() => deviceOver(outbox), () => deviceOver(server)],
      );
      await controller.start();
      await controller.syncNow();
      local.put("A.md", "v2, typed offline");
      local.put("New.md", "a new note, typed offline");
      await controller.syncNow();
      expect(outbox.text("A.md")).toBe("v2, typed offline");
      expect(server.text("A.md")).toBe("v1");
      controller.close();

      if (way === "over a stopped link") {
        await controller.start();
        expect(controller.phase.kind).toBe("stopped");
      } else {
        secrets.values.clear();
        await controller.start();
        expect(controller.phase.kind).toBe("unlinked");
      }
      const signal = new AbortController().signal;
      // Settings offer only Retry and Unlink on a stopped link; the person unlinks, then links.
      await controller
        .link("Obsidian", signal)
        .catch(() =>
          controller.unlink().then(() => controller.link("Obsidian", signal)),
        );
      await controller.confirm();
      await controller.syncNow();
      await Bun.sleep(5);
      controller.close();

      const texts = [...local.files.keys()].map((path) => local.text(path));
      expect(texts).toContain("v2, typed offline");
      expect(texts).toContain("a new note, typed offline");
      expect(local.trashed).toEqual([]);
      expect(server.text("New.md")).toBe("a new note, typed offline");
    });

  test("an unlink during a round's write leaves no sync index behind", async () => {
    const local = new MemoryVault();
    const remote = new MemoryRemote();
    let release = () => {};
    let blocked = false;
    const { controller, indexes } = linkedVault(local, [
      () =>
        deviceOver(remote, {
          beforeSave: () =>
            blocked
              ? new Promise<void>((resolve) => {
                  release = resolve;
                })
              : Promise.resolve(),
        }),
    ]);
    local.put("Old.md", "synced before");
    await controller.start();
    await controller.syncNow();
    expect(indexes.size).toBe(1);
    local.put("A.md", "a");
    blocked = true;
    const syncing = controller.syncNow();
    await Bun.sleep(5);
    await controller.unlink();
    release();
    await syncing;
    await Bun.sleep(5);
    expect(controller.phase.kind).toBe("unlinked");
    expect([...indexes.values()].filter((index) => index.stored)).toEqual([]);
  });
});
