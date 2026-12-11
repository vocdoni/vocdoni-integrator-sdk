---
'@vocdoni/api-client': minor
'@vocdoni/api-types': patch
---

Send a secret-until-the-end multichoice blank as the K = max(minChoices, 1) trailing blank choices the backend stores. `elections.create` and `elections.update` build the group from the one blank sent, and drop a stale `ballotProtocol` on such questions. The blank-choice checks now refuse a group larger than `maxChoices`. On singlechoice and plaintext multichoice, an echoed trailing blank group (copies of the first blank) collapses to one blank; other extra blanks are still refused. `Choice.blank` documents the group.
