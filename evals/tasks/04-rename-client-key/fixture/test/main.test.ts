import { test } from "node:test"; import { strict as assert } from "node:assert"; import * as m from "../src/module00.ts"; test("renamed export",()=>assert.equal(m.accountKey0,"accountKey"));
