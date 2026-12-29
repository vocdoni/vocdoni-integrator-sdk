import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  QuestionStatus,
  VotingProcessQuestion,
  VotingProcessResponse,
  VotingProcessResultsResponse,
} from '@vocdoni/api-types'
import {
  computeProcessStatus,
  deriveQuestionState,
  deriveVoteState,
  hasResults,
  isBeforeStart,
  isLive,
  isSettledProcess,
  isQuestionByQuestion,
  isSecretUntilTheEnd,
  isTerminalQuestion,
  isUpcoming,
  normalizeQuestionStatus,
  normalizeVotingProcess,
  processVoteCount,
  questionsEndedAt,
  resolveEndDate,
  resultsFinal,
  type VoteState,
} from './election-status'

const q = (status: VotingProcessQuestion['status']): VotingProcessQuestion =>
  ({ status } as VotingProcessQuestion)

/** The wire's live-question name that QuestionStatus doesn't declare. */
const READY = 'READY' as VotingProcessQuestion['status']

const base: VotingProcessResponse = {
  id: 'proc-1',
  orgAddress: '0000000000000000000000000000000000000001',
  title: { default: 'Test process' },
  startDate: '2024-01-01T00:00:00Z',
  endDate: '2024-12-31T23:59:59Z',
  published: true,
  census: {},
  questions: [],
}

describe('normalizeQuestionStatus', () => {
  it('maps the wire READY to ONGOING — same semantic state', () => {
    expect(normalizeQuestionStatus('READY')).toBe('ONGOING')
  })

  it('passes every declared status through untouched', () => {
    for (const s of ['PROCESS_UNKNOWN', 'UPCOMING', 'ONGOING', 'ENDED', 'CANCELED', 'PAUSED', 'RESULTS']) {
      expect(normalizeQuestionStatus(s)).toBe(s)
    }
  })
})

describe('normalizeVotingProcess', () => {
  it('normalizes every question status of a process read', () => {
    const normalized = normalizeVotingProcess({ ...base, questions: [q(READY), q('ENDED')] })
    expect(normalized.questions.map((x) => x.status)).toEqual(['ONGOING', 'ENDED'])
  })

  it('prefixes orgAddress with 0x and lowercases it', () => {
    const normalized = normalizeVotingProcess({
      ...base,
      orgAddress: '1A9FFE1F4C2493578CE4A7DBEBD7D95433EEE6F0',
      questions: [],
    })
    expect(normalized.orgAddress).toBe('0x1a9ffe1f4c2493578ce4a7dbebd7d95433eee6f0')
  })

  it('normalizes a 0X-prefixed orgAddress', () => {
    const normalized = normalizeVotingProcess({ ...base, orgAddress: '0XABCDEF', questions: [] })
    expect(normalized.orgAddress).toBe('0xabcdef')
  })

  it('is idempotent on orgAddress', () => {
    const once = normalizeVotingProcess({ ...base, orgAddress: 'ABCDEF', questions: [] })
    const twice = normalizeVotingProcess(once)
    expect(twice.orgAddress).toBe('0xabcdef')
  })
})

describe('isLive', () => {
  it('is true when the process status is ONGOING', () => {
    const p: VotingProcessResponse = { ...base, questions: [q('ONGOING')] }
    expect(isLive(p)).toBe(true)
  })

  it('is false when the process status is UPCOMING', () => {
    const p: VotingProcessResponse = { ...base, questions: [q('UPCOMING')] }
    expect(isLive(p)).toBe(false)
  })

  it('is false when the process status is PAUSED', () => {
    const p: VotingProcessResponse = { ...base, questions: [q('PAUSED')] }
    expect(isLive(p)).toBe(false)
  })

  it('is false when the process status is ENDED', () => {
    const p: VotingProcessResponse = { ...base, questions: [q('ENDED')] }
    expect(isLive(p)).toBe(false)
  })

  it('is false when the process status is CANCELED', () => {
    const p: VotingProcessResponse = { ...base, questions: [q('CANCELED')] }
    expect(isLive(p)).toBe(false)
  })

  it('is true when any question is ONGOING (mixed)', () => {
    const p: VotingProcessResponse = { ...base, questions: [q('ENDED'), q('ONGOING')] }
    expect(isLive(p)).toBe(true)
  })

  it('is true for the wire READY status — raw data that skipped the client', () => {
    const p: VotingProcessResponse = { ...base, questions: [q(READY)] }
    expect(isLive(p)).toBe(true)
    expect(computeProcessStatus(p.questions)).toBe('ONGOING')
    // Mixed with a non-live status, READY still wins as ONGOING (rule 1).
    expect(computeProcessStatus([q('ENDED'), q(READY)])).toBe('ONGOING')
  })

  it('is false when no questions', () => {
    expect(isLive(base)).toBe(false)
  })
})

