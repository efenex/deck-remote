# Session cache and test cleanup sweep (deckremote-flaky-sessions-cache-1214)

## Reproduction

On Go 1.27.4, darwin/arm64, with a temporary HOME, ran `go test -run 'TestFollowResyncReopens|TestSessionsServedStaleWhileRevalidate' -count=50` with and without `-race`. Each iteration runs both tests.

| Mode | Failures at 8b3d157 | Failures after | Follow errors for deleted fake CLI, before → after |
| --- | ---: | ---: | ---: |
| Normal | 0/50 | 0/50 | 49 → 0 |
| Race | 0/50 | 0/50 | 50 → 0 |

These paired runs exposed a separate leak. The second history read started another follower that retried after the test removed its CLI. The cache test reproduced the “refreshed body never became visible” timeout in isolation, without that follower.

The old test polled for a cache hit with build 2's body. A GET could read a stale entry in `handleSessions`, then build 2 could publish and clear its in-flight marker before `refreshSessions` acquired the lock. Seeing no build in progress, it started build 3, which replaced the body the poll was waiting for.

With `sessionsGrace` shortened to 5 ms, the reviewer saw 13 timeouts in 36,400 runs of the old test. All 10 failures with build logging showed build 3. Rechecking freshness under the cache lock prevented a redundant rebuild, with zero timeouts in 25,200 runs. The virtual-time test waits for publication before its final GET, so `TestRefreshSessionsReusesJustPublished` covers the gap directly.

A temporary Go test overlay counted stacks with `runtime.Stack` after the ask, photo-send, send-restart, resync and tower-reply tests. It found 1 follow loop, 10 queue workers and 9 send pollers before cleanup and zero of each after cleanup.

With the freshness check and regression test, the full suite recorded 1,353 top-level passes, 9 skips and 0 failures across three iterations. One race run recorded 451 passes, 3 skips, 0 failures and no race reports. The skips each time were TestMultiSelectLiveFixture, TestFakeAdeckHelper and TestPlaytestFakeDeck.

## Fixed in tests

Line numbers below refer to the patched tree.

- `sessions_cache_test.go:13,20,41–57` uses virtual time for expiry and both grace periods. The gate releases on failure, and the final GET waits for publication.
- `recall_follow_test.go:30,59,95,125,153,169` cancels followers and waits for slot release, including on early failures. The backoff override is restored last. Production already cancels on shutdown and stops idle followers.
- `codex_test.go:391` drains and closes test queues started by `ask.go:38`. Callers include `askqueue_test.go:111,131,177,221,239,278,308` and `tower_test.go:167,224`.
- `askqueue_test.go:20,142` keeps polling manual for ask and photo fixtures (`photos_test.go:108`) and waits for queued receipts before checking the message log. A poller at `askqueue.go:458` could otherwise retry a deleted CLI for up to 40 minutes.

## Other waits and goroutines reviewed

| Locations | Purpose and lifetime |
| --- | --- |
| `askqueue_test.go:53,94–101,117,170,324`, `recall_follow_test.go:38,61,71,107,127,133,154,159,165,170` | Fake long-running commands and bounded waits for CLI output, events or process shutdown. |
| `askmenu_live_test.go:22,40`, `askmenu_resume_test.go:47,49,175,178`, `askmenu_test.go:419,430`, `attention_respond_test.go:85,134,162`, `question_test.go:125` | Live fixture, slow capture simulation, step budget, request cancellation and event checks. |
| `cardlive_test.go:153,164`, `tmuxbudget_test.go:22–26,37,43,47,67,154,169` | Operator latency, pacing and deadline behavior. Concurrent acquires join before assertion. |
| `viewfilter_test.go:70,90,98–101,128` | Real subprocess delay, elapsed time and cache backoff. All callers join before assertions. The latency bound remains load-sensitive. |
| `sentfile_test.go:529,811,841` | File modification time separation across synchronous transcript writes. |
| `push_timeout_test.go:26,48–54`, `redeliver_test.go:88`, `tower_test.go:207,374`, `tower_run_test.go:394` | HTTP timeout, event guards and stream deadlines. The push test receives the result on success and releases the blocked HTTP handler on timeout. |
| `observation_purity_test.go:102,185–186`, `redeliver_test.go:331`, `subagents_test.go:260`, `tower_gatodo_test.go:338`, `subagents_followups_test.go:51,67,73,127,133,139` | Workers already joined by wait groups or scoped to `synctest.Test`. |
