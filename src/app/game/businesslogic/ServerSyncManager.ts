import { signal } from '@angular/core';
import { commandManager, gameManager, settingsManager, storageManager } from 'src/app/game/businesslogic/Managers';
import { changeLabel, LabelText, rejectionNotice } from 'src/app/game/businesslogic/SyncLabels';
import { DroppedUpdate, SEQ_TYPES, SyncState, UpdateMeta } from 'src/app/game/businesslogic/SyncState';
import { isCurrentData } from 'src/app/game/model/DataVersion';
import { Game, GameModel } from 'src/app/game/model/Game';
import { effectiveRevision } from 'src/app/game/model/LogEntry';
import { Permissions } from 'src/app/game/model/Permissions';
import { localSettings, Settings } from 'src/app/game/model/Settings';

/** how long a rejection notice shows, in ms */
export const NOTICE_TIME = 10000;

/** a notice that the server rejected changes this player made */
export type RejectionNotice = LabelText & { id: number; reason: string };

export class ServerSyncManager {
  game: Game;
  ws: WebSocket | undefined;
  serverError: string = '';
  permissionBackup: Permissions | undefined;
  connectionTries: number = 0;
  serverVersion: string = '';
  automaticTheme: boolean = true;
  sync: SyncState = new SyncState();
  // a remote command (REST API) is running, its update isn't the player's own
  remoteCommand: boolean = false;
  /** the notices for rejected changes of this player, newest last */
  readonly notices = signal<RejectionNotice[]>([]);
  private noticeId: number = 0;
  private pendingMigration: Promise<void> | undefined;
  // a rejection drops changes: the next game state applied replaces them, back to the undo and redo stacks before them
  private afterRejection: { checkpoint: { undos: GameModel[]; redos: GameModel[] } | undefined } | undefined;

  constructor(game: Game) {
    this.game = game;
  }

  initServer() {
    if (this.configured()) {
      if (settingsManager.settings.serverAutoconnect) {
        this.connect();
      } else {
        gameManager.stateManager.updateBlocked = true;
        gameManager.stateManager.permissions = new Permissions();
        gameManager.stateManager.updatePermissions();
      }
    }
  }

  buildWsUrl(protocol: string, serverUrl: string, port: number | string) {
    const urls = serverUrl.split('/');
    const url = urls[0];
    let path: string = '';
    if (urls.length > 1) {
      path = '/' + urls.splice(1, urls.length + 1).join('/');
    }
    path = protocol + url + ':' + (port + '') + path;
    return path;
  }

  configured(): boolean {
    return !!(settingsManager.settings.serverUrl && settingsManager.settings.serverPort && settingsManager.settings.serverCode);
  }

  // the sync id and numbering belong to one server and game code
  private syncTarget(): string {
    const settings = settingsManager.settings;
    return (settings.serverWss ? 'wss://' : 'ws://') + settings.serverUrl + ':' + settings.serverPort + ' ' + settings.serverCode;
  }

  connect() {
    if (
      !gameManager.stateManager.missingEditions.length &&
      settingsManager.settings.serverUrl &&
      settingsManager.settings.serverPort &&
      settingsManager.settings.serverCode
    ) {
      this.disconnect();
      this.connectionTries++;
      this.automaticTheme = true;
      this.sync.use(this.syncTarget());
      const protocol = settingsManager.settings.serverWss ? 'wss://' : 'ws://';
      const url = this.buildWsUrl(protocol, settingsManager.settings.serverUrl, settingsManager.settings.serverPort);
      if (settingsManager.settings.logServerMessages) console.debug('WS preparing ' + url);
      this.ws = new WebSocket(url);
      this.ws.onmessage = (ev) => this.onMessage(ev);
      this.ws.onopen = (ev) => this.onOpen(ev);
      this.ws.onclose = (ev) => this.onClose(ev);
      this.ws.onerror = (ev) => this.onError(ev);
    }
  }

  disconnect() {
    gameManager.stateManager.permissions = undefined;
    gameManager.stateManager.updatePermissions();
    if (this.ws && this.ws.readyState !== WebSocket.CLOSED) {
      if (settingsManager.settings.logServerMessages) console.debug(`WS closing`);
      this.ws.close();
    }
  }

