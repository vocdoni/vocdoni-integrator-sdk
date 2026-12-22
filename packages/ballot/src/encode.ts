import type { BallotProtocol, Choice, Election, Question, QuestionTypeSetup, VoteType } from '@vocdoni/api-types'
import { BallotType, type BallotSelections } from './types'
import { declaresRanked, electionNamesRanked, inferBallotType, inferQuestionBallotType, isPickSlotLayout } from './infer'
import { normalizeSelections } from './selections'
import { requiredAbstainMaxValue } from './abstain'
import { blankChoiceReason, blankSelectionReason, blankVoteRefusal, expandBlankSelection } from './blank'
import {
  assertBallotMinimums,
  assertEncodedBallot,
  duplicateRankedValuesReason,
  pickSlotCollisionReason,
  uncastableChoicesReason,
  uncastableChoicesReasonFor,
  unrankableProtocolReason,
  unsatisfiableProtocolReason,
  unsatisfiableQuestionReason,
  voteTypeBounds,
  type ProtocolBounds,
} from './protocol'

/**
 * Encode high-level voter selections into the on-chain ballot array format.
 *
 * `selections` accepts a flat `number[]` (the ergonomic default) or a nested
 * `number[][]` (one array per question); both normalize to the same output — see
 * {@link BallotSelections}.
 *
 * Encoding rules (must match vochain scrutinizer):
 * - single-choice (multi-question): one chosen choice value per question: [v0, v1, …]
 * - approval: dense 0/1 vector over options: choices.map(c => selected.has(c) ? 1 : 0)
 * - multichoice: exactly `maxCount` picked option values, unfilled slots padded with abstain
 *   sentinels (values ≥ choices.length; see encodeMultiChoice)
 * - ranked: one rank per option in choice order, highest = best — build with
 *   {@link rankedOrderToScores}, or via {@link encodeQuestionSelections} (see encodeRanked)
 * - budget / quadratic: per-option amount array [a0, a1, …]
 *
 * @param input - Election config with questions and voteType
 * @param selections - Per-question choice values (single/multi) or per-option amounts (budget/quadratic)
 * @returns The ballot array as numbers
 * @throws When the election's ballot config is unsatisfiable — see
 *   {@link unsatisfiableProtocolReason} — when a pick-slot question's choice values
 *   collide with the abstain sentinels (see {@link pickSlotCollisionReason}, refused
 *   for every voter because no individual ballot shows the defect), or when the
 *   encoded ballot itself would violate the protocol's per-field bounds (a value above
 *   `maxValue`, or a repeat under `uniqueChoices` — see {@link assertEncodedBallot}),
 *   which refuses only the voter who picked it. Either way the chain would accept the
 *   vote and drop it at tally, so refuse rather than cast a vote that never counts.
 *   A ballot below `minValue` / `minTotalCost` throws a {@link BallotMinimumError}.
 */
