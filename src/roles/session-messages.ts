const privateField = /^(reasoning.*|thinking.*|analysis)$/i;

export function cleanRoleMessages(messages: any[]): any[] {
  return messages.map(message=>Object.fromEntries(Object.entries(message).filter(([key])=>!privateField.test(key))));
}

/** Import old transcripts without carrying private reasoning or changing the bytes of clean sessions. */
export function cleanStoredRoleSession(session: string): string {
  if (!/reasoning|thinking|analysis/i.test(session)) return session;
  const messages: any[] = JSON.parse(session);
  return messages.some(message=>Object.keys(message).some(key=>privateField.test(key)))
    ? JSON.stringify(cleanRoleMessages(messages)) : session;
}
