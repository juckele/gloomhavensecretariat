import { Browser, expect, test } from '@playwright/test';
import { board, BRUTE, Client, health, party, serverSnapshot, settle, SPELLWEAVER } from './harness';

// The log and undo keyed by server revision (docs/multi-user-resilience.md, implementation step 8). Every client
// numbers a change by the revision the server stored it as, its own changes too once the server acknowledged them,
// and logs each change once. Undo and redo name the revisions they revert, so the server reverts only those, and two
// players undoing the same revision revert it once. These need a merging server (GHSSERVER_MERGE=true).

const LOCKOUT = 1000;

function needsMerging(client: Client) {
  test.skip(!client.serverMerges, 'the server does not merge (needs MUR step 5 with GHSSERVER_MERGE=true)');
}

/** a party past any lockout, with A's Brute -2 as the latest change at the table */
async function table(browser: Browser, label: string) {
  const { code, clients } = await party(browser, label);
  needsMerging(clients[0]);
  for (const client of clients) {
    await client.setUndoLockout(LOCKOUT);
  }
  const start = await serverSnapshot(code);
  await clients[0].act('character.hp', BRUTE, -2);
  await settle(...clients);
  await clients[0].page.waitForTimeout(LOCKOUT + 500);
  const brute = await lastChange(clients[0]);
  return { code, clients, start, brute };
}

/** the latest change in a client's log */
async function lastChange(client: Client) {
  const log = await client.murLog();
  return log[log.length - 1];
}

/** the latest changes in a client's log, as number and label */
async function lastChanges(client: Client, count: number) {
  return (await client.murLog()).slice(-count).map((entry) => ({ revision: entry.revision, info: entry.info, pending: entry.pending }));
}

function rejections(...clients: Client[]) {
  return clients.flatMap((client) => client.received('rejected'));
}

test('log rows show the same server revision on every client', async ({ browser }) => {
  const { code, clients } = await party(browser, 'log-numbers');
  const [a, b] = clients;
  needsMerging(a);

  // B's change crosses A's: A skips the game state that lacks its own change, and the server stores A's change later
  a.holdIncoming();
  await b.act('character.hp', SPELLWEAVER, -1);
  await b.flush();
  await a.act('character.hp', BRUTE, -2);
  await a.flush();
  await a.releaseIncoming();
  await settle(a, b);
  await b.act('character.hp', BRUTE, -1);
  await settle(a, b);

  const server = await serverSnapshot(code);
  const changes = await lastChanges(a, 3);
  expect(changes, 'the same numbers and changes on both clients').toEqual(await lastChanges(b, 3));
  expect(changes.map((change) => change.pending)).toEqual([false, false, false]);
  expect(changes.map((change) => change.revision)).toEqual([server.revision - 2, server.revision - 1, server.revision]);
  // A logged its own change before B's, the server stored it after: A's log moved it there
  expect(changes[0].info[1].toLowerCase()).toContain('spellweaver');
  expect(changes[1].info[1].toLowerCase()).toContain('brute');

  await a.openLog();
  await b.openLog();
  const rowsA = (await a.logRows()).slice(0, 3);
  const rowsB = (await b.logRows()).slice(0, 3);
  const numbers = ['' + server.revision, '' + (server.revision - 1), '' + (server.revision - 2)];
  expect(rowsA.map((row) => row.number)).toEqual(numbers);
  expect(rowsB.map((row) => row.number)).toEqual(numbers);
  // the other player's changes are marked as received, the own ones aren't
  expect(rowsA.map((row) => row.text.startsWith('Server:'))).toEqual([true, false, true]);
  expect(rowsB.map((row) => row.text.startsWith('Server:'))).toEqual([false, true, false]);
});

