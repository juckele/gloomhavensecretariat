import { Subject } from 'rxjs';
import { commandManager, gameManager, settingsManager, storageManager } from 'src/app/game/businesslogic/Managers';
import {
  API_HEADER,
  API_MIN_HEADER,
  API_VERSION,
  UPGRADE_REQUIRED_CLOSE_CODE,
  UPGRADE_REQUIRED_REASON,
  UpgradeRequired
} from 'src/app/game/model/ApiVersion';
import { isCurrentData } from 'src/app/game/model/DataVersion';
import { Game, GameModel } from 'src/app/game/model/Game';
import { effectiveRevision } from 'src/app/game/model/LogEntry';
import { Permissions } from 'src/app/game/model/Permissions';
import { localSettings, Settings } from 'src/app/game/model/Settings';

// an API version as sent by the server (a semantic version string), undefined if missing
function apiVersionValue(value: unknown): string | undefined {
  return (typeof value === 'string' && value.trim()) || undefined;
}

export class ServerSyncManager {
  game: Game;
  ws: WebSocket | undefined;
  serverError: string = '';
  permissionBackup: Permissions | undefined;
  connectionTries: number = 0;
  serverVersion: string = '';
  // API version of the connected server, a semantic version string; the server compares versions, the client only keeps them
  apiVersion: string | undefined;
  // set while the server refuses this client as too old, kept in memory only: a reload (which also updates the web app) clears it
  upgradeRequired: UpgradeRequired | undefined;
  // emits when the server starts refusing this client as too old
  readonly upgradeRequired$ = new Subject<UpgradeRequired>();
  automaticTheme: boolean = true;
  gameReceived: boolean = false;
  private pendingMigration: Promise<void> | undefined;
  private wsCodes = new WeakMap<WebSocket, string>();

  constructor(game: Game) {
    this.game = game;
  }

  initServer() {
    if (settingsManager.settings.serverUrl && settingsManager.settings.serverPort && settingsManager.settings.serverCode) {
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
      const protocol = settingsManager.settings.serverWss ? 'wss://' : 'ws://';
      const url = this.buildWsUrl(protocol, settingsManager.settings.serverUrl, settingsManager.settings.serverPort);
      if (settingsManager.settings.logServerMessages) console.debug('WS preparing ' + url);
      this.setSocket(new WebSocket(url), settingsManager.settings.serverCode);
    }
  }

