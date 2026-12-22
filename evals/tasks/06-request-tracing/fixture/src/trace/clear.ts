import { setTraceId } from "./context.ts"; export function finishRequest() { setTraceId(""); }
