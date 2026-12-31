// The web tools on the server: their settings, the keys in the vault, and the requests that need a key. A key never
// leaves this process except to its own service.

import { type Ctx, defineFacet, forbidden, invalid, map, nul, obj, type PiRoamPrincipal, str, union } from "@earendil-works/pi-roam/v1";
import { thingServer } from "@earendil-works/pi-roam/v1/server";
import { Secrets, withSecret } from "@earendil-works/pi-roam/v1/server/secrets";
import {
	changed,
	DEFAULT_OPTIONS,
	Disabled,
	inOrder,
	Options,
	PROVIDERS,
	type Provider,
	SWITCHES,
	type Switch,
	switched,
	WebToolsKind,
} from "./contract.ts";
import { messages } from "./messages.ts";
import { webaioPlugin } from "./plugin.ts";

/** Where each service's key may go, and the header it goes in. */
const SERVICES: Readonly<
	Record<Provider, { readonly origins: readonly string[]; readonly header: (key: string) => [string, string] }>
> = {
	brave: { origins: ["https://api.search.brave.com"], header: (key) => ["x-subscription-token", key] },
	tinyfish: {
		origins: ["https://api.search.tinyfish.ai", "https://api.fetch.tinyfish.ai"],
		header: (key) => ["x-api-key", key],
	},
	firecrawl: { origins: ["https://api.firecrawl.dev"], header: (key) => ["authorization", `Bearer ${key}`] },
	parallel: { origins: ["https://api.parallel.ai"], header: (key) => ["x-api-key", key] },
};

/** The most of a service's answer passed on, in bytes. */
const MAX_REPLY = 8 * 1024 * 1024;
const REPLY_HEADERS = ["content-type", "retry-after"] as const;

const Tokens = map(union([str(), nul()]));

const Settings = webaioPlugin.thingValue(WebToolsKind, "settings", {
	version: 1,
	schema: obj({ disabled: Disabled, options: Options, tokens: Tokens }),
	empty: { disabled: [], options: DEFAULT_OPTIONS, tokens: {} },
});

const savedIn = (tokens: Readonly<Record<string, string | null>>): Provider[] =>
	PROVIDERS.filter((provider) => typeof tokens[provider] === "string");

/** `response`'s body as text; refused past `MAX_REPLY`. */
async function textOf(response: Response, provider: Provider): Promise<string> {
	if (response.body === null) return "";
	const parts: Uint8Array[] = [];
	let size = 0;
	for await (const part of response.body) {
		size += part.byteLength;
		if (size > MAX_REPLY) throw invalid("args", `webaio: ${provider} answered more than ${MAX_REPLY} bytes`);
		parts.push(part);
	}
	return Buffer.concat(parts).toString("utf8");
}

export default defineFacet((host) => {
	thingServer(host, WebToolsKind, {
		values: [Settings],
		implement: ({ thing, self }) => {
			const settings = Settings.at(self, thing);

			/** Saves `token` (or none) for `provider` and drops the key it replaces. */
			const replaceToken = async (
				provider: Provider,
				token: string | null,
				ctx: Ctx<PiRoamPrincipal>,
			): Promise<Provider[]> => {
				let before: string | null | undefined;
				let keys: Provider[] = [];
				await settings.update((current) => {
					before = current.tokens[provider];
					const tokens = { ...current.tokens, [provider]: token };
					keys = savedIn(tokens);
					return { ...current, tokens };
				}, ctx);
				if (typeof before === "string") {
					const secrets = await ctx.get(Secrets, {});
					await secrets.remove({ thing, token: before }, ctx).catch(() => {});
				}
				return keys;
			};

			return {
				disabled: () => self.derive([settings.value], ([now]) => now.disabled),
				options: () => self.derive([settings.value], ([now]) => now.options),
				keys: () => self.derive([settings.value], ([now]) => savedIn(now.tokens)),
				switchTool: async ({ tool, on }, ctx) => {
					let disabled: Switch[] = [];
					await settings.update((current) => {
						disabled = switched(current.disabled, tool, on);
						return { ...current, disabled };
					}, ctx);
					return disabled;
				},
				configure: async (changes, ctx) => {
					let options = DEFAULT_OPTIONS;
					await settings.update((current) => {
						options = changed(current.options, changes);
						return { ...current, options };
					}, ctx);
					return options;
				},
				setKey: async ({ provider, key }, ctx) => {
					const trimmed = key.trim();
					// A header value: anything else would only fail later, inside a tool call.
					if (!/^[\x21-\x7e]+$/.test(trimmed)) {
						throw invalid("args", "webaio: not a key", { message: messages.message("badKey") });
					}
					const secrets = await ctx.get(Secrets, {});
					const value = new TextEncoder().encode(trimmed);
					let token: string;
					try {
						token = await secrets.put({ thing, value }, ctx);
					} finally {
						value.fill(0);
					}
					try {
						return await replaceToken(provider, token, ctx);
					} catch (error) {
						if (settings.value.value.tokens[provider] !== token) {
							await secrets.remove({ thing, token }, ctx).catch(() => {});
						}
						throw error;
					}
				},
				clearKey: ({ provider }, ctx) => replaceToken(provider, null, ctx),
				send: async ({ provider, url, method, headers, body }, ctx) => {
					const service = SERVICES[provider];
					if (!URL.canParse(url) || !service.origins.includes(new URL(url).origin)) {
						throw forbidden(`webaio: a ${provider} key is not sent to this address`);
					}
					const token = settings.value.value.tokens[provider];
					if (typeof token !== "string") throw forbidden(`webaio: no ${provider} key is saved here`);
					const secrets = await ctx.get(Secrets, {});
					const key = await withSecret(secrets, { thing, token }, (bytes) => new TextDecoder().decode(bytes), ctx);
					const sent = new Headers(headers);
					sent.set(...service.header(key));
					const response = await fetch(url, {
						method,
						headers: sent,
						// A redirect would take the key along to an address nobody checked.
						redirect: "error",
						...(body === undefined ? {} : { body }),
						...(ctx.abortSignal === undefined ? {} : { signal: ctx.abortSignal }),
					});
					return {
						status: response.status,
						headers: Object.fromEntries(
							REPLY_HEADERS.flatMap((name) => {
								const value = response.headers.get(name);
								return value === null ? [] : [[name, value]];
							}),
						),
						body: await textOf(response, provider),
					};
				},
			};
		},
		making: async ({ thing, input: { disabled, ...changes } }, ctx) => {
			await Settings.start(
				thing,
				{ disabled: inOrder(disabled, SWITCHES), options: changed(DEFAULT_OPTIONS, changes), tokens: {} },
				ctx,
			);
		},
	});
});
