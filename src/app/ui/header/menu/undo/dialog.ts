import { DialogRef } from '@angular/cdk/dialog';
import { formatDate, NgClass, SlicePipe } from '@angular/common';
import { Component, inject, OnInit } from '@angular/core';
import { GameManager } from 'src/app/game/businesslogic/GameManager';
import { GhsManager } from 'src/app/game/businesslogic/GhsManager';
import { HistoryInfo } from 'src/app/game/businesslogic/HistoryManager';
import { gameManager, labelManager, settingsManager } from 'src/app/game/businesslogic/Managers';
import { SettingsManager } from 'src/app/game/businesslogic/SettingsManager';
import { LabelText, rejectedEntryLabel } from 'src/app/game/businesslogic/SyncLabels';
import { effectiveRevision, LogEntry } from 'src/app/game/model/LogEntry';
import { AutoscrollDirective } from 'src/app/ui/helper/autoscroll';
import { InViewportDirective } from 'src/app/ui/helper/in-viewport';
import { GhsLabelDirective } from 'src/app/ui/helper/label';
import { TabClickDirective } from 'src/app/ui/helper/tabclick';
import { GhsTooltipDirective } from 'src/app/ui/helper/tooltip/tooltip';

export type LogRow = {
  current: boolean;
  // undo/redo rows: revision of the snapshot, log rows: revision the change was applied on
  revision: number;
  // the number the row shows: with a merging server the change's server revision, the same on every device
  number: string;
  // an own change the server hasn't acknowledged yet
  pending?: boolean;
  // log entry describing the change, missing for snapshots without log entry
  entry: LogEntry | undefined;
  // linked undo/redo snapshot, undo restores the state before the change, redo the state after it
  link: { type: 'undo' | 'redo'; index: number } | undefined;
  info: string[];
  // a change the server rejected: its label, the row has no snapshot and can't be undone
  rejected?: LabelText;
  // metadata of the log entry (time, campaign, server), html lines
  tooltip: string;
};

@Component({
  imports: [NgClass, SlicePipe, InViewportDirective, AutoscrollDirective, GhsLabelDirective, GhsTooltipDirective, TabClickDirective],
  selector: 'ghs-undo-dialog',
  templateUrl: './dialog.html',
  styleUrls: ['./dialog.scss']
})
export class UndoDialogComponent implements OnInit {
  dialogRef = inject(DialogRef);
  private ghsManager = inject(GhsManager);

  gameManager: GameManager = gameManager;
  settingsManager: SettingsManager = settingsManager;
  timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;

  undoOffset: number = 0;
  confirm: string = '';
  undoConfirm = '';
  rows: LogRow[] = [];
  limit: number = 50;
  more: boolean = false;
  allParties: boolean = false;
  multipleParties: boolean = false;

  constructor() {
    this.ghsManager.uiChangeEffect(() => this.update());
    this.dialogRef.overlayRef.hostElement.style.zIndex = '999';
    if (this.dialogRef.overlayRef.backdropElement) {
      this.dialogRef.overlayRef.backdropElement.style.zIndex = '999';
    }
  }

  ngOnInit(): void {
    this.update();
  }

