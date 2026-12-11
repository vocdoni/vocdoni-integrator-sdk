import type { Choice } from '@vocdoni/api-types'

/**
 * The choices a voter or a results table shows: a blank group is one option, so every blank
 * after the first is dropped. Kept local because the ballot peer range still admits releases
 * without the group helpers.
 */
export function visibleChoices(choices: Choice[]): Choice[] {
  const firstBlank = choices.find((choice) => choice.blank === true)
  return choices.filter((choice) => choice.blank !== true || choice === firstBlank)
}
