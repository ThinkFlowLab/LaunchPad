// Use only the session created by this test's own /api/setup. Nothing is
// persisted or shared across browser contexts, projects or test workers.
export async function useSetupSession(page, admin) {
  const cookie = admin.cookie();
  const prefix = 'bot_session=';
  if (!cookie.startsWith(prefix) || cookie.length === prefix.length) throw new Error('Missing setup session');
  await page.context().addCookies([{
    name: 'bot_session', value: cookie.slice(prefix.length), url: admin.harness.admin + '/',
    httpOnly: true, sameSite: 'Lax',
  }]);
}