  update() {
    const stateManager = gameManager.stateManager;
    const history = gameManager.historyManager.history();
    const currentRevision = effectiveRevision(gameManager.game);
    const mur = gameManager.historyManager.mur();
    // a merging server keys the log by its revisions, skipped game states leave no gap to warn of
    this.undoOffset =
      !mur && stateManager.undos.length > 0
        ? currentRevision - effectiveRevision(stateManager.undos[stateManager.undos.length - 1]) - 1
        : 0;
    const party = gameManager.game.party ? gameManager.game.party.id : undefined;
    this.multipleParties =
      gameManager.game.parties.length > 1 ||
      gameManager.historyManager.log.some((entry) => entry.party !== undefined && entry.party !== party);

    if (mur) {
      this.murUpdate(history, party);
      return;
    }

    const rows: LogRow[] = [];

    // redo stack above the current state, next redo directly above it
    for (let i = stateManager.redos.length - 1; i >= 0; i--) {
      rows.push(
        this.row(history.redo[i], { type: 'redo', index: i }, effectiveRevision(stateManager.redos[stateManager.redos.length - 1 - i]))
      );
    }

    rows.push({
      current: true,
      revision: currentRevision,
      number: '' + (currentRevision + 1),
      entry: undefined,
      link: undefined,
      info: [],
      tooltip: ''
    });

    // rejected changes have no snapshot, they go between the undo rows by their place in the log, newest first
    const log = gameManager.historyManager.log;
    const shown = (entry: LogEntry) => this.allParties || entry.party === undefined || entry.party === party;
    let rejected = log.length - 1;
    const rejectedAbove = (index: number) => {
      for (; rejected > index; rejected--) {
        if (log[rejected].type === 'rejected' && shown(log[rejected])) {
          rows.push(this.row(log[rejected], undefined, log[rejected].revision));
        }
      }
    };

    // undo stack below the current state
    let oldestLinked = log.length;
    for (let i = stateManager.undos.length - 1; i >= 0; i--) {
      const entry = history.undo[i];
      if (entry) {
        const index = log.indexOf(entry);
        oldestLinked = Math.min(oldestLinked, index);
        rejectedAbove(index);
      }
      rows.push(this.row(entry, { type: 'undo', index: i }, effectiveRevision(stateManager.undos[i])));
    }
    rejectedAbove(oldestLinked - 1);

    // older changes from the log, without undo snapshot (anymore)
    for (let index = oldestLinked - 1; index >= 0; index--) {
      const entry = gameManager.historyManager.log[index];
      if (entry.type === 'rejected' && shown(entry)) {
        rows.push(this.row(entry, undefined, entry.revision));
        continue;
      }
      if (
        entry.type !== 'update' ||
        entry.info.length === 0 ||
        history.links.has(entry) ||
        history.undone.has(entry) ||
        (!this.allParties && entry.party !== undefined && entry.party !== party)
      ) {
        continue;
      }
      rows.push(this.row(entry, undefined, entry.revision));
    }

    const limit = Math.max(this.limit, stateManager.redos.length + 1);
    this.more = rows.length > limit;
    this.rows = rows.slice(0, limit);
  }

  /**
   * The rows with a merging server (docs/multi-user-resilience.md, "Log view and undo"), numbered by server revision:
   * the redo stack above the current state, then every change of the log, newest first, with the undo snapshots
   * among them by their entries. Changes from skipped game states have no snapshot of their own but are listed, and
   * so are own undos and redos, which are changes too.
   */
  private murUpdate(history: HistoryInfo, party: number | undefined) {
    const stateManager = gameManager.stateManager;
    const historyManager = gameManager.historyManager;
    const log = historyManager.log;
    const rows: LogRow[] = [];

    for (let i = stateManager.redos.length - 1; i >= 0; i--) {
      // the change the redo re-applies
      const undo = history.redo[i];
      const shown = historyManager.redoShown(undo);
      const row = this.row(shown, { type: 'redo', index: i }, stateManager.redos[stateManager.redos.length - 1 - i].revision || 0);
      row.number =
        shown && shown !== undo ? this.number(shown) : undo && undo.reverts && undo.reverts.length ? '' + Math.max(...undo.reverts) : '';
      rows.push(row);
    }

    rows.push({ current: true, revision: gameManager.game.revision, number: '', entry: undefined, link: undefined, info: [], tooltip: '' });

    const shown = (entry: LogEntry) => this.allParties || entry.party === undefined || entry.party === party;
    const listed = (entry: LogEntry) => {
      const link = history.links.get(entry);
      if (!shown(entry) || (link && link.type === 'undo')) {
        return false;
      } else if (entry.type === 'rejected') {
        return true;
      }
      const change = entry.type === 'update' || (entry.mur && (entry.type === 'undo' || entry.type === 'redo'));
      return change && entry.info.length > 0 && !history.undone.has(entry);
    };
    let next = log.length - 1;
    const listAbove = (index: number) => {
      for (; next > index; next--) {
        if (listed(log[next])) {
          rows.push(this.row(log[next], undefined, log[next].revision));
        }
      }
    };

    for (let i = stateManager.undos.length - 1; i >= 0; i--) {
      const entry = history.undo[i];
      if (entry) {
        const index = log.indexOf(entry);
        listAbove(index);
        next = Math.min(next, index - 1);
      }
      rows.push(this.row(entry, { type: 'undo', index: i }, stateManager.undos[i].revision || 0));
    }
    listAbove(-1);

    const limit = Math.max(this.limit, stateManager.redos.length + 1);
    this.more = rows.length > limit;
    this.rows = rows.slice(0, limit);
  }

