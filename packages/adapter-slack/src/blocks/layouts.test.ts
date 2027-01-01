import { describe, expect, it } from "vitest";
import {
  cardToSlackBlocks,
  type SlackCardChild,
  type SlackCardElement,
} from "./index";

const text = (content: string): SlackCardChild => ({ type: "text", content });
const section = (children: SlackCardChild[]): SlackCardChild => ({
  type: "section",
  children,
});
const card = (children: SlackCardChild[]): SlackCardElement => ({
  type: "card",
  children,
});

describe("portable Slack layouts", () => {
  it("renders simple columns with stable-client fallbacks", () => {
    const output = cardToSlackBlocks(
      card([
        {
          type: "section",
          layout: "columns",
          children: [section([text("One")]), section([text("Two")])],
        },
      ])
    );
    expect(output).toEqual([
      {
        type: "layout",
        label: "Columns",
        rows: [
          {
            items: [
              {
                block: {
                  type: "section",
                  text: { type: "mrkdwn", text: "One" },
                },
              },
              {
                block: {
                  type: "section",
                  text: { type: "mrkdwn", text: "Two" },
                },
              },
            ],
          },
        ],
        fallback: [
          { type: "section", text: { type: "mrkdwn", text: "One" } },
          { type: "section", text: { type: "mrkdwn", text: "Two" } },
        ],
      },
    ]);
  });

  it("keeps 15 columns in five rows and stacks all 16 on overflow", () => {
    const items = Array.from({ length: 16 }, (_, i) => section([text(`${i}`)]));
    const render = (children: SlackCardChild[]) =>
      cardToSlackBlocks(
        card([{ type: "section", layout: "columns", children }])
      );
    const first = items.slice(0, 15);
    const vertical = cardToSlackBlocks(card(first));
    const rows = Array.from({ length: 5 }, (_, i) => ({
      items: vertical.slice(i * 3, i * 3 + 3).map((block) => ({ block })),
    }));
    expect(render(first)).toMatchObject([
      { type: "layout", rows, fallback: vertical },
    ]);
    expect(render(items)).toEqual(cardToSlackBlocks(card(items)));
  });

  it("falls back when column wrappers exceed the native block budget", () => {
    const columns: SlackCardChild = {
      type: "section",
      layout: "columns",
      children: [section([text("One")]), section([text("Two")])],
    };
    const prefix = Array.from({ length: 48 }, () => text("Prefix"));
    const output = cardToSlackBlocks(card([...prefix, columns]));
    expect(output).toHaveLength(50);
    expect(output.some((block) => block.type === "layout")).toBe(false);
    expect(output.slice(-2)).toMatchObject([
      { text: { text: "One" } },
      { text: { text: "Two" } },
    ]);
  });

  it("keeps complex columns vertical instead of dropping content or controls", () => {
    const children: SlackCardChild[] = [
      section([
        text("Title"),
        {
          type: "actions",
          children: [
            {
              type: "button",
              disabled: true,
              id: "approve",
              label: "Approve",
              value: "project-1",
            },
          ],
        },
      ]),
      section([text("Other")]),
    ];
    const blocks = cardToSlackBlocks(
      card([{ type: "section", layout: "columns", children }])
    );
    expect(blocks).toEqual(cardToSlackBlocks(card(children)));
    expect(blocks[1]).toMatchObject({
      type: "actions",
      elements: [{ action_id: "approve", disabled: true }],
    });
  });

  it("renders eligible carousel cards and preserves action routing", () => {
    const output = cardToSlackBlocks(
      card([
        {
          type: "section",
          layout: "carousel",
          children: [
            section([
              { type: "text", content: "Project", style: "bold" },
              text("Ready to deploy"),
              {
                type: "actions",
                children: [
                  {
                    type: "button",
                    disabled: true,
                    id: "deploy",
                    label: "Deploy",
                    value: "project-1",
                  },
                ],
              },
            ]),
          ],
        },
      ])
    );
    expect(output).toMatchObject([
      {
        type: "carousel",
        elements: [
          {
            type: "card",
            title: { text: "*Project*", type: "mrkdwn" },
            body: { text: "Ready to deploy", type: "mrkdwn" },
            actions: [
              {
                action_id: "deploy",
                disabled: true,
                value: "project-1",
                type: "button",
              },
            ],
          },
        ],
      },
    ]);
  });

  it("renders carousel titles, subtitles, text, and hero images", () => {
    const output = cardToSlackBlocks(
      card([
        {
          type: "section",
          layout: "carousel",
          children: [
            section([
              { type: "text", content: "Project", style: "bold" },
              { type: "text", content: "Release notes", style: "muted" },
              text("Ready to deploy"),
              {
                type: "image",
                url: "https://example.com/hero.png",
                alt: "Release illustration",
              },
            ]),
          ],
        },
      ])
    );
    expect(output).toMatchObject([
      {
        type: "carousel",
        elements: [
          {
            type: "card",
            title: { text: "*Project*" },
            subtitle: { text: "Release notes" },
            body: { text: "Ready to deploy" },
            hero_image: {
              type: "image",
              image_url: "https://example.com/hero.png",
              alt_text: "Release illustration",
            },
          },
        ],
      },
    ]);
  });

  it("falls back for unknown literal JSON layout hints", () => {
    const children = [section([text("One")]), section([text("Two")])];
    const input: SlackCardElement = JSON.parse(
      JSON.stringify(
        card([{ type: "section", layout: "grid" as never, children }])
      )
    );
    expect(cardToSlackBlocks(input)).toEqual(cardToSlackBlocks(card(children)));
  });

  it("falls back for subtitle-only and nested carousel items", () => {
    for (const children of [
      [section([{ type: "text", content: "Only a subtitle", style: "muted" }])],
      [section([section([text("Nested text")])])],
    ]) {
      expect(
        cardToSlackBlocks(
          card([{ type: "section", layout: "carousel", children }])
        )
      ).toEqual(cardToSlackBlocks(card(children)));
    }
  });

  it("falls back for overlong or complex carousel cards", () => {
    for (const children of [
      [section([text("x".repeat(201))])],
      [section([text("One"), text("Two")])],
      Array.from({ length: 11 }, () => section([text("Item")])),
    ]) {
      expect(
        cardToSlackBlocks(
          card([{ type: "section", layout: "carousel", children }])
        )
      ).toEqual(cardToSlackBlocks(card(children)));
    }
  });
});
