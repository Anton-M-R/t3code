import { expect, it } from "vite-plus/test";

import { resolveWordmarkSuffix } from "./branding.logic";

it("names the app next to the T3 logo", () => {
  expect(resolveWordmarkSuffix("T3 Code")).toBe("Code");
  expect(resolveWordmarkSuffix("t3etra")).toBe("etra");
});