export function encodeBallot(
  input: Pick<Election, 'questions' | 'voteType'> & { type?: string; meta?: Record<string, unknown> },
  selections: BallotSelections
): number[] {
  const { questions, voteType } = input
  const bounds = voteTypeBounds(voteType)
  const unsatisfiable = unsatisfiableProtocolReason(bounds)
  if (unsatisfiable) {
    throw new Error(`cannot encode a ballot for this election: ${unsatisfiable}`)
  }
  const ballotType = inferBallotType(input)
  // A satisfiable protocol can still publish an option no voter can reach, and the two
  // ways it can differ in who has to be refused.
  //
  // A value above maxValue is caught by assertEncodedBallot below, on the one ballot
  // that carries it — so the voter who picks the dead option is stopped and everyone
  // else votes normally. That matters: verified live in value-skew.itest.ts, an
  // election with values 1/2/3 under maxValue 2 still tallies the in-range votes
  // correctly (raw matrix [["0","1","0"]] — C1's vote counted, C3's lost). Refusing
  // every voter would discard ballots the chain records correctly.
  //
  // A pick-slot value colliding with the abstain sentinels has no such backstop — the
  // colliding values are *within* maxValue, so no ballot is individually wrong while
  // abstentions and real picks are being conflated. Nothing downstream can notice, so
  // this one is refused up front, for everybody.
  //
  // Dense already resolved to Approval by inferBallotType, so MultiChoice here can
  // only be the pick-slot layout. Only questions[0] reaches the wire for it (see the
  // switch below), so questions nobody encodes are not judged.
  if (ballotType === BallotType.MultiChoice) {
    const collision = pickSlotCollisionReason(questions[0]?.choices ?? [])
    if (collision) {
      throw new Error(`cannot encode a ballot for question 0: ${collision}`)
    }
  }
  // Ranked's question-level defects have no per-ballot backstop, so refuse them up front.
  // The maxValue 0 check keys on the declared name: inference reads that shape as budget.
  if (electionNamesRanked(input)) {
    const unrankable = unrankableProtocolReason(questions[0]?.choices.length ?? 0, voteType.maxValue)
    if (unrankable) {
      throw new Error(`cannot encode a ballot for question 0: ${unrankable}`)
    }
  }
  if (ballotType === BallotType.Ranked) {
    const ambiguous = duplicateRankedValuesReason(questions[0]?.choices ?? [])
    if (ambiguous) {
      throw new Error(`cannot encode a ballot for question 0: ${ambiguous}`)
    }
  }
  const perQuestion = normalizeSelections(input, selections)
  const blankRefusal = blankVoteRefusal(questions, perQuestion, ballotType)
  if (blankRefusal) {
    throw new Error(`cannot encode a ballot for question ${blankRefusal.question}: ${blankRefusal.reason}`)
  }
  const ballot = encodeElectionBallot(ballotType, questions, voteType, perQuestion)

  // The config being satisfiable does not make this ballot satisfying: a stray
  // selection value or a duplicated unique pick still yields a ballot the chain
  // accepts and never counts, so check the product, not just the config.
  //
  // When it does fail, say *why* if the election itself explains it. The bounds error
  // is accurate but wire-level ("field 0 is 3, above maxValue 2"), and a voter reading
  // it cannot tell a mistyped selection from a question that published an option
  // nobody can cast. Only consulted on the failure path, so a healthy vote never pays
  // for the diagnosis.
  try {
    assertEncodedBallot(ballot, bounds)
  } catch (err) {
    // Only the questions that actually reached the wire can explain this ballot.
    // Single-choice lays out one field per question; every other type encodes
    // questions[0] alone (see encodeElectionBallot), so blaming questions[1] for a
    // failure it could not have caused would be a worse diagnosis than none.
    const encoded = ballotType === BallotType.SingleChoice ? questions : questions.slice(0, 1)
    for (const [q, question] of encoded.entries()) {
      const uncastable = uncastableChoicesReasonFor(ballotType, question.choices, voteType.maxValue, true)
      if (uncastable) {
        throw new Error(`cannot encode a ballot for question ${q}: ${uncastable}`)
      }
    }
    throw err
  }
  assertBallotMinimums(ballot, bounds)
  return ballot
}

/**
 * Lay out normalized per-question selections as the election-level wire ballot for
 * `ballotType`, without judging the result against the protocol bounds.
 */
export function encodeElectionBallot(
  ballotType: BallotType,
  questions: Question[],
  voteType: VoteType,
  perQuestion: number[][]
): number[] {
  switch (ballotType) {
    case BallotType.SingleChoice:
      return encodeSingleChoice(questions, perQuestion)

    case BallotType.Approval:
      // approval: dense 0/1 vector, confirmed correct vs vochain scrutinizer
      // (NOT the legacy Form.tsx index list, which is buggy for >2 options)
      return encodeApproval(questions[0], expandBlankSelection(questions[0], perQuestion[0] ?? []))

    case BallotType.MultiChoice:
      return encodeMultiChoice(voteType, questions[0], perQuestion[0] ?? [])

    case BallotType.Ranked:
      return encodeRanked(perQuestion[0] ?? [], questions[0]?.choices.length ?? 0)

    case BallotType.Budget:
    case BallotType.Quadratic:
      return encodeBudgetOrQuadratic(perQuestion[0] ?? [])

    default:
      throw new Error(`Unknown ballot type: ${ballotType}`)
  }
}

/**
 * Encode single-choice ballot: one choice value per question.
 *
 * Each question is a field whose value is the chosen choice. Single-choice has no
 * abstain concept: if abstaining is offered, the process creator adds an explicit
 * "Abstain" option as a normal choice, so the voter always picks exactly one value.
 * An empty selection is therefore invalid input, not an abstention.
 */
