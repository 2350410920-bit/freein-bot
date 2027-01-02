# The console's render loop: the rewrite, and the test that has to exist first

Written 2 January 2027, after three bugs in one day all came from the same place.

## What is wrong

`render()` does `thread.innerHTML = ""` and rebuilds every bubble on every poll. A poll runs every
few seconds and after every send, so a row lives for seconds and any callback that holds one holds
a corpse. Today that produced, in order:

1. **A detached row.** The Elo mount captured the row from the render in progress; the ad request
   settled a second later, into a node no longer in the document. The card never appeared.
2. **A lost impression.** The same bug on the Koah path mounted the sponsor line into that detached
   row. That is revenue, not cosmetics, and it was invisible because the DOM looked fine.
3. **A false "stale".** The ad was bound to the answer object. `THREAD` is rebuilt from the server
   each poll, so the object was replaced by an equal one and every render marked the ad stale -
   45 `dropped-stale` entries in one turn.

The patches that fixed them (`rowOf` keyed by a stable message key, `applyAd`, `reapplyAds`,
`reattachElo`, `reattachKoah`) are correct and tested, but they are bookkeeping around a render
loop that wants to be different. Each new asynchronous thing added to this page will need the same
bookkeeping, and the next person will not know that.

## What it should be

One row per message, identified by a key that survives a rebuild, updated in place.

- `render()` computes the list of keys it wants, in order.
- A key that is already in the DOM keeps its element: only its text, error state and ad slot are
  updated. Nothing is replaced, so a row captured by a callback stays valid until the message is
  actually removed.
- A key that is new gets a row appended. A key that is gone has its row removed.
- The ad slot belongs to the row that owns the newest answer. Re-rendering does not move it, so
  neither Elo's card nor Koah's slot is re-mounted, re-fetched or re-counted.
- `applyAd` and `reapplyAds` disappear: with stable rows there is nothing to re-apply.

The message key today is `role + "#" + index + "#" + first 80 characters of the text`. That is
enough for the console, which only ever appends. It is not enough for a thread that can be edited or
reordered, so the API should give each message an id (the memory routes already do: `m_...`), and
the console should use it when the endpoint that feeds `THREAD` carries one.

## Order of work

1. Extract the render decision into a function that takes `THREAD` and returns the keys in order,
   with no DOM access. Test it on its own. (No behaviour change.)
2. Replace the rebuild with keyed reconciliation, keeping `bubble()` as the "create a row" path and
   adding "update a row in place".
3. Move ad placement to the row owner: the newest answer's row holds the slot, and the ad decision
   is stored on the message's key, not in module variables.
4. Delete `rowOf`, `adPending`, `placed`, `applyAd`, `reapplyAds`, `reattachElo`, `reattachKoah`
   and the `?test=1` hook's dependence on them. Deleting them is the measure of success.
5. Extend the test until it fails against the old loop and passes against the new one.

## The test that has to exist first

`test/console-render.test.mjs` already runs the page in jsdom with a fake Elo SDK and asserts the
invariants that broke today. Extend it, before the rewrite, with:

- **No churn without a change.** A `MutationObserver` on `#thread`; call `render()` five times with
  an unchanged `THREAD`; assert zero `childList` mutations. This is the assertion that fails on the
  current loop and passes only after step 2.
- **A card survives a poll.** Place an ad, then render five times, then assert the same DOM node is
  still there (`===`, not just present), one impression, one fetch.
- **A sponsor slot survives a poll.** Same, with the Koah slot.
- **A removed message takes its ad with it**, and the newest answer gets a fresh decision.
- **A poll during a fetch.** Start the ad request, render twice before it settles, then settle:
  the card must land under the newest answer, not under the row that existed when it started.

Run it with `npm i --no-save jsdom && node test/console-render.test.mjs`. It skips cleanly when
jsdom is absent so a suite without a browser does not fail on it.

## Definition of done

The rewrite is done when those assertions pass with the module-level ad bookkeeping deleted, and a
turn in the console produces no `childList` mutations at all when nothing has changed.
