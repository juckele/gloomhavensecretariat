import { expect, test } from '@playwright/test';
import { board, BRUTE, health, party, serverSnapshot, settle, SPELLWEAVER } from './harness';

// Each test plays one interleaving of real clients against a real ghs-server. The websocket gates in
// the harness fix the order in which the server and each client see the messages, so a race that
// needs split-second timing at the table happens the same way on every run.
//
// The expectations are how multi-user play should behave. Every test but the first fails today;
// see README.md for what goes wrong in each.

test('control: edits made one after another reach every client', async ({ browser }) => {
  const { code, clients } = await party(browser, 'control');
  const [a, b] = clients;
  const start = await serverSnapshot(code);

  await a.act('character.hp', BRUTE, -2);
  await settle(a, b);
  await b.act('character.hp', SPELLWEAVER, -3);
  await settle(a, b);

  const server = await serverSnapshot(code);
  expect(health(server, 'brute')).toBe(health(start, 'brute')! - 2);
  expect(health(server, 'spellweaver')).toBe(health(start, 'spellweaver')! - 3);
  expect(board(await a.snapshot())).toEqual(board(server));
  expect(board(await b.snapshot())).toEqual(board(server));
});

// ghs-server#43: two players tap at the same moment, one change disappears without a word.
test('simultaneous edits to different characters both survive', async ({ browser }) => {
  const { code, clients } = await party(browser, 'simultaneous');
  const [a, b] = clients;
  const start = await serverSnapshot(code);

  // neither client sees the other's change before making its own
  a.holdIncoming();
  b.holdIncoming();
  await a.act('character.hp', BRUTE, -2);
  await a.flush();
  await b.act('character.hp', SPELLWEAVER, -3);
  await b.flush();
  await a.releaseIncoming();
  await b.releaseIncoming();
  await settle(a, b);

  const server = await serverSnapshot(code);
  expect(health(server, 'brute'), "A's damage to the Brute").toBe(health(start, 'brute')! - 2);
  expect(health(server, 'spellweaver'), "B's damage to the Spellweaver").toBe(health(start, 'spellweaver')! - 3);
  expect(board(await a.snapshot())).toEqual(board(server));
  expect(board(await b.snapshot())).toEqual(board(server));
});

// ghs-server#10 ("constant rollbacks"): after crossing edits a client keeps showing a state
// the server never had, and its next edit is dropped or wipes out other players' changes.
test('every client shows the server state after crossing edits', async ({ browser }) => {
  const { code, clients } = await party(browser, 'crossing', ['A', 'B', 'C']);
  const [a, b, c] = clients;

  // A makes one change while B makes two, before either hears about the other
  a.holdIncoming();
  b.holdIncoming();
  c.holdIncoming();
  await a.act('character.hp', BRUTE, -2);
  await a.flush();
  await b.act('character.hp', SPELLWEAVER, -1);
  await b.act('character.hp', SPELLWEAVER, -1);
  await b.flush();
  await a.releaseIncoming();
  await b.releaseIncoming();
  await c.releaseIncoming();
  await settle(a, b, c);

  const server = await serverSnapshot(code);
  expect(board(await a.snapshot()), 'A matches the server').toEqual(board(server));
  expect(board(await c.snapshot()), 'C (only watching) matches the server').toEqual(board(server));
  expect(board(await b.snapshot()), 'B matches the server').toEqual(board(server));
});

// Same race as above, seen from the server: B's second update has a higher revision than the
// server's, so the server takes B's whole game, built without A's change, and A's change is gone.
test("a quick double edit does not erase another player's edit it never saw", async ({ browser }) => {
  const { code, clients } = await party(browser, 'double');
  const [a, b] = clients;
  const start = await serverSnapshot(code);

  a.holdIncoming();
  b.holdIncoming();
  await a.act('character.hp', BRUTE, -2);
  await a.flush();
  await b.act('character.hp', SPELLWEAVER, -1);
  await b.act('character.hp', SPELLWEAVER, -1);
  await b.flush();
  await a.releaseIncoming();
  await b.releaseIncoming();
  await settle(a, b);

  const server = await serverSnapshot(code);
  expect(health(server, 'brute'), "A's damage to the Brute").toBe(health(start, 'brute')! - 2);
  expect(health(server, 'spellweaver'), "B's damage to the Spellweaver").toBe(health(start, 'spellweaver')! - 2);
});

// Two players change the same value at once: a merging server keeps the first change and rejects the later one, which
// is built on a game state without the first (docs/multi-user-resilience.md, "Collisions in the UI"). The rejected
// player is told, and shows the server's game, with the other player's changes and without its own.
test('a client whose edit was rejected as stale ends up showing the server state', async ({ browser }) => {
  const { code, clients } = await party(browser, 'stale');
  const [a, b] = clients;
  const start = await serverSnapshot(code);

  // B makes two changes to the Spellweaver's health, A changes it too before hearing about either
  a.holdIncoming();
  await b.act('character.hp', SPELLWEAVER, -1);
  await b.act('character.hp', SPELLWEAVER, -1);
  await b.flush();
  await a.act('character.hp', SPELLWEAVER, -3);
  await a.flush();
  // the precondition: the server rejected A's edit (the page has not seen the answer yet)
  expect(a.received('rejected')).toEqual([
    expect.objectContaining({
      seq: a.sentUpdates()[a.sentUpdates().length - 1]['seq'],
      reason: 'collision',
      groups: expect.arrayContaining(['value:gh-spellweaver/health'])
    })
  ]);
  await a.releaseIncoming();
  await settle(a, b);

  const server = await serverSnapshot(code);
  expect(health(server, 'spellweaver'), "B's two changes, not A's").toBe(health(start, 'spellweaver')! - 2);
  expect(board(await a.snapshot()), 'A matches the server').toEqual(board(server));
  expect(board(await b.snapshot()), 'B matches the server').toEqual(board(server));
  const notices = await a.notices();
  expect(notices).toHaveLength(1);
  expect(notices[0]).toMatch(
    /^Your change was rejected: .*Spellweaver.*-3.*\. Another player changed Spellweaver's health at the same time\.$/
  );
  expect(await b.notices()).toEqual([]);
});

// "Someone pressed undo and my change vanished": an undo is a whole old game state, so an edit
// that crosses it is dropped.
test('an edit made while another player undoes survives the undo', async ({ browser }) => {
  const { code, clients } = await party(browser, 'undo');
  const [a, b] = clients;
  const start = await serverSnapshot(code);

  await a.act('character.hp', BRUTE, -2);
  await settle(a, b);

  a.holdIncoming();
  b.holdIncoming();
  // A's undo button offers A's own Brute change, the last thing A has seen
  const offered = await a.undoInfo();
  expect(offered[0]).toBe('command.character.hp');
  expect(offered[1]?.toLowerCase()).toContain('brute');
  await a.undo();
  await a.flush();
  await b.act('character.hp', SPELLWEAVER, -3);
  await b.flush();
  await a.releaseIncoming();
  await b.releaseIncoming();
  await settle(a, b);

  const server = await serverSnapshot(code);
  expect(health(server, 'brute'), "A's undo restored the Brute").toBe(health(start, 'brute'));
  expect(health(server, 'spellweaver'), "B's damage to the Spellweaver").toBe(health(start, 'spellweaver')! - 3);
  expect(board(await a.snapshot())).toEqual(board(server));
  expect(board(await b.snapshot())).toEqual(board(server));
});
