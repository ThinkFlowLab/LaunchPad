export function formatGreeting(name?: string): string {
  const recipient = name?.trim() || 'world';
  return `Hello, ${recipient}!`;
}