function encodeSingleChoice(questions: Question[], selections: number[][]): number[] {
  return selections.map((choices, q) => {
    if (choices.length === 0) {
      throw new Error(`Question ${q}: single-choice requires exactly one choice`)
    }
    // Take the first selected value. encodeBallot does not run validateSelections, so it
    // only guards against an empty pick here; if a caller passes more than one value, the
    // extras are ignored. Call validateSelections separately to reject that up front.
    return choices[0]
  })
}

/**
 * Encode approval ballot: dense 0/1 vector over all choices.
 */
function encodeApproval(question: Question, selections: number[]): number[] {
  const has = new Set(selections)
  return question.choices.map((choice) => (has.has(choice.value) ? 1 : 0))
}

/**
 * Encode multichoice ballot: the picked option values, one per pick-slot.
 *
 * The scrutinizer enforces only the *upper* bound — a ballot may hold fewer than `maxCount`
 * picks (the legacy SDK sends short ballots unpadded), so a partial selection is returned
 * as-is unless the protocol reserves abstain sentinels, in which case unfilled slots are
 * padded. The sentinels are the values just past the valid choice indices
 * (`0..choices.length-1`); the ballot config reserves them by setting
 * `maxValue >= choices.length` (legacy SDK: `maxValue = choices.length - 1 + abstainAllowance`):
 *
 * - `uniqueChoices === false` (choices may repeat): a single abstain value `choices.length`,
 *   reused for every empty slot.
 * - `uniqueChoices === true` (choices are unique): distinct ascending values
 *   `choices.length, choices.length + 1, …`, one per empty slot, so no value repeats.
 *
 * Throws only when there are more selections than `maxCount`. Fewer than `maxCount` is
 * always allowed: padded with abstain sentinels when the config reserves enough room (the
 * reservation formula `maxValue >= choices.length - 1 + (uniqueChoices ? maxCount : 1)`),
 * otherwise returned short — the vochain accepts it, and a minimum-pick count is enforced by
 * the client form (`typeSetup.minChoices`) and the relay, not the encoder.
 */
function encodeMultiChoice(voteType: VoteType, question: Question, selections: number[]): number[] {
  const numChoices = question.choices.length
  const { maxCount } = voteType
  const ballot = [...selections]

  if (ballot.length > maxCount) {
    throw new Error(
      `multichoice: too many selections (${ballot.length}); at most maxCount (${maxCount}) allowed`
    )
  }
  if (ballot.length === maxCount) return ballot

  // Fewer picks than slots. Pad with abstain sentinels only when the config reserves enough
  // room (repeatable ballots reuse a single sentinel +1; unique ballots need one distinct
  // ascending sentinel per slot +maxCount — matching the legacy maxValue reservation).
  // Otherwise return the short ballot as-is: the vochain accepts ballots shorter than
  // maxCount (it enforces only the upper bound) and the legacy SDK sends them unpadded.
  const neededMaxValue = requiredAbstainMaxValue(numChoices, voteType)
  if (voteType.maxValue >= neededMaxValue) {
    const unique = voteType.uniqueChoices
    let abstainSlot = 0
    while (ballot.length < maxCount) {
      ballot.push(unique ? numChoices + abstainSlot : numChoices)
      abstainSlot++
    }
  }
  return ballot
}

/**
 * Encode a ranked ballot: pass-through of one rank per option, in choice order,
 * **highest = best** (top choice gets `numChoices - 1`, last gets `0`). The
 * orientation is a convention the protocol has no opinion about; decode's Borda sum
 * assumes it, and a ballot built the other way round is valid wire that elects the
 * loser. Build the array with {@link rankedOrderToScores} rather than by hand.
 *
 * Length is checked here and nowhere else: `assertEncodedBallot` has no opinion on
 * field count, and a short slate must fail exactly where {@link validateSelections}
 * fails it. Padding is impossible — the protocol is pigeonhole-tight, so any filler
 * repeats a rank and the chain drops the whole ballot at tally.
 */
function encodeRanked(selections: number[], numChoices: number): number[] {
  if (selections.length !== numChoices) {
    throw new Error(
      `ranked requires one rank per option (${numChoices}), got ${selections.length}`
    )
  }
  return [...selections]
}

