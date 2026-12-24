import { type App, type Plugin, PluginSettingTab, Setting } from "obsidian";
import type { Phase, SyncController } from "../controller";
import { NOTE_HOST, needsSignIn, statusWords } from "../device";
import type { RoundResult } from "../engine";
import { accountName, confirm } from "./modals";
import { custodyNote, updatesLinks } from "./vault";

/** The status bar's words for each phase. */
export function statusText(phase: Phase, round: RoundResult | null): string {
  switch (phase.kind) {
    case "unlinked":
      return "FLOW NOTE: not linked";
    case "linking":
      return "FLOW NOTE: linking";
    case "confirm":
      return "FLOW NOTE: confirm account";
    case "opening":
      return "FLOW NOTE: connecting";
    case "removed":
      return "FLOW NOTE: device removed";
    case "stopped":
      return "FLOW NOTE: stopped";
    case "open": {
      const failed = round?.failed.length ?? 0;
      const held = (round?.held.local ?? 0) + (round?.held.remote ?? 0);
      return [
        `FLOW NOTE: ${statusWords(phase.status)}`,
        failed ? `${failed} not synced` : "",
        held ? `${held} deletions held` : "",
      ]
        .filter(Boolean)
        .join(" · ");
    }
  }
}

export interface SettingsHost extends Plugin {
  controller: SyncController;
  openLink(): void;
}

export class NoteSyncSettingTab extends PluginSettingTab {
  constructor(
    app: App,
    private readonly host: SettingsHost,
  ) {
    super(app, host);
  }

  override display() {
    const { containerEl } = this;
    const { controller } = this.host;
    const { phase } = controller;
    containerEl.empty();
    const account = controller.account();
    new Setting(containerEl)
      .setName("Status")
      .setDesc(
        phase.kind === "removed" || phase.kind === "stopped"
          ? phase.message
          : statusText(phase, controller.lastRound),
      );
    if (account)
      new Setting(containerEl).setName("Account").setDesc(accountName(account));

    const linked = phase.kind === "open" || phase.kind === "opening";
    // A stopped vault is still linked: linking again would orphan its device, so it offers Retry and Unlink instead.
    const linkable = !linked && phase.kind !== "stopped";
    if (linkable)
      new Setting(containerEl)
        .setName(
          phase.kind === "confirm"
            ? "Confirm the linked account"
            : "Link this vault",
        )
        .setDesc(
          "Approve this vault once in your browser, on NOTE's link page. Nothing syncs until you confirm which account it linked to.",
        )
        .addButton((button) =>
          button
            .setButtonText(phase.kind === "confirm" ? "Review" : "Link")
            .setCta()
            .onClick(() => this.host.openLink()),
        );
    if (phase.kind === "stopped")
      new Setting(containerEl).setName("Try again").addButton((button) =>
        button.setButtonText("Retry").onClick(async () => {
          await controller.syncNow();
          this.display();
        }),
      );
    if (phase.kind === "open" && needsSignIn(phase.status))
      new Setting(containerEl)
        .setName("Sign in to NOTE again")
        .setDesc(
          "NOTE needs your permission again to save to your account. Your changes are kept here, and sync resumes once you sign in.",
        )
        .addButton((button) =>
          button
            .setButtonText("Open NOTE")
            .setCta()
            .onClick(() => window.open(NOTE_HOST)),
        );
    const undecided = controller.undecided();
    if (undecided.ids.length) {
      const { ids, paths } = undecided;
      const shown = paths.slice(0, 5).join(", ");
      const more = ids.length - Math.min(paths.length, 5);
      const files = [shown, more ? `${more} more` : ""]
        .filter(Boolean)
        .join(" and ");
      new Setting(containerEl)
        .setName("Two versions of some files")
        .setDesc(
          `Your account's host returned a version this vault can't tell is older or newer than its own. Waiting: ${files}. Keeping both leaves this vault's version in place and adds the host's as a copy beside it. Where the host's version is a deletion, this vault's file goes to the trash and its content is kept in a new file beside it, named "recovered draft".`,
        )
        .addButton((button) =>
          button
            .setButtonText("Keep both")
            .setCta()
            .onClick(async () => {
              await controller.keepBoth(ids);
              this.display();
            }),
        );
    }
    if (linked) {
      new Setting(containerEl)
        .setName("Sync now")
        .setDesc(
          "Syncs both ways now, and asks again about any deletions you held back.",
        )
        .addButton((button) =>
          button.setButtonText("Sync now").onClick(async () => {
            await controller.syncNow();
            this.display();
          }),
        );
      const detail = controller.refusalDetail();
      if (detail)
        new Setting(containerEl)
          .setName("Your account's host says")
          .setDesc(detail);
      this.roundDetails(containerEl, controller.lastRound);
    }
    if (controller.stored())
      new Setting(containerEl)
        .setName("Unlink")
        .setDesc(
          "Stops syncing and forgets this vault's device key and tokens. Your files stay. Remove the device under Access in NOTE too.",
        )
        .addButton((button) =>
          button
            .setButtonText("Unlink")
            .setWarning()
            .onClick(async () => {
              if (
                await confirm(
                  this.app,
                  "Unlink this vault?",
                  "Syncing stops and this vault forgets its device key. Your files stay here and in NOTE.",
                  "Unlink",
                  { warning: true },
                )
              )
                await controller.unlink();
              this.display();
            }),
        );

    if (!updatesLinks(this.app))
      new Setting(containerEl)
        .setName("Link updates")
        .setDesc(
          "Turn on automatic updates of internal links, in the files and links settings. Without them, renaming several notes in a row can leave links in other notes pointing at the wrong file on your other devices.",
        );

    const custody = custodyNote(this.app);
    new Setting(containerEl)
      .setName("Device key")
      .setDesc(custody.text)
      .setClass(custody.safe ? "flow-note-safe" : "mod-warning");
  }

  private roundDetails(containerEl: HTMLElement, round: RoundResult | null) {
    if (!round) return;
    const lines = [
      ...round.failed
        .slice(0, 5)
        .map(({ path, error }) => `${path || "Sync"}: ${error}`),
      round.unsyncable.length
        ? `Not synced (a script another plugin could run, a name one side can't store, a name that differs only in case, or an attachment over 32 MB): ${round.unsyncable.slice(0, 5).join(", ")}${round.unsyncable.length > 5 ? "…" : ""}`
        : "",
      round.unreadable
        ? `NOTE holds ${round.unreadable} items this version of the plugin can't read. Until it can, files deleted in NOTE stay here. Update the FLOW NOTE plugin.`
        : "",
      round.held.local || round.held.remote
        ? `Held back: ${round.held.local} deletions here and ${round.held.remote} in NOTE. Sync now to review them.`
        : "",
    ].filter(Boolean);
    if (!lines.length) return;
    const details = new Setting(containerEl).setName("Last sync");
    for (const line of lines) details.descEl.createDiv({ text: line });
  }
}
