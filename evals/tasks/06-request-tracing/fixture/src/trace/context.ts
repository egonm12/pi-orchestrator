let current: string | undefined; export function setTraceId(id:string) { current=id; } export function getTraceId() { return current; }
