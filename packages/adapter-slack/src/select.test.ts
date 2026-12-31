import { Actions, Card, Modal, Select, SelectOption } from "chat";
import { describe, expect, it } from "vitest";
import { cardToSlackBlocks, inputRequestToSlackBlocks } from "./blocks";
import { cardToBlockKit } from "./cards";
import { modalToSlackView } from "./modals";

describe("static select search", () => {
  it.each([10, 11])("renders menus with %i options", (count) => {
    const options = Array.from({ length: count }, (_, i) =>
      SelectOption({ label: `Item ${i}`, value: String(i) })
    );
    const select = Select({ id: "item", label: "Item", options });
    const [card] = cardToBlockKit(Card({ children: [Actions([select])] }));
    const [block] = cardToSlackBlocks({
      type: "card",
      children: [{ type: "actions", children: [select] }],
    });
    const view = modalToSlackView(
      Modal({ callbackId: "pick", title: "Pick", children: [select] })
    );
    const [, input] = inputRequestToSlackBlocks({
      requestId: "item",
      prompt: "Pick",
      display: "select",
      options: options.map(({ label, value }) => ({ label, id: value })),
    });

    for (const [surface, menu] of Object.entries({
      card: (card.elements as unknown[])[0],
      block: (block.elements as unknown[])[0],
      modal: view.blocks[0].element,
      input: (input.elements as unknown[])[0],
    })) {
      expect(menu, surface).toMatchObject({ type: "static_select" });
      expect(menu, surface).toHaveProperty("options.length", count);
      if (count === 11) {
        expect(menu, surface).toHaveProperty("show_search_input", true);
      } else {
        expect(menu, surface).not.toHaveProperty("show_search_input");
      }
    }
  });
});
