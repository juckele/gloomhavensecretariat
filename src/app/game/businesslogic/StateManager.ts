import { gameManager, settingsManager, storageManager } from 'src/app/game/businesslogic/Managers';
import { revertFields, revertInfo, revertsOf } from 'src/app/game/businesslogic/SyncLog';
import { UpdateMeta } from 'src/app/game/businesslogic/SyncState';
import { Character } from 'src/app/game/model/Character';
import { sameIdentifier } from 'src/app/game/model/data/Identifier';
import { Game, GameModel } from 'src/app/game/model/Game';
import { effectiveRevision, LogEntry } from 'src/app/game/model/LogEntry';
import { Monster } from 'src/app/game/model/Monster';
import { Permissions } from 'src/app/game/model/Permissions';
import { downloadJson } from 'src/app/ui/helper/Static';

/** log entries describing the undo/redo snapshots, `undo` aligned with `undos`, `redo[0]` describes the next redo (last of `redos`) */

export class StateManager {
  game: Game;
  permissions: Permissions | undefined;

  undos: GameModel[] = [];
  redos: GameModel[] = [];

  lastSaveTimestamp: number;

  hasUpdate: boolean = false;
  installPrompt: any = null;

  lastAction: 'update' | 'undo' | 'redo' | 'automatic' = 'update';
  private undoRevert: { redos: GameModel[]; trimmed: GameModel[] } | undefined;
  // the undo and redo stacks before the change being made, kept with its update in case the server rejects it
  private checkpoint: { undos: GameModel[]; redos: GameModel[] } | undefined;
  // the change being finished was made by `beforeAutomatic()`, not by the player
  private automaticChange: boolean = false;
  updateBlocked: boolean = false;
  errorLog: any[] = [];
  backupError: number | undefined;
  gameOffsetWarning: boolean = true;
  standeeDialogCanceled: boolean = false;
  keyboardSelecting: 's' | 'w' | false = false;
  keyboardSelect: number = -1;

  undoPermission: boolean = false;
  redoPermission: boolean = false;
  characterPermissions: Record<string, boolean> = {};
  monsterPermissions: Record<string, boolean> = {};

  wakeLock: any = null;
  scenarioSummary: boolean = false;

  storageBlocked: boolean = false;
  missingEditions: string[] = [];
  private missingEditionsModel: GameModel | undefined;
  private storageSaving: boolean = false;
  private storagePending: boolean = false;
  autoBackupTimeout: any = null;

  ready: boolean = false;

  constructor(game: Game) {
    this.game = game;
    this.lastSaveTimestamp = new Date().getTime();
  }

  async init(tool: boolean = false) {
    try {
      const gameModel = await storageManager.readGameModel();
      gameModel.server = false;
      this.missingEditions = tool ? [] : this.missingEditionData(gameModel);
      if (this.missingEditions.length) {
        this.missingEditionsModel = gameModel;
      } else {
        this.game.fromModel(gameModel);
      }
    } catch {
      if (!tool) {
        storageManager.writeGameModel(this.game.toModel());
      }
    }

    this.updateBlocked = false;
    gameManager.randomManager.previewOutsideChanges = !tool;

    if (!this.missingEditions.length) {
      gameManager.serverSyncManager.initServer();
    }

    await this.loadStorage();

    this.ready = true;
    gameManager.triggerUiChange(false);
  }

  // editions used by the stored game whose data failed to load, loading it would drop everything depending on that data
  missingEditionData(model: GameModel): string[] {
    if (!gameManager.editionManager.failedEditionDataUrls.length) {
      return [];
    }
    const editions = [
      model.edition,
      ...(model.characters || []).map((character) => character.edition),
      ...(model.monsters || []).map((monster) => monster.edition),
      model.scenario?.edition,
      ...(model.sections || []).map((section) => section.edition)
    ];
    return editions.filter(
      (edition, index): edition is string =>
        !!edition &&
        editions.indexOf(edition) === index &&
        !gameManager.editionManager.editionData.some((editionData) => editionData.edition === edition)
    );
  }

  loadWithMissingEditions() {
    const model = this.missingEditionsModel;
    if (!model) {
      return;
    }
    this.missingEditions = [];
    this.missingEditionsModel = undefined;
    this.game.fromModel(model);
    this.updatePermissions();
    gameManager.serverSyncManager.initServer();
    gameManager.triggerUiChange(false);
  }