describe('isUpcoming', () => {
  it('is true when the process status is UPCOMING', () => {
    const p: VotingProcessResponse = { ...base, questions: [q('UPCOMING')] }
    expect(isUpcoming(p)).toBe(true)
  })

  it('is false when status is ONGOING', () => {
    const p: VotingProcessResponse = { ...base, questions: [q('ONGOING')] }
    expect(isUpcoming(p)).toBe(false)
  })

  it('is false when status is PAUSED', () => {
    const p: VotingProcessResponse = { ...base, questions: [q('PAUSED')] }
    expect(isUpcoming(p)).toBe(false)
  })

  it('is false when status is CANCELED', () => {
    const p: VotingProcessResponse = { ...base, questions: [q('CANCELED')] }
    expect(isUpcoming(p)).toBe(false)
  })
})

describe('hasResults', () => {
  it('is true when all questions are RESULTS', () => {
    const p: VotingProcessResponse = { ...base, questions: [q('RESULTS'), q('RESULTS')] }
    expect(hasResults(p)).toBe(true)
  })

  it('is false when status is ENDED (results still computing)', () => {
    const p: VotingProcessResponse = { ...base, questions: [q('ENDED')] }
    expect(hasResults(p)).toBe(false)
  })

  it('is false when mixed ENDED+RESULTS (ENDED status)', () => {
    const p: VotingProcessResponse = { ...base, questions: [q('ENDED'), q('RESULTS')] }
    expect(hasResults(p)).toBe(false)
  })

  it('is false when status is ONGOING', () => {
    const p: VotingProcessResponse = { ...base, questions: [q('ONGOING')] }
    expect(hasResults(p)).toBe(false)
  })
})

describe('computeProcessStatus', () => {
  it('returns PROCESS_UNKNOWN for an empty question list', () => {
    expect(computeProcessStatus([])).toBe('PROCESS_UNKNOWN')
  })

  it('returns ONGOING when any question is ONGOING', () => {
    expect(computeProcessStatus([q('ONGOING'), q('ENDED')])).toBe('ONGOING')
    expect(computeProcessStatus([q('RESULTS'), q('ONGOING'), q('PAUSED')])).toBe('ONGOING')
  })

  it('returns ENDED when all questions are ENDED or RESULTS (results still computing)', () => {
    expect(computeProcessStatus([q('ENDED'), q('RESULTS')])).toBe('ENDED')
    expect(computeProcessStatus([q('RESULTS'), q('ENDED'), q('ENDED')])).toBe('ENDED')
  })

  it('returns RESULTS when all questions are RESULTS', () => {
    expect(computeProcessStatus([q('RESULTS'), q('RESULTS')])).toBe('RESULTS')
  })

  it('returns the shared status when all questions agree', () => {
    expect(computeProcessStatus([q('PAUSED'), q('PAUSED')])).toBe('PAUSED')
    expect(computeProcessStatus([q('CANCELED'), q('CANCELED')])).toBe('CANCELED')
    expect(computeProcessStatus([q('UPCOMING'), q('UPCOMING')])).toBe('UPCOMING')
    expect(computeProcessStatus([q('ENDED'), q('ENDED')])).toBe('ENDED')
    expect(computeProcessStatus([q('ONGOING')])).toBe('ONGOING')
  })

  it('returns PROCESS_UNKNOWN for an unresolvable mixed state', () => {
    expect(computeProcessStatus([q('PAUSED'), q('ENDED')])).toBe('PROCESS_UNKNOWN')
    expect(computeProcessStatus([q('CANCELED'), q('PAUSED')])).toBe('PROCESS_UNKNOWN')
    expect(computeProcessStatus([q('UPCOMING'), q('PAUSED')])).toBe('PROCESS_UNKNOWN')
    // ENDED+CANCELED: CANCELED is terminal but not ENDED/RESULTS, so the mix is unresolvable
    expect(computeProcessStatus([q('ENDED'), q('CANCELED')])).toBe('PROCESS_UNKNOWN')
  })
})

