// The web tools' settings on the page, for people of two roles. A key typed there is never shown again.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type ComponentPage, componentPage } from "@earendil-works/pi-roam/v1/testing/component";
import { ThingPart } from "@earendil-works/pi-roam/v1/web";
import { waitFor } from "@testing-library/dom";
import { WebToolsKind } from "../contract.ts";

const calls = (page: ComponentPage, method: string) =>
	page.calls.log.filter((call) => call.method === method).map(({ args }) => args[0]);

async function open(as: "editor" | "viewer") {
	const page = await componentPage({ as });
	const thing = await page.make(WebToolsKind, { name: "Web", input: { disabled: ["map"] } });
	page.render(<ThingPart part="Settings" readOnly={false} thing={thing} workspace={page.team} />);
	return page;
}

describe("the web tools' settings", () => {
	it("switch one tool and one option", async () => {
		const page = await open("editor");
		const map = await page.screen.findByRole("switch", { name: /Map sites/ });
		assert.equal(map.getAttribute("aria-checked"), "false");
		await page.user.click(map);
		await waitFor(() => assert.equal(map.getAttribute("aria-checked"), "true"));
		await page.user.click(page.screen.getByRole("switch", { name: /Paywall bypass/ }));
		await page.loaded();
		assert.deepEqual(calls(page, "switchTool"), [{ tool: "map", on: true }]);
		assert.deepEqual(calls(page, "configure"), [{ paywallBypass: true }]);
	});

	it("save a key, clear its field and remove it again", async () => {
		const page = await open("editor");
		const field = await page.screen.findByLabelText<HTMLInputElement>("New Brave Search key");
		assert.equal(field.type, "password");
		await page.user.click(field);
		await page.user.keyboard("key-4711");
		await page.user.click(await page.screen.findByRole("button", { name: "Save" }));
		await page.screen.findByText("Saved");
		await page.loaded();
		assert.equal(field.value, "");
		assert.equal(document.body.innerHTML.includes("key-4711"), false);
		await page.user.click(page.screen.getByRole("button", { name: "Remove" }));
		await waitFor(() => assert.equal(page.screen.queryByText("Saved"), null));
	});

	it("show a viewer the state, and nothing to change it with", async () => {
		const page = await open("viewer");
		await page.screen.findByText("Brave Search");
		assert.equal(page.screen.queryByLabelText("New Brave Search key"), null);
		for (const one of page.screen.queryAllByRole("switch")) {
			assert.ok(one.matches(":disabled, [aria-disabled=true]"), one.outerHTML);
		}
	});
});