  async install() {
    if (this.installPrompt) {
      this.installPrompt.prompt();
      await gameManager.stateManager.installPrompt.userChoice;
      this.installPrompt = null;
    }
  }

  async loadStorage() {
    this.undos = await this.readArray<GameModel>('undo');
    this.redos = await this.readArray<GameModel>('redo');
    gameManager.historyManager.log = await this.readArray<LogEntry>('log');
    gameManager.historyManager.historyVersion++;
    this.updatePermissions();
  }

  async readArray<T>(store: string): Promise<T[]> {
    try {
      return (await storageManager.readAll<T>(store)) || [];
    } catch {
      return [];
    }
  }

  async saveStorage() {
    if (this.storageBlocked || this.missingEditions.length) {
      return;
    }
    if (this.storageSaving) {
      // the running save writes the latest state again
      this.storagePending = true;
      return;
    }
    this.storageSaving = true;
    try {
      do {
        this.storagePending = false;
        await storageManager.writeArray('undo', this.undos);
        if (this.storageBlocked) {
          break;
        }
        await storageManager.writeArray('redo', this.redos);
      } while (this.storagePending && !this.storageBlocked);
    } catch (error) {
      console.error('Failed to save undo/redo storage:', error);
      throw error;
    } finally {
      this.storagePending = false;
      this.storageSaving = false;
    }
  }

  forceUpdateState() {
    gameManager.stateManager.updateBlocked = false;
    gameManager.stateManager.permissions = gameManager.serverSyncManager.permissionBackup;
    gameManager.stateManager.updatePermissions();
    gameManager.triggerUiChange(false);
  }

  reset() {
    storageManager.addBackup(this.game.toModel());
    const revision = this.game.revision;
    // reset in place, all managers share this game instance
    Object.assign(this.game, new Game());
    this.game.revision = revision;
    storageManager.clear('game');
    storageManager.clear('undo');
    storageManager.clear('redo');
    storageManager.clear('log');
    this.undos = [];
    this.redos = [];
    gameManager.historyManager.log = [];
    gameManager.historyManager.historyVersion++;
  }

  saveLocal() {
    if (this.missingEditions.length) {
      return;
    }
    storageManager.writeGameModel(this.game.toModel());
    this.lastSaveTimestamp = new Date().getTime();
  }

  updatePermissions() {
    this.undoPermission = this.hasUndo() && (!this.permissions || !this.updateBlocked) && !this.missingEditions.length;
    this.redoPermission = this.hasRedo() && (!this.permissions || !this.updateBlocked) && !this.missingEditions.length;
    this.characterPermissions = {};

    this.game.figures.forEach((figure) => {
      if (figure instanceof Character) {
        this.characterPermissions[figure.name + '|' + figure.edition] =
          !this.permissions ||
          (this.permissions && (this.permissions.characters || this.permissions.character.some((value) => sameIdentifier(value, figure))));
      }
    });

    if (this.game.party.retirements) {
      this.game.party.retirements.forEach((model) => {
        this.characterPermissions[model.name + '|' + model.edition] =
          !this.permissions ||
          (this.permissions && (this.permissions.characters || this.permissions.character.some((value) => sameIdentifier(value, model))));
      });
    }

    this.monsterPermissions = {};
    this.game.figures.forEach((figure) => {
      if (figure instanceof Monster) {
        this.monsterPermissions[figure.name + '|' + figure.edition] =
          !this.permissions ||
          (this.permissions && (this.permissions.monsters || this.permissions.monster.some((value) => sameIdentifier(value, figure))));
      }
    });
  }

  before(...info: (string | number | boolean)[]) {
    window.document.body.classList.add('working');
    // a change received from the server sends no update
    this.checkpoint = info.length && ('' + info[0]).startsWith('serverSync') ? undefined : this.stacks();
    this.addToUndo((info && info.map((value) => '' + value)) || []);
    gameManager.randomManager.beginChange();
  }