describe('computeProcessStatus with startDate (scheduled processes)', () => {
  // The backend reports a scheduled-but-not-started question as READY (the
  // chain has no UPCOMING state), yet the chain rejects votes until the start.
  const now = new Date('2026-09-15T12:00:00Z')
  const future = '2026-09-29T09:00:00Z'
  const past = '2026-09-01T09:00:00Z'

  it('reads a live question as UPCOMING while the start date is ahead', () => {
    expect(computeProcessStatus([q(READY)], { startDate: future, now })).toBe('UPCOMING')
    expect(computeProcessStatus([q('ONGOING'), q('ONGOING')], { startDate: future, now })).toBe('UPCOMING')
    expect(computeProcessStatus([q(READY)], { startDate: new Date(future), now })).toBe('UPCOMING')
  })

  it('reads a live question as ONGOING once the start date has passed', () => {
    expect(computeProcessStatus([q(READY)], { startDate: past, now })).toBe('ONGOING')
    // Exactly at the start instant voting is open.
    expect(computeProcessStatus([q(READY)], { startDate: now.toISOString(), now })).toBe('ONGOING')
  })

  it('leaves non-live statuses untouched before the start', () => {
    expect(computeProcessStatus([q('PAUSED'), q('PAUSED')], { startDate: future, now })).toBe('PAUSED')
    expect(computeProcessStatus([q('CANCELED')], { startDate: future, now })).toBe('CANCELED')
    expect(computeProcessStatus([q('ENDED'), q('RESULTS')], { startDate: future, now })).toBe('ENDED')
  })

  it('does not let a live question win the mix while before the start', () => {
    // Rule 1 (any ONGOING wins) must not apply to a question that is really
    // UPCOMING — otherwise the mix would read as votable.
    expect(computeProcessStatus([q(READY), q('PAUSED')], { startDate: future, now })).toBe('PROCESS_UNKNOWN')
  })

  it('treats a missing or unparseable start date as already started', () => {
    expect(computeProcessStatus([q(READY)], { startDate: undefined, now })).toBe('ONGOING')
    expect(computeProcessStatus([q(READY)], { startDate: null, now })).toBe('ONGOING')
    expect(computeProcessStatus([q(READY)], { startDate: '', now })).toBe('ONGOING')
    expect(computeProcessStatus([q(READY)], { startDate: 'not a date', now })).toBe('ONGOING')
  })

  it('defaults `now` to the current time', () => {
    const inAnHour = new Date(Date.now() + 60 * 60 * 1000).toISOString()
    const anHourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString()
    expect(computeProcessStatus([q(READY)], { startDate: inAnHour })).toBe('UPCOMING')
    expect(computeProcessStatus([q(READY)], { startDate: anHourAgo })).toBe('ONGOING')
  })

  it('isLive / isUpcoming honour the process start date', () => {
    const scheduled: VotingProcessResponse = { ...base, startDate: future, questions: [q(READY)] }
    expect(isLive(scheduled, now)).toBe(false)
    expect(isUpcoming(scheduled, now)).toBe(true)
    // Past the start, the same process is live.
    const later = new Date('2026-09-29T09:00:01Z')
    expect(isLive(scheduled, later)).toBe(true)
    expect(isUpcoming(scheduled, later)).toBe(false)
  })
})

describe('isBeforeStart', () => {
  const now = new Date('2026-09-15T12:00:00Z')

  it('is true only for a parseable start after now', () => {
    expect(isBeforeStart('2026-09-16T12:00:00Z', now)).toBe(true)
    expect(isBeforeStart(new Date('2026-09-16T12:00:00Z'), now)).toBe(true)
    expect(isBeforeStart('2026-09-15T12:00:00Z', now)).toBe(false)
    expect(isBeforeStart('2026-09-14T12:00:00Z', now)).toBe(false)
  })

  it('is false for missing or unparseable dates', () => {
    expect(isBeforeStart(undefined, now)).toBe(false)
    expect(isBeforeStart(null, now)).toBe(false)
    expect(isBeforeStart('', now)).toBe(false)
    expect(isBeforeStart('garbage', now)).toBe(false)
  })
})

