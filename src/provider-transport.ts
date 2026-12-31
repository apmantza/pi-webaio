/**
 * The one door to the keyed providers. It owns where a key comes from and how
 * each provider wants it sent, so the clients only describe the request.
 *
 * With a host transport in the call context the machine's own keys
 * (`~/.piwebaio`, environment) are ignored: a host that holds the keys must not
 * have its calls silently billed to whoever owns the machine.
 */
import {
	resolveBraveConfigKey,
	resolveFirecrawlConfigKey,
	resolveParallelConfigKey,
	resolveTinyfishConfigKey,
} from "./config.ts";
import {
	currentContext,
	withCallSignal,
	type ProviderId,
} from "./call-context.ts";

interface ProviderAuth {
	resolveKey: () => string | null;
	header: (key: string) => Record<string, string>;
}

const PROVIDERS: Record<ProviderId, ProviderAuth> = {
	tinyfish: {
		resolveKey: resolveTinyfishConfigKey,
		header: (key) => ({ "X-API-Key": key }),
	},
	firecrawl: {
		resolveKey: resolveFirecrawlConfigKey,
		header: (key) => ({ Authorization: `Bearer ${key}` }),
	},
	parallel: {
		resolveKey: resolveParallelConfigKey,
		header: (key) => ({ "x-api-key": key }),
	},
	brave: {
		resolveKey: resolveBraveConfigKey,
		header: (key) => ({ "X-Subscription-Token": key }),
	},
};

/** True when a call to this provider would be made with a key. */
export function providerAvailable(
	provider: ProviderId,
	overrideKey?: string,
): boolean {
	if (overrideKey !== undefined) return overrideKey !== "";
	const { providers } = currentContext();
	return providers
		? providers.has(provider)
		: Boolean(PROVIDERS[provider].resolveKey());
}

/** Statuses for which the platform refuses to build a Response with a body. */
const BODILESS = new Set([204, 205, 304]);

/**
 * Send one provider request, with the key when there is one. FireCrawl also
 * answers without a key, so a missing key is not an error here; clients that
 * need one check `providerAvailable` first.
 */
export async function providerFetch(
	provider: ProviderId,
	url: string,
	init: {
		method?: "GET" | "POST";
		headers?: Record<string, string>;
		body?: string;
	} = {},
	overrideKey?: string,
): Promise<Response> {
	const { providers } = currentContext();
	const signal = withCallSignal();
	const { method = "GET", headers = {}, body } = init;

	if (!overrideKey && providers?.has(provider)) {
		const reply = await providers.fetch(provider, {
			url,
			method,
			headers: { ...headers },
			...(body !== undefined ? { body } : {}),
			...(signal ? { signal } : {}),
		});
		return new Response(
			BODILESS.has(reply.status) ? null : (reply.body as BodyInit),
			{ status: reply.status, headers: reply.headers ?? {} },
		);
	}

	const key =
		overrideKey ?? (providers ? null : PROVIDERS[provider].resolveKey());
	return fetch(url, {
		...(method === "GET" ? {} : { method }),
		headers: { ...(key ? PROVIDERS[provider].header(key) : {}), ...headers },
		...(body !== undefined ? { body } : {}),
		...(signal ? { signal } : {}),
	});
}
