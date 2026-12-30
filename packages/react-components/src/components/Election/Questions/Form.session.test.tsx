import { act, fireEvent, renderHook, render, screen, waitFor } from '@testing-library/react'
import { ElectionProvider, useElection, useElectionAuth } from '@vocdoni/react-providers'
import { http, HttpResponse } from 'msw'
import { startTransition, StrictMode, type ReactNode } from 'react'
import { I18nextProvider } from 'react-i18next'
import { beforeEach, describe, expect, it } from 'vitest'
import { mockProcess } from '../../../../../../mocks/handlers'
import { server } from '../../../../../../mocks/server'
import { TestProvider } from '../../../../../react-providers/src/test-utils'
import { ConfirmProvider } from '../../../confirm/ConfirmProvider'
import { useConfirm } from '../../../confirm/useConfirm'
import { createTestI18n } from '../../../i18n/test-i18n'
import { ComponentsProvider } from '../../context/ComponentsProvider'
import { QuestionsFormProvider, useQuestionsForm } from './Form'

// The real ElectionProvider over MSW: the form reads the session the way an app gives it.
const testI18n = createTestI18n()

const Providers = ({ children }: { children: ReactNode }) => (
  <TestProvider>
    <ElectionProvider id={mockProcess.id}>
      <I18nextProvider i18n={testI18n}>
        <ComponentsProvider>{children}</ComponentsProvider>
      </I18nextProvider>
    </ElectionProvider>
  </TestProvider>
)

const wrapper = ({ children }: { children: ReactNode }) => (
  <Providers>
    <QuestionsFormProvider>{children}</QuestionsFormProvider>
  </Providers>
)

// The app's own ConfirmProvider, shared with another component's prompt.
const sharedWrapper = ({ children }: { children: ReactNode }) => (
  <Providers>
    <ConfirmProvider>
      <QuestionsFormProvider>{children}</QuestionsFormProvider>
    </ConfirmProvider>
  </Providers>
)

const strictWrapper = ({ children }: { children: ReactNode }) => (
  <StrictMode>
    <Providers>
      <QuestionsFormProvider>{children}</QuestionsFormProvider>
    </Providers>
  </StrictMode>
)

const useVoterForm = () => ({ form: useQuestionsForm(), election: useElection(), auth: useElectionAuth() })
type Hook = { current: ReturnType<typeof useVoterForm> }

// One token per member, as the backend issues them (the default handler gives everyone the same).
beforeEach(() => {
  server.use(
    http.post('http://localhost/processes/:processId/auth/0', async ({ request }) => {
      const { memberNumber } = (await request.json()) as { memberNumber: string }
      return HttpResponse.json({ authToken: `step0-${memberNumber}`, voterRef: `ref-${memberNumber}` })
    }),
  )
})

const mount = async (at = wrapper) => {
  const hook = renderHook(useVoterForm, { wrapper: at })
  await waitFor(() => expect(hook.result.current.election.election).not.toBeNull())
  return hook
}

const identify = (result: Hook, memberNumber: string) =>
  act(async () => {
    await result.current.election.auth0({ memberNumber })
  })

const login = async (result: Hook, memberNumber: string) => {
  await identify(result, memberNumber)
  await act(async () => {
    await result.current.election.auth1(['123456'])
  })
  await waitFor(() => expect(result.current.election.voterQuestions).toHaveLength(1))
  expect(result.current.election.authToken).toBe(`confirmed-step0-${memberNumber}`)
}

const answer = (result: Hook) =>
  act(() => {
    const { fmethods } = result.current.form
    fmethods.setValue('0', '1')
    fmethods.setValue('memo.0', 'Other: neither')
    fmethods.setError('root.vote', { type: 'vote', message: 'Could not cast the vote' })
  })

const expectKept = (result: Hook) => {
  const { fmethods } = result.current.form
  expect(fmethods.getValues('0')).toBe('1')
  expect(fmethods.getValues('memo.0')).toBe('Other: neither')
  expect(fmethods.getFieldState('root.vote').error?.message).toBe('Could not cast the vote')
}

const expectEmpty = (result: Hook) => {
  const { fmethods } = result.current.form
  expect(fmethods.getValues('0')).toBe('')
  expect(fmethods.getValues('memo.0')).toBe('')
  expect(fmethods.getFieldState('root.vote').error).toBeUndefined()
}

