import { afterEach, describe, expect, it, vi } from "vitest";
import { createMockKv, createTestConfig } from "../test/mock-kv";
import { SlackApiError, slackApiFormPost } from "./client";

describe("slackApiFormPost", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("sends form-urlencoded body with bearer token and parses response", async () => {
    const config = createTestConfig(createMockKv(), { slackBotToken: "xoxb-test-token" });
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: true, users: ["U1"] }), {
        status: 200,
        headers: { "content-type": "application/json" }
      })
    );

    const res = await slackApiFormPost<{ users: string[] }>(config, "usergroups.users.list", {
      usergroup: "S123",
      include_disabled: false
    });

    expect(res.users).toEqual(["U1"]);
    expect(fetchMock).toHaveBeenCalledWith("https://slack.com/api/usergroups.users.list", {
      method: "POST",
      headers: {
        Authorization: "Bearer xoxb-test-token",
        "Content-Type": "application/x-www-form-urlencoded; charset=utf-8"
      },
      body: "usergroup=S123&include_disabled=false"
    });
  });

  it("throws SlackApiError when Slack returns ok:false", async () => {
    const config = createTestConfig(createMockKv());
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: false, error: "no_such_subteam" }), { status: 200 })
    );

    await expect(
      slackApiFormPost(config, "usergroups.users.list", { usergroup: "S999" })
    ).rejects.toThrow(SlackApiError);
  });
});
