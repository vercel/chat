import { type EmojiValue, emoji, getEmoji } from "chat";
import { describe, expect, it } from "vitest";
import { fromLinearEmoji, hasKnownLinearName, toLinearEmoji } from "./emoji";

describe("toLinearEmoji", () => {
  it.each<[string, (EmojiValue | string)[]]>([
    [
      "+1",
      [
        emoji.thumbs_up,
        ":thumbs_up:",
        "thumbs_up",
        "thumbsup",
        "+1",
        ":+1:",
        "👍",
        "👍🏽",
      ],
    ],
    ["-1", ["thumbs_down", "thumbsdown", "👎"]],
    ["heart", [emoji.heart, "heart", "❤️", "❤"]],
    ["tada", ["hooray", "party", "tada", "🎉"]],
    ["smile", ["laugh", "smile", "😄"]],
    ["blush", ["blush", "😊"]],
    ["face_palm", ["facepalm", "face_palm", "🤦", "🤦🏽"]],
    ["face_with_rolling_eyes", ["rolling_eyes", "🙄"]],
    ["white_check_mark", ["check", "✅"]],
    ["heavy_check_mark", ["✔️"]],
    ["partying_face", ["🥳"]],
    ["heavy_multiplication_x", ["✖️"]],
    ["hourglass_flowing_sand", ["⏳"]],
    ["loudspeaker", ["📢"]],
    ["e-mail", ["📧"]],
    ["fire", ["fire", "🔥"]],
    ["rocket", ["rocket", "🚀"]],
    ["eyes", ["eyes", "👀"]],
    ["warning", ["warning", "⚠️"]],
    ["sparkles", ["sparkles", "✨"]],
    ["wave", ["wave", "👋"]],
    ["raised_hands", ["raised_hands", "🙌"]],
    ["confused", ["confused", "😕"]],
    ["cry", [":cry:", "sad", "😢"]],
    ["sob", ["cry", "😭"]],
    ["laugh", [":laugh:"]],
    ["Custom_X", ["Custom_X", ":Custom_X:"]],
    ["🦩", ["🦩"]],
    ["👩🏽‍💻", ["👩🏽‍💻"]],
  ])("sends %s", (name, inputs) => {
    expect(inputs.map(toLinearEmoji)).toEqual(inputs.map(() => name));
  });
});

describe("fromLinearEmoji", () => {
  it.each<[EmojiValue, string[]]>([
    [emoji.thumbs_up, ["+1", "👍"]],
    [emoji.heart, ["heart", "❤️"]],
    [emoji.party, ["tada", "🎉", "partying_face"]],
    [emoji.smile, ["smile", "blush", "😊"]],
    [emoji.laugh, ["joy", "😂"]],
    [emoji.sad, ["cry", "😢"]],
    [emoji.cry, ["sob", "😭"]],
    [emoji.point_up, ["point_up_2", "👆"]],
    [emoji.calendar, ["date", "📅"]],
    [emoji.facepalm, ["face_palm", "🤦"]],
    [emoji.rolling_eyes, ["face_with_rolling_eyes", "🙄"]],
    [emoji.check, ["white_check_mark", "heavy_check_mark"]],
    [getEmoji("Custom_X"), ["Custom_X"]],
    [getEmoji("🦩"), ["🦩"]],
  ])("reads %j", (expected, names) => {
    for (const name of names) {
      expect(fromLinearEmoji(name)).toBe(expected);
    }
  });
});

it.each([
  ["🦩", false],
  [":🦩:", false],
  ["poop", false],
  ["Custom_X", false],
  [":Custom_X:", false],
  [":poop:", false],
  [":facepalm:", false],
  ["facepalm", true],
  ["+1", true],
  ["laugh", true],
  ["😂", true],
])("hasKnownLinearName(%s) is %s", (name, expected) => {
  expect(hasKnownLinearName(name)).toBe(expected);
});