  onMessage(ev: any): any {
    let message: any;
    try {
      message = JSON.parse(ev.data);
    } catch (e) {
      this.onMessageError(ev, e);
      return;
    }

    // games of older clients get migrated first, following messages have to wait to keep the order
    if (this.pendingMigration || this.needsMigration(message)) {
      const pending = (this.pendingMigration || Promise.resolve())
        .then(() => (this.needsMigration(message) ? this.migrateMessage(message) : undefined))
        .then(() => this.handleMessage(message, ev));
      this.pendingMigration = pending;
      pending.finally(() => {
        if (this.pendingMigration === pending) {
          this.pendingMigration = undefined;
        }
      });
      return;
    }

    this.handleMessage(message, ev);
  }

  needsMigration(message: any): boolean {
    return ['game', 'game-undo', 'game-redo'].includes(message?.type) && !!message.payload && !isCurrentData(message.payload);
  }

  async migrateMessage(message: any) {
    try {
      const [{ migrateGame }, { MigrationContext }] = await Promise.all([
        import('src/app/game/migration/Migration'),
        import('src/app/game/migration/MigrationContext')
      ]);
      const ctx = new MigrationContext(gameManager.editionManager.editionData, { events: settingsManager.settings.events });
      message.payload = migrateGame(message.payload, ctx);
      if (ctx.changes.length) {
        console.info('Migrated game from server', ctx.changes);
      }
    } catch (error) {
      console.error('Migration of game from server failed', error);
    }
  }

  handleMessage(message: any, ev: any) {
    try {
      gameManager.stateManager.updateBlocked = false;

      if (message.serverVersion) {
        this.serverVersion = message.serverVersion;
      }

      if (settingsManager.settings.logServerMessages) console.debug('WS received ' + message.type, ev);
      // before its ack drops the rejected update
      if (message.type === 'rejected') {
        this.onRejected(message);
      }
      this.sync.acknowledge(message.ack);
      switch (message.type) {
        case 'rejected':
          this.serverError = '';
          break;
        case 'game':
          // the first game of a connection answers its request-game
          const reply = this.sync.awaitingGame;
          if (reply) {
            this.sync.answered(message);
          }
          this.onGameMessage(message);
          if (reply) {
            this.resend();
          }
          break;
        case 'game-undo':
          this.onGameHistoryMessage(message, true);
          break;
        case 'game-redo':
          this.onGameHistoryMessage(message, false);
          break;
        case 'game-update':
          const gameUpdate: GameModel = message.payload as GameModel;
          if (this.game.revision === gameUpdate.revision) {
            this.syncStart();
            this.game.playSeconds = gameUpdate.playSeconds;
            this.game.server = gameUpdate.server;
            gameManager.stateManager.saveLocal();
            gameManager.triggerUiChange(true);
            this.syncEnd();
            this.serverError = '';
          }
          break;
        case 'requestUpdate':
          gameManager.stateManager.after(1, false, 0, 'game-update');
          this.serverError = '';
          break;
        case 'settings':
          this.onSettingsMessage(message);
          break;
        case 'permissions':
          gameManager.stateManager.permissions = (message.payload as Permissions) || undefined;
          this.permissionBackup =
            (gameManager.stateManager.permissions && JSON.parse(JSON.stringify(gameManager.stateManager.permissions))) || undefined;
          gameManager.stateManager.updatePermissions();
          this.serverError = '';
          break;
        case 'ping':
          console.debug('Received ping answer...');
          break;
        case 'remoteCommand':
          if (message.payload && (this.game.server || message.payload.force)) {
            console.debug('remoteCommand:', message.payload);
            this.remoteCommand = true;
            try {
              commandManager.execute(message.payload.id, true, ...(message.payload.parameters || []));
            } finally {
              this.remoteCommand = false;
            }
          }
          break;
        case 'error':
          this.onErrorMessage(message, ev);
          break;
        default:
          gameManager.triggerUiChange(false);
      }
    } catch (e) {
      this.onMessageError(ev, e);
    }
  }

  onMessageError(ev: any, e: unknown) {
    gameManager.stateManager.errorLog.push(ev.data);
    this.serverError = ev.data;
    console.error('[GHS] ' + ev.data, e);
    window.document.body.classList.remove('working', 'server-sync');
  }

  // show the sync state while a message is applied
  private syncStart(working: boolean = true) {
    window.document.body.classList.add(...(working ? ['working', 'server-sync'] : ['server-sync']));
  }

