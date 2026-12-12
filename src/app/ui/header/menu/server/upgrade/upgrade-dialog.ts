import { Dialog, DialogRef } from '@angular/cdk/dialog';
import { Component, inject } from '@angular/core';
import { SwUpdate } from '@angular/service-worker';
import { Capacitor } from '@capacitor/core';
import { GhsManager } from 'src/app/game/businesslogic/GhsManager';
import { gameManager } from 'src/app/game/businesslogic/Managers';
import { UpgradeEnvironment, UpgradeOption, upgradeOption } from 'src/app/ui/header/menu/server/upgrade/upgrade-option';
import { GhsLabelDirective } from 'src/app/ui/helper/label';
import { ghsClearCachesAndReload, ghsDialogClosingHelper } from 'src/app/ui/helper/Static';

// opens the dialog unless it is open already
export function openServerUpgradeDialog(dialog: Dialog) {
  if (!dialog.openDialogs.some((dialogRef) => dialogRef.componentInstance instanceof ServerUpgradeDialogComponent)) {
    dialog.open(ServerUpgradeDialogComponent, {
      panelClass: ['dialog']
    });
  }
}

// the server refused this app as too old: tells the player how to update on the platform the app runs on
@Component({
  imports: [GhsLabelDirective],
  selector: 'ghs-server-upgrade-dialog',
  templateUrl: './upgrade-dialog.html',
  styleUrls: ['./upgrade-dialog.scss']
})
export class ServerUpgradeDialogComponent {
  private dialogRef = inject(DialogRef);
  private swUpdate = inject(SwUpdate);
  private ghsManager = inject(GhsManager);

  option: UpgradeOption;

  constructor() {
    this.option = upgradeOption(this.upgradeEnvironment());
    // electron: an update downloaded while the dialog is open switches to restart
    this.ghsManager.uiChangeEffect(() => {
      this.option = upgradeOption(this.upgradeEnvironment());
    });
  }

  upgradeEnvironment(): UpgradeEnvironment {
    return {
      hostname: window.location.hostname,
      capacitorPlatform: Capacitor.getPlatform(),
      electron: !!(window as any).electron,
      updateDownloaded: gameManager.stateManager.hasUpdate,
      minApiVersion: gameManager.serverSyncManager.upgradeRequired?.minApiVersion
    };
  }

  apply() {
    if (this.option.action === 'restart') {
      (window as any).electron.quitAndInstall();
    } else if (this.option.action === 'reload') {
      this.reload();
    }
  }

  // like the main menu's update: activate the service worker update if enabled, clear caches, reload
  reload() {
    if (this.swUpdate.isEnabled) {
      this.swUpdate
        .activateUpdate()
        .catch(() => false)
        .then(() => ghsClearCachesAndReload());
    } else {
      ghsClearCachesAndReload();
    }
  }

  close() {
    ghsDialogClosingHelper(this.dialogRef);
  }
}
