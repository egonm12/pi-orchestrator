export function canRead(role: string, owner: boolean) { return role === "admin" || (role === "member" && owner); }