  /**
   * Another client's change from a merging server, about to be applied: an undo snapshot and its log entry, keyed by
   * the change's server revision.
   */
  beforeRemote(revision: number, type: 'update' | 'undo' | 'redo', info: string[]) {
    window.document.body.classList.add('working');
    this.checkpoint = undefined;
    this.addToUndo(info, { revision, type });
    gameManager.randomManager.beginChange();
  }

  // the log and undo are keyed by server revision: the server merges
  private mur(): boolean {
    return gameManager.serverSyncManager.mur();
  }

  /**
   * Start an automatic change done in background (e.g. auto. clock out), must be finished with `afterAutomatic()`.
   * No undo snapshot is created, so the redo history is kept. The change only gets logged.
   */
  beforeAutomatic(...info: (string | number | boolean)[]) {
    window.document.body.classList.add('working');
    this.checkpoint = this.stacks();
    const entry = gameManager.historyManager.createLog('automatic', (info && info.map((value) => '' + value)) || []);
    if (this.mur()) {
      gameManager.historyManager.keyEntry(entry, { revision: this.game.revision + 1, pending: true });
    }
    gameManager.historyManager.addLog(entry);
    gameManager.randomManager.beginChange();
  }

  /** finish an automatic change: persist and sync it, without changing the effective revision (undo/redo position) */
  async afterAutomatic(timeout: number = 1) {
    // a merging server keys the log by its revisions, the offset isn't used
    if (!this.mur()) {
      this.game.revisionOffset += 1;
    }
    // after() sends the update before its first await
    this.automaticChange = true;
    let after: Promise<void>;
    try {
      after = this.after(timeout);
    } finally {
      this.automaticChange = false;
    }
    this.lastAction = 'automatic';
    await after;
  }

  async after(
    timeout: number = 1,
    autoBackup: boolean = false,
    revisionChange: number = 1,
    type: string = 'game',
    revision: number = 0,
    undolength: number = 1,
    // an undo or redo with a merging server: its label, its log entry and the fields naming what it reverts
    sync: { undoinfo: string[]; entry: LogEntry; fields?: Record<string, unknown> } | undefined = undefined
  ) {
    gameManager.randomManager.endChange();
    this.undoRevert = undefined;
    // set synchronously, a server error for this message must be able to revert it in the right direction
    this.lastAction = type === 'game-undo' ? 'undo' : type === 'game-redo' ? 'redo' : 'update';
    this.game.revision += revisionChange;
    this.saveLocal();
    // offline, an update may still be kept to be sent after a reconnect
    if (gameManager.serverSyncManager.takesUpdate(type)) {
      const lastEntry: LogEntry | undefined = gameManager.historyManager.log[gameManager.historyManager.log.length - 1];
      let undoInfo: string[] | undefined = sync && sync.undoinfo;
      if (
        !sync &&
        lastEntry &&
        ((type === 'game' && lastEntry.type === 'update') ||
          (type === 'game-undo' && lastEntry.type === 'undo') ||
          (type === 'game-redo' && lastEntry.type === 'redo'))
      ) {
        undoInfo = lastEntry.info;
      }
      const automatic = this.automaticChange && !!lastEntry && lastEntry.type === 'automatic';
      // who made the change and its label, for the notice and the log if the server rejects it
      const meta: UpdateMeta = {
        origin: this.automaticChange ? 'automatic' : gameManager.serverSyncManager.remoteCommand ? 'remote' : 'player',
        info: undoInfo || (automatic ? lastEntry.info : undefined),
        entry: sync ? sync.entry : undoInfo || automatic ? lastEntry : undefined,
        checkpoint: this.checkpoint
      };

      if (
        gameManager.serverSyncManager.sendUpdate(
          type,
          {
            payload: this.game.toModel(),
            undoinfo: undoInfo,
            revision: revision,
            undolength: undolength,
            ...(sync && sync.fields)
          },
          meta
        )
      ) {
        window.document.body.classList.add('server-sync');
      }
    }
    this.checkpoint = undefined;

    if (
      autoBackup ||
      (settingsManager.settings.autoBackup > 0 &&
        (this.game.revision + this.game.revisionOffset) % settingsManager.settings.autoBackup === 0)
    ) {
      await this.autoBackup();
    }

    if (timeout && settingsManager.settings.animations) {
      setTimeout(() => {
        gameManager.triggerUiChange(false);
        window.document.body.classList.remove('working', 'server-sync');
      }, timeout * settingsManager.settings.animationSpeed);
    } else {
      gameManager.triggerUiChange(false);
      window.document.body.classList.remove('working', 'server-sync');
    }
  }

