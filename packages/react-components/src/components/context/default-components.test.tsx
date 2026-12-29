import { act, fireEvent, render, screen } from '@testing-library/react'
import type { ComponentProps } from 'react'
import { hydrateRoot } from 'react-dom/client'
import { renderToString } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { defaultComponents } from './default-components'

declare global {
  interface ImportMeta {
    glob(pattern: string[], options: { query: '?raw'; import: 'default'; eager: true }): Record<string, string>
  }
}

const XSS = '<img src=x onerror="window.__xss=1">'
const SCRIPT = '<script>window.__xss=1</script>'

/** Asserts the payload is shown as text and no live markup was created from it. */
const expectInertText = (container: HTMLElement, payload: string) => {
  expect(container.textContent).toContain(payload)
  expect(container.querySelector('img[onerror]')).toBeNull()
  expect(container.querySelector('script')).toBeNull()
  expect(container.querySelectorAll('[onerror]')).toHaveLength(0)
}

const { ElectionDescription, ElectionQuestion, QuestionChoice, QuestionRankChoice, ElectionResults, OrganizationDescription } =
  defaultComponents

describe('default slots render metadata as plain text', () => {
  it('ElectionDescription', () => {
    const { container } = render(<ElectionDescription description={XSS} />)
    expectInertText(container, XSS)
  })

  it('ElectionQuestion', () => {
    // Partial fixture: the slot's full props need a whole Question; only the text-bearing ones matter here.
    const props = {
      title: 'Question',
      description: XSS,
      fields: null,
      tip: null,
      hasExtendedChoices: false,
      selectionMode: 'single',
      layout: 'list',
    } as unknown as ComponentProps<typeof ElectionQuestion>
    const { container } = render(<ElectionQuestion {...props} />)
    expectInertText(container, XSS)
  })

  it('QuestionChoice', () => {
    const props = {
      choice: { value: 0 },
      value: '0',
      label: 'Choice',
      description: XSS,
      controlType: 'radio',
      onSelect: () => {},
    } as unknown as ComponentProps<typeof QuestionChoice>
    const { container } = render(<QuestionChoice {...props} />)
    expectInertText(container, XSS)
  })

  it('QuestionRankChoice', () => {
    const props = {
      choice: { value: 0 },
      value: '0',
      label: 'Choice',
      description: SCRIPT,
      options: [],
      onRank: () => {},
    } as unknown as ComponentProps<typeof QuestionRankChoice>
    const { container } = render(<QuestionRankChoice {...props} />)
    expectInertText(container, SCRIPT)
  })

  it('ElectionResults', () => {
    const { container } = render(
      <ElectionResults
        questions={
          [
            {
              title: 'Question',
              choices: [{ title: 'Choice', votes: '1', percent: '100%', description: XSS }],
            },
          ] as never
        }
      />
    )
    expectInertText(container, XSS)
  })

  it('ElectionResults marks the blank choice row', () => {
    const { container } = render(
      <ElectionResults
        questions={
          [
            {
              title: 'Question',
              choices: [
                { title: 'A', votes: '1', percent: '100%' },
                { title: 'Blank', votes: '0', percent: '0%', blank: true },
              ],
            },
          ] as never
        }
      />
    )
    const marked = container.querySelectorAll('[data-blank]')
    expect(marked).toHaveLength(1)
    expect(marked[0].textContent).toContain('Blank')
  })

  it('QuestionChoice links the hint to the control as its description', () => {
    render(
      <QuestionChoice
        {...({
          choice: { value: 3 },
          value: '3',
          label: 'Blank',
          hint: 'Selecting this clears the other choices.',
          compact: false,
          controlType: 'checkbox',
          onSelect: () => {},
        } as unknown as ComponentProps<typeof QuestionChoice>)}
      />
    )
    expect(
      screen.getByRole('checkbox', { name: 'Blank', description: 'Selecting this clears the other choices.' })
    ).toBeInTheDocument()
  })

  it('OrganizationDescription', () => {
    const { container } = render(<OrganizationDescription description={XSS} />)
    expectInertText(container, XSS)
  })
})

describe('PlainText line handling', () => {
  it('renders a <br> between lines and keeps each line as text', () => {
    const { container } = render(<ElectionDescription description={'first <b>line</b>\r\nsecond\nthird'} />)
    const root = container.firstElementChild as HTMLElement
    expect(root.querySelectorAll('br')).toHaveLength(2)
    expect(root.querySelector('b')).toBeNull()
    expect(root.textContent).toBe('first <b>line</b>secondthird')
    expect(root.innerHTML).toContain('&lt;b&gt;line&lt;/b&gt;')
  })

  it.each(['\n', '  \n '])('renders nothing for whitespace-only description %j', (description) => {
    const { container } = render(<ElectionDescription description={description} />)
    const root = container.firstElementChild as HTMLElement
    expect(root.childNodes).toHaveLength(0)
  })

  it('trims surrounding blank lines so they render no <br>', () => {
    const { container } = render(<ElectionDescription description={'\nfirst\nsecond\n'} />)
    const root = container.firstElementChild as HTMLElement
    expect(root.querySelectorAll('br')).toHaveLength(1)
    expect(root.textContent).toBe('firstsecond')
  })
})

