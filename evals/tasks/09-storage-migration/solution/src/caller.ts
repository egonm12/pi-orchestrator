import { Service } from "./service.ts"; import { MemoryStorage } from "./storage.ts"; export const migrated = new Service(new MemoryStorage()).get("x");