  // the number a row shows: with a merging server the server revision, nothing while it isn't known
  private number(entry: LogEntry | undefined, revision: number = 0): string {
    if (!entry) {
      return gameManager.historyManager.mur() ? '' : '' + (revision + 1);
    } else if (entry.mur) {
      return entry.pending ? '…' : entry.type === 'rejected' ? '' : '' + entry.revision;
    }
    return entry.type === 'rejected' && gameManager.historyManager.mur() ? '' : '' + (revision + 1);
  }

  private row(entry: LogEntry | undefined, link: { type: 'undo' | 'redo'; index: number } | undefined, revision: number): LogRow {
    return {
      current: false,
      revision,
      number: this.number(entry, revision),
      pending: !!entry && !!entry.mur && !!entry.pending,
      entry,
      link,
      info: gameManager.historyManager.displayInfo(entry),
      rejected: entry && entry.type === 'rejected' ? rejectedEntryLabel(entry) : undefined,
      tooltip: entry ? this.tooltip(entry) : ''
    };
  }

  tooltip(entry: LogEntry): string {
    const lines: string[] = [];
    if (entry.timestamp) {
      lines.push(labelManager.getLabel('state.log.time', [this.formatTime(entry.timestamp)]));
    }
    if (this.multipleParties && entry.party !== undefined) {
      lines.push(
        labelManager.getLabel('state.log.party', [this.partyName(entry) + (entry.edition ? ' (%data.edition.' + entry.edition + '%)' : '')])
      );
    }
    if (entry.server) {
      lines.push(labelManager.getLabel('state.log.server'));
    }
    if (entry.mur && entry.pending) {
      lines.push(labelManager.getLabel('state.log.pending'));
    }
    return lines.join('<br>');
  }

  private formatTime(timestamp: number): string {
    try {
      return formatDate(timestamp, 'medium', settingsManager.settings.locale, this.timeZone);
    } catch {
      return new Date(timestamp).toLocaleString();
    }
  }

  partyName(entry: LogEntry): string {
    if (entry.party === undefined) {
      return '';
    }
    const party = gameManager.game.parties.find((party) => party.id === entry.party);
    return (party && party.name) || '%party% ' + entry.party;
  }

  toggleAllParties() {
    this.allParties = !this.allParties;
    this.update();
  }

  loadMore() {
    if (this.more) {
      this.limit += 50;
      this.update();
    }
  }

  undo() {
    if (!gameManager.lockoutManager.undoLocked()) {
      gameManager.stateManager.undo();
    }
  }

  redo() {
    if (!gameManager.lockoutManager.undoLocked()) {
      gameManager.stateManager.redo();
    }
  }

  disabled(row: LogRow): boolean {
    if (!row.link || gameManager.lockoutManager.undoLocked()) {
      return true;
    }
    if (row.link.type === 'undo') {
      return !gameManager.stateManager.undoPermission || (!!this.undoOffset && gameManager.stateManager.gameOffsetWarning);
    }
    return !gameManager.stateManager.redoPermission;
  }

  isConfirm(row: LogRow): boolean {
    return !!row.link && this.undoConfirm === row.link.type + '-' + row.link.index;
  }

  select(row: LogRow) {
    if (!row.link || this.disabled(row)) {
      return;
    }
    const key = row.link.type + '-' + row.link.index;
    if (this.undoConfirm !== key) {
      this.undoConfirm = key;
    } else if (row.link.type === 'undo') {
      this.undoConfirm = '';
      gameManager.stateManager.fixedUndo(gameManager.stateManager.undos.length - row.link.index);
    } else {
      this.undoConfirm = '';
      gameManager.stateManager.fixedRedo(row.link.index + 1);
    }
  }

  cancelConfirm() {
    this.undoConfirm = '';
  }

  clear(type: 'clearUndos' | 'clearRedos' | 'clearLog') {
    if (this.confirm !== type) {
      this.confirm = type;
      return;
    }
    this.confirm = '';
    if (type === 'clearUndos') {
      gameManager.stateManager.clearUndos();
    } else if (type === 'clearRedos') {
      gameManager.stateManager.clearRedos();
    } else {
      gameManager.historyManager.clearLog();
    }
    this.update();
  }
}
