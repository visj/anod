# Targeted round 12 (2026-12-02)

A narrow round aimed at the code written since round 11 (6601e1a), which no break-it round had seen: the write-phase steps (9398f5c), settle-first (74d8c70), the runaway stop (b25a447, 5f0d1de), loading as `FLAG_WATCH` (c1e2f67), `c.link()` (a71b40c, now `c.draft()`) and the dev-only contexts (504e934, 03c671d). Three areas, in turn: loading, channels and posts, steps and waits.

Every probe ran on src, dist, dist/dev and closure under Bun, and on src under Node. The failures were the same everywhere, and stable over five runs. All four are fixed now (see Fixes), and the probes pass on every build.

## Bugs

| # | Test | What happens | Cause | Sev |
|---|---|---|---|---|
| F1 | array: A1, A5 (controls A1b, A5b pass) | A spawn waits on `[x, p]`, x a compute. If x's dep changes during the wait and the wait then ends on p's rejection, or on a member's disposal, the spawn never runs again when x changes. With x unchanged during the wait, it does. | `endWait` from `fillSlot` (a rejection) and from `settleSlot` (a disposal) ends without a rescan. `linkArray` then skips members that are STALE/PENDING, and a compute nothing reads stays STALE, so later changes stop at it. A task's failure ends through `scanWait`, which pulls x first, so A4 passes. | med |
| F2 | leads: L4, L4b | `c.loading()` from a listener, outside the run, marks the node `FLAG_WATCH`. Its next load start runs it once more. With no argument it also returns an answer instead of throwing INACTIVE. With an argument it throws, through `c.error()`, but only after setting the flag. The guide (async.md, kept contexts) says reads from stale code throw. In the dev build a parked spawn's live context has the same leak. | `loadingOf` sets WATCH before any `isActive` check, unlike `refuse` (now `reject`)/`equal` since 35089e8. | low |
| F3 | channel: T4 | The development build takes `c.touch(channel, fn)`. posts.md says a channel is never touched, and the types refuse it. | `devWritable(channel)` puts channels in WRITABLE, which `checkWritable` uses for touch too. | low |
| F4 | leads: L2 | A disposed root's `c.compute()` throws "Cannot read a disposed node or yourself", not ENDED. This is round 11's unfiled lead, still open. | — | low |

## Fixes

- **F1:** `linkArray` brings a stale sync member up to date before it links it, so the node hears its next change. It does not run the node: on a rejection the step never saw the member's value. A member's change while the wait lasts still runs nothing; read it with `c.get()` before the wait to run again on it (`array-get.test.ts`, A6/A7). async.md's array paragraph says so now.
- **F2:** `c.loading()` on a node outside its run throws INACTIVE before it marks anything, as `c.equal()` and `c.reject()` do. A cleanup's `c.loading()` with no argument throws now too (cleanup-order test updated).
- **F3:** the development build refuses `c.touch(channel)`, with fn or without (`checkTouch`), as the types do.
- **F4:** creating under a disposed owner throws ENDED (`own()`), in both builds.

## After the merge with c.pending() (374af7e)

A sync compute can load now, and hold waiters. A single `c.suspend(x)` on one that `c.pending()` left loading resumes when it settles, but an array wait never did: `bindWait` made the node a waiter of async members alone, so nothing woke the wait (`pending.test.ts`, P2–P4, P6; on origin/master as it came in). `bindWait` binds a sync member too while it loads, and `settleSlot` doesn't bind it again once it has settled: settled, it is only read, and the final scan picks it up, so a wait doesn't make it run on each change of its deps.

## Cleanup

- **Removed: writable tasks.** Only a draft (sync) and a channel take writes. `writeTask`/`commitTask`/`settleTask` became `writeChannel`/`commitChannel`/`settleChannel`; `supersede`, `clearHusk`, the `Husk` type and `CORE.clearHooks`/`CORE.endContext` are gone, and the docs no longer say a write can take the place of a load.
- **Kept:** `requeue()` (`_core.js`) is never reached, but it is a guard: without it a node queued while its queue drains would be dropped, for one compare a drain.

## What held

- **Loading (`FLAG_WATCH`):** a re-run marked during a running effect; computes read at idle without being subscribed; settles to an equal value. Clean (`loading.test.ts`).
- **Channels and posts:** an older failed post with a newer one settling; a spawn that reads and waits on the channel; a post outliving its spawn or effect; a step that posts again; `onReject` ending an older error; a bound task over a channel; throwing updaters. Clean (`channel.test.ts`).
- **Soft-shield held re-runs through LATE**, settled at idle, inside a drain, and by a batch with the dep change. Clean (`steps.test.ts`).
- **Scaled fuzzers:** suspend-array-fuzz (seeds to 40,000, soft to 8,000), post-fuzz (6,000), post-load-fuzz (4,000), async-fuzz (4,000 / 600) and lifecycle-fuzz (15,000 × 3 modes) are all clean. None of them puts a sync compute in a wait, which is why they miss F1. Adding computes and links to suspend-array-fuzz would cover that class.