test('your own change is logged once, also when the server merged it with another change', async ({ browser }) => {
  const { clients } = await party(browser, 'log-once');
  const [a, b] = clients;
  needsMerging(a);
  const undos = await a.undos();

  await a.act('character.hp', BRUTE, -1);
  await settle(a, b);
  a.holdIncoming();
  await b.act('character.hp', SPELLWEAVER, -1);
  await b.flush();
  await a.act('character.hp', BRUTE, -2);
  await a.flush();
  await a.releaseIncoming();
  await settle(a, b);

  const own = (await a.murLog()).filter(
    (entry) => entry.info[0] === 'command.character.hp' && entry.info[1].toLowerCase().includes('brute')
  );
  expect(
    own.map((entry) => entry.info[2]),
    'each own change once'
  ).toEqual(['-1', '-2']);
  expect(own.every((entry) => !entry.server && !entry.pending)).toBe(true);
  // one undo snapshot per own change, none for the echoes, none for B's skipped change
  expect(await a.undos()).toBe(undos + 2);
  expect(board(await a.snapshot())).toEqual(board(await b.snapshot()));
});

test("undo names the revision it reverts and keeps another player's crossing change", async ({ browser }) => {
  const { code, clients, start, brute } = await table(browser, 'undo-revision');
  const [a, b] = clients;

  // A undoes its Brute change while B's Spellweaver change is on its way to A
  a.holdIncoming();
  await b.act('character.hp', SPELLWEAVER, -3);
  await b.flush();
  await a.undo();
  await a.flush();
  await a.releaseIncoming();
  await settle(a, b);

  const undo = a.sentUpdates()[a.sentUpdates().length - 1];
  expect(undo).toMatchObject({ type: 'game-undo', revert: [brute.revision] });
  expect(rejections(a, b)).toEqual([]);
  const server = await serverSnapshot(code);
  expect(health(server, 'brute'), "A's change is undone").toBe(health(start, 'brute'));
  expect(health(server, 'spellweaver'), "B's change stays").toBe(health(start, 'spellweaver')! - 3);
  expect(board(await a.snapshot())).toEqual(board(server));
  expect(board(await b.snapshot())).toEqual(board(server));

  // both log the undo as the same revision
  const expected = { revision: server.revision, info: ['undo', '' + brute.revision], pending: false };
  expect((await lastChanges(a, 1))[0]).toEqual(expected);
  expect((await lastChanges(b, 1))[0]).toEqual(expected);
});

test('two players undoing the same revision at once revert it once, and neither is rejected', async ({ browser }) => {
  const { code, clients, start, brute } = await table(browser, 'undo-twice');
  const [a, b] = clients;
  const before = await serverSnapshot(code);

  a.holdIncoming();
  b.holdIncoming();
  await a.undo();
  await a.flush();
  await b.undo();
  await b.flush();
  await a.releaseIncoming();
  await b.releaseIncoming();
  await settle(a, b);

  for (const client of [a, b]) {
    expect(client.sentUpdates()[client.sentUpdates().length - 1]).toMatchObject({ type: 'game-undo', revert: [brute.revision] });
  }
  expect(rejections(a, b)).toEqual([]);
  expect(await a.notices()).toEqual([]);
  expect(await b.notices()).toEqual([]);
  const server = await serverSnapshot(code);
  expect(server.revision, 'one revert').toBe(before.revision + 1);
  expect(board(server)).toEqual(board(start));
  expect(board(await a.snapshot())).toEqual(board(server));
  expect(board(await b.snapshot())).toEqual(board(server));

  // each logs the one revert once
  for (const client of [a, b]) {
    const undos = (await client.murLog()).filter((entry) => entry.info[0] === 'undo');
    expect(
      undos.map((entry) => ({ revision: entry.revision, info: entry.info })),
      client.name
    ).toEqual([{ revision: server.revision, info: ['undo', '' + brute.revision] }]);
  }
});

