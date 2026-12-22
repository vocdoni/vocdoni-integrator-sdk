---
'@vocdoni/api-types': minor
'@vocdoni/api-client': minor
---

List the voters of a voting process (vocdoni/saas-backend#1028).

- `@vocdoni/api-client`: `elections.voters(id, { page?, limit?, questionId? })` reads `GET /processes/{id}/voters`: the members the CSP signed a ballot for, latest signature first, with each question's `hasSigned` / `hasVoted` / `hasVotedUnknown`. Manager/Admin, or an API key with both `voting:write` and `members:write`. The backend caches nothing, so polling page 1 follows the voting. `elections.participants` now gets the same refusals: 403 · 40190 for an anonymous census, 409 · 40911 while a secret-until-the-end question is published and not every published question has ended.
- `@vocdoni/api-types`: `ProcessVotersParams`, `ProcessVotersResponse`, `hasVotedUnknown?` on `ProcessParticipantQuestionVote` (also sent by `/participants`), and `ApiErrorCode.VotersListAnonymous` (40190, 403: anonymous census) and `ApiErrorCode.VotersListNotYetAvailable` (40911, 409: a secret-until-the-end question is published and not every published question has ended).