  private syncEnd(working: boolean = true) {
    setTimeout(() => {
      window.document.body.classList.remove(...(working ? ['working', 'server-sync'] : ['server-sync']));
    }, 1);
  }

  // with a merging server, a game state that doesn't account for all own updates is only logged, a later one covers them
  private skipBehind(message: any, type: 'update' | 'undo' | 'redo'): boolean {
    if (!this.sync.behind(message.ack)) {
      return false;
    }
    if (type !== 'update') {
      gameManager.historyManager.addServerLog(type, message.payload as GameModel, message);
    } else if (Array.isArray(message.undoinfo) && message.undoinfo.length) {
      const undoinfo: string[] = message.undoinfo.map((value: any) => '' + value);
      const info = undoinfo[0] === 'serverSync' ? undoinfo : ['serverSync', ...undoinfo];
      gameManager.historyManager.addLog(gameManager.historyManager.createLog('update', info, true));
    }
    if (settingsManager.settings.logServerMessages) console.debug('WS skipped ' + message.type + ' behind own updates, ack ' + message.ack);
    this.serverError = '';
    return true;
  }

  onGameMessage(message: any) {
    if (this.skipBehind(message, 'update')) {
      return;
    }
    this.syncStart();
    const gameModel: GameModel = message.payload as GameModel;
    const previous = this.game.toModel();
    const base = this.sync.serialize(gameModel);
    const rejection = this.afterRejection;
    this.afterRejection = undefined;

    if (this.automaticTheme && !!gameModel.edition) {
      this.automaticTheme = false;
      settingsManager.automaticTheme(gameModel.edition, this.game.edition);
    }

    if (rejection) {
      // the game state after a rejection drops this client's changes, their undo snapshots go too
      if (rejection.checkpoint) {
        gameManager.stateManager.restoreStacks(rejection.checkpoint);
      }
    } else if (this.game.revision > gameModel.revision) {
      gameManager.stateManager.before();
      storageManager.addBackup(this.game.toModel());
      console.warn('An older revision was loaded from server, created a backup of previous state.');
      gameManager.stateManager.saveLocal();
      gameManager.stateManager.before('serverSyncEmpty');
    }
    const undoinfo = message.undoinfo;
    if (undoinfo) {
      if (undoinfo.length > 0 && undoinfo[0] === 'serverSync') {
        gameManager.stateManager.before('serverSync', ...undoinfo.slice(1));
      } else if (effectiveRevision(this.game) < effectiveRevision(gameModel)) {
        gameManager.stateManager.before('serverSync', ...undoinfo);
      }
    }

    this.game.fromModel(gameModel, true);
    this.sync.applied(gameModel.revision, base);
    gameManager.lockoutManager.lockChanges(previous, this.game.toModel());
    gameManager.stateManager.saveLocal();
    gameManager.triggerUiChange(true);
    this.syncEnd();
    this.serverError = '';
  }

  // undo (or redo) of another client, the own undo and redo stacks follow it
  onGameHistoryMessage(message: any, undo: boolean) {
    if (this.skipBehind(message, undo ? 'undo' : 'redo')) {
      return;
    }
    this.syncStart();
    const gameModel: GameModel = message.payload as GameModel;
    const previous = this.game.toModel();
    const base = this.sync.serialize(gameModel);
    gameManager.historyManager.addServerLog(undo ? 'undo' : 'redo', gameModel, message);

    const stateManager = gameManager.stateManager;
    const from = undo ? stateManager.undos : stateManager.redos;
    const to = undo ? stateManager.redos : stateManager.undos;
    const direction = undo ? -1 : 1;

    if (message.revision !== undefined) {
      const revision = message.revision || 0;
      // snapshots between the current game and the revision move to the other stack
      const passed = (model: GameModel) => (effectiveRevision(model) - revision) * direction < 0;
      let count = 0;
      let next = from.pop();
      while (next && passed(next)) {
        to.push(next);
        count++;
        next = from.pop();
      }
      // the snapshot of the revision gets replaced by the received game, a snapshot beyond it stays
      if (next && effectiveRevision(next) !== revision) {
        from.push(next);
      }
      to.splice(to.length - count, 0, this.game.toModel());
    } else {
      to.push(this.game.toModel());
      const next = from[from.length - 1];
      if (next && effectiveRevision(next) === effectiveRevision(this.game) + direction) {
        from.pop();
      }
    }

    this.game.fromModel(gameModel, true);
    this.sync.applied(gameModel.revision, base);
    gameManager.lockoutManager.lockChanges(previous, this.game.toModel());
    stateManager.saveLocal();
    stateManager.saveStorage();
    gameManager.triggerUiChange(true);
    this.syncEnd();
    this.serverError = '';
  }

