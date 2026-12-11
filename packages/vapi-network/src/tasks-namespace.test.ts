import { expect, it } from "vitest";

// This is the module re-exported by the bundled Tasks namespace. The source entry also
// imports CLI code whose cloud-backup subpath is unavailable in this package's test resolver.
import * as tasks from "@vapi-network/core/tasks";

it("exports the pool access operations from the module behind the bundled Tasks namespace", () => {
  expect(tasks.poolAllowlistTask).toBeTypeOf("function");
  expect(tasks.replacePoolAllowlistTask).toBeTypeOf("function");
  expect(tasks.editPoolAllowlistTask).toBeTypeOf("function");
  expect(tasks.poolInvitesTask).toBeTypeOf("function");
  expect(tasks.createPoolInvitesTask).toBeTypeOf("function");
});
