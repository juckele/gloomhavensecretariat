# Multi-user sync tests

These tests play races between several real GHS clients and a real ghs-server, and check that every player's change survives and that every client ends up showing the same game. `conflicts.spec.ts` covers changes that cross on the way to the server, `undo.spec.ts` covers how table-wide undo should behave, `lockout.spec.ts` the input lockouts, `mur.spec.ts` the multi-user sync fields, `rejections.spec.ts` what a client does when a merging server rejects its change, `log.spec.ts` the log and undo keyed by server revision. Against a merging server (MUR step 5 with `GHSSERVER_MERGE=true`, and the server's undo by revision) all 34 pass. Against a server that doesn't merge, the 5 `conflicts.spec.ts` tests below the control fail and the 4 `rejections.spec.ts` and 7 `log.spec.ts` tests are skipped, the same way on every run (against a server without acks, 2 of the `mur.spec.ts` tests are skipped too). The passing ones guard behavior that a fix must keep.

Each client runs in its own browser context. The harness routes each client's websocket through a gate it can hold and release, so a race that needs two players tapping within a few hundred milliseconds of each other happens in the same order every time. Actions go through `commandManager.execute()`, the same path a tap in the UI takes (`before()`, the change, `after()`, send).

## Running them

You need a ghs-server jar (Java 17+, `mvn -DskipTests package` in [ghs-server](https://github.com/Lurkars/ghs-server)):

```bash
GHS_SERVER_JAR=/path/to/ghs-server/target/ghs-server-v1.3.0.jar npx playwright test -c e2e/multiuser
```

The config starts the server on port 8099, with a throwaway home folder so it never touches `~/.ghs`, and `ng serve` on port 4299. `GHS_JAVA` picks the java binary, `GHS_SERVER_PORT` and `GHS_CLIENT_PORT` move the ports, `GHSSERVER_MERGE=true` turns on a MUR server's merge, and `GHS_BROWSER_CHANNEL=chrome` uses an installed Chrome instead of Playwright's Chromium. The server restart test starts a server of its own on the next port (`TestServer` in `harness.ts`), with a home folder it keeps across the restart (`GHS_SERVER_HOME` in `start-server.sh`).

## How sync works today

Every change sends the whole game to the server with `revision + 1` (`StateManager.after()`). The server compares that revision with the stored game's (`MessageHandler`, around line 208):

- Higher: the update replaces the stored game wholesale and goes out to the other clients.
- Equal: the update is dropped. The server keeps its game (it only takes `playSeconds`), sends it to everyone except the sender, and sends the sender nothing.
- Lower: the sender gets `invalid revision`, and the client undoes its last step (`ServerSyncManager.onErrorMessage`).

A client applies every `game` message it receives, even one older than its own state (`ServerSyncManager.onGameMessage`, it makes a backup first).

So two changes made from the same revision can't both survive. The maintainer described this design in [ghs-server#43](https://github.com/Lurkars/ghs-server/issues/43) ("first-come-first serve"), and the failures below are what it does at the table.

## The tests

**control: edits made one after another reach every client.** Passes. It shows the harness itself works.

**simultaneous edits to different characters both survive** ([ghs-server#43](https://github.com/Lurkars/ghs-server/issues/43)). A damages the Brute and B damages the Spellweaver, neither having seen the other's change. Both updates carry the same revision, so the server drops B's without telling B. B then applies A's game and its own change is gone on every client (Spellweaver stays at 6 instead of 3).

**every client shows the server state after crossing edits** ([ghs-server#10](https://github.com/Lurkars/ghs-server/issues/10), "constant rollbacks"). A makes one change while B makes two. The server takes A's, drops B's first, then takes B's second (higher revision) wholesale. Meanwhile B receives A's game, which is older than B's own, and applies it. A and a third client C end up showing the server's game. B shows A's game, which the server no longer has, and B's next change at that revision is dropped again (or wipes out the others' when its revision is higher).

**a quick double edit does not erase another player's edit it never saw.** Same race, checked on the server: B's second update is built without A's change, but its revision is higher, so it replaces the game and A's damage to the Brute is gone (10 instead of 8). An update carries no base revision, so the server can't tell "B has seen A's change" from "B hasn't".

**a client whose edit was rejected as stale ends up showing the server state.** B makes two changes to the Spellweaver's health, and A changes it too before hearing about either. A merging server rejects A's change: it changed the same value as B's since its base (`rejected`, collision group `value:gh-spellweaver/health`). A shows the server's game, with B's changes and without its own, and a notice that its change was rejected. Before the merge the server answered A with `invalid revision`, but by the time A handled that error it had applied both of B's games, so `onErrorMessage` undid B's second change instead of A's own, and A diverged from the server.

**an edit made while another player undoes survives the undo.** A's undo button offers A's own Brute change (the test checks that), and B makes a change at the same moment. The undo is a whole older game with a new revision, so it goes through the same equal-revision path and B's change is dropped.

## Undo

Undo is table-wide: it reverts the latest change at the table, whoever made it. So that a tap on undo always undoes what the button showed when the player decided to tap it, undo is disabled for a short window (about half a second, to be tuned) after an update from another client arrives. The window is the client's input lockout setting (`inputLockout`, 1 s by default), which also locks the controls for whatever the other client changed. The tests use a 1 s window for wide timing margins and set it through `UNDO_LOCKOUT_SETTING` in `harness.ts`.

Undo today restores the snapshot on top of the client's own undo stack. A client pushes a snapshot when it applies another client's change, which is what makes undo table-wide already.

**a tap on undo right after another player's change does nothing.** Passes since the input lockout. A has the menu open on "undo Brute", B's Spellweaver change lands, and A taps within the window. The tap goes through and undoes B's change. The test also checks (softly) that the button shows as disabled.

**Ctrl+Z right after another player's change does nothing, and works once the window has passed.** Passes since the input lockout, same as above through the keyboard shortcut.

**once the window has passed, undo reverts the latest change at the table, whoever made it.** Passes today.

**your own change does not lock undo.** Passes today. Only updates from other clients start the window.

**a play-time sync from another client does not lock undo.** Passes today. When a client joins, the first client sends its play time to everyone (`game-update`). That isn't a change to undo, so it shouldn't start the window.

**two players tapping undo at the same moment undo one change.** Passes today, by accident: the second undo has the same revision and gets dropped. A fix that stops dropping same-revision updates must not turn this into two undos. An undo that names the change it reverts ("undo #42") would make this naturally idempotent.

The undo dialog's undo button and its multi-step undo (clicking an older entry) follow the same window. They aren't tested yet.

## Input lockouts

`lockout.spec.ts` covers the lockout on other controls: another player's change to fire locks fire on this screen and leaves ice live, another player's change to a character's health locks the health buttons in an open figure window (which shows the new value), and a player's own change locks nothing.

It also covers windows with unsaved changes (implementation step 9). The figure window applies its change as a difference when it closes, so another player's change to the same field meanwhile would be added to silently:

**another player's change to a field the open window holds a change to warns and keeps both.** A marks Spellweaver −2 and leaves the window open, B takes 3 off. A's window warns at once, shows B's change with A's −2 on top, and locks health for the lockout period. The warning outlasts the lockout. Closing the window applies A's −2 on top of B's −3.

**another player's change to a different field doesn't warn the open window.** B changes Spellweaver's experience and the Brute's health while A holds −2 on Spellweaver's health.

**another player's change to a field the open window holds no change to locks it without a warning.** Case 3: the new value shows and the field locks, nothing more.

**another player's draw from a deck the open window adds a curse to warns, and the curse goes in on close.** Bless, curse, empower and enfeeble lock the whole attack modifier deck, and the window adds them to the deck as it is when it closes, so the server sees no collision. A adds a curse to Spellweaver and leaves the window open, B draws from Spellweaver's deck. A's window warns at once ("Another player drew from Spellweaver's attack modifier deck while you were adding a curse.") and the warning outlasts the lockout. Closing the window puts the curse in the deck after B's draw, on the server and on B.

## Multi-user sync fields

`mur.spec.ts` covers the client side of the fields from `docs/multi-user-resilience.md` (implementation step 6). Every message names its `client`; `game`, `game-undo` and `game-redo` also carry `seq` and `builtOn`, and a server that reads them (MUR step 3 on) puts an `ack` on every reply. A client only skips game states that are behind (an `ack` below its last unacknowledged `seq`) and resends unacknowledged updates after a reconnect once the reply to `request-game` carries `"mur": 1`. Until the server merges it doesn't send that flag, so `party(..., { mur: true })` (or `Client.open`) has the harness add it to that reply on its way to the page.

**every update names its client, its seq and what it was built on.** Checks the wire format: seqs 1, 2, 3 per client, `builtOn` as `rev N` after applying a server game state and `seq N` after the client's own update.

**without mur, a client applies every game state and resends nothing, as before.** A game state that lacks the client's own change still replaces it on screen, and an update lost with the connection stays lost.

**with mur, a game state behind the own updates is skipped and a later one applied.** Skipped: no change on screen, no undo snapshot, but a log entry. A merging server also echoes A's own update back, merged with B's first change, and A ends up with all three changes; a server that doesn't merge dropped A's change. Needs a server that sends `ack`.

**with mur, a reconnect resends an unacknowledged update exactly once.** The same message, once, with the game state it was built on (`base`) added in case the server pruned it, and a later reconnect after the server acknowledged it resends nothing. Needs a server that sends `ack`.

`Client.serverMerges` says whether the server itself sent the flag, and `party(..., { mur: false })` takes the flag out of a merging server's reply.

`Gate.release(count)` delivers only the first held messages, and `Gate.drop()` throws held messages away, as a dropped connection does. Calling `connect()` again reconnects.

## Rejections

`rejections.spec.ts` covers implementation step 7. A merging server rejects an update that changed a collision group another player changed since the update's base, and every later update built on it (`rejected-base`). The client drops them, so none is resent, and applies the game state that follows, back to its undo stack from before them. Each is logged as rejected, and the player gets a notice for the changes they made on this device. These tests need a merging server and are skipped without one.

**the later of two changes to the same value is rejected, and only its player is told.** A and B change the Spellweaver's health at the same moment. B's is rejected; B shows A's value, the notice "Your change was rejected: … Another player changed Spellweaver's health at the same time.", a rejected log entry and no undo snapshot for it. A sees no notice.

**a rejection carries forward to the changes built on it, and the notice lists them all.** B makes two changes, the second built on the first. Both are dropped, one notice lists both, and a reconnect sends neither again.

**a rejected automatic change is only logged.** B's automatic change (as removing dead standees makes one) collides with A's. No notice, a rejected log entry.

**after a server restart, a resent change is not confirmed and not applied twice.** The server applies A's change, the answer is lost, and the server restarts, so it no longer knows which of A's updates it handled. A resends, and the server rejects it as `not-confirmed` instead of applying it twice. A shows "Not confirmed: … The connection was interrupted; check the board." A new change after the restart lands.

## The log and undo

`log.spec.ts` covers implementation step 8. With a merging server every client numbers a change by the server revision it was stored as, an own change too once the server acknowledged it (until then it shows as pending), and undo and redo name the revisions they revert (`revert`), all steps in one update. These tests need a merging server and are skipped without one.

**log rows show the same server revision on every client.** B's change crosses A's, so A skips a game state and the server stores A's change after B's. Both logs end with the same three revisions and labels, in the server's order, and both undo dialogs number the rows the same.

**your own change is logged once, also when the server merged it with another change.** The server echoes each update back to its sender; the echo isn't logged or given an undo snapshot again.

**undo names the revision it reverts and keeps another player's crossing change.** A's undo is a `game-undo` with `revert: [n]`; B's change made at the same moment stays. Both log the undo as the same revision, labelled "Undo #n".

**two players undoing the same revision at once revert it once, and neither is rejected.** One new revision, no `rejected`, no notice, and each client logs the one revert once.

**redo names the revert it undoes.** `game-redo` with `revert: [u]`, logged as "Redo #u" on both clients.

**undoing back to a row of the log reverts every later revision in one update.** Two taps on a row of the undo dialog send one `game-undo` naming the three revisions, newest first, which land as one revision.

**an undo made offline goes as a new change on reconnect, logged as undo #N.** Offline the client restores its snapshot and keeps the update, a plain `game` labelled `["undo", "n"]`, for the resend; the server merges it with B's change made meanwhile.

## Server-side tests

The server repository has the main root cause as a fast JUnit test, `MultiUserConflictTests.concurrentUpdateOnSameRevisionIsNotDroppedSilently`: the second of two updates on the same revision must be stored or answered with an error. Today it gets neither. Note that the existing `ServerTests.sameRevisionUpdateOnlyRefreshesPlaySeconds` asserts today's behavior (an equal revision `game` message only updates `playSeconds`), so a fix will have to change that test too. The client sends play time as `game-update`, which has its own path.

## Not covered yet

Decks drawn or shuffled by two players at once, a reconnect after the server pruned a base, and mixed tables of MUR and non-MUR clients (see the Tests table in `docs/multi-user-resilience.md`).