  /**
   * The server rejected an update of this client (docs/multi-user-resilience.md, "Rejection"). It is dropped with
   * every kept update built on it, so none is resent, and the game state that follows replaces them. Each is logged as
   * rejected, and the player gets a notice for the ones they made, not for automatic changes or remote commands.
   */
  onRejected(message: any) {
    const dropped = this.sync.reject(message.seq);
    if (settingsManager.settings.logServerMessages) console.debug('WS rejected seq ' + message.seq + ': ' + message.reason, dropped);
    if (!dropped.length) {
      // dropped already, with the rejection of an update it was built on
      return;
    }
    const reason: string = typeof message.reason === 'string' ? message.reason : '';
    const groups: string[] = Array.isArray(message.groups) ? message.groups.map((group: any) => '' + group) : [];
    // updates built on a rejected one are rejected with it, the server can't tell whether they depended on it
    const carried = reason === 'not-confirmed' ? reason : 'rejected-base';
    const reasonOf = (update: DroppedUpdate) => (update.seq === message.seq ? reason : carried);
    const checkpoint = dropped[0].meta.checkpoint as { undos: GameModel[]; redos: GameModel[] } | undefined;
    this.afterRejection = { checkpoint };

    gameManager.historyManager.addRejected(
      dropped.map((update) => ({
        info: update.meta.info,
        entry: update.meta.entry,
        type: update.type,
        reason: reasonOf(update),
        groups: update.seq === message.seq ? groups : []
      }))
    );

    const own = dropped.filter((update) => update.meta.origin === 'player');
    if (own.length) {
      // the reason of the first one shown: when the rejected update was an automatic one, its collision isn't the player's
      const shownReason = reasonOf(own[0]);
      this.notify(
        shownReason,
        own.map((update) => changeLabel(update.meta.info, update.type)),
        shownReason === reason ? groups : []
      );
    }
    gameManager.triggerUiChange(false);
  }

  /** shows a rejection notice for a while */
  notify(reason: string, changes: string[], groups: string[]) {
    const notice: RejectionNotice = { id: ++this.noticeId, reason, ...rejectionNotice(reason, changes, groups) };
    this.notices.update((notices) => [...notices, notice]);
    setTimeout(() => this.dismissNotice(notice.id), NOTICE_TIME);
  }

  dismissNotice(id: number) {
    if (this.notices().some((notice) => notice.id === id)) {
      this.notices.update((notices) => notices.filter((notice) => notice.id !== id));
    }
  }

  onSettingsMessage(message: any) {
    this.syncStart(false);
    if (settingsManager.settings.serverSettings) {
      // no settings on server, store own settings first
      if (!message.payload) {
        this.sendSettings();
      } else {
        const settings: Settings = message.payload as Settings;
        // keep local
        localSettings.forEach((setting) => {
          settings[setting] = settingsManager.settings[setting];
        });

        settings.serverCode = settingsManager.settings.serverCode;

        settingsManager.setSettings(Object.assign(new Settings(), settings));
        storageManager.write('settings', 'default', settingsManager.settings);
      }
    }
    this.syncEnd(false);
    this.serverError = '';
  }

  onErrorMessage(message: any, ev: any) {
    console.warn('[GHS] Error: ', message);
    const text: string = message.message || '';
    if (text.startsWith('Permission(s) missing') || text.startsWith('invalid revision')) {
      if (gameManager.stateManager.lastAction === 'redo' || gameManager.stateManager.lastAction === 'update') {
        gameManager.stateManager.undo(false);
      } else if (gameManager.stateManager.lastAction === 'undo') {
        gameManager.stateManager.redo(false);
      }
    }
    if (text.startsWith('Invalid game code')) {
      console.warn('Disconnect...');
      ev.target?.close();
    }
    this.serverError = JSON.stringify(message);
    window.document.body.classList.remove('working', 'server-sync');
  }

