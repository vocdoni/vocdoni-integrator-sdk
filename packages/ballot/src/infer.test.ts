import { describe, it, expect } from 'vitest'
import { inferBallotType, inferQuestionBallotType, tryInferQuestionBallotType } from './infer'
import { BallotType } from './types'
import { questionReservesAbstain, questionSelectionRange } from './abstain'
import { decodeQuestionResults } from './decode'
import { encodeQuestionSelections } from './encode'
import type { Election } from '@vocdoni/api-types'

describe('inferBallotType', () => {
  const createElection = (voteType: Partial<Election['voteType']>, questions: number = 1): Pick<Election, 'questions' | 'voteType'> => ({
    voteType: {
      maxCount: 1,
      maxValue: 0,
      maxVoteOverwrites: 0,
      costExponent: 0,
      uniqueChoices: false,
      costFromWeight: false,
      ...voteType,
    },
    questions: Array.from({ length: questions }, (_, i) => ({
      title: { default: `Question ${i}` },
      choices: Array.from({ length: 3 }, (_, j) => ({
        title: { default: `Choice ${j}` },
        value: j,
      })),
    })),
  })

  describe('Budget vs Quadratic (maxValue === 0)', () => {
    it('infers budget when costExponent === 1', () => {
      const election = createElection({ maxValue: 0, costExponent: 1 })
      expect(inferBallotType(election)).toBe(BallotType.Budget)
    })

    it('infers quadratic when costExponent === 2', () => {
      const election = createElection({ maxValue: 0, costExponent: 2 })
      expect(inferBallotType(election)).toBe(BallotType.Quadratic)
    })

    it('defaults to budget when costExponent is not 2 and maxValue === 0', () => {
      const election = createElection({ maxValue: 0, costExponent: 0 })
      expect(inferBallotType(election)).toBe(BallotType.Budget)
    })
  })

  describe('Multi-question elections', () => {
    it('infers single-choice for multi-question elections', () => {
      const election = createElection({}, 3)
      expect(inferBallotType(election)).toBe(BallotType.SingleChoice)
    })

    it('ignores voteType when questions.length > 1', () => {
      const election = createElection({ maxValue: 0, costExponent: 2 }, 5)
      expect(inferBallotType(election)).toBe(BallotType.SingleChoice)
    })
  })

  describe('Single-question elections', () => {
    describe('Single-choice (maxCount === 1)', () => {
      it('infers single-choice when maxCount === 1 and maxValue > 0', () => {
        const election = createElection({ maxCount: 1, maxValue: 2 })
        expect(inferBallotType(election)).toBe(BallotType.SingleChoice)
      })

      it('infers single-choice even with uniqueChoices === false', () => {
        const election = createElection({ maxCount: 1, maxValue: 1, uniqueChoices: false })
        expect(inferBallotType(election)).toBe(BallotType.SingleChoice)
      })
    })

    describe('Approval (maxValue === 1, uniqueChoices false)', () => {
      it('infers approval when maxValue === 1 and uniqueChoices === false', () => {
        const election = createElection({ maxCount: 2, maxValue: 1, uniqueChoices: false })
        expect(inferBallotType(election)).toBe(BallotType.Approval)
      })
    })

    describe('Multichoice (default)', () => {
      it('infers multichoice when maxCount > 1 and maxValue > 1', () => {
        const election = createElection({ maxCount: 3, maxValue: 4 })
        expect(inferBallotType(election)).toBe(BallotType.MultiChoice)
      })

      it('infers multichoice for pick-slot shapes regardless of uniqueChoices', () => {
        const election = createElection({ maxCount: 2, maxValue: 4, uniqueChoices: true })
        expect(inferBallotType(election)).toBe(BallotType.MultiChoice)
      })

      it('infers multichoice for a 2-option index-list (maxValue === 1, uniqueChoices true)', () => {
        // maxValue === 1 with uniqueChoices is a 2-option index-list (the only satisfiable
        // such shape is maxCount === 2 — pigeonhole); uniqueChoices is what separates it
        // from dense approval, which is always uniqueChoices: false.
        const election = createElection({ maxCount: 2, maxValue: 1, uniqueChoices: true })
        expect(inferBallotType(election)).toBe(BallotType.MultiChoice)
      })
    })
  })

  describe('Declared type name (legacy vochain metadata.type.name)', () => {
    // The shapes the legacy @vocdoni/sdk generates for a 2-option election, read off
    // 0.9.3's dist:
    //   ApprovalElection.generateVoteOptions   → maxCount = numChoices, maxValue = 1
    //   ApprovalElection.generateEnvelopeType  → uniqueValues = false
    //   MultiChoiceElection.generateVoteOptions→ maxCount = maxNumberOfChoices,
    //                                            maxValue = numChoices - 1 + abstain
    //   MultiChoiceElection.generateEnvelopeType → uniqueValues = !canRepeatChoices
    // With 2 choices, canRepeatChoices: true and no abstain allowance, multichoice lands
    // on {maxCount: 2, maxValue: 1, uniqueChoices: false} — byte-identical to the
    // 2-option approval shape. #24's uniqueChoices discriminator cannot reach this pair;
    // only the declared name separates them.
    const ambiguous = { maxCount: 2, maxValue: 1, uniqueChoices: false }

    it('separates the 2-option approval / repeatable-multichoice collision', () => {
      expect(inferBallotType({ ...createElection(ambiguous), type: 'multiple-choice' })).toBe(
        BallotType.MultiChoice
      )
      expect(inferBallotType({ ...createElection(ambiguous), type: 'approval' })).toBe(
        BallotType.Approval
      )
    })

    it('falls back to shape when no name is present', () => {
      // Unchanged behaviour: shape alone still reads this as approval.
      expect(inferBallotType(createElection(ambiguous))).toBe(BallotType.Approval)
    })

    it('is ignored when the shape rules it out', () => {
      // The protocol decides; a name only breaks a tie. None of these shapes has one, so
      // the name can only be wrong — trusting it would read the tally off the wrong axis.
      const cases: Array<[string, Record<string, number | boolean>, BallotType]> = [
        ['approval', { maxCount: 2, maxValue: 3 }, BallotType.MultiChoice],
        ['multiple-choice', { maxCount: 1, maxValue: 1 }, BallotType.SingleChoice],
        ['budget-based', { maxCount: 3, maxValue: 2 }, BallotType.MultiChoice],
        ['quadratic', { maxCount: 3, maxValue: 2 }, BallotType.MultiChoice],
        ['single-choice-multiquestion', { maxCount: 3, maxValue: 2 }, BallotType.MultiChoice],
        ['single-choice-multiquestion', { maxCount: 3, maxValue: 1 }, BallotType.Approval],
        ['budget-based', { maxCount: 3, maxValue: 0, costExponent: 2 }, BallotType.Quadratic],
        ['quadratic', { maxCount: 3, maxValue: 0, costExponent: 1 }, BallotType.Budget],
      ]
      for (const [type, voteType, expected] of cases) {
        expect(inferBallotType({ ...createElection(voteType), type })).toBe(expected)
      }
    })

    it('reads the name out of the legacy metadata bag', () => {
      expect(
        inferBallotType({ ...createElection(ambiguous), meta: { type: { name: 'multiple-choice' } } })
      ).toBe(BallotType.MultiChoice)
      expect(
        inferBallotType({ ...createElection(ambiguous), meta: { type: { name: 'approval' } } })
      ).toBe(BallotType.Approval)
    })

    it('prefers the explicit type field over the legacy bag', () => {
      // So a caller can override a stale metadata name without editing the bag.
      expect(
        inferBallotType({
          ...createElection(ambiguous),
          type: 'approval',
          meta: { type: { name: 'multiple-choice' } },
        })
      ).toBe(BallotType.Approval)
    })

    it('survives a malformed metadata bag', () => {
      // The bag is Record<string, unknown> and creator-controlled — every level must be
      // probed defensively rather than trusted into a throw.
      const shaped = createElection({ maxCount: 3, maxValue: 4 })
      for (const meta of [
        {},
        { type: 'multiple-choice' },
        { type: null },
        { type: { name: 42 } },
        { type: { name: 'nonsense' } },
      ] as Array<Record<string, unknown>>) {
        expect(inferBallotType({ ...shaped, meta })).toBe(BallotType.MultiChoice)
      }
    })

    it('does not read an inherited object key as a type name', () => {
      // Same lookup tables as the per-question path: 'constructor' used to resolve to
      // Object itself and short-circuit the shape rules with a non-BallotType.
      const shaped = createElection({ maxCount: 3, maxValue: 4 })
      for (const name of ['constructor', 'toString', '__proto__']) {
        expect(inferBallotType({ ...shaped, type: name })).toBe(BallotType.MultiChoice)
        expect(inferBallotType({ ...shaped, meta: { type: { name } } })).toBe(BallotType.MultiChoice)
      }
    })

    it('ignores an unrecognized, empty or absent name', () => {
      // An unknown spelling must not hijack the tree, and an empty string is the stored
      // form for raw-protocol questions, so it must read as "no name". (`ranked` used to
      // be the example here; it is a recognized SDK name since #22 — see ranked.test.ts.)
      const shaped = createElection({ maxCount: 3, maxValue: 4 })
      expect(inferBallotType({ ...shaped, type: 'condorcet' })).toBe(BallotType.MultiChoice)
      expect(inferBallotType({ ...shaped, type: '' })).toBe(BallotType.MultiChoice)
      expect(inferBallotType({ ...shaped, type: undefined })).toBe(BallotType.MultiChoice)
    })
  })

  describe('Edge cases', () => {
    it('handles empty questions array (should not happen in practice)', () => {
      const election = {
        voteType: {
          maxCount: 1,
          maxValue: 0,
          maxVoteOverwrites: 0,
          costExponent: 0,
          uniqueChoices: false,
          costFromWeight: false,
        },
        questions: [],
      } as Pick<Election, 'questions' | 'voteType'>
      
      // With no questions, it defaults to budget (maxValue === 0)
      expect(inferBallotType(election)).toBe(BallotType.Budget)
    })

    it('respects precedence: maxValue === 0 before single-choice check', () => {
      const election = createElection({ maxValue: 0, costExponent: 1, maxCount: 1 })
      expect(inferBallotType(election)).toBe(BallotType.Budget)
    })
  })
})