describe('the form across voter sessions', () => {
  it('is emptied by clearVoter()', async () => {
    const { result } = await mount()
    await login(result, '5')
    answer(result)

    act(() => result.current.election.clearVoter())

    expectEmpty(result)
  })

  it('is emptied by the session clear() of useElectionAuth()', async () => {
    const { result } = await mount()
    await login(result, '5')
    answer(result)

    act(() => result.current.auth.clear())

    expectEmpty(result)
  })

  it('is emptied when another voter identifies over a live session, and stays empty once they connect', async () => {
    const { result } = await mount()
    await login(result, '5')
    answer(result)

    await identify(result, '7')
    expectEmpty(result)

    await login(result, '7')
    expectEmpty(result)
  })

  it('is emptied when the same voter signs in again: a new token does not prove who holds it', async () => {
    const { result } = await mount()
    await login(result, '5')
    answer(result)

    await login(result, '5')

    expectEmpty(result)
  })

  it('keeps what was picked before the first login', async () => {
    const { result } = await mount()
    answer(result)

    await login(result, '5')

    expectKept(result)
  })

  it('keeps what the next visitor picked after a logout through their login', async () => {
    const { result } = await mount()
    await login(result, '5')
    answer(result)
    act(() => result.current.election.clearVoter())
    act(() => result.current.form.fmethods.setValue('0', '0'))

    await login(result, '7')

    expect(result.current.form.fmethods.getValues('0')).toBe('0')
    expect(result.current.form.fmethods.getValues('memo.0')).toBe('')
  })

  it('closes an open confirmation at logout: the vote is not cast and nothing is signed', async () => {
    let signed = 0
    server.use(
      http.post('http://localhost/processes/:processId/sign-batch', () => {
        signed += 1
        return HttpResponse.json({ signatures: [] })
      }),
    )
    const { result } = await mount()
    await login(result, '5')
    let cast!: Promise<string | false | void>
    act(() => {
      cast = result.current.form.vote({ '0': '' })
    })
    await screen.findByRole('dialog')

    act(() => result.current.election.clearVoter())

    await expect(cast).resolves.toBe(false)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(signed).toBe(0)
    expect(result.current.form.fmethods.getFieldState('root.vote').error).toBeUndefined()
  })
})

// The form is mounted only while connected, under the app's own ConfirmProvider, as an app that
// gates its voter view does. `election` and `auth` stay mounted outside the gate, to log in and out.
const mountGated = async () => {
  const hook = { current: {} } as Hook
  const Election = () => {
    hook.current.election = useElection()
    hook.current.auth = useElectionAuth()
    return null
  }
  const Form = () => {
    hook.current.form = useQuestionsForm()
    return null
  }
  const Gate = () => {
    const { connected } = useElectionAuth()
    return connected ? (
      <QuestionsFormProvider>
        <Form />
      </QuestionsFormProvider>
    ) : null
  }
  const App = () => (
    <ConfirmProvider>
      <Election />
      <Gate />
    </ConfirmProvider>
  )
  render(<App />, { wrapper: Providers })
  await waitFor(() => expect(hook.current.election.election).not.toBeNull())
  return hook
}

describe('a confirmation whose form leaves the screen', () => {
  it('closes at logout, casts nothing and signs nothing', async () => {
    let signed = 0
    server.use(
      http.post('http://localhost/processes/:processId/sign-batch', () => {
        signed += 1
        return HttpResponse.json({ signatures: [] })
      }),
    )
    const hook = await mountGated()
    await login(hook, '5')
    let cast!: Promise<string | false | void>
    act(() => {
      cast = hook.current.form.vote({ '0': '' })
    })
    await screen.findByRole('dialog')

    act(() => hook.current.election.clearVoter())

    await expect(cast).resolves.toBe(false)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(signed).toBe(0)
  })
})

// The app shows its own prompt in place of the form while a confirmation is open, and drops the form.
const InPlacePrompt = ({ children }: { children: ReactNode }) => {
  const { isOpen, prompt } = useConfirm()
  return isOpen ? prompt : children
}

const inPlaceWrapper = ({ children }: { children: ReactNode }) => (
  <TestProvider>
    <ElectionProvider id={mockProcess.id}>
      <I18nextProvider i18n={testI18n}>
        <ComponentsProvider components={{ ConfirmShell: () => null }}>
          <ConfirmProvider>
            <InPlacePrompt>
              <QuestionsFormProvider>{children}</QuestionsFormProvider>
            </InPlacePrompt>
          </ConfirmProvider>
        </ComponentsProvider>
      </I18nextProvider>
    </ElectionProvider>
  </TestProvider>
)

