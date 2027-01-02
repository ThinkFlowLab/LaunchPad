/** The task page has one main action; the rest is in the menu beside it. */
export async function taskMenu(page, name) {
  const actions = page.locator('#task-actions');
  await actions.locator('.task-menu > summary').click();
  await actions.getByRole('button', { name, exact: true }).click();
}
/** 过程, 改动与验证 or 记录: the page shows one of them at a time. */
export const taskTab = (page, name) => page.locator('#task-tabs').getByRole('button', { name, exact: true }).click();
/** How the task stands now: the last entry of its time line. */
export const taskNow = page => page.locator('#role-runs-list [data-entry="now"]');
