---
'@vocdoni/api-client': minor
'@vocdoni/api-types': patch
---

Send a secret-until-the-end multichoice blank as the K = max(minChoices, 1) trailing blank choices the backend stores. `elections.create` and `elections.update` build the group from the one blank sent, and drop that question's `ballotProtocol` when type and typeSetup derive it; a `ballotProtocol` they can't express throws. The blank-choice checks now refuse a group larger than `maxChoices`. On singlechoice and plaintext multichoice, a trailing run of copies of the first blank collapses to that one blank, and a typed question's `ballotProtocol` is dropped with it. A different second blank is refused on every question type. `Choice.blank` documents the group.