/**
 * Turn a voter's ranking — the choice **values** they ordered, best first — into the
 * wire ballot for a ranked question: one rank per option, in **choice order**,
 * highest = best. The two are transposes, and this conversion is where the
 * orientation decision lives — hand-rolled (`n - 1 - position`) and inverted, the
 * result is a valid ballot the Borda decode reads upside-down.
 *
 * ```ts
 * // choices C0..C3, voter ranks C2 > C0 > C3 > C1
 * rankedOrderToScores(question, [2, 0, 3, 1])  // → [2, 0, 3, 1] (its own transpose, not a pass-through)
 * // choices C0..C2, voter ranks C2 > C0 > C1
 * rankedOrderToScores(question, [2, 0, 1])     // → [1, 0, 2]
 * ```
 *
 * @param question - the ranked question, read for its `choices`
 * @param order - the choice values, best first; must be a complete permutation
 * @throws On an unpublished choice, a repeat, or an incomplete ordering — a partial
 *   ranking cannot be padded (the protocol is pigeonhole-tight): it would repeat a
 *   rank and be discarded at tally while still counting in `voteCount`.
 */
export function rankedOrderToScores(question: { choices: Choice[] }, order: number[]): number[] {
  const choices = question.choices ?? []
  const values = choices.map((choice) => choice.value)
  const published = new Set(values)

  // Duplicated choice values would trip the checks below anyway, but the defect is in
  // the *question*, not the ranking — name it directly, in the encoders' words.
  const ambiguous = duplicateRankedValuesReason(choices)
  if (ambiguous) {
    throw new Error(`ranked: ${ambiguous}`)
  }

  const rankByValue = new Map<number, number>()

  order.forEach((value, position) => {
    if (!published.has(value)) {
      throw new Error(
        `ranked: ${value} is not a choice value of this question (published: ${values.join(', ')})`
      )
    }
    if (rankByValue.has(value)) {
      throw new Error(`ranked: choice ${value} appears more than once in the ranking`)
    }
    // Highest = best: the first-placed option takes the top rank.
    rankByValue.set(value, choices.length - 1 - position)
  })

  if (order.length !== choices.length) {
    const missing = values.filter((value) => !rankByValue.has(value))
    throw new Error(
      `ranked: every option must be ranked (${order.length} of ${choices.length} ranked` +
        `${missing.length > 0 ? `, missing ${missing.join(', ')}` : ''}). A ranked protocol ` +
        'leaves exactly one rank per option, so a partial ranking repeats a value and the ' +
        'chain discards the whole ballot at tally'
    )
  }

  return choices.map((choice) => rankByValue.get(choice.value)!)
}

/**
 * Encode one question's ballot from what a **voter-facing form** collects — the entry
 * point a UI should reach for. Identical to {@link encodeQuestionBallot} except for
 * ranked, whose form value is the voter's **ordering** (choice values, best first)
 * while the wire wants one rank per option in choice order:
 * {@link rankedOrderToScores} applies that transposition and its highest-is-best
 * orientation here, once, instead of at every call site — where a hand-rolled,
 * inverted version would be a valid ballot that silently elects the loser.
 *
 * @param selections - The ordering (best first) for a ranked question, the raw
 *   selections for every other type
 * @throws Everything {@link encodeQuestionBallot} throws, plus — for ranked —
 *   whatever {@link rankedOrderToScores} refuses.
 */
export function encodeQuestionSelections(
  question: { ballotProtocol?: BallotProtocol; type?: string; metadata?: Record<string, unknown>; typeSetup?: QuestionTypeSetup; choices: Choice[] },
  selections: number[]
): number[] {
  return encodeQuestionBallot(
    question,
    declaresRanked(question) ? rankedOrderToScores(question, selections) : selections
  )
}

/**
 * Encode budget or quadratic ballot: per-option amount array, in choice order.
 */
function encodeBudgetOrQuadratic(selections: number[]): number[] {
  // For budget/quadratic, selections are the amounts allocated to each option; the
  // caller supplies them already in choice order, so pass them through unchanged.
  return [...selections]
}

function ballotProtocolToVoteType(bp: BallotProtocol): VoteType {
  return {
    maxCount: bp.maxCount,
    maxValue: bp.maxValue,
    maxVoteOverwrites: bp.maxVoteOverwrites,
    costExponent: bp.costExponent,
    uniqueChoices: bp.uniqueValues,
    costFromWeight: bp.costFromWeight,
    minValue: bp.minValue,
    minTotalCost: bp.minTotalCost,
  }
}

