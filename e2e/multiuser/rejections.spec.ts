import { expect, test } from '@playwright/test';
import { board, Client, health, party, SERVER_PORT, serverSnapshot, settle, SPELLWEAVER, TestServer } from './harness';

// Rejections (docs/multi-user-resilience.md, implementation step 7). A merging server rejects an update that changed
// what another player changed since the update's base, and every later update built on it. The client drops them,
// shows the server's game, logs each as rejected, and tells the player about the changes they made, not about
// automatic changes or remote commands. These need a merging server (GHSSERVER_MERGE=true).

function needsMerging(client: Client) {
  test.skip(!client.serverMerges, 'the server does not merge (needs MUR step 5 with GHSSERVER_MERGE=true)');
}

/** A changes the Spellweaver's health while B's own changes are on their way, B hears of A's change only afterwards */
async function crossing(a: Client, b: Client, bChanges: () => Promise<void>) {
  a.holdIncoming();
  b.holdIncoming();
  await a.act('character.hp', SPELLWEAVER, -1);
  await a.flush();
  await bChanges();
  await b.flush();
  await a.releaseIncoming();
  await b.releaseIncoming();
  await settle(a, b);
}

/** an automatic change, as the game clock or removing dead standees makes one: not the player's */
async function automaticDamage(client: Client, name: string, damage: number) {
  const before = client.sentGames();
  await client.page.evaluate(
    async ([name, damage]) => {
      const gm = (window as any).gameManager;
      gm.stateManager.beforeAutomatic('removeDeadEntities');
      const figure = gm.game.figures.find((figure: any) => figure.name === name);
      figure.health -= damage;
      await gm.stateManager.afterAutomatic(0);
    },
    [name, damage] as const
  );
  await expect.poll(() => client.sentGames()).toBeGreaterThan(before);
}

test('the later of two changes to the same value is rejected, and only its player is told', async ({ browser }) => {
  const { code, clients } = await party(browser, 'rejected');
  const [a, b] = clients;
  needsMerging(b);
  const start = await serverSnapshot(code);
  const undos = await b.undos();

  await crossing(a, b, () => b.act('character.hp', SPELLWEAVER, -2));

  expect(b.received('rejected')).toEqual([
    expect.objectContaining({ reason: 'collision', groups: expect.arrayContaining(['value:gh-spellweaver/health']) })
  ]);
  const server = await serverSnapshot(code);
  expect(health(server, 'spellweaver'), "A's change, not B's").toBe(health(start, 'spellweaver')! - 1);
  expect(board(await a.snapshot())).toEqual(board(server));
  expect(board(await b.snapshot()), 'B shows the server value').toEqual(board(server));

  const notices = await b.notices();
  expect(notices).toHaveLength(1);
  expect(notices[0]).toMatch(/^Your change was rejected: .*-2.*\. Another player changed Spellweaver's health at the same time\.$/);
  expect(await a.notices()).toEqual([]);

  // logged as rejected, with no undo snapshot left for it
  expect(await b.rejectedLog()).toEqual([
    expect.objectContaining({
      reason: 'collision',
      groups: expect.arrayContaining(['value:gh-spellweaver/health']),
      rejectedType: 'update'
    })
  ]);
  expect(await b.undos()).toBe(undos);

  // a tap dismisses the notice
  await b.page.locator('.rejection-notice').first().click();
  expect(await b.notices()).toEqual([]);
});

test('a rejection carries forward to the changes built on it, and the notice lists them all', async ({ browser }) => {
  const { code, clients } = await party(browser, 'carried');
  const [a, b] = clients;
  needsMerging(b);
  const start = await serverSnapshot(code);

  await crossing(a, b, async () => {
    await b.act('character.hp', SPELLWEAVER, -2);
    await b.act('character.hp', SPELLWEAVER, -3);
  });

  expect(b.received('rejected').map((message) => message['reason'])).toEqual(['collision', 'rejected-base']);
  const server = await serverSnapshot(code);
  expect(health(server, 'spellweaver')).toBe(health(start, 'spellweaver')! - 1);
  expect(board(await b.snapshot())).toEqual(board(server));

  // one notice for both
  const notices = await b.notices();
  expect(notices).toHaveLength(1);
  expect(notices[0]).toMatch(
    /^Your changes were rejected: .*-2.*; .*-3.*\. Another player changed Spellweaver's health at the same time\.$/
  );
  expect((await b.rejectedLog()).map((entry) => entry.reason)).toEqual(['collision', 'rejected-base']);

  // neither is sent again, not even after a reconnect
  const seqs = b.sentUpdates().map((update) => update['seq']);
  await b.connect();
  await settle(a, b);
  expect(b.sentUpdates().map((update) => update['seq'])).toEqual(seqs);
  expect(board(await b.snapshot())).toEqual(board(await serverSnapshot(code)));
});

test('a rejected automatic change is only logged', async ({ browser }) => {
  const { code, clients } = await party(browser, 'automatic');
  const [a, b] = clients;
  needsMerging(b);
  const start = await serverSnapshot(code);

  await crossing(a, b, () => automaticDamage(b, 'spellweaver', 2));

  expect(b.received('rejected')).toEqual([expect.objectContaining({ reason: 'collision' })]);
  const server = await serverSnapshot(code);
  expect(health(server, 'spellweaver')).toBe(health(start, 'spellweaver')! - 1);
  expect(board(await b.snapshot())).toEqual(board(server));
  expect(await b.notices(), 'no notice').toEqual([]);
  expect(await b.rejectedLog()).toEqual([
    expect.objectContaining({ info: ['removeDeadEntities'], reason: 'collision', rejectedType: 'automatic' })
  ]);
});

test('after a server restart, a resent change is not confirmed and not applied twice', async ({ browser }) => {
  test.setTimeout(180_000);
  const server = new TestServer(SERVER_PORT + 1);
  await server.start();
  try {
    const { code, clients } = await party(browser, 'restart', ['A', 'B'], { port: server.port });
    const [a, b] = clients;
    needsMerging(a);
    const start = await serverSnapshot(code, server.port);

    // the server applies A's change, but its answer is lost with the connection
    a.holdIncoming();
    await a.act('character.hp', SPELLWEAVER, -2);
    await a.flush();
    expect(health(await serverSnapshot(code, server.port), 'spellweaver')).toBe(health(start, 'spellweaver')! - 2);
    a.toClient.drop();

    // the server restarts: the game is stored, what it handled of each client is not
    await server.stop();
    await server.start();
    await a.connect();
    await b.connect();
    await settle(a, b);

    // A resent its change: the server can't tell whether it landed, so it rejects it rather than apply it twice
    expect(a.received('rejected')).toEqual([expect.objectContaining({ reason: 'not-confirmed' })]);
    const after = await serverSnapshot(code, server.port);
    expect(health(after, 'spellweaver'), 'applied once').toBe(health(start, 'spellweaver')! - 2);
    expect(board(await a.snapshot())).toEqual(board(after));
    expect(board(await b.snapshot())).toEqual(board(after));
    const notices = await a.notices();
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatch(/^Not confirmed: .*-2.*\. The connection was interrupted; check the board\.$/);

    // a new change after the restart lands
    await b.act('character.hp', SPELLWEAVER, -1);
    await settle(a, b);
    await a.act('character.hp', SPELLWEAVER, -1);
    await settle(a, b);
    expect(a.received('rejected')).toHaveLength(1);
    expect(health(await serverSnapshot(code, server.port), 'spellweaver')).toBe(health(start, 'spellweaver')! - 4);
  } finally {
    await server.dispose();
  }
});
