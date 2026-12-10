---
'@vocdoni/api-types': minor
'@vocdoni/api-client': minor
---

Add `Choice.blank` for the explicit blank-vote choice, and have `elections.create` and `elections.update` reject misplaced blank choices before sending them: blank choices must form a trailing contiguous group, and a single-choice question takes exactly one. The vote relay's refusal of a plaintext ballot that breaks its question's rules is now `ApiErrorCode.InvalidBallot` (40187).