  onOpen(ev: Event) {
    if (settingsManager.settings.logServerMessages) console.debug('WS opened', ev);
    const ws = ev.target as WebSocket;
    if (this.connected(ws)) {
      this.connectionTries = 0;
      gameManager.stateManager.updateBlocked = false;
      gameManager.stateManager.permissions = this.permissionBackup;
      this.sync.connected();
      this.send('request-game', { payload: this.game.toModel() }, ws);
      if (settingsManager.settings.serverSettings) {
        this.send('request-settings', {}, ws);
      }
      gameManager.stateManager.updatePermissions();
      gameManager.triggerUiChange(false);
    }
  }

  onClose(ev: Event) {
    if (settingsManager.settings.logServerMessages) console.debug('WS closed', ev);
    this.onDisconnect();
  }

  onError(ev: Event) {
    if (settingsManager.settings.logServerMessages) console.debug('WS error', ev);
    this.onDisconnect();
  }

  private onDisconnect() {
    this.game.server = false;
    gameManager.stateManager.updateBlocked = true;
    this.serverVersion = '';
    gameManager.stateManager.permissions = new Permissions();
    gameManager.stateManager.updatePermissions();
    gameManager.triggerUiChange(false);
  }

  connected(ws: WebSocket | undefined = this.ws): ws is WebSocket {
    return !!ws && ws.readyState === WebSocket.OPEN && !!settingsManager.settings.serverCode;
  }

  // every message names the client, so every answer carries its ack
  private message(type: string, data: Record<string, unknown>): string {
    return JSON.stringify({ code: settingsManager.settings.serverCode, type: type, client: this.sync.client, ...data });
  }

  // sends a message for the own game code, false if not connected
  send(type: string, data: Record<string, unknown> = {}, ws: WebSocket | undefined = this.ws): boolean {
    if (!this.connected(ws)) {
      return false;
    }
    this.sync.use(this.syncTarget());
    if (settingsManager.settings.logServerMessages) console.debug('WS sending ' + type);
    ws.send(this.message(type, data));
    return true;
  }

  // whether an update of this type gets sent now, or kept to be sent after a reconnect
  takesUpdate(type: string): boolean {
    if (this.connected()) {
      return true;
    }
    if (!SEQ_TYPES.includes(type) || !this.configured()) {
      return false;
    }
    this.sync.use(this.syncTarget());
    return this.sync.queueing(false);
  }

  /**
   * Sends a game update numbered with its seq and what it was built on, false if not connected.
   * Offline it is kept for a resend if the last connection was to a merging server.
   */
  sendUpdate(type: string, data: Record<string, unknown>, meta: UpdateMeta = { origin: 'player' }): boolean {
    if (!SEQ_TYPES.includes(type)) {
      return this.send(type, data);
    }
    const open = this.connected();
    if (!open && !this.configured()) {
      return false;
    }
    this.sync.use(this.syncTarget());
    const message = this.sync.numberUpdate(open, (fields) => this.message(type, { ...data, ...fields }), type, meta);
    if (!open || !message) {
      return false;
    }
    if (settingsManager.settings.logServerMessages) console.debug('WS sending ' + type);
    this.ws!.send(message);
    return true;
  }

  // the updates the server hasn't acknowledged, after the reply to request-game of a merging server
  private resend() {
    const messages = this.sync.resend();
    if (!messages.length || !this.connected()) {
      return;
    }
    if (settingsManager.settings.logServerMessages) console.debug('WS resending ' + messages.length + ' updates');
    messages.forEach((message) => this.ws!.send(message));
  }

  requestSettings() {
    if (settingsManager.settings.serverSettings) {
      this.send('request-settings');
    }
  }

  // restricted game codes need the settings permission to change the shared settings
  canSendSettings(): boolean {
    const permissions = gameManager.stateManager.permissions;
    return settingsManager.settings.serverSettings && (!permissions || permissions.settings);
  }

  sendSettings() {
    if (this.canSendSettings()) {
      this.send('settings', { payload: settingsManager.settings });
    }
  }

  sendPermissions(code: string, permissions: Permissions | undefined) {
    this.send('permissions', { payload: { permissions: permissions, code: code } });
  }

  sendPing() {
    if (this.configured()) {
      if (!this.send('ping')) {
        this.connect();
      }
    }
  }

  wsState(): number {
    if (this.configured()) {
      return (this.ws && this.ws.readyState) || -1;
    } else {
      return -99;
    }
  }
}
