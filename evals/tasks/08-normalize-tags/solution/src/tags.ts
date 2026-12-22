export function normalizeTags(tags: string[]) { return [...new Set(tags.map(t => t.trim().toLowerCase()).filter(Boolean))]; }