describe('resolveEndDate', () => {
  const endDate = '2024-12-31T00:00:00Z'
  const endedAt = '2024-02-01T00:00:00Z'

  it('prefers endedAt over the scheduled endDate', () => {
    expect(resolveEndDate({ endDate, endedAt })?.toISOString()).toBe('2024-02-01T00:00:00.000Z')
    expect(resolveEndDate({ endDate, endedAt: new Date(endedAt) })?.toISOString()).toBe('2024-02-01T00:00:00.000Z')
  })

  it('falls back to endDate when endedAt is absent or unparseable', () => {
    expect(resolveEndDate({ endDate })?.toISOString()).toBe('2024-12-31T00:00:00.000Z')
    expect(resolveEndDate({ endDate, endedAt: '' })?.toISOString()).toBe('2024-12-31T00:00:00.000Z')
    expect(resolveEndDate({ endDate, endedAt: 'nope' })?.toISOString()).toBe('2024-12-31T00:00:00.000Z')
  })

  it('falls back to endDate when endedAt precedes the start', () => {
    const startDate = '2024-03-01T00:00:00Z'
    expect(resolveEndDate({ startDate, endDate, endedAt })?.toISOString()).toBe('2024-12-31T00:00:00.000Z')
    // An endedAt at or after the start still wins; an unparseable start disables the check.
    expect(resolveEndDate({ startDate: endedAt, endDate, endedAt })?.toISOString()).toBe('2024-02-01T00:00:00.000Z')
    expect(resolveEndDate({ startDate: 'nope', endDate, endedAt })?.toISOString()).toBe('2024-02-01T00:00:00.000Z')
  })

  it('is undefined when neither date parses', () => {
    expect(resolveEndDate({ endDate: 'nope' })).toBeUndefined()
    expect(resolveEndDate({})).toBeUndefined()
    expect(resolveEndDate(null)).toBeUndefined()
    expect(resolveEndDate(undefined)).toBeUndefined()
  })
})

describe('questionsEndedAt', () => {
  it('is the latest endedAt once every question has one', () => {
    const ended = questionsEndedAt([
      { endedAt: '2024-02-01T00:00:00Z' },
      { endedAt: '2024-03-01T00:00:00Z' },
      { endedAt: new Date('2024-01-01T00:00:00Z') },
    ])
    expect(ended?.toISOString()).toBe('2024-03-01T00:00:00.000Z')
  })

  it('is undefined while any question has no parseable endedAt', () => {
    expect(questionsEndedAt([{ endedAt: '2024-02-01T00:00:00Z' }, {}])).toBeUndefined()
    expect(questionsEndedAt([{ endedAt: '2024-02-01T00:00:00Z' }, { endedAt: 'nope' }])).toBeUndefined()
  })

  it('is undefined for no questions', () => {
    expect(questionsEndedAt([])).toBeUndefined()
  })
})

describe('isSecretUntilTheEnd', () => {
  const secretQ = (secret: boolean): VotingProcessQuestion =>
    ({ status: 'ONGOING', secretUntilTheEnd: secret } as VotingProcessQuestion)

  it('is true when any question hides tallies until the end', () => {
    expect(isSecretUntilTheEnd({ ...base, questions: [secretQ(false), secretQ(true)] })).toBe(true)
  })

  it('is false when no question is secret', () => {
    expect(isSecretUntilTheEnd({ ...base, questions: [secretQ(false)] })).toBe(false)
    expect(isSecretUntilTheEnd(base)).toBe(false)
  })
})

describe('processVoteCount', () => {
  const results = (...voteCounts: number[]): VotingProcessResultsResponse => ({
    id: base.id,
    questions: voteCounts.map((voteCount, i) => ({
      questionId: `q-${i}`,
      status: 'RESULTS',
      voteCount,
      startDate: base.startDate,
      endDate: base.endDate,
      finalResults: true,
    })),
  })

  it('returns the highest per-question count (unique ballots, not a sum)', () => {
    expect(processVoteCount(results(10, 8, 10))).toBe(10)
  })

  it('prefers the process-wide voteCount when the backend sends it', () => {
    expect(processVoteCount({ ...results(10, 8), voteCount: 12 })).toBe(12)
  })

  it('returns 0 for missing results or an empty question list', () => {
    expect(processVoteCount(undefined)).toBe(0)
    expect(processVoteCount(null)).toBe(0)
    expect(processVoteCount(results())).toBe(0)
  })
})

const NOW = new Date('2026-06-15T12:00:00Z')

const question = (
  status: QuestionStatus,
  index = 0,
  extra: Partial<VotingProcessQuestion> = {}
): VotingProcessQuestion =>
  ({
    id: `q${index}`,
    parentProcessId: 'p1',
    title: { default: `Question ${index + 1}` },
    choices: [],
    ballotProtocol: {} as VotingProcessQuestion['ballotProtocol'],
    type: 'singlechoice',
    secretUntilTheEnd: false,
    status,
    ...extra,
  }) as VotingProcessQuestion