test('redo names the revert it undoes', async ({ browser }) => {
  const { code, clients, start } = await table(browser, 'redo');
  const [a, b] = clients;

  await a.undo();
  await settle(a, b);
  const undo = await lastChange(a);
  const sent = a.sentGames();
  await a.page.evaluate(() => (window as any).gameManager.stateManager.redo());
  await expect.poll(() => a.sentGames()).toBeGreaterThan(sent);
  await settle(a, b);

  expect(a.sentUpdates()[a.sentUpdates().length - 1]).toMatchObject({ type: 'game-redo', revert: [undo.revision] });
  expect(rejections(a, b)).toEqual([]);
  const server = await serverSnapshot(code);
  expect(health(server, 'brute'), 'the Brute change is back').toBe(health(start, 'brute')! - 2);
  expect(board(await b.snapshot())).toEqual(board(server));
  const expected = { revision: server.revision, info: ['redo', '' + undo.revision], pending: false };
  expect((await lastChanges(a, 1))[0]).toEqual(expected);
  expect((await lastChanges(b, 1))[0]).toEqual(expected);
});

test('undoing back to a row of the log reverts every later revision in one update', async ({ browser }) => {
  const { code, clients } = await party(browser, 'undo-rows');
  const [a, b] = clients;
  needsMerging(a);
  for (const client of clients) {
    await client.setUndoLockout(LOCKOUT);
  }
  const start = await serverSnapshot(code);
  await a.act('character.hp', BRUTE, -1);
  await settle(a, b);
  await b.act('character.hp', SPELLWEAVER, -1);
  await settle(a, b);
  await a.act('character.hp', BRUTE, -1);
  await settle(a, b);
  await a.page.waitForTimeout(LOCKOUT + 500);
  const revisions = (await lastChanges(a, 3)).map((change) => change.revision);

  await a.openLog();
  const sent = a.sentGames();
  await a.undoToRow('' + revisions[0]);
  await expect.poll(() => a.sentGames()).toBe(sent + 1);
  await settle(a, b);

  expect(a.sentUpdates()[a.sentUpdates().length - 1]).toMatchObject({ type: 'game-undo', revert: [...revisions].reverse() });
  expect(rejections(a, b)).toEqual([]);
  const server = await serverSnapshot(code);
  expect(server.revision, 'one revision for all three').toBe(revisions[2] + 1);
  expect(board(server)).toEqual(board(start));
  expect(board(await a.snapshot())).toEqual(board(server));
  expect(board(await b.snapshot())).toEqual(board(server));
});

test('an undo made offline goes as a new change on reconnect, logged as undo #N', async ({ browser }) => {
  const { code, clients, start, brute } = await table(browser, 'undo-offline');
  const [a, b] = clients;

  await a.goOffline();
  await a.page.evaluate(() => (window as any).gameManager.stateManager.undo());
  expect(await lastChanges(a, 1)).toEqual([{ revision: expect.any(Number), info: ['undo', '' + brute.revision], pending: true }]);
  // meanwhile B changes something else
  await b.act('character.hp', SPELLWEAVER, -3);
  await settle(b);

  await a.connect();
  await settle(a, b);
  const resent = a.sentUpdates()[a.sentUpdates().length - 1];
  expect(resent).toMatchObject({ type: 'game', undoinfo: ['undo', '' + brute.revision] });
  expect(resent['revert']).toBeUndefined();
  expect(rejections(a, b)).toEqual([]);
  const server = await serverSnapshot(code);
  expect(health(server, 'brute'), "A's change is undone").toBe(health(start, 'brute'));
  expect(health(server, 'spellweaver'), "B's change stays").toBe(health(start, 'spellweaver')! - 3);
  expect(board(await a.snapshot())).toEqual(board(server));
  expect(board(await b.snapshot())).toEqual(board(server));
  const expected = { revision: server.revision, info: ['undo', '' + brute.revision], pending: false };
  expect((await lastChanges(a, 1))[0]).toEqual(expected);
  expect((await lastChanges(b, 1))[0]).toEqual(expected);
});