/**
 * The protocol bounds a question's encoded ballot is judged against on chain: its raw
 * `ballotProtocol` when it carries one (the protocol overrides the named type at
 * creation), otherwise the named type's canonical derivation, mirroring saas-backend's
 * `BallotProtocolFromType` — `singlechoice` is one field whose `maxValue` covers the
 * highest `Choice.value`, and at least 1 (values need not be contiguous), `multichoice` is the dense
 * 0/1 layout. A question with neither half has no derivable bounds.
 */
function questionProtocolBounds(question: {
  ballotProtocol?: BallotProtocol
  type?: string
  metadata?: Record<string, unknown>
  typeSetup?: QuestionTypeSetup
  choices: Choice[]
}): ProtocolBounds | null {
  if (question.ballotProtocol) return question.ballotProtocol
  // A declared ranking has a canonical protocol (ranks 0..n-1, unique) even when the
  // read omitted it. Without this, the call site's `?? {maxValue: 0, uniqueValues:
  // false}` fallback means "unbounded, repeats fine" and `[1, 1, 1]` encodes cleanly
  // as a ranking the chain drops at tally. Not in the switch: `ranked` is not a
  // backend type name and is reachable through the metadata bag too.
  if (declaresRanked(question)) {
    const n = question.choices.length
    return { maxCount: n, maxValue: Math.max(0, n - 1), uniqueValues: true }
  }
  switch (question.type) {
    case 'singlechoice':
      return {
        maxCount: 1,
        // At least 1, as the backend derives it: 0 would mean amounts, unbounded here.
        maxValue: Math.max(1, ...question.choices.map((choice) => choice.value)),
        uniqueValues: false,
      }
    case 'multichoice': {
      // Mirrors saas-backend's multiChoiceMinTotalCost: minChoices clamped to what a
      // ballot can select, and to 1 with a single blank so a blank-only ballot passes.
      const reachable = question.typeSetup?.maxChoices || question.choices.length
      const blanks = question.choices.filter((choice) => choice.blank === true).length
      const min = Math.min(question.typeSetup?.minChoices ?? 0, reachable)
      return {
        maxCount: question.choices.length,
        maxValue: 1,
        uniqueValues: question.typeSetup?.uniqueChoices ?? false,
        costExponent: 1,
        minTotalCost: blanks === 1 ? Math.min(min, 1) : min,
      }
    }
    default:
      return null
  }
}

/**
 * Encode a single question's ballot using its own {@link BallotProtocol}.
 *
 * @param question - The question with `ballotProtocol` and `choices`
 * @param selections - The voter's raw selections for this question
 * @throws When the question's ballot config is unsatisfiable — see
 *   {@link unsatisfiableQuestionReason} — when a pick-slot question's choice values
 *   collide with the abstain sentinels (see {@link pickSlotCollisionReason}), or when
 *   the encoded ballot itself would violate the question's protocol bounds (a value
 *   above `maxValue`, or a repeat under `uniqueValues` — see
 *   {@link assertEncodedBallot}). Every such ballot is dropped by the scrutinizer at
 *   tally while still counting towards `voteCount`, so refuse instead of letting the
 *   voter cast a vote that never counts. The first refuses every voter, the last only
 *   the one whose selection is out of range — see the note in {@link encodeBallot}.
 *   A ballot below `minValue` / `minTotalCost` throws a {@link BallotMinimumError}.
 */