const vote = (statuses: QuestionStatus[], extra: Record<string, unknown> = {}): VotingProcessResponse =>
  ({
    id: 'p1',
    orgAddress: 'org',
    title: { default: 'Annual assembly' },
    census: { size: 312 },
    published: true,
    startDate: '2026-06-01T08:00:00Z',
    endDate: '2026-07-01T20:00:00Z',
    questions: statuses.map((status, index) => question(status, index)),
    ...extra,
  }) as VotingProcessResponse

const byQuestion = { initialStatus: 'PAUSED' }

describe('isTerminalQuestion', () => {
  it.each<[QuestionStatus, boolean]>([
    ['ENDED', true],
    ['RESULTS', true],
    ['CANCELED', true],
    ['ONGOING', false],
    ['PAUSED', false],
    ['UPCOMING', false],
    ['PROCESS_UNKNOWN', false],
    [READY, false],
  ])('%s is terminal: %s', (status, expected) => {
    expect(isTerminalQuestion(question(status))).toBe(expected)
  })
})

describe('isQuestionByQuestion', () => {
  it('is true for a vote published with its questions paused', () => {
    expect(isQuestionByQuestion({ initialStatus: 'PAUSED' })).toBe(true)
  })

  it('is false when absent, null or undefined', () => {
    expect(isQuestionByQuestion({})).toBe(false)
    expect(isQuestionByQuestion(null)).toBe(false)
    expect(isQuestionByQuestion(undefined)).toBe(false)
  })
})

describe('deriveVoteState', () => {
  it.each<[string, VotingProcessResponse, VoteState]>([
    ['an unpublished process is a draft', vote(['UPCOMING'], { published: false }), 'draft'],
    [
      'a draft stays a draft even past its end date',
      vote([], { published: false, endDate: '2026-01-01T00:00:00Z' }),
      'draft',
    ],
    ['every question canceled is canceled', vote(['CANCELED', 'CANCELED']), 'canceled'],
    ['canceled mixed with ended is closed', vote(['CANCELED', 'ENDED']), 'closed'],
    ['every question terminal is closed', vote(['ENDED', 'RESULTS']), 'closed'],
    [
      'past its end it is closed whatever the stored status',
      vote(['ONGOING'], { endDate: '2026-06-10T00:00:00Z' }),
      'closed',
    ],
    ['ended early (endedAt) is closed', vote(['ENDED'], { endedAt: '2026-06-12T00:00:00Z' }), 'closed'],
    ['all at once, before its start, is ready', vote(['ONGOING'], { startDate: '2026-06-20T00:00:00Z' }), 'ready'],
    ['all at once, open, is live', vote(['ONGOING', 'ONGOING']), 'live'],
    ['all at once, every open question paused, is paused', vote(['PAUSED', 'PAUSED']), 'paused'],
    ['question by question with every question paused is ready', vote(['PAUSED', 'PAUSED'], byQuestion), 'ready'],
    [
      'question by question stays ready before its start',
      vote(['PAUSED'], { ...byQuestion, startDate: '2026-06-20T00:00:00Z' }),
      'ready',
    ],
    ['question by question with an open question is live', vote(['RESULTS', 'ONGOING', 'PAUSED'], byQuestion), 'live'],
    ['question by question with one closed and none open is live', vote(['ENDED', 'PAUSED'], byQuestion), 'live'],
    ['question by question with every question closed is closed', vote(['ENDED', 'CANCELED'], byQuestion), 'closed'],
    ['a published process with no questions is ready', vote([]), 'ready'],
    [
      'a published process with no questions is closed past its end',
      vote([], { endDate: '2026-06-10T00:00:00Z' }),
      'closed',
    ],
  ])('%s', (_name, process, expected) => {
    expect(deriveVoteState(process, NOW)).toBe(expected)
  })

  it('reads a raw READY question as ongoing, so the vote is live', () => {
    const process = vote([READY])
    expect(deriveVoteState(process, NOW)).toBe('live')
    expect(deriveQuestionState(process.questions[0], process, NOW)).toBe('open')
  })

  it('reads the clock when no now is given', () => {
    expect(deriveVoteState(vote(['ONGOING'], { endDate: '2000-01-01T00:00:00Z' }))).toBe('closed')
    expect(
      deriveVoteState(vote(['ONGOING'], { startDate: '2000-01-01T00:00:00Z', endDate: '2999-01-01T00:00:00Z' }))
    ).toBe('live')
  })

  it('reads a question-by-question vote whose only question closed as closed', () => {
    const process = vote(['ENDED'], byQuestion)
    process.questions[0].endedAt = '2026-06-14T10:00:00Z'
    process.questions[0].results = { voteCount: 0 }
    expect(deriveVoteState(process, NOW)).toBe('closed')
  })

  describe('a question-by-question vote with nothing open', () => {
    const withVotes = (statuses: QuestionStatus[], votes: number[], extra: Record<string, unknown> = {}) => {
      const process = vote(statuses, { ...byQuestion, ...extra })
      process.questions.forEach((q, index) => (q.results = { voteCount: votes[index] ?? 0 }))
      return process
    }

    it('is paused when a question that had votes was paused on its own, on any device', () => {
      expect(deriveVoteState(withVotes(['PAUSED', 'PAUSED'], [12, 0]), NOW)).toBe('paused')
      expect(deriveVoteState(withVotes(['ENDED', 'PAUSED'], [9, 4]), NOW)).toBe('paused')
    })

    it('is paused when this browser remembers holding a question with no votes yet', () => {
      expect(deriveVoteState(withVotes(['PAUSED', 'PAUSED'], [0, 0]), NOW, new Set(['q1']))).toBe('paused')
    })

    it('stays ready before its start, and ready or live when no paused question was open', () => {
      const early = withVotes(['PAUSED'], [3], { startDate: '2026-06-20T00:00:00Z' })
      expect(deriveVoteState(early, NOW, new Set(['q0']))).toBe('ready')
      expect(deriveVoteState(withVotes(['PAUSED', 'PAUSED'], [0, 0]), NOW)).toBe('ready')
      expect(deriveVoteState(withVotes(['ENDED', 'PAUSED'], [9, 0]), NOW)).toBe('live')
      // A memory of a question that is open again or over says nothing.
      expect(deriveVoteState(withVotes(['ENDED', 'PAUSED'], [9, 0]), NOW, new Set(['q0']))).toBe('live')
    })
  })
})

