import { Component } from '@angular/core';
import { gameManager } from 'src/app/game/businesslogic/Managers';
import { RejectionNotice } from 'src/app/game/businesslogic/ServerSyncManager';
import { GhsLabelDirective } from 'src/app/ui/helper/label';

/**
 * Notices for changes of this player that the server rejected (docs/multi-user-resilience.md, "Collisions in the
 * UI"). Each shows for a while, a tap dismisses it. The value itself shows the server's number, highlighted by the
 * input lockout.
 */
@Component({
  imports: [GhsLabelDirective],
  selector: 'ghs-rejection-notices',
  templateUrl: './rejection-notices.html',
  styleUrls: ['./rejection-notices.scss']
})
export class RejectionNoticesComponent {
  notices(): RejectionNotice[] {
    return gameManager.serverSyncManager.notices();
  }

  dismiss(notice: RejectionNotice) {
    gameManager.serverSyncManager.dismissNotice(notice.id);
  }
}
