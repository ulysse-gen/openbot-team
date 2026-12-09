import { describe, expect, it } from "vitest";
import { COMPACTION_LANGUAGE_REMINDER } from "./openbot-personality";
import { TurnContext } from "./turn-context";

describe("TurnContext snapshot", () => {
  it("restores compaction flags before and after take consumes them", () => {
    const context = new TurnContext();
    context.noteCompaction("before-take");
    const compacted = context.snapshot("before-take");
    context.take("before-take");
    context.restore("before-take", compacted);
    expect(context.take("before-take")).toContain(COMPACTION_LANGUAGE_REMINDER);

    context.noteCompaction("after-take");
    context.take("after-take");
    const reminded = context.snapshot("after-take");
    context.noteCompaction("after-take");
    context.restore("after-take", reminded);
    context.resend("after-take");
    expect(context.take("after-take")).toContain(COMPACTION_LANGUAGE_REMINDER);
  });
});