describe('several questions open at once', () => {
  it('reads any number of open questions as one live vote', () => {
    const p = vote(['ONGOING', 'ONGOING', 'PAUSED'], byQuestion)
    p.questions[0].results = { voteCount: 5 }
    p.questions[1].results = { voteCount: 5 }
    expect(deriveVoteState(p, NOW)).toBe('live')
    expect(deriveQuestionState(p.questions[0], p, NOW)).toBe('open')
    expect(deriveQuestionState(p.questions[1], p, NOW)).toBe('open')
  })
})

describe('deriveQuestionState', () => {
  const process = vote(['PAUSED'], byQuestion)
  it.each<[string, VotingProcessQuestion, string]>([
    ['canceled', question('CANCELED', 0, { endedAt: '2026-06-10T00:00:00Z' }), 'canceled'],
    ['ended', question('ENDED'), 'closed'],
    ['results', question('RESULTS'), 'closed'],
    ['endedAt wins over a stale status', question('ONGOING', 0, { endedAt: '2026-06-10T00:00:00Z' }), 'closed'],
    ['ongoing', question('ONGOING'), 'open'],
    ['paused with votes', question('PAUSED', 0, { results: { voteCount: 3 } }), 'paused'],
    ['paused with no votes', question('PAUSED', 0, { results: { voteCount: 0 } }), 'toOpen'],
    ['paused with no results read', question('PAUSED'), 'toOpen'],
  ])('%s', (_name, q, expected) => {
    expect(deriveQuestionState(q, process, NOW)).toBe(expected)
  })

  it('shows an open or voted question as closed once the vote has ended, and one never opened as not opened', () => {
    const ended = vote(['ONGOING'], { ...byQuestion, endDate: '2026-06-14T00:00:00Z' })
    expect(deriveQuestionState(question('ONGOING'), ended, NOW)).toBe('closed')
    expect(deriveQuestionState(question('PAUSED', 0, { results: { voteCount: 2 } }), ended, NOW)).toBe('closed')
    expect(deriveQuestionState(question('PAUSED'), ended, NOW)).toBe('notOpened')
  })

  it('reads the unvoted questions the end of the vote closed together as not opened', () => {
    const at = (time: string, votes: number) => ({ endedAt: time, results: { voteCount: votes } })
    const ended = {
      ...vote([], byQuestion),
      questions: [
        question('ENDED', 0, at('2026-06-14T10:00:00Z', 0)),
        question('ENDED', 1, at('2026-06-14T11:00:00Z', 12)),
        question('ENDED', 2, at('2026-06-14T11:00:01Z', 0)),
      ],
    } as VotingProcessResponse
    expect(ended.questions.map((q) => deriveQuestionState(q, ended, NOW))).toEqual(['closed', 'closed', 'notOpened'])
  })

  // The backend submits one status change per question and waits for each block (~10 s), so a batch's ends
  // run ~11 s apart.
  it.each([2, 5, 10])('reads the unvoted questions of an end batch of %i questions as not opened', (size) => {
    const seconds = [0, 11, 22, 34, 45, 57, 68, 80, 91, 103]
    const start = Date.parse('2026-06-14T10:00:00Z')
    const questions = seconds.slice(0, size).map((offset, index) =>
      question('ENDED', index, {
        endedAt: new Date(start + offset * 1000).toISOString(),
        results: { voteCount: index === 0 ? 3 : 0 },
      })
    )
    const ended = { ...vote([], byQuestion), questions } as VotingProcessResponse
    expect(ended.questions.map((q) => deriveQuestionState(q, ended, NOW))).toEqual([
      'closed',
      ...Array(size - 1).fill('notOpened'),
    ])
  })

  it('reads a question closed by hand with no votes as closed, when the vote ended 30 s after it', () => {
    const at = (time: string, votes: number) => ({ endedAt: time, results: { voteCount: votes } })
    const ended = {
      ...vote([], byQuestion),
      questions: [
        question('ENDED', 0, at('2026-06-14T10:00:00Z', 0)),
        question('ENDED', 1, at('2026-06-14T10:00:30Z', 5)),
      ],
    } as VotingProcessResponse
    expect(ended.questions.map((q) => deriveQuestionState(q, ended, NOW))).toEqual(['closed', 'closed'])
  })

  it('reads no question as not opened while the vote is still live, whatever closed before it', () => {
    const at = (time: string) => ({ endedAt: time, results: { voteCount: 0 } })
    const live = {
      ...vote([], byQuestion),
      questions: [
        question('ENDED', 0, at('2026-06-14T10:00:00Z')),
        question('ENDED', 1, at('2026-06-14T10:00:30Z')),
        question('PAUSED', 2, { results: { voteCount: 0 } }),
      ],
    } as VotingProcessResponse
    expect(deriveVoteState(live, NOW, new Set())).toBe('live')
    expect(live.questions.map((q) => deriveQuestionState(q, live, NOW))).toEqual(['closed', 'closed', 'toOpen'])
  })

  it('keeps an all-at-once question closed after the end', () => {
    const ended = vote(['PAUSED'], { endDate: '2026-06-14T00:00:00Z' })
    expect(deriveQuestionState(question('PAUSED'), ended, NOW)).toBe('closed')
  })

  it('counts two ends 24 s apart as one batch, and 25 s apart as two', () => {
    const ended = (gapSeconds: number) =>
      ({
        ...vote([], byQuestion),
        questions: [
          question('ENDED', 0, { endedAt: '2026-06-14T10:00:00Z', results: { voteCount: 3 } }),
          question('ENDED', 1, {
            endedAt: new Date(Date.parse('2026-06-14T10:00:00Z') + gapSeconds * 1000).toISOString(),
            results: { voteCount: 0 },
          }),
        ],
      }) as VotingProcessResponse
    const near = ended(24)
    expect(deriveQuestionState(near.questions[1], near, NOW)).toBe('notOpened')
    const far = ended(25)
    expect(deriveQuestionState(far.questions[1], far, NOW)).toBe('closed')
  })
})