  setSocket(ws: WebSocket, code: string) {
    this.wsCodes.set(ws, code);
    this.ws = ws;
    ws.onmessage = (ev) => this.onMessage(ev);
    ws.onopen = (ev) => this.onOpen(ev);
    ws.onclose = (ev) => this.onClose(ev);
    ws.onerror = (ev) => this.onError(ev);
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

      if (apiVersionValue(message.apiVersion)) {
        this.apiVersion = apiVersionValue(message.apiVersion);
      }

      if (this.isUpgradeRequired(message)) {
        if (settingsManager.settings.logServerMessages) console.debug('WS received upgrade-required', ev);
        this.onUpgradeRequired(message);
        ev.target?.close();
        return;
      }

      // the server accepts this client (again)
      this.upgradeRequired = undefined;

      if (settingsManager.settings.logServerMessages) console.debug('WS received ' + message.type, ev);
      switch (message.type) {
        case 'game':
          this.onGameMessage(message);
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
            commandManager.execute(message.payload.id, true, ...(message.payload.parameters || []));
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

  onGameMessage(message: any) {
    this.gameReceived = true;
    this.syncStart();
    const gameModel: GameModel = message.payload as GameModel;

    if (this.automaticTheme && !!gameModel.edition) {
      this.automaticTheme = false;
      settingsManager.automaticTheme(gameModel.edition, this.game.edition);
    }

    if (this.game.revision > gameModel.revision) {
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
    gameManager.stateManager.saveLocal();
    gameManager.triggerUiChange(true);
    this.syncEnd();
    this.serverError = '';
  }

  // undo (or redo) of another client, the own undo and redo stacks follow it
  onGameHistoryMessage(message: any, undo: boolean) {
    this.gameReceived = true;
    this.syncStart();
    const gameModel: GameModel = message.payload as GameModel;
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
    stateManager.saveLocal();
    stateManager.saveStorage();
    gameManager.triggerUiChange(true);
    this.syncEnd();
    this.serverError = '';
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
    if (text.startsWith('invalid revision') || (text.startsWith('Permission(s) missing') && this.gameReceived)) {
      this.send('request-game');
    } else if (text.startsWith('Permission(s) missing')) {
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
    // the refusal message may be lost, the close code still tells
    if ((ev as CloseEvent).code === UPGRADE_REQUIRED_CLOSE_CODE && !this.upgradeRequired) {
      this.onUpgradeRequired({});
    }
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
    this.apiVersion = undefined;
    gameManager.stateManager.permissions = new Permissions();
    gameManager.stateManager.updatePermissions();
    gameManager.triggerUiChange(false);
  }

  connected(ws: WebSocket | undefined = this.ws): ws is WebSocket {
    return !!ws && ws.readyState === WebSocket.OPEN && !!this.wsCodes.get(ws);
  }

  connectedCode(): string | undefined {
    const ws = this.ws;
    return this.connected(ws) ? this.wsCodes.get(ws) : undefined;
  }

  // sends a message for the game code the socket joined with, false if not connected
  send(type: string, data: Record<string, unknown> = {}, ws: WebSocket | undefined = this.ws): boolean {
    if (!this.connected(ws)) {
      return false;
    }
    if (settingsManager.settings.logServerMessages) console.debug('WS sending ' + type);
    ws.send(JSON.stringify({ code: this.wsCodes.get(ws), type: type, ...data, api: API_VERSION }));
    return true;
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
    if (settingsManager.settings.serverUrl && settingsManager.settings.serverPort && settingsManager.settings.serverCode) {
      if (!this.send('ping') && !this.upgradeRequired) {
        this.connect();
      }
    }
  }

  // connects without the player asking (window focus, app resume), not while the server refuses this client as too old
  autoConnect() {
    if (settingsManager.settings.serverAutoconnect && !this.upgradeRequired && this.wsState() !== WebSocket.OPEN) {
      this.connect();
    }
  }

  isUpgradeRequired(message: any): boolean {
    return !!message && message.type === 'error' && message.reason === UPGRADE_REQUIRED_REASON;
  }

  // the server refused this client as too old: no ordinary error, no reconnecting until the player asks for it
  onUpgradeRequired(message: any) {
    const refused = !this.upgradeRequired;
    this.upgradeRequired = {
      apiVersion: apiVersionValue(message.apiVersion),
      minApiVersion: apiVersionValue(message.minApiVersion),
      serverVersion: message.serverVersion || undefined,
      message: message.message || undefined
    };
    console.warn('[GHS] Server requires a newer app version', this.upgradeRequired);
    window.document.body.classList.remove('working', 'server-sync');
    gameManager.triggerUiChange(false);
    if (refused) {
      this.upgradeRequired$.next(this.upgradeRequired);
    }
  }

  // headers for every REST request to the GHS server
  restHeaders(): Record<string, string> {
    return { [API_HEADER]: API_VERSION };
  }

  // reads the API versions of a REST response of the GHS server, false if the server refused this client as too old
  async onRestResponse(response: Response): Promise<boolean> {
    const apiVersion = apiVersionValue(response.headers.get(API_HEADER));
    const minApiVersion = apiVersionValue(response.headers.get(API_MIN_HEADER));
    if (apiVersion) {
      this.apiVersion = apiVersion;
    }
    if (response.status === 426) {
      let body: any = {};
      try {
        body = (await response.json()) || {};
      } catch {
        // the headers still tell
      }
      this.onUpgradeRequired({
        apiVersion: apiVersion,
        minApiVersion: minApiVersion,
        ...body
      });
      return false;
    }
    return true;
  }

  wsState(): number {
    if (settingsManager.settings.serverUrl && settingsManager.settings.serverPort && settingsManager.settings.serverCode) {
      return (this.ws && this.ws.readyState) || -1;
    } else {
      return -99;
    }
  }
}
