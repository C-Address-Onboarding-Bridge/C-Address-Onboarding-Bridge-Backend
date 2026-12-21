// Bun smoke test for the SDK (#1208).
import { SDK_VERSION } from "../src/version.ts";
import { formatTokenAmount } from "../src/token.ts";

if (!SDK_VERSION) throw new Error("SDK_VERSION missing");
console.log("bun sdk smoke ok", formatTokenAmount(1000n, 2));