  async autoBackup(filename: string = '', forceDownload: boolean = false) {
    if (this.autoBackupTimeout) {
      return;
    }

    if (this.storageBlocked || this.storageSaving) {
      this.autoBackupTimeout = setTimeout(() => {
        this.autoBackupTimeout = null;
        this.autoBackup();
      }, 100);
    } else {
      window.document.body.classList.add('working', 'server-sync');
      try {
        const datadump: any = await storageManager.datadump();
        if (!filename) {
          filename = 'ghs-autobackup-' + new Date().toISOString() + '.json';
        }

        if (!forceDownload && settingsManager.settings.autoBackupUrl && settingsManager.settings.autoBackupUrl.url) {
          try {
            this.backupError = undefined;
            const xhr = new XMLHttpRequest();
            let url = settingsManager.settings.autoBackupUrl.url;
            url = url.replaceAll('{FILENAME}', filename);
            const windowsFilename = filename.replace(/[\\/:*?"<>|]/g, '_');
            url = url.replaceAll('{WINDOWS_FILENAME}', windowsFilename);
            xhr.open(
              settingsManager.settings.autoBackupUrl.method,
              url,
              true,
              settingsManager.settings.autoBackupUrl.username,
              settingsManager.settings.autoBackupUrl.password
            );

            let data: string | FormData = JSON.stringify(datadump);
            if (settingsManager.settings.autoBackupUrl.fileUpload) {
              data = new FormData();
              data.append(filename, new File([JSON.stringify(datadump)], filename, { type: 'application/json' }));
            } else {
              xhr.setRequestHeader('Content-Type', 'application/json');
            }

            if (settingsManager.settings.autoBackupUrl.authorization) {
              xhr.setRequestHeader('Authorization', settingsManager.settings.autoBackupUrl.authorization);
            }

            xhr.send(data);

            xhr.addEventListener('error', (event) => {
              this.backupError = -1;
              console.warn('Could not post autobackup', settingsManager.settings.autoBackupUrl, event);
            });

            xhr.addEventListener('readystatechange', () => {
              if (xhr.readyState === XMLHttpRequest.DONE) {
                if (xhr.status >= 400) {
                  this.backupError = xhr.status;
                  console.warn('Could not post autobackup', settingsManager.settings.autoBackupUrl, xhr.status, xhr.responseText);
                }
              }
            });
          } catch (error) {
            this.backupError = -1;
            console.warn('Could not post autobackup', settingsManager.settings.autoBackupUrl, error);
          }
        } else {
          downloadJson(datadump, filename);
        }
      } catch {
        console.warn('Could not create autobackup');
      }
      window.document.body.classList.remove('working', 'server-sync');
    }
  }

  // the undo and redo stacks as they are, the snapshots themselves are never changed
  private stacks(): { undos: GameModel[]; redos: GameModel[] } {
    return { undos: [...this.undos], redos: [...this.redos] };
  }

  /** the server rejected changes: back to the undo and redo stacks from before the first of them */
  restoreStacks(checkpoint: { undos: GameModel[]; redos: GameModel[] }) {
    this.undos = [...checkpoint.undos];
    this.redos = [...checkpoint.redos];
    this.undoRevert = undefined;
    gameManager.historyManager.historyVersion++;
    this.saveStorage();
  }

  addToUndo(info: string[], remote: { revision: number; type: 'update' | 'undo' | 'redo' } | undefined = undefined) {
    this.undos.push(this.game.toModel());
    const maxUndos = storageManager.db ? settingsManager.settings.maxUndo : Math.min(settingsManager.settings.maxUndo, 50);
    const trimmed = this.undos.length > maxUndos ? this.undos.splice(0, this.undos.length - maxUndos) : [];
    this.undoRevert = { redos: this.redos, trimmed: trimmed };

    if (this.redos.length > 5) {
      storageManager.addBackup(this.redos[0]);
    }

    this.redos = [];

    // the snapshot has the effective revision of the current game, which links the entry to it
    const server = !!remote || (info.length > 0 && info[0] === 'serverSync');
    const entry = gameManager.historyManager.createLog(remote ? remote.type : 'update', info, server);
    if (this.mur()) {
      // keyed by server revision, linked to the snapshot by its revision; an own change by its seq until acknowledged
      gameManager.historyManager.keyEntry(
        entry,
        remote
          ? { revision: remote.revision, snapshot: this.game.revision, reverts: revertsOf(info) }
          : { revision: this.game.revision + 1, snapshot: this.game.revision, pending: !server || undefined }
      );
    }
    gameManager.historyManager.addLog(entry);

    this.saveStorage();
  }

  revertLastUndo() {
    gameManager.randomManager.endChange();
    const snapshot = this.undos.splice(this.undos.length - 1, 1)[0];
    if (this.undoRevert) {
      this.undos.unshift(...this.undoRevert.trimmed);
      this.redos = this.undoRevert.redos;
      this.undoRevert = undefined;
    }
    if (snapshot) {
      const revision = this.game.revision;
      const revisionOffset = this.game.revisionOffset;
      this.game.fromModel(snapshot);
      this.game.revision = revision;
      this.game.revisionOffset = revisionOffset;
    }
    const lastEntry = gameManager.historyManager.log[gameManager.historyManager.log.length - 1];
    if (lastEntry && lastEntry.type === 'update') {
      gameManager.historyManager.log.pop();
      storageManager.removeLast('log', gameManager.historyManager.log).catch((error) => console.error('Failed to save log:', error));
    }
    gameManager.historyManager.historyVersion++;
    window.document.body.classList.remove('working', 'server-sync');
    this.saveStorage();
    gameManager.triggerUiChange(false);
  }

  hasUndo(): boolean {
    return this.undos.length > 0;
  }

  undo(sync: boolean = true) {
    this.fixedUndo(1, sync);
  }

  fixedUndo(undolength: number, sync: boolean = true) {
    if (undolength > 0 && undolength <= this.undos.length && !this.missingEditions.length && sync && this.mur()) {
      this.murUndo(undolength);
    } else if (undolength > 0 && undolength <= this.undos.length && !this.missingEditions.length) {
      window.document.body.classList.add('working');
      this.checkpoint = this.stacks();
      const entry = gameManager.historyManager.history().undo[this.undos.length - 1];
      gameManager.historyManager.addLog(
        gameManager.historyManager.createLog(
          'undo',
          entry ? entry.info : [],
          false,
          effectiveRevision(this.undos[this.undos.length - undolength]),
          undolength
        )
      );
      this.redos.push(this.game.toModel());
      const revision = this.game.revision;
      const revisionOffset = this.game.revisionOffset + undolength - 1;
      const undos = this.undos.splice(this.undos.length - undolength, undolength);
      for (let i = undos.length - 1; i > 0; i--) {
        this.redos.push(undos[i]);
      }
      const gameModel: GameModel = undos[0];
      this.game.fromModel(gameModel);
      this.game.revision = revision;
      // after() increases the revision by one when syncing
      this.game.revisionOffset = revisionOffset + (sync ? 2 : 1);
      this.saveStorage();
      if (sync) {
        this.after(1, false, 1, 'game-undo', undos[0].revision - (undos[0].revisionOffset || 0), undolength);
      } else {
        this.saveLocal();
        gameManager.triggerUiChange(false);
      }
      this.lastAction = 'undo';
    }
  }

  hasRedo(): boolean {
    return this.redos.length > 0;
  }

  redo(sync: boolean = true) {
    this.fixedRedo(1, sync);
  }

  fixedRedo(redolength: number, sync: boolean = true) {
    if (redolength > 0 && redolength <= this.redos.length && !this.missingEditions.length && sync && this.mur()) {
      this.murRedo(redolength);
    } else if (redolength > 0 && redolength <= this.redos.length && !this.missingEditions.length) {
      window.document.body.classList.add('working');
      this.checkpoint = this.stacks();
      const entry = gameManager.historyManager.history().redo[redolength - 1];
      gameManager.historyManager.addLog(
        gameManager.historyManager.createLog(
          'redo',
          entry ? entry.info : [],
          false,
          effectiveRevision(this.redos[this.redos.length - redolength]),
          redolength
        )
      );
      this.undos.push(this.game.toModel());
      const revision = this.game.revision;
      const revisionOffset = this.game.revisionOffset - redolength + 1;
      const redos = this.redos.splice(this.redos.length - redolength, redolength);
      for (let i = redos.length - 1; i > 0; i--) {
        this.undos.push(redos[i]);
      }
      const gameModel: GameModel = redos[0];
      this.game.fromModel(gameModel);
      this.game.revision = revision;
      // after() increases the revision by one when syncing
      this.game.revisionOffset = revisionOffset - (sync ? 0 : 1);
      this.saveStorage();
      if (sync) {
        this.after(1, false, 1, 'game-redo', redos[0].revision - (redos[0].revisionOffset || 0), redolength);
      } else {
        this.saveLocal();
        gameManager.triggerUiChange(false);
      }
      this.lastAction = 'redo';
    }
  }

  /**
   * Undo with a merging server (docs/multi-user-resilience.md, "Undo and redo name a revision"): restores the snapshot
   * `steps` back as before, and names the server revisions of the steps it undoes (`revert`), all in one update, so
   * the server reverts only those and keeps later changes that don't collide. Several steps leave one redo snapshot.
   * Offline, or for a change the server hasn't acknowledged yet, the restored snapshot goes as a new change instead.
   */
  private murUndo(steps: number) {
    window.document.body.classList.add('working');
    this.checkpoint = this.stacks();
    const index = this.undos.length - steps;
    const current = this.game.toModel();
    const revertSteps = gameManager.historyManager.revertSteps(index, current);
    const revisions = revertSteps && [...new Set(revertSteps.flatMap((step) => step.revisions))].sort((a, b) => b - a);
    const info = revertInfo('undo', revisions);
    const entry = gameManager.historyManager.keyEntry(gameManager.historyManager.createLog('undo', info, false, undefined, steps), {
      revision: this.game.revision + 1,
      pending: true,
      reverts: revisions || [],
      redoSnapshot: current.revision
    });
    gameManager.historyManager.addLog(entry);
    this.redos.push(current);
    this.restore(this.undos.splice(index)[0]);
    this.saveStorage();
    const byRevision = !!revertSteps && gameManager.serverSyncManager.connected();
    this.after(1, false, 1, byRevision ? 'game-undo' : 'game', 0, steps, {
      undoinfo: info,
      entry,
      fields: byRevision ? revertFields(revertSteps) : undefined
    });
    this.lastAction = 'undo';
  }

  /** redo with a merging server: names the own undos it reverts, or offline goes as a new change, see `murUndo()` */
  private murRedo(steps: number) {
    window.document.body.classList.add('working');
    this.checkpoint = this.stacks();
    const current = this.game.toModel();
    const redoSteps = gameManager.historyManager.redoSteps(steps, current);
    const revisions = redoSteps && redoSteps.flatMap((step) => step.revisions).sort((a, b) => b - a);
    const info = revertInfo('redo', revisions);
    const entry = gameManager.historyManager.keyEntry(gameManager.historyManager.createLog('redo', info, false, undefined, steps), {
      revision: this.game.revision + 1,
      pending: true,
      reverts: revisions || [],
      snapshot: current.revision
    });
    gameManager.historyManager.addLog(entry);
    this.undos.push(current);
    this.restore(this.redos.splice(this.redos.length - steps)[0]);
    this.saveStorage();
    const byRevision = !!redoSteps && gameManager.serverSyncManager.connected();
    this.after(1, false, 1, byRevision ? 'game-redo' : 'game', 0, steps, {
      undoinfo: info,
      entry,
      fields: byRevision ? revertFields(redoSteps) : undefined
    });
    this.lastAction = 'redo';
  }

  // a snapshot restored, keeping the revision (the offset too: a merging server doesn't use it)
  private restore(model: GameModel) {
    const revision = this.game.revision;
    const revisionOffset = this.game.revisionOffset;
    this.game.fromModel(model);
    this.game.revision = revision;
    this.game.revisionOffset = revisionOffset;
  }

  clearUndos() {
    this.undos = [];
    gameManager.historyManager.historyVersion++;
    this.saveStorage();
  }

  clearRedos() {
    this.redos = [];
    gameManager.historyManager.historyVersion++;
    this.saveStorage();
  }
}
