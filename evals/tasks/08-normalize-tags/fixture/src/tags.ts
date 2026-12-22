export function normalizeTags(tags: string[]) { return tags.map(t => t.trim()).filter(Boolean); }
