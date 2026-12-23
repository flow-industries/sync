import { afterEach, describe, expect, test } from "bun:test";
import {
  SYNC_CONNECTION_FAILED,
  SYNC_OLDER_COPY,
  SYNC_RECONNECT_REQUIRED,
  SYNC_UNDECIDED,
} from "@flow-industries/seal";
import * as kit from "@flow-industries/seal/internal/testing/kit";
import {
  type AdminBrowser,
  adminBrowser,
  approveLink,
  dropDevices,
  type FakeNote,
  fakeNote,
  memoryStore,
  openAdminVault,
  TEST_DID,
  TEST_HOST,
} from "@flow-industries/seal/testing";
import { KEPT, KEY_CHANGED, REMOVED, SyncController } from "../src/controller";
import { Custody, type SecretBackend } from "../src/custody";
import {
  CONNECTION_FAILED,
  createDeviceSeed,
  type DeviceCheckpoint,
  type DeviceCredentials,
  deleteDeviceStorage,
  followsRead,
  isStaleWrite,
  type LinkPrompt,
  linkDevice,
  type NoteFetch,
  OLDER_COPY,
  openDeviceVault,
  RESTORED,
  SIGN_IN_AGAIN,
  SYNC_LOCKED,
  SYNCED,
  statusWords,
  type TrustLoss,
  UNDECIDED,
  unlinkDevice,
} from "../src/device";
import { type Deletions, SyncEngine } from "../src/engine";
import { MemoryIndex, MemoryIndexStore, MemoryVault } from "./fakes";
import { rekey } from "./rekey";
import { startOver } from "./start-over";

/**
 * Two Obsidian vaults linked as two devices of one NOTE notepad, syncing
 * through the device client against seal's in-memory NOTE server and account host. Each
 * device keeps its own local database; the vaults take turns so each step's
 * order is fixed.
 */
class Secrets implements SecretBackend {
  values = new Map<string, string>();
  get = (id: string) => this.values.get(id) ?? null;
  set = (id: string, value: string) => void this.values.set(id, value);
  delete = (id: string) => void this.values.delete(id);
}

function obsidian(note: FakeNote, name: string) {
  const local = new MemoryVault();
  /** Obsidian's "Automatically update internal links". */
  const links = { updated: true };
  const secrets = new Secrets();
  const custody = new Custody(secrets, `${name}0000000000`);
  const indexes = new Map<string, MemoryIndexStore>();
  const prompts: LinkPrompt[] = [];
  const losses: TrustLoss[] = [];
  const notices: string[] = [];
  /** Every mass deletion a round asked to confirm; each is approved, so a planned deletion would run. */
  const asked: Deletions[] = [];
  /** While down, no request gets an answer; `answer` stands in for one server's answer, so a test can refuse or garble it. */
  const network: {
    down: boolean;
    answer?: (
      url: URL,
      init: RequestInit,
    ) => Response | Promise<Response> | undefined;
  } = { down: false };
  const controller: SyncController = new SyncController({
    custody,
    device: {
      createDeviceSeed,
      linkDevice,
      openDeviceVault,
      unlinkDevice,
      locked: SYNC_LOCKED,
      followsRead,
      stale: isStaleWrite,
    },
    host: TEST_HOST,
    fetch: (url, init) =>
      network.down
        ? Promise.reject(new TypeError("Failed to fetch"))
        : Promise.resolve(
            network.answer?.(new URL(url), init) ?? note.fetch(url, init),
          ),
    local,
    configDir: ".obsidian",
    updatesLinks: () => links.updated,
    indexFor: (key) => {
      const name = JSON.stringify(key);
      const index = indexes.get(name) ?? new MemoryIndexStore();
      indexes.set(name, index);
      return index;
    },
    forgetIndexes: async () => indexes.clear(),
    hold: async () => () => {},
    forgetDevice: deleteDeviceStorage,
    confirmDeletions: async (deletions) => {
      asked.push(deletions);
      return true;
    },
    onChange: () => {
      if (controller?.phase.kind === "linking" && controller.phase.prompt)
        prompts.push(controller.phase.prompt);
    },
    onTrustLoss: (loss) => losses.push(loss),
    notify: (message) => notices.push(message),
  });
  /** Opens this vault's link, lets `work` run, then closes it for the other vault's turn. */
  async function turn(work: () => Promise<void> = async () => {}) {
    await controller.start();
    expect(controller.phase.kind).toBe("open");
    await controller.syncNow();
    await work();
    await controller.syncNow();
    controller.close();
  }
  return {
    local,
    links,
    indexes,
    secrets,
    custody,
    controller,
    prompts,
    losses,
    notices,
    asked,
    network,
    turn,
  };
}
type Obsidian = ReturnType<typeof obsidian>;

async function link(
  admin: AdminBrowser | ((prompt: LinkPrompt) => Promise<void>),
  vault: Obsidian,
) {
  vault.prompts.length = 0;
  const linking = vault.controller.link(
    "Obsidian on test",
    new AbortController().signal,
  );
  while (!vault.prompts.length)
    await new Promise((resolve) => setTimeout(resolve, 10));
  const [prompt] = vault.prompts;
  if (!prompt) throw new Error("No prompt");
  expect(prompt.linkPage).toBe(`${TEST_HOST}/link?code=BCDF-GHJK`);
  expect(prompt.pairingCode).toMatch(
    /^[0-9A-HJKMNP-TV-Z]{4} [0-9A-HJKMNP-TV-Z]{4}$/,
  );
  await (typeof admin === "function"
    ? admin(prompt)
    : approveLink(admin, prompt));
  return linking;
}

/** The vault's phase once it stopped as removed, or the one it is stuck in. */
async function removal(vault: Obsidian) {
  for (
    let wait = 0;
    vault.controller.phase.kind !== "removed" && wait < 100;
    wait++
  )
    await Bun.sleep(50);
  return vault.controller.phase;
}

const opened: Obsidian[] = [];
afterEach(() => {
  for (const vault of opened.splice(0)) vault.controller.close();
});

