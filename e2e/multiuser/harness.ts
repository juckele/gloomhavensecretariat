import { Browser, BrowserContext, expect, Page, WebSocketRoute } from '@playwright/test';
import { ChildProcess, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const SERVER_PORT = Number(process.env['GHS_SERVER_PORT'] || 8099);
export const SERVER_HTTP = `http://localhost:${SERVER_PORT}`;

type Message = { type: string; [key: string]: any };

/** what the tests compare between clients and the server */
export type Snapshot = {
  revision: number;
  characters: { name: string; health: number; conditions: string[] }[];
};

const GAME_TYPES = ['game', 'game-undo', 'game-redo'];

export type ClientOptions = {
  /**
   * `true` adds the multi-user sync capability flag (`"mur": 1`) to the server's reply to `request-game` on its way
   * to the page, so a client runs its merging-server path against a server that sends acks but doesn't merge yet.
   * `false` takes it out, so a client behaves as with a server that doesn't merge. Unset, the reply passes as sent.
   */
  mur?: boolean;
  /** the port of the server to connect to, for a server of the test's own (`startServer()`) */
  port?: number;
};

/**
 * One direction of a client's websocket. While held, messages queue up in the harness
 * instead of being delivered, so a test decides exactly when each side sees what.
 */
class Gate {
  held = false;
  private queue: string[] = [];
  readonly seen: Message[] = [];
  delivered = 0;

  constructor(private deliver: (raw: string) => void) {}

  push(raw: string, message: Message) {
    this.seen.push(message);
    if (this.held) {
      this.queue.push(raw);
    } else {
      this.forward(raw);
    }
  }

  hold() {
    this.held = true;
  }

  /** delivers everything held and stops holding, or with a count delivers only the first ones and keeps holding */
  release(count?: number) {
    if (count === undefined) {
      this.held = false;
    }
    const queue = this.queue.splice(0, count ?? this.queue.length);
    queue.forEach((raw) => this.forward(raw));
  }

  /** stops holding and throws away what was held, as a dropped connection loses it */
  drop() {
    this.held = false;
    this.queue = [];
  }

  private forward(raw: string) {
    this.delivered++;
    this.deliver(raw);
  }
}

/** a real GHS client in its own browser context, connected through a controllable websocket */
export class Client {
  readonly toServer: Gate;
  readonly toClient: Gate;
  private server: WebSocketRoute | undefined;
  private pongWaiters: (() => void)[] = [];
  private connectedWaiters: (() => void)[] = [];
  // request-game messages the page sent whose reply hasn't come back yet
  private pendingRequests = 0;
  /** the server itself sent the capability flag on its last reply to request-game: it merges */
  serverMerges = false;

  private constructor(
    readonly name: string,
    readonly context: BrowserContext,
    readonly page: Page,
    public code: string,
    readonly options: ClientOptions
  ) {
    this.toServer = new Gate((raw) => this.server?.send(raw));
    this.toClient = new Gate((raw) => this.clientSocket?.send(raw));
  }

  private clientSocket: WebSocketRoute | undefined;

  static async open(browser: Browser, name: string, code: string, options: ClientOptions = {}): Promise<Client> {
    const context = await browser.newContext();
    const page = await context.newPage();
    const client = new Client(name, context, page, code, options);
    page.on('console', (msg) => {
      if (msg.text().startsWith('[GHS]')) {
        console.log(`[${name}] ${msg.type()}: ${msg.text()}`);
      }
    });
    const port = options.port ?? SERVER_PORT;
    await page.routeWebSocket(new RegExp(`localhost:${port}`), (ws) => {
      client.clientSocket = ws;
      const server = ws.connectToServer();
      client.server = server;
      ws.onMessage((raw) => {
        const text = raw.toString();
        const message = JSON.parse(text) as Message;
        if (message.type === 'request-game') {
          client.pendingRequests++;
        }
        client.toServer.push(text, message);
      });
      server.onMessage((raw) => {
        let text = raw.toString();
        const message = JSON.parse(text) as Message;
        // the reply to request-game is the first game message after it
        if (message.type === 'game' && client.pendingRequests > 0) {
          client.pendingRequests--;
          client.serverMerges = message['mur'] !== undefined;
          if (client.options.mur === true) {
            message['mur'] = 1;
            text = JSON.stringify(message);
          } else if (client.options.mur === false && message['mur'] !== undefined) {
            delete message['mur'];
            text = JSON.stringify(message);
          }
        }
        // answers to the harness' own pings never reach the page
        if (message.type === 'ping' && client.pongWaiters.length) {
          client.pongWaiters.shift()!();
          return;
        }
        client.toClient.push(text, message);
        if (message.type === 'game') {
          client.connectedWaiters.splice(0).forEach((resolve) => resolve());
        }
      });
    });

    await page.goto('/');
    await page.waitForFunction(() => (window as any).gameManager?.stateManager?.ready === true, undefined, { timeout: 60_000 });
    // count the server messages the page has fully handled
    await page.evaluate(() => {
      const w = window as any;
      w.__ghsHandled = 0;
      const sync = w.gameManager.serverSyncManager;
      const handle = sync.handleMessage.bind(sync);
      sync.handleMessage = (message: any, ev: any) => {
        try {
          return handle(message, ev);
        } finally {
          w.__ghsHandled++;
        }
      };
      w.settingsManager.settings.animations = false;
    });
    await client.connect();
    return client;
  }

  /** connects to the server with the client's game code, the same way the server menu does; again, it reconnects */
  async connect() {
    const connected = new Promise<void>((resolve) => this.connectedWaiters.push(resolve));
    await this.page.evaluate(
      ([port, code]) => {
        const w = window as any;
        const settings = w.settingsManager.settings;
        settings.serverUrl = 'localhost';
        settings.serverPort = port;
        settings.serverCode = code;
        settings.serverWss = false;
        settings.serverAutoconnect = true;
        w.settingsManager.storeSettings();
        w.gameManager.serverSyncManager.connect();
      },
      [this.options.port ?? SERVER_PORT, this.code] as const
    );
    await connected;
    await this.processed();
  }

  /** runs a command exactly like the UI does and waits until its update left the page */
  async act(id: string, ...parameters: (string | number | boolean)[]) {
    const before = this.sentGames();
    await this.page.evaluate(([id, parameters]) => (window as any).commandManager.execute(id, false, ...parameters), [
      id,
      parameters
    ] as const);
    await expect.poll(() => this.sentGames(), { message: `${this.name}: ${id} sent no game update` }).toBeGreaterThan(before);
  }

  async undo() {
    const before = this.sentGames();
    await this.page.evaluate(() => (window as any).gameManager.stateManager.undo());
    await expect.poll(() => this.sentGames(), { message: `${this.name}: undo sent no update` }).toBeGreaterThan(before);
  }

  /** the undo-lockout window in ms, see UNDO_LOCKOUT_SETTING */
  async setUndoLockout(ms: number) {
    await this.page.evaluate(
      ([setting, ms]) => {
        const w = window as any;
        w.settingsManager.settings[setting] = ms;
        w.settingsManager.storeSettings();
      },
      [UNDO_LOCKOUT_SETTING, ms] as const
    );
  }

  /** opens the main menu, where the undo button shows the change it would undo */
  async openMenu() {
    await this.page.locator('.menu-button').first().click();
    await this.undoButton().waitFor();
  }

  undoButton() {
    return this.page.locator('.menu-container.main .state.undo').first();
  }

  /**
   * The log entry the undo button describes, e.g. ['command.character.hp', 'Brute', '-2'], for a change
   * from another client too (its entry starts with 'serverSync', which is dropped here).
   */
  async undoInfo(): Promise<string[]> {
    return this.page.evaluate(() => {
      const gm = (window as any).gameManager;
      const entry = gm.historyManager.history().undo[gm.stateManager.undos.length - 1];
      const info: string[] = (entry && entry.info) || [];
      return info[0] === 'serverSync' ? info.slice(1) : info;
    });
  }

  /** what the menu's undo button says it would undo */
  async undoLabel(): Promise<string> {
    return (await this.undoButton().innerText()).replace(/\s+/g, ' ').trim();
  }

  /**
   * Taps the menu's undo button like a finger would: a disabled button gets the tap too,
   * so whether anything happens is up to the app.
   */
  async tapUndo() {
    await this.undoButton().click({ force: true });
  }

  async pressUndoKey() {
    await this.page.keyboard.press('Control+z');
  }

  /** game updates (game, game-undo, game-redo) this client has sent so far */
  sentGames(): number {
    return this.sentUpdates().length;
  }

  /** the game updates this client has sent so far, with their sync fields (client, seq, builtOn) */
  sentUpdates(): Message[] {
    return this.toServer.seen.filter((message) => GAME_TYPES.includes(message.type));
  }

  received(type: string): Message[] {
    return this.toClient.seen.filter((message) => message.type === type);
  }

  holdIncoming() {
    this.toClient.hold();
  }

  /** delivers what was held, or with a count only the first messages, which keeps holding the rest */
  async releaseIncoming(count?: number) {
    this.toClient.release(count);
    await this.processed();
  }

  /**
   * Resolves once the server has handled everything this client sent so far and everything
   * the server sent to this client before that has reached the harness (one socket keeps its order).
   */
  async flush() {
    const pong = new Promise<void>((resolve) => this.pongWaiters.push(resolve));
    this.server!.send(JSON.stringify({ code: this.code, type: 'ping' }));
    await pong;
  }

  /** waits until the page has handled every message delivered to it */
  async processed() {
    const delivered = this.toClient.delivered;
    await expect
      .poll(() => this.page.evaluate(() => (window as any).__ghsHandled as number), {
        message: `${this.name}: messages not handled`,
        intervals: [10, 20, 50, 100]
      })
      .toBeGreaterThanOrEqual(delivered);
  }

  async snapshot(): Promise<Snapshot> {
    return project(await this.page.evaluate(() => (window as any).gameManager.game.toModel()));
  }

  /** the rejection notices on screen, their text */
  async notices(): Promise<string[]> {
    return (await this.page.locator('.rejection-notice').allInnerTexts()).map((text) => text.replace(/\s+/g, ' ').trim());
  }

  /** the rejected entries in the log: the change's label and the server's reason */
  async rejectedLog(): Promise<{ info: string[]; reason: string; groups: string[]; rejectedType: string }[]> {
    return this.page.evaluate(() =>
      (window as any).gameManager.historyManager.log
        .filter((entry: any) => entry.type === 'rejected')
        .map((entry: any) => ({ info: entry.info, reason: entry.reason, groups: entry.groups, rejectedType: entry.rejectedType }))
    );
  }

  /**
   * The log entries keyed by server revision (a merging server): changes, undos and redos, oldest first, with the
   * label as the client shows it (without the 'serverSync' of another client's change).
   */
  async murLog(): Promise<{ type: string; revision: number; info: string[]; pending: boolean; server: boolean }[]> {
    return this.page.evaluate(() =>
      (window as any).gameManager.historyManager.log
        .filter((entry: any) => entry.mur && entry.type !== 'rejected' && entry.type !== 'automatic')
        .map((entry: any) => ({
          type: entry.type,
          revision: entry.revision,
          info: entry.info[0] === 'serverSync' ? entry.info.slice(1) : entry.info,
          pending: !!entry.pending,
          server: !!entry.server
        }))
    );
  }

  /** opens the undo dialog (the log) from the main menu */
  async openLog() {
    await this.openMenu();
    await this.page.locator('.menu-container.main .undo-dialog').first().click();
    await this.page.locator('ghs-undo-dialog .entry.current').waitFor();
  }

  /** the log rows below the current state as the open undo dialog shows them: the number and the label */
  async logRows(): Promise<{ number: string; text: string }[]> {
    const rows = this.page.locator('ghs-undo-dialog .list.log .entry');
    const all = await rows.evaluateAll((elements) =>
      elements.map((element) => ({
        current: element.classList.contains('current'),
        number: (element.querySelector('.revision')?.textContent || '').trim().replace(/\.$/, ''),
        text: (element.querySelector('.info')?.textContent || '').replace(/\s+/g, ' ').trim()
      }))
    );
    const current = all.findIndex((row) => row.current);
    return all.slice(current + 1).map(({ number, text }) => ({ number, text }));
  }

  /** selects a row of the open undo dialog by its number: the first tap asks, the second undoes back to it */
  async undoToRow(number: string) {
    const row = this.page.locator('ghs-undo-dialog .list.log .entry.linked', {
      has: this.page.locator('.revision', { hasText: new RegExp(`^\\s*${number}\\.\\s*$`) })
    });
    await row.click();
    await row.click();
  }

  /** goes offline the way a dropped connection does: the page sees its socket close */
  async goOffline() {
    await this.page.evaluate(() => (window as any).gameManager.serverSyncManager.ws.close());
    await expect.poll(() => this.page.evaluate(() => (window as any).gameManager.serverSyncManager.connected())).toBe(false);
  }

  /** the undo snapshots on the client's stack */
  async undos(): Promise<number> {
    return this.page.evaluate(() => (window as any).gameManager.stateManager.undos.length);
  }

  async close() {
    await this.context.close();
  }
}

/** lets every message in flight land: server handles all sends, every page handles all deliveries */
export async function settle(...clients: Client[]) {
  for (let round = 0; round < 5; round++) {
    const sent = clients.map((client) => client.toServer.seen.length);
    for (const client of clients) await client.flush();
    for (const client of clients) await client.flush();
    for (const client of clients) await client.processed();
    if (clients.every((client, index) => client.toServer.seen.length === sent[index])) {
      return;
    }
  }
  throw new Error('clients did not settle');
}

export function newCode(label: string): string {
  return `mu-${label}-${randomUUID()}`;
}

export async function serverGame(code: string, port: number = SERVER_PORT): Promise<any> {
  const response = await fetch(`http://localhost:${port}/game`, { headers: { Authorization: code } });
  expect(response.ok, `GET /game for ${code}: ${response.status}`).toBeTruthy();
  return response.json();
}

export async function serverSnapshot(code: string, port: number = SERVER_PORT): Promise<Snapshot> {
  return project(await serverGame(code, port));
}

export function project(model: any): Snapshot {
  return {
    revision: model.revision,
    characters: (model.characters || [])
      .map((character: any) => ({
        name: character.name,
        health: character.health,
        conditions: (character.entityConditions || [])
          .filter((condition: any) => !condition.expired)
          .map((condition: any) => condition.name)
          .sort()
      }))
      .sort((a: any, b: any) => a.name.localeCompare(b.name))
  };
}

/** the game state without the revision, to compare what players see */
export function board(snapshot: Snapshot) {
  return snapshot.characters;
}

export function health(snapshot: Snapshot, name: string): number | undefined {
  return snapshot.characters.find((character) => character.name === name)?.health;
}

/**
 * A party of two characters on a fresh game code, set up by the first client.
 * Brute is player 1, Spellweaver player 2.
 */
export async function party(
  browser: Browser,
  label: string,
  names: string[] = ['A', 'B'],
  options: ClientOptions = {}
): Promise<{ code: string; clients: Client[] }> {
  const code = newCode(label);
  const port = options.port ?? SERVER_PORT;
  const first = await Client.open(browser, names[0], code, options);
  await first.act('character.add', 'gh', 'brute', 1, 1);
  await first.act('character.add', 'gh', 'spellweaver', 1, 2);
  const clients = [first];
  for (const name of names.slice(1)) {
    clients.push(await Client.open(browser, name, code, options));
  }
  await settle(...clients);
  for (const client of clients) {
    expect(board(await client.snapshot()), `${client.name} starts with the party`).toEqual(board(await serverSnapshot(code, port)));
  }
  return { code, clients };
}

/**
 * A ghs-server of the test's own, on its own port, that the test can stop and start again: its home folder (database,
 * settings) stays until `dispose()`, a restart only loses what the server keeps in memory. It merges if the suite's
 * server does (`GHSSERVER_MERGE`).
 */
export class TestServer {
  private process: ChildProcess | undefined;
  private readonly home = mkdtempSync(join(tmpdir(), 'ghs-e2e-own-'));

  constructor(readonly port: number) {}

  async start() {
    const process_ = spawn('bash', [join(__dirname, 'start-server.sh')], {
      env: { ...process.env, GHS_SERVER_PORT: '' + this.port, GHS_SERVER_HOME: this.home },
      detached: true,
      stdio: 'ignore'
    });
    this.process = process_;
    await expect
      .poll(
        async () => {
          if (process_.exitCode !== null) {
            throw new Error(`the server on port ${this.port} exited with ${process_.exitCode}`);
          }
          try {
            await fetch(`http://localhost:${this.port}/game`);
            return true;
          } catch {
            return false;
          }
        },
        { message: `the server on port ${this.port} starts`, timeout: 60_000, intervals: [250] }
      )
      .toBe(true);
  }

  async stop() {
    const process_ = this.process;
    this.process = undefined;
    if (!process_ || process_.exitCode !== null) {
      return;
    }
    const exited = new Promise((resolve) => process_.once('exit', resolve));
    // the script and the java process it started
    process.kill(-process_.pid!, 'SIGTERM');
    await exited;
    await expect
      .poll(
        async () => {
          try {
            await fetch(`http://localhost:${this.port}/game`);
            return false;
          } catch {
            return true;
          }
        },
        { message: `the server on port ${this.port} stops`, timeout: 30_000 }
      )
      .toBe(true);
  }

  async dispose() {
    await this.stop();
    rmSync(this.home, { recursive: true, force: true });
  }
}

/**
 * The setting for how long (ms) undo, and the controls for what another client changed, stay disabled
 * after that client's update arrives.
 */
export const UNDO_LOCKOUT_SETTING = 'inputLockout';

export const BRUTE = 1;
export const SPELLWEAVER = 2;
