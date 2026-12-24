import {
  NoteChangedError,
  NoteError,
  type NoteErrorCode,
  parseSyncBackoff,
  SYNC_BLOCKED,
  SYNC_BUSY,
  SYNC_CONNECTION_FAILED,
  SYNC_HOST_SIZE,
  SYNC_OLDER_COPY,
  SYNC_QUOTA_REACHED,
  SYNC_RECONNECT_REQUIRED,
  SYNC_TOO_LARGE,
  SYNC_UNDECIDED,
  SYNCED,
} from "@flow-industries/seal";

/** The one place the plugin imports the NOTE device client from. */
export {
  AccessRemovedError,
  createDeviceSeed,
  type DeviceCheckpoint,
  type DeviceCheckpointStore,
  type DeviceCredentialStore,
  type DeviceCredentials,
  type DeviceOptions,
  type DeviceVault,
  deleteDeviceStorage,
  LINK_EXPIRED,
  LINK_UNVERIFIED,
  type LinkOptions,
  type LinkPrompt,
  linkDevice,
  NOTE_HOST,
  type NoteFetch,
  openDeviceVault,
  SYNC_LOCKED,
  SYNCED,
  type SyncListener,
  type TrustLoss,
  unlinkDevice,
} from "@flow-industries/seal";

/** Whether a compare-and-swap write was refused because the item changed in NOTE since it was read. */
export const isStaleWrite = (error: unknown) =>
  error instanceof NoteChangedError;

/**
 * Whether the device publishes `status` only once one of its syncs has read
 * the vault: one that went through, or one whose save was refused. Reads are
 * public, so a sign-in that ended or a limit can only refuse a save.
 */
export const followsRead = (status: string): boolean =>
  status === SYNCED ||
  status === SYNC_RECONNECT_REQUIRED ||
  status === SYNC_UNDECIDED ||
  status === SYNC_OLDER_COPY ||
  parseSyncBackoff(status) !== undefined;

export const CONNECTION_FAILED =
  "The connection failed. Try again in a moment.";
export const UNAVAILABLE =
  "NOTE isn't available right now. Try again in a moment.";
export const HOST_UNAVAILABLE =
  "Your account's host isn't available right now. Try again in a moment.";
export const BUSY =
  "NOTE is busy with other uploads from your account. Try again in a moment.";
export const RATE_LIMITED = "NOTE got too many requests.";
export const SIGN_IN_AGAIN =
  "NOTE can't save to your account until you sign in again. Open NOTE in your browser and sign in.";
export const ACCOUNT_CHANGED =
  "NOTE answered for a different account, so nothing was synced. Unlink this vault, then link it to the account you want.";
export const CONFLICT =
  "Your notepad changed during the save. Try again in a moment.";
export const TOO_LARGE = "Your notepad is too large to sync.";
export const HOST_REFUSED = "Your account's host refused the upload.";
export const HOST_FULL =
  "Your account's host is full. Free some space there, or ask it for more.";
export const HOST_SIZE =
  "Your account's host refuses files as large as NOTE needs.";
export const HOST_RATE = "Your account's host is limiting uploads.";
export const LINK_ENDED =
  "This link is no longer valid. Link this vault again.";
export const OUTDATED =
  "NOTE didn't accept this version of the plugin. Update the FLOW NOTE plugin, then try again.";
export const UNREADABLE =
  "The answer from NOTE or your account's host couldn't be read. Try again later.";
export const REFUSED = "NOTE couldn't complete that. Try again later.";

/** Words for every code NOTE's server or the device client reports, so none reaches the person. */
const WORDS: Record<
  NoteErrorCode | "CONNECTION_LOST" | "INVALID_RESPONSE",
  string
