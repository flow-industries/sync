import {
  savedCheckpoint,
  signedState,
} from "@flow-industries/seal/internal/app/unlock";
import { nextSequence } from "@flow-industries/seal/internal/crypto/access";
import { rekeySnapshot } from "@flow-industries/seal/internal/sync/rekey";
import {
  readVerifiedVaultRoot,
  VaultTransport,
} from "@flow-industries/seal/internal/sync/vault-transport";
import {
  type AdminBrowser,
  TEST_DID,
} from "@flow-industries/seal/internal/testing/kit";

const did = TEST_DID;

/**
 * What NOTE does to everyone else when a device is removed under Access:
 * the same notepad under a new key, one epoch on, with the remaining
 * devices still listed.
 */
export async function rekey(admin: AdminBrowser): Promise<void> {
  const { note, key } = admin;
  const current = note.record();
  if (!current) throw new Error("No notepad to re-key");
  const { manifest, metadata } = await readVerifiedVaultRoot(
    key,
    did,
    current.value,
  );
  const { vault } = manifest;
  const epoch = manifest.epoch + 1;
  const reader = new VaultTransport(note.browserRpc, {
    key,
    did,
    ...admin.state,
  });
  const snapshot = await reader.readSnapshot();
  reader.stop();
  if (!snapshot) throw new Error("No notepad to re-key");
  const next = crypto.getRandomValues(new Uint8Array(32));
  const state = await signedState(
    next,
    { did, vault, epoch },
    {
      kind: "change",
      sequence: nextSequence(metadata, null),
      recipients: metadata.recipients,
      signer: admin.admin,
    },
    "created",
  );
  const { entries } = await rekeySnapshot(
    snapshot.entries,
    { did, vault },
    { key, epoch: manifest.epoch },
    { key: next, epoch },
  );
  const writer = new VaultTransport(note.browserRpc, {
    key: next,
    did,
    ...state,
  });
  await writer.writeSnapshot(entries, snapshot.cid);
  writer.stop();
  await admin.port.saveCheckpoint(savedCheckpoint(state));
}
