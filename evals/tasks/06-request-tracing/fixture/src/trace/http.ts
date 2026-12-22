import { createTraceId } from "./create.ts"; export function onRequest() { return createTraceId(); }
