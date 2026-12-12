import { expect, test } from '@playwright/test';
import { board, BRUTE, Client, health, party, serverSnapshot, settle, SPELLWEAVER } from './harness';

// The multi-user sync fields (docs/multi-user-resilience.md, implementation step 6). Every update names its client,
// its seq and what it was built on. Only once the reply to request-game says the server merges ("mur": 1) does a
// client skip game states that don't account for all its updates, and resend unacknowledged updates after a
// reconnect. A server that acknowledges updates but doesn't merge yet sends no flag, so the tests with `mur` add it
// on the way to the page. Without the flag, a client behaves as it did before the fields.

/** the MUR path needs the acks of a server that reads the fields (MUR step 3 on) */
function needsAcks(client: Client) {
  test.skip(typeof client.received('game')[0]?.['ack'] !== 'number', 'the server sends no ack (needs MUR step 3 or later)');
}

/** the game states another client's two updates bring, with A's own update in between */
async function crossWithTwoUpdates(a: Client, b: Client) {
  a.holdIncoming();
  await b.act('character.hp', SPELLWEAVER, -1);
  await b.flush();
  await a.act('character.hp', BRUTE, -2);
  await a.flush();
  await b.act('character.hp', SPELLWEAVER, -1);
  await b.flush();
}

async function undos(client: Client): Promise<number> {
  return client.page.evaluate(() => (window as any).gameManager.stateManager.undos.length);
}

async function lastLogInfo(client: Client): Promise<string[]> {
  return client.page.evaluate(() => {
    const log = (window as any).gameManager.historyManager.log;
    return log[log.length - 1].info;
  });
}

test('every update names its client, its seq and what it was built on', async ({ browser }) => {
  const { clients } = await party(browser, 'fields');
  const [a, b] = clients;

  // B makes its second change before a merging server's echo of the first can arrive
  b.holdIncoming();
  await b.act('character.hp', SPELLWEAVER, -1);
  await b.act('character.hp', SPELLWEAVER, -1);
  await b.releaseIncoming();
  await settle(a, b);
  // the last game state A applied before its update; a merging server echoes the update back afterwards
  const applied = a.received('game');
  await a.act('character.hp', BRUTE, -1);
  await settle(a, b);

  const [first, second] = b.sentUpdates();
  expect(typeof first['client']).toBe('string');
  expect(first).toMatchObject({ client: first['client'], seq: 1, builtOn: `rev ${b.received('game')[0]['payload'].revision}` });
  expect(second).toMatchObject({ client: first['client'], seq: 2, builtOn: 'seq 1' });

  // A set the party up, then applied B's second update
  const updates = a.sentUpdates();
  expect(updates.map((update) => update['seq'])).toEqual([1, 2, 3]);
  // on its first update, or on a merging server's echo of it if that came first
  expect(updates[1]['builtOn']).toMatch(/^(seq 1|rev \d+)$/);
  expect(updates[2]['builtOn']).toBe(`rev ${applied[applied.length - 1]['payload'].revision}`);
  expect(updates[0]['client']).not.toBe(first['client']);
});

test('without mur, a client applies every game state and resends nothing, as before', async ({ browser }) => {
  // a merging server sends the flag, take it out
  const { code, clients } = await party(browser, 'no-mur', ['A', 'B'], { mur: false });
  const [a, b] = clients;
  const start = await serverSnapshot(code);

  await crossWithTwoUpdates(a, b);
  // B's first change arrives at A after A made its own: A applies it, its own change disappears from the screen
  await a.releaseIncoming(1);
  expect(health(await a.snapshot(), 'brute')).toBe(health(start, 'brute'));
  expect(health(await a.snapshot(), 'spellweaver')).toBe(health(start, 'spellweaver')! - 1);
  await a.releaseIncoming();
  await settle(a, b);
  const server = await serverSnapshot(code);
  expect(board(await a.snapshot())).toEqual(board(server));

  // an update lost with the connection stays lost
  a.toServer.hold();
  await a.act('character.hp', BRUTE, -2);
  const lost = a.sentUpdates()[a.sentUpdates().length - 1];
  a.toServer.drop();
  await a.connect();
  await settle(a, b);
  expect(a.sentUpdates().filter((update) => update['seq'] === lost['seq'])).toHaveLength(1);
  expect(board(await a.snapshot())).toEqual(board(await serverSnapshot(code)));
  expect(health(await serverSnapshot(code), 'brute')).toBe(health(server, 'brute'));
});

