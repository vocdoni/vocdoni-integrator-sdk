---
'@vocdoni/api-client': minor
'@vocdoni/react-providers': minor
'@vocdoni/react-components': minor
---

Live polling and settlement for `ElectionProvider`.

- `@vocdoni/api-client`: `isSettledProcess(process)` tells whether a vote will not change any more: every question is over (a terminal status or an `endedAt`) and `resultsFinal(process)` holds, i.e. every question that is not canceled has final results. Neither reads the clock, and a question without `results` is not final, so both need the single process read.
- `@vocdoni/react-providers`: `useElectionPolling({ id, election, ...options })` returns the `queryOptions` and `resultsQueryOptions` to spread into `ElectionProvider`. The process read is polled every 30 s, every 10 s while a started question-by-question vote is not over, every 5 s for 2 minutes after the scheduled end, and not at all once the vote is settled and every question's stored status is terminal; it is also read just after the scheduled end, and on focus and reconnect until then. Intervals are configurable (`pollMs`, `questionByQuestionPollMs`, `endPollMs`, `endWindowMs`) and spread per tab by `jitter` (0.2). The results read is polled only with `pollResults: true`, and is read once more when the polling stops, retrying every `pollMs` and on focus and reconnect if that read fails. `serverNow`, a server clock reading taken when the hook mounts, corrects the cadence on a device whose clock is more than `clockToleranceMs` (2 minutes) off; settlement never depends on a clock. It also returns `endPassed`, true once the scheduled end has passed on that clock and false again if the end is moved later, to close the ballot before a read says the vote ended; it never stops the polling. Take it out before spreading: `const { endPassed, ...polling } = useElectionPolling(...)`. Also exports the `UseElectionPollingOptions` and `ElectionPolling` types.
- `@vocdoni/react-components`: re-exports `useElectionPolling` and its types.
