function textFromContent(value: any): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value.map(part => {
      if (typeof part === 'string') return part;
      if (!part || typeof part !== 'object') return '';
      if (typeof part.text === 'string') return part.text;
      if (part.type && ['thinking', 'reasoning', 'redacted_thinking'].includes(String(part.type))) return '';
      if (typeof part.content === 'string') return part.content;
      if (part.content !== undefined) return textFromContent(part.content);
      return '';
    }).filter(Boolean).join('\n');
  }
  if (value && typeof value === 'object') {
    if (typeof value.text === 'string') return value.text;
    if (typeof value.content === 'string') return value.content;
    if (value.content !== undefined) return textFromContent(value.content);
  }
  return '';
}

function snapshotPayload(value: any): any {
  if (value && typeof value === 'object' && value.schema_version === 1 && 'data' in value) return value.data;
  return value;
}

/** Extract display text from a stored model response, before trace cleanup and preview truncation. */
export function visibleResponseText(value: unknown): string {
  const data = snapshotPayload(value);
  if (!data || typeof data !== 'object') return '';
  if (Array.isArray(data.choices) && data.choices[0]) {
    const choice = data.choices[0];
    return textFromContent(choice.message?.content ?? choice.text ?? '');
  }
  if (typeof data.output_text === 'string' && !data.output) return data.output_text;
  if (Array.isArray(data.output)) {
    let text = '';
    for (const item of data.output) {
      if (!item || typeof item !== 'object' || item.type === 'reasoning') continue;
      if (item.type === 'message') text += textFromContent(item.content);
      else if (item.type === 'output_text' && typeof item.text === 'string') text += item.text;
    }
    return text || (typeof data.output_text === 'string' ? data.output_text : '');
  }
  if (Array.isArray(data.content)) {
    return data.content.filter((b: any) => b && typeof b === 'object' && b.type === 'text' && typeof b.text === 'string')
      .map((b: any) => b.text).join('');
  }
  if (typeof data.content === 'string') return data.content;
  return '';
}