describe("two Obsidian vaults synced through NOTE", () => {
  test("link, confirm the account, sync both ways, rename, resolve a conflict, and stop on revocation", async () => {
    const note = fakeNote();
    const admin = await adminBrowser(note);
    const a = obsidian(note, "aaaaaa");
    const b = obsidian(note, "bbbbbb");
    opened.push(a, b);

    a.local.put("Inbox/First.md", "# Written in vault A");
    a.local.put("Code.mdx", "export const x = 1\n\n<Never runs here />");
    const photo = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
    a.local.put("img/photo.png", photo);
    const account = await link(admin, a);
    expect(account.did).toBe(TEST_DID);
    expect(a.controller.phase.kind).toBe("confirm");
    // Linked but unconfirmed: a restart still asks, and nothing has synced.
    await a.controller.start();
    expect(a.controller.phase.kind).toBe("confirm");
    expect(a.custody.account()).toBeNull();
    await a.controller.confirm();
    expect(a.custody.account()).toEqual({ did: TEST_DID });
    await a.controller.syncNow();
    a.controller.close();

    await link(admin, b);
    await b.controller.confirm();
    await b.controller.syncNow();
    b.controller.close();
    expect(b.local.text("Inbox/First.md")).toBe("# Written in vault A");
    expect(b.local.text("Code.mdx")).toBe(
      "export const x = 1\n\n<Never runs here />",
    );
    expect(b.local.files.get("img/photo.png")?.body).toEqual(photo);

    // A note written in NOTE itself, signed by the passkey, reaches both vaults.
    const web = await openAdminVault(admin);
    await web.sync();
    await web.save({
      id: crypto.randomUUID(),
      path: "From NOTE.md",
      source: "# Written in NOTE",
      kind: "md",
    });
    await web.sync();
    web.lock();
    await a.turn();
    expect(a.local.text("From NOTE.md")).toBe("# Written in NOTE");

    await b.turn(async () => {
      b.local.put("Inbox/First.md", "# Edited in vault B");
      b.local.put("From B.md", "new in B");
    });
    await a.turn();
    expect(a.local.text("Inbox/First.md")).toBe("# Edited in vault B");
    expect(a.local.text("From B.md")).toBe("new in B");

    await a.turn(async () => {
      await a.local.move("From B.md", "Archive/From B.md");
      a.controller.renamed("From B.md", "Archive/From B.md");
    });
    await b.turn();
    expect(b.local.text("From B.md")).toBeUndefined();
    expect(b.local.text("Archive/From B.md")).toBe("new in B");

    await a.turn(async () => a.local.put("Inbox/First.md", "A's edit"));
    b.local.put("Inbox/First.md", "B's edit");
    await b.turn();
    await a.turn();
    for (const vault of [a, b]) {
      expect(vault.local.text("Inbox/First.md")).toBe("A's edit");
      const copies = [...vault.local.files.keys()].filter((path) =>
        /^Inbox\/First conflict [0-9a-f]{8}\.md$/u.test(path),
      );
      expect(copies.length).toBe(1);
      expect(vault.local.text(copies[0] ?? "")).toBe("B's edit");
    }
    expect(note.violations).toEqual([]);

    // Only its tokens end: the first save finds out, and the vault stops there.
    note.revokeAll();
    a.local.put("After.md", "never leaves");
    await a.controller.start();
    await a.controller.syncNow();
    expect(await removal(a)).toEqual({
      kind: "removed",
      message: REMOVED.revoked,
    });
    expect(a.custody.seed()).toBeNull();
    expect(await a.custody.credentials.read()).toBeNull();
    expect(a.local.text("After.md")).toBe("never leaves");
    expect(a.local.trashed).toEqual([]);
    await a.controller.syncNow();
    expect(a.controller.phase.kind).toBe("removed");

    const databases = async () =>
      (await indexedDB.databases()).filter((db) =>
        db.name?.startsWith("flow-note:"),
      ).length;
    const before = await databases();
    await b.controller.unlink();
    expect(b.controller.phase.kind).toBe("unlinked");
    expect(await databases()).toBeLessThan(before);
    expect(b.secrets.values.has("flow-note-bbbbbb0000000000-seed")).toBe(false);
    expect(b.secrets.values.has("flow-note-bbbbbb0000000000-tokens")).toBe(
      false,
    );
  }, 120_000);

  test("a vault removed under Access while syncing stops and wipes its keys, keeping its files", async () => {
    const note = fakeNote();
    const admin = await adminBrowser(note);
    const a = obsidian(note, "cccccc");
    opened.push(a);
    a.local.put("Kept.md", "synced before removal");
    await link(admin, a);
    await a.controller.confirm();
    await a.controller.syncNow();
    expect(a.controller.phase.kind).toBe("open");

    await dropDevices(admin);
    a.local.put("Late.md", "written after removal");
    await a.controller.syncNow();
    for (
      let wait = 0;
      a.controller.phase.kind !== "removed" && wait < 100;
      wait++
    )
      await new Promise((resolve) => setTimeout(resolve, 50));
    expect(a.controller.phase).toEqual({
      kind: "removed",
      message: REMOVED.removed,
    });
    expect(a.custody.seed()).toBeNull();
    expect(await a.custody.credentials.read()).toBeNull();
    expect(await a.custody.checkpoints.read()).not.toBeNull();
    expect(a.local.text("Kept.md")).toBe("synced before removal");
    expect(a.local.text("Late.md")).toBe("written after removal");
    const web = await openAdminVault(admin);
    await web.sync();
    expect((await web.read()).notes.map((item) => item.path)).toEqual([
      "Kept.md",
    ]);
    web.lock();
    expect(note.violations).toEqual([]);
  }, 60_000);

  test("a failed connection reads as a wait, never a code, and syncs once it's back", async () => {
    const note = fakeNote();
    const admin = await adminBrowser(note);
    const a = obsidian(note, "dddddd");
    opened.push(a);
    a.local.put("Before.md", "synced first");
    await link(admin, a);
    await a.controller.confirm();
    await a.controller.syncNow();

    // Open: the device's own sync can't reach NOTE, keeps the edit and says it will retry.
    a.network.down = true;
    a.local.put("Open.md", "written while open");
    await a.controller.syncNow();
    expect(a.controller.phase).toEqual({
      kind: "open",
      status: SYNC_CONNECTION_FAILED,
    });
    a.controller.close();

    // Closed: an open that can't reach anything stops in words.
    a.local.put("Closed.md", "written while closed");
    await a.controller.start();
    expect(a.controller.phase).toEqual({
      kind: "stopped",
      message: `${CONNECTION_FAILED} ${KEPT}`,
    });
    expect(a.notices).toEqual([
      `Syncing stopped. ${CONNECTION_FAILED} ${KEPT}`,
    ]);

    a.network.down = false;
    await a.controller.syncNow();
    expect(a.controller.phase.kind).toBe("open");
    await a.controller.syncNow();
    const web = await openAdminVault(admin);
    await web.sync();
    expect((await web.read()).notes.map((item) => item.path).sort()).toEqual([
      "Before.md",
      "Closed.md",
      "Open.md",
    ]);
    web.lock();
    expect(note.violations).toEqual([]);
  }, 60_000);

  test("an edit that reaches the device mid-round becomes a conflict copy, never overwritten", async () => {
    const note = fakeNote();
    const admin = await adminBrowser(note);
    const seed = createDeviceSeed();
    const options = {
      host: TEST_HOST,
      fetch: ((url, init) => note.fetch(url, init)) satisfies NoteFetch,
      credentials: memoryStore<DeviceCredentials>(),
      checkpoints: memoryStore<DeviceCheckpoint>(),
    };
    const prompt = Promise.withResolvers<LinkPrompt>();
    const linking = linkDevice(seed, {
      ...options,
      label: "Obsidian on test",
      onPrompt: prompt.resolve,
    });
    await approveLink(admin, await prompt.promise);
    await linking;
    const device = await openDeviceVault(seed, options);
    const web = await openAdminVault(admin);
    try {
      const local = new MemoryVault();
      const index = new MemoryIndex();
      local.put("Plan.md", "first");
      const engine = new SyncEngine({
        local,
        remote: device,
        index,
        configDir: ".obsidian",
        stale: isStaleWrite,
      });
      await engine.load();
      await engine.run();
      await device.sync();

      // NOTE's edit lands in the device's copy after the round has read it, but before it pushes.
      local.put("Plan.md", "edited here");
      let interleave = true;
      const remote: typeof device = {
        ...device,
        read: async () => {
          const view = await device.read();
          if (interleave) {
            interleave = false;
            await web.sync();
            const plan = (await web.read()).notes.find(
              (item) => item.path === "Plan.md",
            );
            if (!plan) throw new Error("Missing Plan.md");
            await web.save({ ...plan, source: "edited in NOTE" });
            await web.sync();
            await device.sync();
          }
          return view;
        },
      };
      const racing = new SyncEngine({
        local,
        remote,
        index,
        configDir: ".obsidian",
        stale: isStaleWrite,
      });
      await racing.load();
      await racing.run();
      const copy = [...local.files.keys()].find((path) =>
        path.startsWith("Plan conflict "),
      );
      expect(local.text("Plan.md")).toBe("edited in NOTE");
      expect(local.text(copy ?? "")).toBe("edited here");
      await device.sync();
      await web.sync();
      const sources = new Map(
        (await web.read()).notes.map((item) => [item.path, item.source]),
      );
      expect(sources.get("Plan.md")).toBe("edited in NOTE");
      expect(sources.get(copy ?? "")).toBe("edited here");
    } finally {
      web.lock();
      await device.stop();
    }
  }, 60_000);
});

