import type { User } from "./user.ts";
export function displayLabel(user: User) { return `${user.first.trim()} ${user.last.trim()}`.trim() || user.email; }
