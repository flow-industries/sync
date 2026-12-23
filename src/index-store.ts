import type { Entry } from "./plan";

const STORE = "index";
const KEY = "entries";

const failure = (error: DOMException | null) =>
  error ?? new Error("IndexedDB request failed");

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(failure(req.error));
  });
}

const PREFIX = "flow-note-sync";

/** Which link an index belongs to: a new link is a new device, with a base of its own. */
export interface IndexKey {
  did: string;
  vault: string;
  deviceId: string;
}

/** What the last sync agreed on, and the notepad's key epoch it agreed on it in. */
export interface StoredIndex {
  /**
   * An entry may count an edit as synced that only reached this epoch's
   * local database, so it can't be trusted once the notepad has moved on to
   * another key.
   */
  epoch: number;
  entries: Entry[];
}
/** Where one linked device's index lives between opens. */
export interface IndexStore {
  load(): Promise<StoredIndex | null>;
  save(index: StoredIndex): Promise<void>;
}

const isStored = (value: unknown): value is StoredIndex =>
  typeof value === "object" &&
  value !== null &&
  "epoch" in value &&
  typeof value.epoch === "number" &&
  "entries" in value &&
  Array.isArray(value.entries);

/** The database name of one linked device's index, under this Obsidian vault's namespace. */
export const indexName = (
  namespace: string,
  { did, vault, deviceId }: IndexKey,
) => `${PREFIX}:${namespace}:${did}:${vault}:${deviceId}`;

/**
 * Deletes every index this Obsidian vault holds, for each device it was ever
 * linked as, so no later link can plan against a base its device never had.
 */
export async function deleteIndexes(
  namespace: string,
  factory: IDBFactory = indexedDB,
): Promise<void> {
  const prefix = `${PREFIX}:${namespace}:`;
  for (const { name } of await factory.databases())
    if (name?.startsWith(prefix)) await request(factory.deleteDatabase(name));
}

/**
 * The sync index in this app's IndexedDB, one database per linked device:
 * outside the vault folder, so git or another sync tool never copies it to a
 * machine where it would describe a different link.
 */
export class IndexedDbIndex implements IndexStore {
  constructor(
    private readonly name: string,
    private readonly factory: IDBFactory = indexedDB,
  ) {}

  private async open(): Promise<IDBDatabase> {
    const req = this.factory.open(this.name, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    return request(req);
  }

  async load(): Promise<StoredIndex | null> {
    const db = await this.open();
    try {
      const value = await request<unknown>(
        db.transaction(STORE).objectStore(STORE).get(KEY),
      );
      return isStored(value) ? value : null;
    } finally {
      db.close();
    }
  }

  async save(index: StoredIndex): Promise<void> {
    const db = await this.open();
    try {
      const transaction = db.transaction(STORE, "readwrite");
      transaction.objectStore(STORE).put(index, KEY);
      await new Promise<void>((resolve, reject) => {
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => reject(failure(transaction.error));
        transaction.onabort = () => reject(failure(transaction.error));
      });
    } finally {
      db.close();
    }
  }
}
