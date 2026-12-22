export interface Storage { get(key:string): Promise<string> }
export class MemoryStorage implements Storage { async get(key:string) { return key; } }
export class SQLiteStorage implements Storage { async get(key:string) { return key; } }