describe('a confirmation that replaces the form in place', () => {
  it('casts once confirmed, though the form unmounts when its prompt opens', async () => {
    let signed = 0
    server.use(
      http.post('http://localhost/processes/:processId/sign-batch', () => {
        signed += 1
        return HttpResponse.json({ signatures: [] })
      }),
    )
    const { result } = await mount(inPlaceWrapper)
    await login(result, '5')
    act(() => {
      void result.current.form.vote({ '0': '1' })
    })
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm' }))

    await waitFor(() => expect(signed).toBe(1))
  })
})

describe('the form under StrictMode', () => {
  it('still casts a vote after the mount, unmount and mount of its effects', async () => {
    let signed = 0
    server.use(
      http.post('http://localhost/processes/:processId/sign-batch', () => {
        signed += 1
        return HttpResponse.json({ signatures: [] })
      }),
    )
    const { result } = await mount(strictWrapper)
    await login(result, '5')

    act(() => {
      void result.current.form.vote({ '0': '1' })
    })
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm' }))

    await waitFor(() => expect(signed).toBe(1))
  })
})

// A prompt of another component replaces the form's own in a shared provider.
const useSharedVoterForm = () => ({ ...useVoterForm(), other: useConfirm() })

describe('another component’s prompt in a shared ConfirmProvider', () => {
  it('stays open when the voter logs out while the form’s own confirmation is replaced', async () => {
    const { result } = renderHook(useSharedVoterForm, { wrapper: sharedWrapper })
    await waitFor(() => expect(result.current.election.election).not.toBeNull())
    await login(result, '5')
    act(() => {
      void result.current.form.vote({ '0': '' })
    })
    await screen.findByRole('dialog')
    act(() => {
      void result.current.other.confirm(<p>Another prompt</p>)
    })
    await screen.findByText('Another prompt')

    await act(async () => {
      result.current.election.clearVoter()
    })

    expect(screen.getByText('Another prompt')).toBeTruthy()
  })
})

describe('a 2FA challenge that is pending', () => {
  it('empties the form when the voter logs out before the code is entered', async () => {
    const { result } = await mount()
    await identify(result, '5')
    answer(result)

    act(() => result.current.election.clearVoter())

    expectEmpty(result)
  })

  it('keeps what was picked while the code was pending once the login completes', async () => {
    const { result } = await mount()
    await identify(result, '5')
    answer(result)

    await act(async () => {
      await result.current.election.auth1(['123456'])
    })
    await waitFor(() => expect(result.current.election.voterQuestions).toHaveLength(1))

    expectKept(result)
  })
})

describe('a submit validated after the voter left', () => {
  it('does not confirm or cast it, and leaves the next voter’s error alone', async () => {
    let signed = 0
    server.use(
      http.post('http://localhost/processes/:processId/sign-batch', () => {
        signed += 1
        return HttpResponse.json({ signatures: [] })
      }),
    )
    const { result } = await mount()
    await login(result, '5')
    // The render's vote, as handleSubmit holds it while the validation runs.
    const stale = result.current.form.vote
    let release!: (valid: boolean) => void
    const verdict = new Promise<boolean>((resolve) => (release = resolve))
    act(() => {
      result.current.form.fmethods.register('0', { validate: () => verdict })
      void result.current.form.fmethods.handleSubmit(stale)()
    })

    act(() => result.current.election.clearVoter())
    await login(result, '7')
    await act(async () => {
      release(true)
      await new Promise((resolve) => setTimeout(resolve, 20))
    })

    expect(screen.queryByRole('dialog')).toBeNull()
    expect(signed).toBe(0)

    // handleSubmit clears the root error once validation settles, so the old vote is called directly.
    act(() => result.current.form.fmethods.setError('root.vote', { type: 'vote', message: 'Next voter error' }))
    await expect(stale({ '0': '1' })).resolves.toBe(false)
    expect(result.current.form.fmethods.getFieldState('root.vote').error?.message).toBe('Next voter error')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(signed).toBe(0)
  })
})