describe('inferQuestionBallotType', () => {
  const bp = (overrides: Record<string, number | boolean> = {}) => ({
    maxCount: 1,
    maxValue: 1,
    maxVoteOverwrites: 0,
    maxTotalCost: 0,
    costExponent: 1,
    uniqueValues: false,
    costFromWeight: false,
    ...overrides,
  })

  it('infers from ballotProtocol when no recognized name is present', () => {
    expect(inferQuestionBallotType({ ballotProtocol: bp() })).toBe(BallotType.SingleChoice)
    expect(inferQuestionBallotType({ ballotProtocol: bp({ maxCount: 2, maxValue: 3 }) })).toBe(
      BallotType.MultiChoice
    )
  })

  it('ignores a recognized named type the protocol rules out', () => {
    // The protocol decides; a name only breaks a tie it cannot. One field is single-choice
    // whatever the name says (a one-slot pick list reads the same columns), and five
    // values over three fields is a pick list, which one field could never be.
    expect(inferQuestionBallotType({ ballotProtocol: bp(), type: 'multichoice' })).toBe(
      BallotType.SingleChoice
    )
    expect(
      inferQuestionBallotType({ ballotProtocol: bp({ maxCount: 3, maxValue: 4 }), type: 'singlechoice' })
    ).toBe(BallotType.MultiChoice)
  })

  it('infers a singlechoice whose only choice is valued 0 as single-choice', () => {
    const question = { type: 'singlechoice', choices: [{ title: { default: 'Only' }, value: 0 }] }
    expect(inferQuestionBallotType(question)).toBe(BallotType.SingleChoice)
    expect(inferQuestionBallotType({ ...question, ballotProtocol: bp() })).toBe(BallotType.SingleChoice)
    // maxValue 0 is amounts: the protocol rules the name out.
    expect(inferQuestionBallotType({ ...question, ballotProtocol: bp({ maxValue: 0 }) })).toBe(BallotType.Budget)
  })

  it('reads the legacy vocabulary from the question metadata bag', () => {
    // In the SaaS model each question is its own vochain process, so a question mapped
    // from a legacy election carries that election's metadata.type. The bag takes the
    // legacy vocabulary; the `type` field takes the SaaS one.
    expect(
      inferQuestionBallotType({
        ballotProtocol: bp({ maxCount: 2, maxValue: 1, uniqueValues: false }),
        metadata: { type: { name: 'multiple-choice' } },
      })
    ).toBe(BallotType.MultiChoice)
    // The SaaS field wins when the shape admits both names...
    expect(
      inferQuestionBallotType({
        ballotProtocol: bp({ maxCount: 2, maxValue: 1 }),
        type: 'multichoice',
        metadata: { type: { name: 'approval' } },
      })
    ).toBe(BallotType.MultiChoice)
    // ...but a SaaS name the shape rules out yields to a metadata name it admits.
    expect(
      inferQuestionBallotType({
        ballotProtocol: bp({ maxCount: 2, maxValue: 1 }),
        type: 'singlechoice',
        metadata: { type: { name: 'multiple-choice' } },
      })
    ).toBe(BallotType.MultiChoice)
    // And the legacy spelling is not honoured on the SaaS field, nor vice versa.
    expect(
      inferQuestionBallotType({ ballotProtocol: bp(), metadata: { type: { name: 'multichoice' } } })
    ).toBe(BallotType.SingleChoice)
  })

  it('falls back to the protocol for a name outside the SaaS vocabulary', () => {
    // Only `singlechoice` / `multichoice` are stored here (VOTING_PROCESS_QUESTION_TYPES);
    // the legacy vochain spellings mean a different wire layout and must not be honoured
    // on this path. Unrecognized → shape, and the throw stays confined to "no protocol
    // *and* no recognized name".
    expect(inferQuestionBallotType({ ballotProtocol: bp(), type: 'approval' })).toBe(
      BallotType.SingleChoice
    )
    expect(inferQuestionBallotType({ ballotProtocol: bp(), type: 'multiple-choice' })).toBe(
      BallotType.SingleChoice
    )
    expect(inferQuestionBallotType({ ballotProtocol: bp(), type: '' })).toBe(
      BallotType.SingleChoice
    )
  })

  describe('dense protocols (maxValue === 1, maxCount > 1, uniqueValues false)', () => {
    // The backend derives this shape for the named multichoice type: one 0/1 field per
    // choice, maxTotalCost bounding the picks. The named type keeps its semantic MultiChoice
    // label; anything else is approval. uniqueValues must be false here — dense + uniqueValues
    // is the unsatisfiable pigeonhole shape rejected at creation, and at maxValue === 1 a
    // uniqueValues protocol is instead a 2-option index-list (see the next describe).
    const dense = () => bp({ maxCount: 3, maxValue: 1, maxTotalCost: 2, uniqueValues: false })

    it('keeps the MultiChoice label for named multichoice questions', () => {
      expect(
        inferQuestionBallotType({ ballotProtocol: dense(), type: 'multichoice' })
      ).toBe(BallotType.MultiChoice)
    })

    it('infers approval for dense protocols without the multichoice type', () => {
      expect(inferQuestionBallotType({ ballotProtocol: dense() })).toBe(BallotType.Approval)
    })
  })

  describe('2-option index-list (maxValue === 1, uniqueValues true)', () => {
    // The only satisfiable maxValue === 1 && uniqueValues shape is maxCount === 2
    // (pigeonhole): two pick-slots holding values 0 and 1. It is an index-list multichoice
    // (wire-identical to a 2-option ranked ballot), so it takes the MultiChoice label even
    // with no named type — the backend empties the type label for shapes it cannot name.
    const twoOpt = () => bp({ maxCount: 2, maxValue: 1, uniqueValues: true })

    it('infers multichoice with or without the named type', () => {
      expect(inferQuestionBallotType({ ballotProtocol: twoOpt() })).toBe(BallotType.MultiChoice)
      expect(
        inferQuestionBallotType({ ballotProtocol: twoOpt(), type: 'multichoice' })
      ).toBe(BallotType.MultiChoice)
    })
  })

  it('falls back to the named type when ballotProtocol is missing', () => {
    expect(inferQuestionBallotType({ type: 'singlechoice' })).toBe(BallotType.SingleChoice)
    expect(inferQuestionBallotType({ type: 'multichoice' })).toBe(BallotType.MultiChoice)
  })

  it('throws when neither ballotProtocol nor a supported type is present', () => {
    expect(() => inferQuestionBallotType({})).toThrow(/cannot infer ballot type/)
    expect(() => inferQuestionBallotType({ type: 'singleChoice' })).toThrow(/cannot infer/)
    expect(() => inferQuestionBallotType({ type: 'approval' })).toThrow(/cannot infer/)
  })
})

