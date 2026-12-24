import { expect } from '@playwright/test';

/**
 * The segmented control with this caption (segmentedField in static/views/automation-ladder.js). Like getByLabel() on a
 * <select>, it also finds one inside a closed fold.
 */
export const segments = (root, name) => root.getByRole('group', { name, exact: true, includeHidden: true });
/** Chooses one segment by its value, the way selectOption() does for a <select>. */
export async function choose(group, value) {
  await group.locator(`input[type=radio][value="${value}"]`).check();
  // The control has its own caption. A label around it would show a second one, and a click on that picks the first segment.
  await expect(group.locator('xpath=ancestor::label')).toHaveCount(0);
}
/** The chosen segment's value. Radios keep `value` whether or not they are checked, so read the checked one. */
export const expectChosen = (group, value) => expect(group.locator('input[type=radio]:checked')).toHaveValue(value);
