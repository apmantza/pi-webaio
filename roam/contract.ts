// What the web tools' settings are, who may change them, and the server's keyed requests.

import {
	admin,
	arr,
	bool,
	editor,
	type IdOf,
	int,
	map,
	method,
	obj,
	oneOf,
	opt,
	type Static,
	str,
	viewer,
} from "@earendil-works/pi-roam/v1";
import { AgentTools, MANAGE } from "@earendil-works/pi-roam/v1/harness";
import { messages } from "./messages.ts";
import { webaioPlugin } from "./plugin.ts";

export { messages } from "./messages.ts";

export const TOOLS = ["search", "fetch", "content", "result", "map", "pull", "query", "research"] as const;
export type Tool = (typeof TOOLS)[number];

export const SWITCHES = [...TOOLS, MANAGE] as const;
export const Switch = oneOf(...SWITCHES);
export type Switch = (typeof SWITCHES)[number];
export const Disabled = arr(Switch);

/** The search and fetch services that take a key. All are optional. */
export const PROVIDERS = ["brave", "tinyfish", "firecrawl", "parallel"] as const;
export const Provider = oneOf(...PROVIDERS);
export type Provider = (typeof PROVIDERS)[number];

/** What a person or an agent may set besides the switches. */
export const Options = obj({
	/** Search results when a call names no number. */
	results: int({ min: 1, max: 20 }),
	/** Google and Reddit search through Chrome on the server's machine. */
	chrome: bool(),
	paywallBypass: bool(),
});
export type Options = Static<typeof Options>;

export const DEFAULT_OPTIONS: Options = { results: 8, chrome: true, paywallBypass: false };

export const OPTION_CHANGES = {
	results: opt(int({ min: 1, max: 20 })),
	chrome: opt(bool()),
	paywallBypass: opt(bool()),
};

/** One request to a keyed service, without the key. */
export const SendArgs = obj({
	provider: Provider,
	url: str({ max: 8192 }),
	method: oneOf("GET", "POST"),
	headers: map(str()),
	body: opt(str()),
});
export const SendReply = obj({ status: int(), headers: map(str()), body: str() });

/**
 * The web tools of a workspace and what is below it. The nearest one's settings apply. A key missing there is taken
 * from the next one above that has it.
 */
export const WebToolsKind = webaioPlugin.thing("tools", {
	implements: AgentTools,
	version: 1,
	make: { atLeast: { people: editor, agents: admin } },
	override: true,
	state: { disabled: Disabled, options: Options, keys: arr(Provider) },
	methods: {
		switchTool: method(obj({ tool: Switch, on: bool() }), Disabled),
		configure: method(obj(OPTION_CHANGES), Options),
		setKey: method(obj({ provider: Provider, key: str({ min: 1, max: 512 }) }), arr(Provider)),
		clearKey: method(obj({ provider: Provider }), arr(Provider)),
		send: method(SendArgs, SendReply),
	},
	ticks: {
		read: { label: messages.message("tickRead"), gives: ["disabled", "options", "keys"], atLeast: viewer },
		use: { label: messages.message("tickUse"), for: "agents", gives: ["read", "send"], atLeast: viewer },
		edit: {
			label: messages.message("tickEdit"),
			gives: ["read", "switchTool", "configure"],
			atLeast: { people: editor, agents: admin },
		},
		credentials: {
			label: messages.message("tickCredentials"),
			for: "people",
			gives: ["read", "setKey", "clearKey"],
			atLeast: editor,
		},
	},
	input: obj({ disabled: Disabled, ...OPTION_CHANGES }),
	seed: { name: "Web tools", input: { disabled: [] } },
});

export type WebToolsId = IdOf<typeof WebToolsKind>;
export const WebToolsId = str<WebToolsId>();

/** `names`, each once, in the kind's order. */
export function inOrder<T extends string>(names: readonly T[], order: readonly T[]): T[] {
	return order.filter((name) => names.includes(name));
}

/** `disabled` with `tool` switched `on` or off. */
export function switched(disabled: readonly Switch[], tool: Switch, on: boolean): Switch[] {
	return inOrder(on ? disabled.filter((name) => name !== tool) : [...disabled, tool], SWITCHES);
}

/** `options` with the changes that were given. */
export function changed(options: Options, changes: { [K in keyof Options]?: Options[K] | undefined }): Options {
	return {
		results: changes.results ?? options.results,
		chrome: changes.chrome ?? options.chrome,
		paywallBypass: changes.paywallBypass ?? options.paywallBypass,
	};
}