> = {
  CONNECTION_LOST: CONNECTION_FAILED,
  UPLOAD_INCOMPLETE: CONNECTION_FAILED,
  INVALID_RESPONSE: UNREADABLE,
  UNAVAILABLE,
  PDS_UNAVAILABLE: HOST_UNAVAILABLE,
  UPLOAD_BUSY: BUSY,
  RATE_LIMITED,
  SIGN_IN_REQUIRED: SIGN_IN_AGAIN,
  RECONNECT_REQUIRED: SIGN_IN_AGAIN,
  ACCOUNT_CHANGED,
  CONFLICT,
  TOO_LARGE,
  PROVIDER_LIMIT: HOST_REFUSED,
  BLOB_RETYPED: HOST_REFUSED,
  INVALID_GRANT: LINK_ENDED,
  EXPIRED_TOKEN: LINK_ENDED,
  DEVICE_NOT_FOUND: LINK_ENDED,
  INVALID_BODY: OUTDATED,
  PROOF_INVALID: OUTDATED,
  ACCESS_CHANGE_FORBIDDEN: OUTDATED,
  NOT_FOUND: OUTDATED,
  METHOD_NOT_ALLOWED: OUTDATED,
  ORIGIN_DENIED: REFUSED,
  AUTHORIZATION_PENDING: REFUSED,
  SLOW_DOWN: REFUSED,
  DEVICE_CODE_INVALID: REFUSED,
  RECIPIENT_MISMATCH: REFUSED,
  DEVICE_LIMIT: REFUSED,
};
const LIMIT_WORDS = { size: HOST_SIZE, quota: HOST_FULL, rate: HOST_RATE };

/** When to try a limited request again, in whole minutes. */
function retryWords(seconds: number | undefined): string {
  if (seconds === undefined) return "Try again later.";
  const minutes = Math.max(1, Math.ceil(seconds / 60));
  return `Try again in ${minutes === 1 ? "a minute" : `${minutes} minutes`}.`;
}

/**
 * Words for a request NOTE or the account's host refused; undefined for any
 * other failure, which says what went wrong itself. A failed connection may
 * be on either side, so its words blame neither.
 */
export function failureWords(error: unknown): string | undefined {
  if (!(error instanceof NoteError)) return undefined;
  const { code, reason, retryAfter } = error;
  const words = reason
    ? LIMIT_WORDS[reason]
    : Object.hasOwn(WORDS, code)
      ? WORDS[code as keyof typeof WORDS]
      : REFUSED;
  return words === RATE_LIMITED || words === HOST_RATE
    ? `${words} ${retryWords(retryAfter)}`
    : words;
}

const STATUS_WORDS = new Map<string, string>([
  [
    SYNC_CONNECTION_FAILED,
    "Connection failed; changes are kept and sync resumes once it's back",
  ],
  [SYNC_BUSY, "Syncing again in a moment"],
  [
    SYNC_BLOCKED,
    "Couldn't sync; changes are kept and sync tries again on its own",
  ],
  [
    SYNC_RECONNECT_REQUIRED,
    "Open NOTE in your browser and sign in again; changes are kept until then",
  ],
  [
    SYNC_UNDECIDED,
    "Can't tell which version of some files is newer; choose in this plugin's settings",
  ],
  [
    SYNC_OLDER_COPY,
    "Your account's host keeps returning an older copy; changes are kept here",
  ],
]);
/** What the status bar says for a device status. One the device retries on its own reads as a wait. */
export const statusWords = (status: string): string =>
  STATUS_WORDS.get(status) ?? status;

/** Whether sync waits for the person to sign in to NOTE again. */
export const needsSignIn = (status: string) =>
  status === SYNC_RECONNECT_REQUIRED;

export const RESTORED =
  "Your account's host returned an older copy of your notepad. This vault put its newer files back.";
export const UNDECIDED =
  "Your account's host returned different versions of some files, and this vault can't tell which is newer. Those files wait; everything else syncs. Keep both versions in this plugin's settings.";
export const OLDER_COPY =
  "Your account's host keeps returning an older copy of your notepad, so saving to it has stopped. Sync goes on once the host returns another copy, or tries again when Obsidian restarts.";

/** What to tell the person about a status that waiting alone may not clear: what to do, or what sync waits for. */
export function actionNeeded(status: string): string | undefined {
  if (needsSignIn(status)) return SIGN_IN_AGAIN;
  if (status === SYNC_UNDECIDED) return UNDECIDED;
  if (status === SYNC_OLDER_COPY) return OLDER_COPY;
  switch (parseSyncBackoff(status)?.refusal) {
    case SYNC_QUOTA_REACHED:
      return HOST_FULL;
    case SYNC_TOO_LARGE:
      return `${TOO_LARGE} Delete notes or attachments you don't need.`;
    case SYNC_HOST_SIZE:
      return HOST_SIZE;
  }
  return undefined;
}