describe('tryInferQuestionBallotType', () => {
  // A legacy vochain election as GET /processes projects it (saas-backend #698): no type,
  // no protocol, no metadata. Process 690e1e8b2035563c86664907 on LTS.
  const legacyProjection = {
    type: '',
    typeSetup: { minChoices: 0, maxChoices: 0, uniqueChoices: false, budget: 0, costExponent: 0 },
    choices: [
      { title: { default: 'Teular el garatge' }, value: 0 },
      { title: { default: 'Teular la casa sencera' }, value: 1 },
      { title: { default: 'Pagar la hipoteca' }, value: 2 },
    ],
  }

  it('returns undefined where inferQuestionBallotType throws', () => {
    expect(() => inferQuestionBallotType(legacyProjection)).toThrow(/cannot infer ballot type/)
    expect(tryInferQuestionBallotType(legacyProjection)).toBeUndefined()
  })

  it('is the only per-question helper that does not throw on it', () => {
    // Render code must check tryInferQuestionBallotType first: these still refuse.
    expect(() => questionSelectionRange(legacyProjection)).toThrow(/cannot infer ballot type/)
    expect(() => questionReservesAbstain(legacyProjection)).toThrow(/cannot infer ballot type/)
    expect(() => decodeQuestionResults(legacyProjection, [['0', '0', '0']])).toThrow(/cannot infer ballot type/)
    expect(() => encodeQuestionSelections(legacyProjection, [0])).toThrow(/cannot infer ballot type/)
  })

  it('does not read an inherited object key as a type name', () => {
    // `type` and `metadata.type.name` are creator-controlled; on a plain lookup table
    // 'constructor' resolved to Object itself, a truthy non-BallotType.
    for (const name of ['constructor', 'toString', '__proto__']) {
      expect(tryInferQuestionBallotType({ type: name })).toBeUndefined()
      expect(tryInferQuestionBallotType({ metadata: { type: { name } } })).toBeUndefined()
      expect(() => inferQuestionBallotType({ type: name })).toThrow(/cannot infer ballot type/)
    }
  })

  it('agrees with inferQuestionBallotType whenever that one answers', () => {
    const cases = [
      { type: 'singlechoice' },
      { type: 'multichoice' },
      { type: 'ranked' },
      { metadata: { type: { name: 'multiple-choice' } } },
      {
        ballotProtocol: {
          maxCount: 3, maxValue: 1, maxVoteOverwrites: 0, maxTotalCost: 0,
          costExponent: 1, uniqueValues: false, costFromWeight: false,
        },
      },
    ]
    for (const question of cases) {
      expect(tryInferQuestionBallotType(question)).toBe(inferQuestionBallotType(question))
    }
  })
})