export function encodeQuestionBallot(
  question: { ballotProtocol?: BallotProtocol; type?: string; metadata?: Record<string, unknown>; typeSetup?: QuestionTypeSetup; choices: Choice[] },
  selections: number[]
): number[] {
  const unsatisfiable = unsatisfiableQuestionReason(question)
  if (unsatisfiable) {
    throw new Error(`cannot encode a ballot for this question: ${unsatisfiable}`)
  }
  const ballotType = inferQuestionBallotType(question)
  // Satisfiable is not the same as fully castable — see the note in encodeBallot for
  // why only this half of the rule is refused up front. The sentinel collision leaves
  // no trace on any individual ballot, so assertEncodedBallot below cannot stand in
  // for it; the ceiling half can, and does.
  if (ballotType === BallotType.MultiChoice && isPickSlotLayout(question)) {
    const collision = pickSlotCollisionReason(question.choices)
    if (collision) {
      throw new Error(`cannot encode a ballot for this question: ${collision}`)
    }
  }
  // Ranked's version of the same defect: duplicated choice values leave every ballot
  // well-formed and the decoded rows sharing an id, so nothing downstream can notice.
  if (ballotType === BallotType.Ranked) {
    const ambiguous = duplicateRankedValuesReason(question.choices)
    if (ambiguous) {
      throw new Error(`cannot encode a ballot for this question: ${ambiguous}`)
    }
  }
  const blankReason = blankChoiceReason(question) ?? blankSelectionReason(question, selections)
  if (blankReason) {
    throw new Error(`cannot encode a ballot for this question: ${blankReason}`)
  }
  // A blank vote sets every field of its group, so the cap and the encoding below see all of them.
  const picks = expandBlankSelection(question, selections)
  const fakeQuestion: Question = { title: { default: '' }, choices: question.choices }

  const ballot = ((): number[] => {
    switch (ballotType) {
      case BallotType.SingleChoice:
        if (picks.length !== 1) {
          throw new Error(`single-choice requires exactly one choice (got ${picks.length})`)
        }
        return [picks[0]]

      case BallotType.Approval:
        return encodeApproval(fakeQuestion, picks)

      case BallotType.MultiChoice: {
        const bp = question.ballotProtocol
        // Named multichoice derives the dense layout on chain (one 0/1 field per
        // choice, maxTotalCost = typeSetup.maxChoices bounding the picks) —
        // encode dense, not pick-slot. Pick-slot values (choice values, abstain
        // sentinels >= numChoices) would exceed maxValue = 1 and the chain
        // silently discards them at tally. Public reads of named-type questions
        // may omit the protocol entirely; the layout is still fully determined
        // by the type, with the pick bound read from typeSetup.
        //
        // The legacy `multiple-choice` metadata name means the opposite — pick-slot.
        // isPickSlotLayout owns that discrimination and decode makes the same call;
        // the two disagreeing is how a ballot goes out on the wrong axis.
        if (!isPickSlotLayout(question)) {
          const cap = bp?.maxTotalCost || question.typeSetup?.maxChoices || 0
          if (cap > 0 && picks.length > cap) {
            throw new Error(
              `multichoice: too many selections (${picks.length}); at most ${cap} allowed`
            )
          }
          return encodeApproval(fakeQuestion, picks)
        }
        if (!bp) {
          // Only reachable via a legacy pick-slot name on a protocol-less read. Pick-slot
          // needs `maxCount` to size the slate and `maxValue` to know whether abstain
          // sentinels are reserved; guessing either produces a ballot the chain accepts
          // and drops at tally, so refuse and let the caller fetch the protocol.
          throw new Error(
            'cannot encode a legacy multiple-choice ballot without a ballotProtocol: ' +
              'the pick-slot layout needs maxCount/maxValue to pad abstain slots'
          )
        }
        return encodeMultiChoice(ballotProtocolToVoteType(bp), fakeQuestion, picks)
      }

      case BallotType.Ranked:
        return encodeRanked(picks, question.choices.length)

      case BallotType.Budget:
      case BallotType.Quadratic:
        return encodeBudgetOrQuadratic(picks)

      default:
        throw new Error(`Unknown ballot type: ${ballotType}`)
    }
  })()

  // A satisfiable config still admits unsatisfying ballots — duplicate ranks on a
  // unique-values protocol, an amount above maxValue, a stray selection value. The
  // chain accepts all of those and never counts them, so check the product too.
  // Without derivable bounds only the fields' basic shape can be checked.
  //
  // On failure, prefer the election-level diagnosis when there is one: this is where
  // a voter meets a question that published an option nobody can cast, and the bounds
  // error alone reads as if they mistyped something. Failure path only, so the common
  // case never pays for the extra inference.
  const bounds = questionProtocolBounds(question) ?? { maxCount: ballot.length, maxValue: 0, uniqueValues: false }
  try {
    assertEncodedBallot(ballot, bounds)
  } catch (err) {
    const uncastable = uncastableChoicesReason(question)
    if (uncastable) {
      throw new Error(`cannot encode a ballot for this question: ${uncastable}`)
    }
    throw err
  }
  assertBallotMinimums(ballot, bounds)
  return ballot
}
