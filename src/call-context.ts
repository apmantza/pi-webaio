/**
 * What one tool call carries with it through every layer below it: the
 * caller's abort signal, the host's provider transport, and the host's policy.
 *
 * It travels in an AsyncLocalStorage because the layers that must honour it
 * (retry loops, browser launches, provider clients, the Chrome bridge) sit many
 * calls below the tool handler, are shared by all eight tools, and are also
 * used outside any call. Outside a call every reader sees an empty context, so
 * behaviour is what it was before hosts could set one.
 */
import { AsyncLocalStorage } from "node:async_hooks";

export type ProviderId = "tinyfish" | "firecrawl" | "parallel" | "brave";

export interface ProviderRequest {
	url: string;
	method: "GET" | "POST";
	/** Never carries a credential: the transport adds its own. */
	headers: Record<string, string>;
	body?: string;
	signal?: AbortSignal;
}

export interface ProviderResponse {
	status: number;
	headers?: Record<string, string>;
	body: string | Uint8Array;
}

/**
 * Host-owned access to the keyed search and fetch providers. A host that keeps
 * the keys itself passes one of these; pi-webaio then sends it the request
 * without a credential and never sees the key.
 */
export interface ProviderTransport {
	/** Whether the host holds a key for this provider. */
	has(provider: ProviderId): boolean;
	fetch(
		provider: ProviderId,
		request: ProviderRequest,
	): Promise<ProviderResponse>;
}

/** Limits a host sets on one call. An absent field allows what it allows today. */
export interface CallPolicy {
	/** `false` refuses `bypass` and `bypassStrategies`. */
	paywallBypass?: boolean;
	/**
	 * `false` never starts or attaches to the search Chrome (Google, Reddit and
	 * AI-summary lanes). Playwright page rendering is governed by `mode`.
	 */
	chrome?: boolean;
	/**
	 * `false` reads GitHub without the login of whoever owns this machine: no
	 * token, no `gh`, no stored git credentials. Pages stored earlier with
	 * that login stay in the cache.
	 */
	githubLogin?: boolean;
}

export interface CallContext {
	signal?: AbortSignal;
	providers?: ProviderTransport;
	policy?: CallPolicy;
	/** The directory a relative path of the caller starts from. */
	cwd?: string;
}

const storage = new AsyncLocalStorage<CallContext>();
const EMPTY: CallContext = Object.freeze({});

export function currentContext(): CallContext {
	return storage.getStore() ?? EMPTY;
}

/** Whether this runs in a tool call, or in work that one started. */
export function insideCall(): boolean {
	return storage.getStore() !== undefined;
}

/** Run `fn` with `context` laid over the surrounding one. */
export function runInCallContext<T>(context: CallContext, fn: () => T): T {
	const merged: CallContext = { ...currentContext() };
	if (context.signal) merged.signal = context.signal;
	if (context.providers) merged.providers = context.providers;
	if (context.cwd) merged.cwd = context.cwd;
	if (context.policy) merged.policy = { ...merged.policy, ...context.policy };
	return storage.run(merged, fn);
}

/** Run work that outlives the call or is shared with others without its signal. */
export function runDetached<T>(fn: () => T): T {
	const { signal: _signal, ...rest } = currentContext();
	return storage.run(rest, fn);
}

/** Where relative paths of the current call start: the session's directory, else the program's. */
export function callCwd(): string {
	return currentContext().cwd ?? process.cwd();
}

export function callAborted(): boolean {
	return currentContext().signal?.aborted === true;
}

/** One error shape for a cancelled call, whatever reason the signal carries. */
export class CallAbortedError extends Error {
	readonly code = "ABORT_ERR";
	constructor() {
		super("The call was aborted.");
		this.name = "AbortError";
	}
}

export function throwIfAborted(): void {
	if (callAborted()) throw new CallAbortedError();
}

/** Resolve after `ms`, or reject as soon as the current call is cancelled. */
export function abortableDelay(ms: number): Promise<void> {
	const { signal } = currentContext();
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(new CallAbortedError());
			return;
		}
		const onAbort = () => {
			clearTimeout(timer);
			reject(new CallAbortedError());
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

/**
 * Settle with `work`, or reject as soon as the current call is cancelled. For
 * work that cannot be stopped itself: the caller is released, `work` finishes
 * unobserved.
 */
export function raceAbort<T>(work: Promise<T>): Promise<T> {
	const { signal } = currentContext();
	if (!signal) return work;
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => reject(new CallAbortedError());
		if (signal.aborted) {
			work.catch(() => {});
			onAbort();
			return;
		}
		signal.addEventListener("abort", onAbort, { once: true });
		work.then(resolve, reject).finally(() =>
			signal.removeEventListener("abort", onAbort),
		);
	});
}

/** The call's signal joined with a request's own deadline. */
export function withCallSignal(own?: AbortSignal): AbortSignal | undefined {
	const { signal } = currentContext();
	if (!signal) return own;
	return own ? AbortSignal.any([signal, own]) : signal;
}

export function chromeAllowed(): boolean {
	return currentContext().policy?.chrome !== false;
}

/** The refusal at the two seams that start or attach to the search Chrome. */
export function requireChromeAllowed(): void {
	if (!chromeAllowed()) {
		throw new Error("Chrome use is turned off by the host for this call.");
	}
}

export function githubLoginAllowed(): boolean {
	return currentContext().policy?.githubLogin !== false;
}

export function paywallBypassAllowed(): boolean {
	return currentContext().policy?.paywallBypass !== false;
}
