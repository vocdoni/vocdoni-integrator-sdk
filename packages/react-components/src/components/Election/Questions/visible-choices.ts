import type { Choice } from '@vocdoni/api-types'

/**
 * The choices a voter or a results table shows: a blank group is one option, so every blank
 * after the first is dropped. Older ballot peers do not expand the group, so this stays here.
 */
export function visibleChoices(choices: Choice[]): Choice[] {
  const firstBlank = choices.find((choice) => choice.blank === true)
  return choices.filter((choice) => choice.blank !== true || choice === firstBlank)
}