test('with mur, a game state behind the own updates is skipped and a later one applied', async ({ browser }) => {
  const { code, clients } = await party(browser, 'mur-skip', ['A', 'B'], { mur: true });
  const [a, b] = clients;
  needsAcks(a);
  const start = await serverSnapshot(code);

  await crossWithTwoUpdates(a, b);
  const seq = a.sentUpdates()[a.sentUpdates().length - 1]['seq'];
  // B's first change, then (from a merging server) A's own update echoed back, then B's second change
  const held = a.received('game').slice(a.serverMerges ? -3 : -2);
  expect(
    held.map((message) => message['ack']),
    'the first state lacks A’s update, the later ones have it'
  ).toEqual(a.serverMerges ? [seq - 1, seq, seq] : [seq - 1, seq]);

  const undosBefore = await undos(a);
  await a.releaseIncoming(1);
  // skipped: A still shows its own change and not B's first one, takes no undo snapshot, but logs B's change
  expect(health(await a.snapshot(), 'brute')).toBe(health(start, 'brute')! - 2);
  expect(health(await a.snapshot(), 'spellweaver')).toBe(health(start, 'spellweaver'));
  expect(await undos(a)).toBe(undosBefore);
  expect((await lastLogInfo(a))[0]).toBe('serverSync');

  await a.releaseIncoming();
  await settle(a, b);
  const server = await serverSnapshot(code);
  expect(health(server, 'spellweaver')).toBe(health(start, 'spellweaver')! - 2);
  expect(board(await a.snapshot())).toEqual(board(server));
  if (a.serverMerges) {
    // applied: the server merged A's change with B's two
    expect(health(server, 'brute')).toBe(health(start, 'brute')! - 2);
    // the echo of A's own update takes no undo snapshot, B's second change does
    expect(await undos(a)).toBe(undosBefore + 1);
  } else {
    // applied: a server that doesn't merge dropped A's change, so A shows B's two changes only
    expect(health(server, 'brute')).toBe(health(start, 'brute'));
    expect(await undos(a)).toBe(undosBefore + 1);
  }
});

test('with mur, a reconnect resends an unacknowledged update exactly once', async ({ browser }) => {
  const { code, clients } = await party(browser, 'mur-resend', ['A', 'B'], { mur: true });
  const [a, b] = clients;
  needsAcks(a);
  const start = await serverSnapshot(code);

  // A's update is lost with the connection, before the server sees it
  a.toServer.hold();
  await a.act('character.hp', BRUTE, -2);
  const lost = a.sentUpdates()[a.sentUpdates().length - 1];
  a.toServer.drop();
  await a.connect();
  await settle(a, b);

  const copies = () => a.sentUpdates().filter((update) => update['seq'] === lost['seq']);
  expect(copies(), 'the lost update and one resend').toHaveLength(2);
  const { base, ...resent } = copies()[1];
  expect(resent, 'the same seq, builtOn and game').toEqual(lost);
  if (lost['builtOn'].startsWith('rev ')) {
    // with the game state it was built on, in case the server pruned it meanwhile
    expect(base?.revision).toBe(Number(lost['builtOn'].substring(4)));
  }
  const server = await serverSnapshot(code);
  expect(health(server, 'brute')).toBe(health(start, 'brute')! - 2);
  expect(board(await a.snapshot())).toEqual(board(server));
  expect(board(await b.snapshot())).toEqual(board(server));

  // the server has acknowledged it now: another reconnect resends nothing and applies the server's game
  await a.connect();
  await settle(a, b);
  expect(copies()).toHaveLength(2);
  expect(health(await serverSnapshot(code), 'brute')).toBe(health(start, 'brute')! - 2);
  expect(board(await a.snapshot())).toEqual(board(await serverSnapshot(code)));
});
