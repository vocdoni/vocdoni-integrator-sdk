import type { ProcessQuestionStatus, QuestionStatus } from '@vocdoni/api-types'
import { describe, expect, it } from 'vitest'
import {
  checkRetryDelay,
  isIneligibleQuestion,
  isZeroWeight,
  jitterFactor,
  serverEndKey,
  serverEndOf,
  shouldRetryCheck,
  withServerEnd,
} from './voter-check'

const REASONS = [
  'not_in_census',
  'not_eligible',
  'zero_weight',
  'not_published',
  'canceled',
  'closed',
  'signature_limit_reached',
  'not_started',
  'paused',
  'unavailable',
  'some_future_reason',
  undefined,
] as const

const question = (questionId: string, over: Partial<ProcessQuestionStatus> = {}): ProcessQuestionStatus => ({
  questionId,
  canVote: true,
  hasVoted: false,
  ...over,
})

describe('isIneligibleQuestion', () => {
  for (const reason of REASONS) {
    for (const legacy of [false, true]) {
      it(`canVote true, reason ${reason ?? 'none'}, legacy ${legacy}: never ineligible`, () => {
        expect(isIneligibleQuestion({ canVote: true, reason }, legacy)).toBe(false)
      })
    }
  }

  for (const legacy of [false, true]) {
    for (const reason of ['not_in_census', 'not_eligible'] as const) {
      it(`canVote false, ${reason}, legacy ${legacy}: ineligible`, () => {
        expect(isIneligibleQuestion({ canVote: false, reason }, legacy)).toBe(true)
      })
    }

    it(`canVote false, closed, legacy ${legacy}: not ineligible`, () => {
      expect(isIneligibleQuestion({ canVote: false, reason: 'closed' }, legacy)).toBe(false)
    })

    for (const reason of ['zero_weight', 'paused', 'some_future_reason', undefined] as const) {
      it(`canVote false, reason ${reason ?? 'none'}, legacy ${legacy}: follows legacy (${legacy})`, () => {
        expect(isIneligibleQuestion({ canVote: false, reason }, legacy)).toBe(legacy)
      })
    }
  }
})

describe('serverEndOf', () => {
  it('is ended when a blocked question reads closed', () => {
    expect(serverEndOf({ questions: [question('q-0', { canVote: false, reason: 'closed' }), question('q-1', { canVote: false, reason: 'not_eligible' })] })).toBe('ended')
  })

  it('is open when a question can be voted', () => {
    expect(serverEndOf({ questions: [question('q-0'), question('q-1', { canVote: false, reason: 'not_eligible' })] })).toBe('open')
  })

  it('lets ended win over open', () => {
    expect(serverEndOf({ questions: [question('q-0'), question('q-1', { canVote: false, reason: 'closed' })] })).toBe('ended')
  })

  it('is null when the check says neither', () => {
    expect(serverEndOf({ questions: [question('q-0', { canVote: false, reason: 'not_eligible' })] })).toBeNull()
    expect(serverEndOf({ questions: [question('q-0', { canVote: false })] })).toBeNull()
    expect(serverEndOf({ questions: [] })).toBeNull()
  })

  it('does not read a closed question that can be voted as ended', () => {
    expect(serverEndOf({ questions: [question('q-0', { reason: 'closed' })] })).toBe('open')
  })
})

describe('serverEndKey', () => {
  it('joins the process id and the end date', () => {
    expect(serverEndKey({ id: 'p-1', endDate: '2030-01-01T00:00:00Z' })).toBe(
      `p-1:${Date.parse('2030-01-01T00:00:00Z')}`,
    )
  })

  it('changes with the end date', () => {
    const before = serverEndKey({ id: 'p-1', endDate: '2030-01-01T00:00:00Z' })
    const after = serverEndKey({ id: 'p-1', endDate: '2030-01-02T00:00:00Z' })
    expect(after).not.toBe(before)
  })

  it('is null without an election', () => {
    expect(serverEndKey(null)).toBeNull()
    expect(serverEndKey(undefined)).toBeNull()
  })
})

describe('isZeroWeight', () => {
  it('is true when a question reads zero_weight', () => {
    expect(isZeroWeight({ questions: [question('q-0', { reason: 'zero_weight' })] })).toBe(true)
  })

  it('is false for any other reason or none', () => {
    expect(isZeroWeight({ questions: [question('q-0', { canVote: false, reason: 'not_eligible' })] })).toBe(false)
    expect(isZeroWeight({ questions: [question('q-0')] })).toBe(false)
  })

  it('is false when a question is voted, even if another reads zero_weight', () => {
    const questions = [question('q-0', { hasVoted: true }), question('q-1', { canVote: false, reason: 'zero_weight' })]
    expect(isZeroWeight({ questions })).toBe(false)
  })

  it('is false when a question is signed, even if another reads zero_weight', () => {
    const questions = [question('q-0', { hasSigned: true }), question('q-1', { canVote: false, reason: 'zero_weight' })]
    expect(isZeroWeight({ questions })).toBe(false)
  })
})

describe('jitterFactor', () => {
  it('spans 0.8 to 1.2', () => {
    expect(jitterFactor(0)).toBeCloseTo(0.8)
    expect(jitterFactor(0.5)).toBe(1)
    expect(jitterFactor(1)).toBeCloseTo(1.2)
  })
})

describe('checkRetryDelay', () => {
  it('doubles from 5 s and caps at 60 s', () => {
    expect([1, 2, 3, 4, 5, 6].map((n) => checkRetryDelay(n))).toEqual([5000, 10000, 20000, 40000, 60000, 60000])
  })

  it('applies the jitter factor', () => {
    expect(checkRetryDelay(1, 1.2)).toBe(6000)
    expect(checkRetryDelay(3, 0.8)).toBe(16000)
  })
})

describe('shouldRetryCheck', () => {
  const failure = (status: number) => Object.assign(new Error('failed'), { status })

  for (const status of [401, 403, 404, 400, 422]) {
    it(`does not retry a ${status}`, () => {
      expect(shouldRetryCheck(failure(status))).toBe(false)
    })
  }

  for (const status of [408, 429, 500, 503]) {
    it(`retries a ${status}`, () => {
      expect(shouldRetryCheck(failure(status))).toBe(true)
    })
  }

  it('retries an error without a status (network)', () => {
    expect(shouldRetryCheck(new TypeError('fetch failed'))).toBe(true)
  })
})

describe('withServerEnd', () => {
  const statuses: QuestionStatus[] = ['UPCOMING', 'ONGOING', 'PAUSED', 'PROCESS_UNKNOWN', 'ENDED', 'RESULTS', 'CANCELED']

  for (const status of statuses) {
    it(`keeps ${status} when the server did not end the process`, () => {
      expect(withServerEnd(status, false)).toBe(status)
    })
  }

  for (const status of ['UPCOMING', 'ONGOING', 'PAUSED', 'PROCESS_UNKNOWN'] as const) {
    it(`reads ENDED for ${status} when the server ended the process`, () => {
      expect(withServerEnd(status, true)).toBe('ENDED')
    })
  }

  for (const status of ['ENDED', 'RESULTS', 'CANCELED'] as const) {
    it(`keeps ${status} when the server ended the process`, () => {
      expect(withServerEnd(status, true)).toBe(status)
    })
  }

  it('is null without a status', () => {
    expect(withServerEnd(null, true)).toBeNull()
    expect(withServerEnd(null, false)).toBeNull()
  })
})