// A custom slot's validation that is still running when the voter leaves, as handleSubmit holds it.
const validatingSubmit = (hook: Hook) => {
  let release!: (valid: boolean) => void
  const verdict = new Promise<boolean>((resolve) => (release = resolve))
  act(() => {
    hook.current.form.fmethods.register('0', { validate: () => verdict })
    hook.current.form.fmethods.setValue('0', '1')
    void hook.current.form.fmethods.handleSubmit(hook.current.form.vote)()
  })
  return async () => {
    await act(async () => {
      release(true)
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
  }
}

describe('a submit that is still validating when the voter leaves', () => {
  it('does not confirm or cast for the voter who left, when the form unmounts at logout', async () => {
    let signed = 0
    server.use(
      http.post('http://localhost/processes/:processId/sign-batch', () => {
        signed += 1
        return HttpResponse.json({ signatures: [] })
      }),
    )
    const hook = await mountGated()
    await login(hook, '5')
    const settle = validatingSubmit(hook)

    act(() => hook.current.election.clearVoter())
    await settle()

    expect(screen.queryByRole('dialog')).toBeNull()
    expect(signed).toBe(0)
  })

  it('does not confirm for the next voter when the submit was made while the 2FA code was pending', async () => {
    let signed = 0
    server.use(
      http.post('http://localhost/processes/:processId/sign-batch', () => {
        signed += 1
        return HttpResponse.json({ signatures: [] })
      }),
    )
    const { result } = await mount()
    await identify(result, '5')
    const settle = validatingSubmit(result)

    act(() => result.current.election.clearVoter())
    await login(result, '7')
    await settle()

    expect(screen.queryByRole('dialog')).toBeNull()
    expect(signed).toBe(0)
  })

  it('still confirms a submit made with no session, when its validation resolves after the first login', async () => {
    const { result } = await mount()
    const settle = validatingSubmit(result)

    await login(result, '5')
    await settle()

    expect(await screen.findByRole('dialog')).toBeTruthy()
  })
})

// Another voter identifying over a pending code, as the app's identify form does.
describe('another voter identifying over a pending 2FA code', () => {
  it('empties the form before the code is entered, and still after it', async () => {
    const { result } = await mount()
    await identify(result, '5')
    answer(result)

    await identify(result, '7')
    expectEmpty(result)

    await act(async () => {
      await result.current.election.auth1(['123456'])
    })
    await waitFor(() => expect(result.current.election.authToken).toBe('confirmed-step0-7'))
    expectEmpty(result)
  })

  // React holds back the state of clear() until the action ends, so the form never renders it.
  it('empties the form when the app clears the session and identifies in one async transition', async () => {
    const { result } = await mount()
    await identify(result, '5')
    answer(result)

    await act(async () => {
      startTransition(async () => {
        result.current.auth.clear()
        await result.current.auth.auth0({ memberNumber: '7' })
      })
    })
    await waitFor(() => expect(result.current.auth.challengePending).toBe(true))

    expectEmpty(result)
  })

  it('empties the form while that transition is still running, and keeps what the new voter picks', async () => {
    const { result } = await mount()
    await identify(result, '5')
    answer(result)
    let finish = () => {}
    const rest = new Promise<void>((resolve) => (finish = resolve))

    await act(async () => {
      startTransition(async () => {
        result.current.auth.clear()
        await result.current.auth.auth0({ memberNumber: '7' })
        await rest
      })
    })
    await waitFor(() => expectEmpty(result))

    answer(result)
    await act(async () => finish())
    expectKept(result)
  })

  it('keeps the answers when the same member identifies again, and after the code', async () => {
    const { result } = await mount()
    await identify(result, '5')
    answer(result)

    await identify(result, '5')
    expectKept(result)

    await act(async () => {
      await result.current.election.auth1(['123456'])
    })
    await waitFor(() => expect(result.current.election.authToken).toBe('confirmed-step0-5'))
    expectKept(result)
  })

  it('does not confirm a submit still validating when the other voter identifies', async () => {
    let signed = 0
    server.use(
      http.post('http://localhost/processes/:processId/sign-batch', () => {
        signed += 1
        return HttpResponse.json({ signatures: [] })
      }),
    )
    const { result } = await mount()
    await identify(result, '5')
    const settle = validatingSubmit(result)

    await identify(result, '7')
    await settle()

    expect(screen.queryByRole('dialog')).toBeNull()
    expect(signed).toBe(0)
  })
})
