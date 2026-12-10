---
'@vocdoni/api-types': minor
'@vocdoni/api-client': minor
---

Add `Choice.blank` for the explicit blank-vote choice, and have `elections.create` and `elections.update` reject misplaced blank choices before sending them: blank choices must form a trailing contiguous group, a single-choice question takes exactly one, a blank value must not repeat another choice's value, a `secretUntilTheEnd` multichoice blank needs `minChoices <= 1`, and a multichoice blank group counts toward the 64-field ballot cap. The vote relay's refusal of a plaintext ballot that breaks its question's rules is now `ApiErrorCode.InvalidBallot` (40187).
