---
'@vocdoni/api-client': minor
'@vocdoni/react-providers': minor
'@vocdoni/react-components': minor
---

Live polling and settlement for `ElectionProvider`.

- `@vocdoni/api-client`: `isSettledProcess(process)` tells whether a vote will not change any more: every question is over (a terminal status or an `endedAt`) and `resultsFinal(process)` holds, i.e. every question has final results, leaving out canceled ones and those the vote ended before they opened. Neither reads the clock, and a question without `results` is not final, so both need the single process read.
- `@vocdoni/react-providers`: `useElectionPolling({ id, election, ...options })` returns the `queryOptions` and `resultsQueryOptions` to spread into `ElectionProvider`. The process read is polled every 30 s, every 10 s while a started question-by-question vote is not over, every 5 s for 2 minutes after the scheduled end, and not at all once the vote is settled; it is also read just after the scheduled end, and on focus and reconnect until settled. Intervals are configurable (`pollMs`, `questionByQuestionPollMs`, `endPollMs`, `endWindowMs`) and spread per tab by `jitter` (0.2). The results read is polled only with `pollResults: true`, and is read once more when the vote settles. `serverNow` corrects the cadence on a device whose clock is more than `clockToleranceMs` (2 minutes) off; settlement never depends on a clock. Also exports the `UseElectionPollingOptions` and `ElectionPolling` types.
- `@vocdoni/react-components`: re-exports `useElectionPolling` and its types.