describe('resultsFinal', () => {
  const finalTally = { finalResults: true, voteCount: 3 }
  const endedAt = '2026-12-01T19:00:00.000Z'

  it('is final only when every question that is not canceled carries the chain final tally', () => {
    const final = (...results: (VotingProcessQuestion['results'] | undefined)[]) =>
      vote([], { questions: results.map((r, i) => question('RESULTS', i, { results: r })) })
    expect(resultsFinal(final({ finalResults: true }, { finalResults: true }))).toBe(true)
    expect(resultsFinal(final({ finalResults: true }, { finalResults: false }))).toBe(false)
    expect(resultsFinal(final({ finalResults: true }, undefined))).toBe(false)
  })

  it('leaves a canceled question out, even one without results', () => {
    const process = vote([], {
      questions: [question('RESULTS', 0, { results: finalTally }), question('CANCELED', 1)],
    })
    expect(resultsFinal(process)).toBe(true)
  })

  it('is final when every question was canceled: nothing is left to count', () => {
    expect(resultsFinal(vote(['CANCELED', 'CANCELED']))).toBe(true)
  })

  it('waits for a question the vote ended before it opened: the chain finalises it too', () => {
    const neverOpened = (finalResults: boolean) =>
      vote([], {
        ...byQuestion,
        questions: [
          question('ENDED', 0, { endedAt, results: finalTally }),
          question('ENDED', 1, { endedAt, results: { finalResults, voteCount: 0 } }),
        ],
      })
    expect(resultsFinal(neverOpened(false))).toBe(false)
    expect(resultsFinal(neverOpened(true))).toBe(true)
  })

  it('is not final for a question without results, even one the vote ended before it opened', () => {
    const process = vote([], {
      ...byQuestion,
      questions: [question('ENDED', 0, { endedAt, results: finalTally }), question('ENDED', 1, { endedAt })],
    })
    expect(resultsFinal(process)).toBe(false)
  })
})

