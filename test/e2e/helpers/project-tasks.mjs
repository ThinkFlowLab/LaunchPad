// 任务 lists one row per thing. 查看任务 is inside the row, so the row is opened first, as a person would.
export async function openTaskFromRow(page, id) {
  const row = page.locator(`.work-row[data-task-id="${id}"]`), toggle = row.locator('.work-toggle');
  if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click();
  await row.getByRole('button', { name: '查看任务', exact: true }).click();
}