/**
 * Whatever NOTE or the account's host answers, the files here stay as they
 * are: a refusal, an empty or garbled answer and another account's all leave
 * edits queued, and syncing goes on once the answers are right again.
 */
describe("answers that must never touch a file here", () => {
  const files = { "Kept.md": "synced", "Other.md": "synced too" };
  async function syncing(name: string) {
    const note = fakeNote();
    const admin = await adminBrowser(note);
    const vault = obsidian(note, name);
    opened.push(vault);
    for (const [path, text] of Object.entries(files))
      vault.local.put(path, text);
    await link(admin, vault);
    await vault.controller.confirm();
    await vault.controller.syncNow();
    expect(vault.controller.phase).toEqual({ kind: "open", status: SYNCED });
    vault.local.put("Late.md", "written meanwhile");
    return { note, admin, vault };
  }
  type Syncing = Awaited<ReturnType<typeof syncing>>;
  const kept = ({ vault }: Syncing) => {
    expect(
      Object.fromEntries(
        [...vault.local.files.keys()].map((path) => [
          path,
          vault.local.text(path),
        ]),
      ),
    ).toEqual({ ...files, "Late.md": "written meanwhile" });
    expect(vault.local.trashed).toEqual([]);
    expect(vault.asked).toEqual([]);
  };
  /** The answers are right again: the next sync sends what waited, over whatever stop came before. */
  async function resumes(linked: Syncing) {
    const { admin, note, vault } = linked;
    vault.network.answer = undefined;
    await vault.controller.syncNow();
    await vault.controller.syncNow();
    expect(vault.controller.phase).toEqual({ kind: "open", status: SYNCED });
    kept(linked);
    const web = await openAdminVault(admin);
    await web.sync();
    expect((await web.read()).notes.map((item) => item.path).sort()).toEqual([
      "Kept.md",
      "Late.md",
      "Other.md",
    ]);
    web.lock();
    expect(note.violations).toEqual([]);
  }

  test("a save refused for any reason keeps the edit queued and says why", async () => {
    const linked = await syncing("a0a0a0");
    const { vault } = linked;
    for (const [status, body, words] of [
      [400, { code: "INVALID_BODY" }, /tries again/u],
      [403, { code: "ACCESS_CHANGE_FORBIDDEN" }, /tries again/u],
      [408, { code: "UPLOAD_INCOMPLETE" }, /Connection failed/u],
      // From here "sign in again" stands, whatever else fails, until the account's host answers a save.
      [403, { code: "RECONNECT_REQUIRED" }, /sign in again/u],
      [503, { code: "PDS_UNAVAILABLE" }, /sign in again/u],
      [409, { code: "ACCOUNT_CHANGED" }, /sign in again/u],
      [413, { code: "PROVIDER_LIMIT", reason: "quota" }, /full/u],
      [413, { code: "PROVIDER_LIMIT", reason: "size" }, /refuses files/u],
      [429, { code: "PROVIDER_LIMIT", reason: "rate" }, /limiting uploads/u],
      [429, { code: "UPLOAD_BUSY" }, /in a moment/u],
      [429, { code: "RATE_LIMITED" }, /limiting uploads/u],
      [503, { code: "PDS_UNAVAILABLE" }, /tries again/u],
      [500, "<html>a proxy's error page</html>", /tries again/u],
    ] as const) {
      vault.network.answer = (url) =>
        url.pathname.startsWith("/api/vault/")
          ? Response.json(body, { status })
          : undefined;
      await vault.controller.syncNow();
      const { phase } = vault.controller;
      if (phase.kind !== "open") throw new Error(JSON.stringify(phase));
      expect(statusWords(phase.status)).toMatch(words);
      kept(linked);
    }
    await resumes(linked);
  }, 60_000);

  test("permission that ended at the account waits for a sign-in, then syncs on", async () => {
    const linked = await syncing("b0b0b0");
    const { note, vault } = linked;
    note.setConnected(false);
    await vault.controller.syncNow();
    await vault.controller.syncNow();
    expect(vault.controller.phase).toEqual({
      kind: "open",
      status: SYNC_RECONNECT_REQUIRED,
    });
    expect(vault.notices).toEqual([`${SIGN_IN_AGAIN} ${KEPT}`]);
    kept(linked);
    note.setConnected(true);
    await resumes(linked);
  }, 60_000);

  const uri = `at://${TEST_DID}/industries.flow.note.vault/vault`;
  const garbled: [string, () => Response][] = [
    [
      "no notepad at all",
      () => Response.json({ error: "RecordNotFound" }, { status: 400 }),
    ],
    ["an empty object", () => Response.json({})],
    ["an empty body", () => new Response("")],
    ["a page of HTML", () => new Response("<html>Sign in to Wi-Fi</html>")],
    [
      "a record with nothing in it",
      () => Response.json({ uri, cid: "cid-0", value: {} }),
    ],
    [
      "another account's record",
      () =>
        Response.json({
          uri: uri.replace(TEST_DID, "did:plc:someoneelse"),
          cid: "cid-0",
          value: {},
        }),
    ],
    [
      "a paused account",
      () => Response.json({ error: "RepoDeactivated" }, { status: 400 }),
    ],
  ];
  test.each(garbled)(
    "%s where the notepad was leaves every file, running or closed",
    async (_, answer) => {
      const linked = await syncing("c0c0c0");
      const { vault } = linked;
      vault.network.answer = (url) =>
        url.pathname === "/xrpc/com.atproto.repo.getRecord"
          ? answer()
          : undefined;
      await vault.controller.syncNow();
      await Bun.sleep(100);
      await vault.controller.syncNow();
      kept(linked);
      vault.controller.close();
      await vault.controller.start();
      expect(vault.controller.phase.kind).toBe("stopped");
      kept(linked);
      // It isn't a removal: the link stays, and Retry works once the notepad is back.
      expect(vault.custody.seed()).not.toBeNull();
      await resumes(linked);
    },
    60_000,
  );

  test("tokens that turn out to be another account's stop the vault", async () => {
    const linked = await syncing("d0d0d0");
    const { note, vault } = linked;
    vault.controller.close();
    const credentials = await vault.custody.credentials.read();
    if (!credentials) throw new Error("Not linked");
    await vault.custody.credentials.write({
      ...credentials,
      accessExpiresAt: 0,
    });
    vault.network.answer = (url) =>
      url.pathname === "/api/devices/refresh"
        ? Response.json({
            accessToken: "fnd_other",
            refreshToken: "fndr_other",
            expiresIn: 900,
            deviceId: "other",
            did: "did:plc:someoneelse",
          })
        : undefined;
    await vault.controller.start();
    expect(vault.controller.phase).toEqual({
      kind: "removed",
      message: REMOVED.revoked,
    });
    kept(linked);
    expect(note.violations).toEqual([]);
  }, 60_000);

  test("unlinking ends the device's tokens at NOTE and keeps the files", async () => {
    const linked = await syncing("e0e0e0");
    const { note, vault } = linked;
    const credentials = await vault.custody.credentials.read();
    await vault.controller.unlink();
    expect(vault.controller.phase).toEqual({ kind: "unlinked" });
    expect(vault.notices).toEqual([]);
    kept(linked);
    const refused = await note.fetch(`${TEST_HOST}/api/vault/record`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${credentials?.accessToken}` },
      body: "{}",
    });
    expect(refused.status).toBe(401);
  }, 60_000);
});

/**
 * With "Automatically update internal links" on, Obsidian rewrites a third
 * note's links for the new names, and the plugin pushes that edit before the
 * renames. Those renames skip NOTE's link repair: repairing again would
 * re-target the links in a chain or a swap. A rename Obsidian didn't see, or
 * made with link updates off, has NOTE repair them instead.
 */
describe("links in another note across renames made in Obsidian", () => {
  async function linkedWith(files: Record<string, string>) {
    const note = fakeNote();
    const admin = await adminBrowser(note);
    const vault = obsidian(note, "dddddd");
    opened.push(vault);
    for (const [path, text] of Object.entries(files))
      vault.local.put(path, text);
    await link(admin, vault);
    await vault.controller.confirm();
    await vault.controller.syncNow();
    return vault;
  }
  const linkedWithIndex = () =>
    linkedWith({
      "Alpha.md": "alpha",
      "Beta.md": "beta",
      "Index.md": "first [[Alpha]] then [[Beta]]",
    });
  /** Renames as Obsidian does, rewriting Index.md's links after each one. */
  async function rename(
    vault: Obsidian,
    from: string,
    to: string,
    index: string,
  ) {
    await vault.local.move(from, to);
    vault.controller.renamed(from, to);
    vault.local.put("Index.md", index);
  }
  async function settle(vault: Obsidian) {
    for (let round = 0; round < 3; round++) await vault.controller.syncNow();
    await Bun.sleep(20);
    await vault.controller.syncNow();
  }

  test("a rename Obsidian didn't see has NOTE repair them", async () => {
    const vault = await linkedWith({
      "Alpha.md": "alpha",
      "Index.md": "see [[Alpha]]",
    });
    // Made in the file manager, or while Obsidian was closed: no rename event, no link updates.
    await vault.local.move("Alpha.md", "Zeta.md");
    await settle(vault);
    expect(vault.local.text("Zeta.md")).toBe("alpha");
    expect(vault.local.text("Index.md")).toMatch(/^see \[\[\/?Zeta\]\]$/u);
  }, 60_000);

  test("a rename with Obsidian's link updates off has NOTE repair them", async () => {
    const vault = await linkedWith({
      "Alpha.md": "alpha",
      "Index.md": "see [[Alpha]]",
    });
    vault.links.updated = false;
    await vault.local.move("Alpha.md", "Zeta.md");
    vault.controller.renamed("Alpha.md", "Zeta.md");
    await settle(vault);
    expect(vault.local.text("Index.md")).toMatch(/^see \[\[\/?Zeta\]\]$/u);
  }, 60_000);

  test("an MDX note's links, which Obsidian never updates, follow a rename it made", async () => {
    const vault = await linkedWith({
      "Alpha.md": "alpha",
      "Index.mdx": "see [[Alpha]]",
    });
    await vault.local.move("Alpha.md", "Zeta.md");
    vault.controller.renamed("Alpha.md", "Zeta.md");
    await settle(vault);
    expect(vault.local.text("Index.mdx")).toMatch(/^see \[\[\/?Zeta\]\]$/u);
  }, 60_000);

  test("a single rename keeps them on the right notes", async () => {
    const vault = await linkedWithIndex();
    await rename(vault, "Alpha.md", "Zeta.md", "first [[Zeta]] then [[Beta]]");
    await settle(vault);
    expect(vault.local.text("Zeta.md")).toBe("alpha");
    expect(vault.local.text("Index.md")).toBe("first [[Zeta]] then [[Beta]]");
  }, 60_000);

  test("a chain keeps them on the right notes", async () => {
    const vault = await linkedWithIndex();
    await rename(
      vault,
      "Beta.md",
      "Gamma.md",
      "first [[Alpha]] then [[Gamma]]",
    );
    await rename(vault, "Alpha.md", "Beta.md", "first [[Beta]] then [[Gamma]]");
    await settle(vault);
    expect(vault.local.text("Beta.md")).toBe("alpha");
    expect(vault.local.text("Gamma.md")).toBe("beta");
    expect(vault.local.text("Index.md")).toBe("first [[Beta]] then [[Gamma]]");
  }, 60_000);

  test("a swap keeps them on the right notes", async () => {
    const vault = await linkedWithIndex();
    await rename(vault, "Alpha.md", "tmp.md", "first [[tmp]] then [[Beta]]");
    await rename(vault, "Beta.md", "Alpha.md", "first [[tmp]] then [[Alpha]]");
    await rename(vault, "tmp.md", "Beta.md", "first [[Beta]] then [[Alpha]]");
    await settle(vault);
    expect(vault.local.text("Beta.md")).toBe("alpha");
    expect(vault.local.text("Alpha.md")).toBe("beta");
    expect(vault.local.text("Index.md")).toBe("first [[Beta]] then [[Alpha]]");
  }, 60_000);
});

/**
 * Removing any other device gives the notepad a new key, and this device a
 * fresh local database: an edit that only reached the old one is left there.
 * The index must not count it as synced, however the opens after that end.
 */
describe("an edit still waiting when the notepad's key changed", () => {
  const typed = "typed here, never sent";
  async function waiting(name: string) {
    const note = kit.fakeNote();
    const admin = await kit.adminBrowser(note);
    const vault = obsidian(note, name);
    opened.push(vault);
    vault.local.put("Plan.md", "old text");
    vault.local.put("Quiet.md", "never edited");
    await link((prompt) => kit.approveLink(admin, prompt), vault);
    await vault.controller.confirm();
    await vault.controller.syncNow();
    note.setConnected(false);
    vault.local.put("Plan.md", typed);
    await vault.controller.syncNow();
    vault.controller.close();
    await rekey(admin);
    note.setConnected(true);
    return vault;
  }
  async function expectKept(vault: Obsidian) {
    await vault.controller.start();
    await vault.controller.syncNow();
    await vault.controller.syncNow();
    expect(vault.controller.phase).toEqual({ kind: "open", status: SYNCED });
    const files = [...vault.local.files.keys()].map((path) => [
      path.replace(/ conflict [0-9a-f]{8}/u, " conflict"),
      vault.local.text(path),
    ]);
    expect(Object.fromEntries(files)).toEqual({
      "Plan.md": "old text",
      "Plan conflict.md": typed,
      "Quiet.md": "never edited",
    });
    expect(files.length).toBe(3);
    expect(vault.local.trashed).toEqual([]);
    expect(vault.notices).toContain(KEY_CHANGED);
    // The old key's edits are discarded once kept, so later opens leave the files alone and say nothing.
    vault.controller.close();
    vault.notices.length = 0;
    await vault.controller.start();
    await vault.controller.syncNow();
    expect(vault.notices).toEqual([]);
    expect(vault.local.files.size).toBe(3);
  }

  test("is kept as a conflict copy", async () => {
    await expectKept(await waiting("a1a1a1"));
  }, 60_000);

  test("is kept when the first open under the new key never reads the notepad", async () => {
    const vault = await waiting("b1b1b1");
    vault.network.answer = (url) =>
      url.pathname.endsWith("getBlob")
        ? Promise.reject(new TypeError("Failed to fetch"))
        : undefined;
    for (let open = 0; open < 2; open++) {
      await vault.controller.start();
      await vault.controller.syncNow();
      expect(vault.local.text("Plan.md")).toBe(typed);
      vault.controller.close();
    }
    vault.network.answer = undefined;
    await expectKept(vault);
  }, 60_000);

  test("is kept when that open ends as soon as it saved the new key's pin", async () => {
    const vault = await waiting("c1c1c1");
    const { set } = vault.secrets;
    let pins = 0;
    vault.secrets.set = (id, value) => {
      set(id, value);
      if (!id.endsWith("-pin")) return;
      pins++;
      vault.controller.close();
    };
    await vault.controller.start();
    expect(pins).toBe(1);
    expect(vault.controller.phase.kind).not.toBe("open");
    vault.secrets.set = set;
    await expectKept(vault);
  }, 60_000);
});

describe("a file deleted for good in NOTE", () => {
  async function synced(name: string) {
    const note = kit.fakeNote();
    const admin = await kit.adminBrowser(note);
    const vault = obsidian(note, name);
    opened.push(vault);
    vault.local.put("Gone.md", "synced");
    vault.local.put("gone.png", new Uint8Array([1]));
    vault.local.put("Kept.md", "stays");
    await link((prompt) => kit.approveLink(admin, prompt), vault);
    await vault.controller.confirm();
    await vault.controller.syncNow();
    expect(vault.controller.phase).toEqual({ kind: "open", status: SYNCED });
    /** Deletes both files in NOTE, runs `trashed` while they are in its trash, then empties it. */
    const deleteForGood = async (
      trashed: () => Promise<void> = async () => {},
    ) => {
      const web = await kit.openAdminVault(admin);
      await web.sync();
      const ids = [...vault.indexes.values()]
        .flatMap(({ stored }) => stored?.entries ?? [])
        .filter(({ path }) => path !== "Kept.md")
        .map(({ id }) => id);
      expect(ids).toHaveLength(2);
      for (const id of ids) await web.remove(id);
      await web.sync();
      await trashed();
      await web.sync();
      for (const id of ids) await web.permanentRemove(id);
      await web.sync();
      web.lock();
    };
    /** What NOTE holds, as a vault linked now receives it. */
    const inNote = async () => {
      const fresh = obsidian(note, `${name.slice(0, 5)}f`);
      opened.push(fresh);
      await link((prompt) => kit.approveLink(admin, prompt), fresh);
      await fresh.controller.confirm();
      await fresh.controller.syncNow();
      return [...fresh.local.files.keys()].sort();
    };
    return { note, vault, deleteForGood, inNote };
  }

  for (const [when, name, closed] of [
    ["while the plugin runs", "a9a9a9", false],
    ["while Obsidian is closed", "b9b9b9", true],
  ] as const)
    test(`${when} goes to the trash here and is never sent back`, async () => {
      const { vault, deleteForGood, inNote } = await synced(name);
      if (closed) vault.controller.close();
      await deleteForGood();
      if (closed) await vault.controller.start();
      for (let round = 0; round < 3; round++) await vault.controller.syncNow();
      expect([...vault.local.files.keys()]).toEqual(["Kept.md"]);
      expect(vault.local.trashed.sort()).toEqual(["Gone.md", "gone.png"]);
      expect(await inNote()).toEqual(["Kept.md"]);
      expect(vault.controller.phase).toEqual({ kind: "open", status: SYNCED });
    }, 60_000);

  test("already in the trash here, stays there", async () => {
    const { vault, deleteForGood, inNote } = await synced("c9c9c9");
    await deleteForGood(async () => {
      await vault.controller.syncNow();
      expect([...vault.local.files.keys()]).toEqual(["Kept.md"]);
    });
    for (let round = 0; round < 3; round++) await vault.controller.syncNow();
    expect([...vault.local.files.keys()]).toEqual(["Kept.md"]);
    expect(await inNote()).toEqual(["Kept.md"]);
  }, 60_000);

  test("keeps an edit made here that never reached NOTE", async () => {
    for (const [name, queued] of [
      ["d9d9d9", true],
      ["e9e9e9", false],
    ] as const) {
      const { note, vault, deleteForGood, inNote } = await synced(name);
      if (queued) {
        note.setConnected(false);
        vault.local.put("Gone.md", "edited, never sent");
        await vault.controller.syncNow();
        vault.controller.close();
        note.setConnected(true);
      } else {
        vault.controller.close();
        vault.local.put("Gone.md", "edited, never sent");
      }
      await deleteForGood();
      await vault.controller.start();
      for (let round = 0; round < 3; round++) await vault.controller.syncNow();
      const paths = [...vault.local.files.keys()].sort();
      expect(paths.map((path) => vault.local.text(path)).sort()).toEqual([
        "edited, never sent",
        "stays",
      ]);
      expect(await inNote()).toEqual(paths);
    }
  }, 60_000);
});

describe("an account host that returns an older copy", () => {
  /** Puts an earlier record back, as a host restored from a backup would. */
  const restore = (note: FakeNote, backup: unknown) =>
    void Object.assign(
      (note as kit.FakeNote).record() ?? {},
      structuredClone(backup),
    );
  async function edited(name: string, files: Record<string, Uint8Array> = {}) {
    const note = kit.fakeNote();
    const admin = await kit.adminBrowser(note);
    const a = obsidian(note, `${name}a`);
    const b = obsidian(note, `${name}b`);
    opened.push(a, b);
    a.local.put("Plan.md", "first");
    for (const [path, body] of Object.entries(files)) a.local.put(path, body);
    for (const vault of [a, b]) {
      await link((prompt) => kit.approveLink(admin, prompt), vault);
      await vault.controller.confirm();
      await vault.controller.syncNow();
      vault.controller.close();
    }
    const backup = structuredClone(note.record());
    await a.turn(async () => {
      for (const text of ["second", "third", "fourth"]) {
        a.local.put("Plan.md", text);
        a.local.put("Later.md", "written after the backup");
        await a.controller.syncNow();
      }
    });
    return { note, admin, a, b, backup };
  }
  const texts = (vault: Obsidian) =>
    [...vault.local.files.keys()].map((path) => vault.local.text(path)).sort();

  test("changes no file here, gets the newer versions back and is told once", async () => {
    const { note, a, b, backup } = await edited("a7a7a");
    const before = structuredClone([...a.local.files]);
    restore(note, backup);
    await a.turn();
    expect([...a.local.files]).toEqual(before);
    expect(a.local.trashed).toEqual([]);
    expect(a.asked).toEqual([]);
    expect(a.notices).toEqual([RESTORED]);
    expect(a.controller.phase).toEqual({ kind: "open", status: SYNCED });
    await b.turn();
    expect(texts(b)).toEqual(["fourth", "written after the backup"]);
  }, 60_000);

  test("holds a file it can't place until the person keeps both, and syncs the rest", async () => {
    const { note, a, b, backup } = await edited("b7b7b");
    restore(note, backup);
    await b.turn(async () => {
      b.local.put("Plan.md", "written on the older copy");
      await b.controller.syncNow();
    });
    await a.controller.start();
    await a.controller.syncNow();
    a.local.put("New.md", "still syncs");
    await a.controller.syncNow();
    expect(a.controller.phase).toEqual({
      kind: "open",
      status: SYNC_UNDECIDED,
    });
    const { ids, paths } = a.controller.undecided();
    expect(paths).toEqual(["Plan.md"]);
    expect(a.notices.filter((said) => said.startsWith(UNDECIDED))).toHaveLength(
      1,
    );
    expect(a.local.text("Plan.md")).toBe("fourth");
    expect(a.local.files.size).toBe(3);
    await a.controller.keepBoth(ids);
    await a.controller.syncNow();
    expect(a.controller.phase).toEqual({ kind: "open", status: SYNCED });
    expect(a.controller.undecided().ids).toEqual([]);
    expect(a.local.text("Plan.md")).toBe("fourth");
    const both = [
      "fourth",
      "still syncs",
      "written after the backup",
      "written on the older copy",
    ];
    expect(texts(a)).toEqual(both);
    expect(a.local.trashed).toEqual([]);
    a.controller.close();
    await b.turn();
    expect(texts(b)).toEqual(both);
    expect(b.local.trashed).toEqual([]);
  }, 60_000);

  test("keeps this vault's version as a copy when another device's goes on past it", async () => {
    const { note, a, b, backup } = await edited("d7d7d");
    restore(note, backup);
    const write = async (...edits: string[]) => {
      for (const text of edits) {
        b.local.put("Plan.md", text);
        await b.controller.syncNow();
      }
    };
    await b.turn(() => write("one on the older copy"));
    await a.turn();
    expect(a.controller.phase.kind).toBe("open");
    expect(a.local.text("Plan.md")).toBe("fourth");
    await b.turn(() => write("two", "three", "four", "five", "newest there"));
    await a.turn();
    await a.turn();
    expect(a.local.text("Plan.md")).toBe("newest there");
    expect(texts(a)).toEqual([
      "fourth",
      "newest there",
      "written after the backup",
    ]);
    expect(a.local.trashed).toEqual([]);
    expect(a.controller.phase).toEqual({ kind: "open", status: SYNCED });
  }, 60_000);

  test("keeps the extension of an attachment kept twice, so Obsidian still opens it", async () => {
    const { note, a, b, backup } = await edited("a8a8a", {
      "img/pic.png": new Uint8Array([1]),
    });
    await a.turn(async () => {
      for (const byte of [2, 3, 4]) {
        a.local.put("img/pic.png", new Uint8Array([byte]));
        await a.controller.syncNow();
      }
    });
    restore(note, backup);
    await b.turn(async () => {
      b.local.put("img/pic.png", new Uint8Array([9]));
      await b.controller.syncNow();
    });
    await a.controller.start();
    await a.controller.syncNow();
    const { ids, paths } = a.controller.undecided();
    expect(paths).toEqual(["img/pic.png"]);
    await a.controller.keepBoth(ids);
    await a.controller.syncNow();
    expect(a.local.files.get("img/pic.png")?.body).toEqual(new Uint8Array([4]));
    const copy = [...a.local.files.keys()].find((path) =>
      path.startsWith("img/pic conflict "),
    );
    expect(copy).toMatch(/^img\/pic conflict [0-9a-f]{8}\.png$/u);
    expect(a.local.files.get(copy ?? "")?.body).toEqual(new Uint8Array([9]));
  }, 60_000);

  test("replaces and trashes nothing when the notepad's key changed too", async () => {
    const { note, admin, a, backup } = await edited("e7e7e");
    restore(note, backup);
    await rekey(admin);
    await a.turn();
    await a.turn();
    expect(a.local.text("Plan.md")).toBe("first");
    expect(texts(a)).toEqual(["first", "fourth", "written after the backup"]);
    expect(a.local.text("Later.md")).toBe("written after the backup");
    expect(a.local.trashed).toEqual([]);
    expect(a.notices.filter((said) => said === KEY_CHANGED)).toHaveLength(1);
  }, 60_000);

  test("keeps the text when the person keeps both and the host's version is a deletion", async () => {
    const { note, admin, a, backup } = await edited("f7f7f");
    restore(note, backup);
    const web = await kit.openAdminVault(admin);
    await web.sync();
    const plan = (await web.read()).notes.find(
      ({ path }) => path === "Plan.md",
    );
    await web.remove(plan?.id ?? "");
    await web.permanentRemove(plan?.id ?? "");
    await web.sync();
    web.lock();
    await a.controller.start();
    await a.controller.syncNow();
    const { ids, paths } = a.controller.undecided();
    expect(paths).toEqual(["Plan.md"]);
    expect(a.local.text("Plan.md")).toBe("fourth");
    await a.controller.keepBoth(ids);
    await a.controller.syncNow();
    expect(texts(a)).toEqual(["fourth", "written after the backup"]);
    expect(a.local.files.has("Plan.md")).toBe(false);
    expect([...a.local.files.keys()].join("\n")).toMatch(
      /^Plan recovered draft [0-9a-f]{8}\.md$/mu,
    );
  }, 60_000);

  test("keeps every file and edit when the host never takes the newer copy", async () => {
    const { note, a, backup } = await edited("c7c7c");
    restore(note, backup);
    a.network.answer = (url, init) => {
      const answer = note.fetch(url.href, init);
      return url.pathname.startsWith("/api/vault/")
        ? answer.then((response) => {
            if (url.pathname.endsWith("/record")) restore(note, backup);
            return response;
          })
        : answer;
    };
    await a.controller.start();
    for (let round = 0; round < 4; round++) await a.controller.syncNow();
    a.local.put("Plan.md", "fifth");
    await a.controller.syncNow();
    expect(a.controller.phase).toEqual({
      kind: "open",
      status: SYNC_OLDER_COPY,
    });
    expect(texts(a)).toEqual(["fifth", "written after the backup"]);
    expect(a.local.trashed).toEqual([]);
    expect(
      a.notices.filter((said) => said.startsWith(OLDER_COPY)),
    ).toHaveLength(1);
  }, 60_000);
});

/**
 * NOTE's "Start a new notepad" publishes a brand-new vault over the one a
 * device was linked to (new id, new key, only the new passkey listed) and
 * revokes every device's token. A linked vault must stop as removed, in
 * either order and whether it was syncing or closed, without trashing a file
 * or reading the new, empty notepad as everything deleted. Linking it again
 * then pushes every file into the new notepad.
 */
describe("a notepad started over in NOTE", () => {
  const photo = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 4, 5, 6]);
  const files: Record<string, string | Uint8Array> = {
    "Code.mdx": "export const x = 1\n\n<Never runs here />",
    "img/photo.png": photo,
  };
  // More than a mass deletion's threshold, so planned deletions would ask before they ran.
  for (let n = 1; n <= 12; n++)
    files[`Inbox/Note ${n}.md`] = `# Note ${n}\n\nlinks [[Note ${n + 1}]]`;

  const snapshot = (vault: Obsidian) =>
    new Map([...vault.local.files].map(([path, file]) => [path, file.body]));

  async function linkedVault(name: string) {
    const note = kit.fakeNote();
    const admin = await kit.adminBrowser(note);
    /** The old notepad's blobs, once NOTE removed them: every download of one is refused as missing. */
    const gone = new Set<string>();
    const server: FakeNote = {
      ...note,
      fetch: async (url, init) => {
        const { pathname, searchParams } = new URL(url);
        return pathname === "/xrpc/com.atproto.sync.getBlob" &&
          gone.has(searchParams.get("cid") ?? "")
          ? Response.json({ error: "BlobNotFound" }, { status: 404 })
          : note.fetch(url, init);
      },
    };
    const vault = obsidian(server, name);
    opened.push(vault);
    for (const [path, body] of Object.entries(files))
      vault.local.put(path, body);
    await link((prompt) => kit.approveLink(admin, prompt), vault);
    await vault.controller.confirm();
    await vault.controller.syncNow();
    expect(vault.controller.phase).toEqual({ kind: "open", status: "Synced" });
    expect(await kit.openAdminVault(admin).then(readAndLock)).toHaveLength(13);
    const dropBlobs = () => {
      for (const blob of note.record()?.value.blobs ?? [])
        gone.add(blob.ref.$link);
    };
    return { note, server, vault, dropBlobs };
  }
  async function readAndLock(
    notepad: Awaited<ReturnType<typeof kit.openAdminVault>>,
  ) {
    try {
      await notepad.sync();
      return (await notepad.read()).notes;
    } finally {
      notepad.lock();
    }
  }
  /** Runs NOTE's side in `order`: the new notepad goes over the record with the old blobs removed, and every device token is revoked. */
  async function apply(
    { note, dropBlobs }: Awaited<ReturnType<typeof linkedVault>>,
    order: readonly ("start over" | "revoke")[],
  ) {
    let fresh: kit.AdminBrowser | undefined;
    for (const step of order)
      if (step === "revoke") note.revokeAll();
      else {
        fresh = await startOver(note);
        dropBlobs();
      }
    return fresh;
  }
  /** Every file as it was, nothing trashed or asked about, the keys gone and the new notepad untouched by this device. */
  async function expectStoppedSafely(
    vault: Obsidian,
    before: ReturnType<typeof snapshot>,
    record: ReturnType<kit.FakeNote["record"]>,
    linked: Awaited<ReturnType<typeof linkedVault>>,
    fresh: kit.AdminBrowser | undefined,
  ) {
    expect(snapshot(vault)).toEqual(before);
    expect(vault.local.trashed).toEqual([]);
    expect(vault.asked).toEqual([]);
    expect(vault.custody.seed()).toBeNull();
    expect(await vault.custody.credentials.read()).toBeNull();
    expect(await vault.custody.checkpoints.read()).not.toBeNull();
    // Nothing reaches the account's host once access is gone: the record is the one NOTE left.
    expect(linked.note.record()).toEqual(record);
    expect(linked.note.violations).toEqual([]);
    if (fresh)
      expect(await kit.openAdminVault(fresh).then(readAndLock)).toEqual([]);
    // Syncing again changes nothing, and Obsidian restarting finds no link to open.
    await vault.controller.syncNow();
    expect(vault.controller.phase.kind).toBe("removed");
    await vault.controller.start();
    expect(vault.controller.phase).toEqual({ kind: "unlinked" });
    expect(snapshot(vault)).toEqual(before);
    expect(vault.local.trashed).toEqual([]);
  }

  const orders = [
    ["NOTE starts over", ["start over"], "removed"],
    ["NOTE revokes the device", ["revoke"], "revoked"],
    ["NOTE starts over, then revokes", ["start over", "revoke"], "removed"],
    ["NOTE revokes, then starts over", ["revoke", "start over"], "removed"],
  ] as const;

  test.each(orders)(
    "a syncing vault stops when %s, keeping every file",
    async (_, order, reason) => {
      const linked = await linkedVault("eeeeee");
      const { vault } = linked;
      const fresh = await apply(linked, order);
      const record = linked.note.record();
      vault.local.put("Inbox/Note 1.md", "edited here meanwhile");
      vault.local.put("Late.md", "written after the start-over");
      const before = snapshot(vault);
      await vault.controller.syncNow();
      expect(await removal(vault)).toEqual({
        kind: "removed",
        message: REMOVED[reason],
      });
      expect(vault.notices).toContain(REMOVED[reason]);
      await expectStoppedSafely(vault, before, record, linked, fresh);
    },
    60_000,
  );

  test.each(orders)(
    "a closed vault stops on its next open when %s, keeping every file",
    async (_, order, reason) => {
      const linked = await linkedVault("ffffff");
      const { vault } = linked;
      vault.controller.close();
      const fresh = await apply(linked, order);
      const record = linked.note.record();
      vault.local.put("Inbox/Note 2.md", "edited while Obsidian was closed");
      vault.local.files.delete("Inbox/Note 3.md");
      const before = snapshot(vault);
      await vault.controller.start();
      expect(await removal(vault)).toEqual({
        kind: "removed",
        message: REMOVED[reason],
      });
      await expectStoppedSafely(vault, before, record, linked, fresh);
    },
    60_000,
  );

  test("the old notepad's blobs going first only pauses syncing, until the new notepad stops it", async () => {
    const linked = await linkedVault("aaaabbbb");
    const { vault } = linked;
    vault.controller.close();
    linked.dropBlobs();
    vault.local.put("Late.md", "written while the blobs were gone");
    await vault.controller.start();
    await vault.controller.syncNow();
    await vault.controller.syncNow();
    expect(vault.controller.phase.kind).toBe("open");
    expect(vault.controller.phase).not.toEqual({
      kind: "open",
      status: "Synced",
    });
    expect(vault.local.trashed).toEqual([]);
    expect(vault.asked).toEqual([]);
    const fresh = await apply(linked, ["start over", "revoke"]);
    const record = linked.note.record();
    const before = snapshot(vault);
    await vault.controller.syncNow();
    expect((await removal(vault)).kind).toBe("removed");
    await expectStoppedSafely(vault, before, record, linked, fresh);
  }, 60_000);

  test("linking again pushes every file into the new notepad and deletes nothing", async () => {
    const linked = await linkedVault("bbbbcccc");
    const { vault } = linked;
    const fresh = await apply(linked, ["start over", "revoke"]);
    if (!fresh) throw new Error("No new notepad");
    vault.local.put("Late.md", "written after the start-over");
    await vault.controller.syncNow();
    expect((await removal(vault)).kind).toBe("removed");
    const before = snapshot(vault);

    await link((prompt) => kit.approveLink(fresh, prompt), vault);
    await vault.controller.confirm();
    await vault.controller.syncNow();
    await vault.controller.syncNow();
    expect(vault.controller.phase).toEqual({ kind: "open", status: "Synced" });
    expect(snapshot(vault)).toEqual(before);
    expect(vault.local.trashed).toEqual([]);
    expect(vault.asked).toEqual([]);

    const notes = await kit.openAdminVault(fresh).then(readAndLock);
    expect(new Map(notes.map((item) => [item.path, item.source]))).toEqual(
      new Map(
        [...before].flatMap(([path, body]) =>
          typeof body === "string" ? [[path, body]] : [],
        ),
      ),
    );
    // A second vault linked to the new notepad receives every file, the attachment included.
    const other = obsidian(linked.server, "ccccdddd");
    opened.push(other);
    await link((prompt) => kit.approveLink(fresh, prompt), other);
    await other.controller.confirm();
    await other.controller.syncNow();
    expect(snapshot(other)).toEqual(before);
    expect(linked.note.violations).toEqual([]);
  }, 60_000);
});