describe('isSettledProcess', () => {
  const endedAt = '2026-12-01T19:00:00.000Z'

  it('is settled when every question is canceled, or ended with final results', () => {
    expect(isSettledProcess(vote(['CANCELED', 'CANCELED']))).toBe(true)
    expect(isSettledProcess(vote(['RESULTS']))).toBe(false)
    expect(
      isSettledProcess(vote([], { questions: [question('RESULTS', 0, { results: { finalResults: true } })] })),
    ).toBe(true)
  })

  it('settles a question-by-question vote once its never-opened questions carry their final tally', () => {
    const process = (finalResults: boolean) =>
      vote([], {
        ...byQuestion,
        questions: [
          question('RESULTS', 0, { endedAt, results: { finalResults: true, voteCount: 3 } }),
          question('ENDED', 1, { endedAt, results: { finalResults, voteCount: 0 } }),
        ],
      })
    expect(isSettledProcess(process(false))).toBe(false)
    expect(isSettledProcess(process(true))).toBe(true)
  })

  it('keeps polling an all-at-once vote whose ended question has no vote until its final tally', () => {
    const process = vote([], {
      questions: [
        question('RESULTS', 0, { results: { finalResults: true, voteCount: 3 } }),
        question('ENDED', 1, { results: { voteCount: 0 } }),
      ],
    })
    expect(isSettledProcess(process)).toBe(false)
    const endedNoVote = vote([], { questions: [question('ENDED', 0, { results: { voteCount: 0 } })] })
    expect(isSettledProcess(endedNoVote)).toBe(false)
  })

  it('keeps polling a vote with a question not over, or without final results', () => {
    expect(isSettledProcess(vote(['ONGOING', 'ENDED']))).toBe(false)
    expect(isSettledProcess(vote(['PAUSED']))).toBe(false)
    const notFinal = vote([], { questions: [question('ENDED', 0, { results: { finalResults: false } })] })
    expect(isSettledProcess(notFinal)).toBe(false)
    expect(isSettledProcess(vote([]))).toBe(false)
    expect(isSettledProcess(undefined)).toBe(false)
    expect(isSettledProcess(null)).toBe(false)
  })

  it('keeps polling when a question has no results and the vote ended before it opened', () => {
    const process = vote([], {
      ...byQuestion,
      questions: [
        question('ENDED', 0, { endedAt, results: { finalResults: true, voteCount: 3 } }),
        question('ENDED', 1, { endedAt }),
      ],
    })
    expect(isSettledProcess(process)).toBe(false)
  })

  describe('reads the server, never the device clock', () => {
    beforeEach(() => {
      vi.useFakeTimers()
    })
    afterEach(() => {
      vi.useRealTimers()
    })

    it('does not settle a question-by-question vote the server still has paused, on a device past the end', () => {
      vi.setSystemTime(new Date('2026-08-01T00:00:00Z'))
      const process = vote([], {
        ...byQuestion,
        questions: [
          question('ENDED', 0, { endedAt, results: { finalResults: true, voteCount: 3 } }),
          question('PAUSED', 1, { results: { finalResults: false, voteCount: 0 } }),
        ],
      })
      expect(resultsFinal(process)).toBe(false)
      expect(isSettledProcess(process)).toBe(false)
    })

    it('settles an all-terminal vote with final results on a device behind the server', () => {
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
      const process = vote([], {
        ...byQuestion,
        questions: [question('RESULTS', 0, { results: { finalResults: true, voteCount: 3 } })],
      })
      expect(isSettledProcess(process)).toBe(true)
    })
  })
})