describe('server rendering of plain text', () => {
  it('serializes the payload as escaped text and hydrates without errors', async () => {
    const html = renderToString(<ElectionDescription description={XSS} />)
    expect(html).toContain('&lt;img')
    expect(html).not.toContain('<img')

    const container = document.createElement('div')
    container.innerHTML = html
    document.body.appendChild(container)
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const recoverable: unknown[] = []
    try {
      await act(async () => {
        hydrateRoot(container, <ElectionDescription description={XSS} />, {
          onRecoverableError: (e) => recoverable.push(e),
        })
      })
      expect(recoverable).toEqual([])
      expect(errorSpy).not.toHaveBeenCalled()
      expect(container.querySelector('img')).toBeNull()
      expect(container.textContent).toContain(XSS)
    } finally {
      errorSpy.mockRestore()
      document.body.removeChild(container)
    }
  })
})

describe('default CspAuth slots', () => {
  it('CspAuthLogout takes focus when autoFocus is set', () => {
    const { CspAuthLogout } = defaultComponents
    render(<CspAuthLogout label='Logout' onClick={() => {}} autoFocus />)
    expect(screen.getByRole('button', { name: 'Logout' })).toHaveFocus()
  })

  it('CertAuthForm marks the status and the error with their roles, and disables submit while loading', () => {
    const { CertAuthForm } = defaultComponents
    const onSubmit = vi.fn((event) => event.preventDefault())
    render(
      <CertAuthForm
        notice='Signing you in…'
        error='Try again'
        hints={['Pick a certificate']}
        loading
        submitLabel='Sign in'
        onSubmit={onSubmit}
      />,
    )
    expect(screen.getByRole('status')).toHaveTextContent('Signing you in…')
    expect(screen.getByRole('alert')).toHaveTextContent('Try again')
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeDisabled()
  })

  it('CertAuthForm keeps the copy status region mounted, so a status is announced when it appears', () => {
    const { CertAuthForm } = defaultComponents
    const { rerender } = render(
      <CertAuthForm hints={[]} loading={false} onSubmit={() => {}} copyLink={{ label: 'Copy link', onClick: () => {} }} />,
    )
    expect(screen.getByRole('status')).toBeEmptyDOMElement()

    rerender(
      <CertAuthForm
        hints={[]}
        loading={false}
        onSubmit={() => {}}
        copyLink={{ label: 'Copy link', onClick: () => {}, status: 'Link copied' }}
      />,
    )
    expect(screen.getByRole('status')).toHaveTextContent('Link copied')
  })

  it('CspAuthModal keeps Tab and Shift+Tab inside the dialog', () => {
    const { CspAuthModal } = defaultComponents
    render(
      <CspAuthModal
        isOpen
        onClose={() => {}}
        title='Authentication'
        closeLabel='Close'
        content={
          <>
            <button>first</button>
            <button>last</button>
          </>
        }
      />,
    )
    // The header's close button comes first, the content's last button last.
    const buttons = screen.getAllByRole('button')
    const first = buttons[0]
    const last = buttons[buttons.length - 1]

    last.focus()
    fireEvent.keyDown(last, { key: 'Tab' })
    expect(first).toHaveFocus()

    fireEvent.keyDown(first, { key: 'Tab', shiftKey: true })
    expect(last).toHaveFocus()
  })
})

// Metadata is untrusted, so no source in this package may inject raw HTML.
describe('guard against raw-HTML injection', () => {
  it('no non-test source injects raw HTML', () => {
    const sources = import.meta.glob(['../../**/*.{ts,tsx}', '!../../**/*.test.{ts,tsx}'], {
      query: '?raw',
      import: 'default',
      eager: true,
    })
    const keys = Object.keys(sources)
    // A broken glob would match nothing and pass vacuously.
    expect(keys.some((key) => key.endsWith('default-components.tsx'))).toBe(true)

    const sink = /dangerouslySetInnerHTML|\.(?:inner|outer)HTML\b|insertAdjacentHTML|createContextualFragment|\bsrcDoc\b|document\.write/
    const offenders = keys.filter((key) => sink.test(sources[key]))

    expect(offenders, `offending files: ${offenders.join(', ')}`).toEqual([])
  })
})
