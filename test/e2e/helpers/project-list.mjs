import { expect } from '@playwright/test';

/** One line of 项目. It shows the short name; the whole name is the title and the accessible name of its link. */
export const projectRow = (page, id) => page.locator(`.project-list-row[data-repository-id="${id}"]`);

/** Opens the menu at the end of a line. The list may redraw a line between the look and the click, so it asks again. */
export async function openProjectMenu(page, id) {
  const menu = projectRow(page, id).locator('.project-menu');
  await expect(async () => {
    if (!await menu.evaluate(box => box.open)) await menu.locator('summary').click({ timeout: 2000 });
    expect(await menu.evaluate(box => box.open)).toBe(true);
  }).toPass({ timeout: 15000 });
  return menu.locator('.console-menu');
}
export async function openProjectSettings(page, id) {
  await (await openProjectMenu(page, id)).getByRole('link', { name: '项目设置', exact: true }).click();
}
