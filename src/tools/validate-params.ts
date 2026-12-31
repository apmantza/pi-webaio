/**
 * Checks a call's arguments against the tool's own schema, as pi does before it
 * runs a tool. The SDK, the MCP server and the CLI have no host that does it.
 */
import { Ajv, type ErrorObject } from "ajv";
import { TOOL_METADATA } from "./lazy.ts";
import type { ToolName } from "./output-schemas.ts";
import { InvalidArgumentsError } from "./tool-result.ts";

/** Ajv's own type claims to narrow what it checks, which a refusal here does not. */
type Validator = { (value: unknown): boolean; errors?: ErrorObject[] | null };

const strict = new Ajv({ strict: false, allErrors: true, verbose: true });
const lenient = new Ajv({ strict: false, allErrors: true, coerceTypes: "array" });
const compiled = new Map<string, { strict: Validator; lenient: Validator }>();

function validatorsOf(name: ToolName) {
	let found = compiled.get(name);
	if (!found) {
		const schema = TOOL_METADATA[name]!.parameters;
		found = { strict: strict.compile(schema), lenient: lenient.compile(schema) };
		compiled.set(name, found);
	}
	return found;
}

/**
 * The arguments, ready for the tool. A model that writes `"5"` for a number means
 * 5, so an argument that does not fit is converted once before it is refused. One
 * that fits is never touched: converting `prefetch: 1` would make it `true`.
 * `null` means "not given", and so does `""` where it does not fit. Inside a value
 * `null` is refused: converted, a route's `null` pattern would match every page.
 */
export function validParams(name: ToolName, params: object): object {
	const given: Record<string, unknown> = Object.fromEntries(
		Object.entries(params).filter(([, value]) => value !== null),
	);
	const validators = validatorsOf(name);
	if (validators.strict(given)) return given;
	const converted = structuredClone(given);
	validators.lenient(converted);
	const fixed = { ...given };
	for (const { instancePath, data } of validators.strict.errors ?? []) {
		if (data === null) break;
		const key = instancePath.split("/")[1];
		if (!key) continue;
		if (given[key] === "") delete fixed[key];
		else fixed[key] = converted[key];
	}
	if (validators.strict(fixed)) return fixed;
	const problems = (validators.strict.errors ?? []).map(
		({ instancePath, message, params: detail }) =>
			`${instancePath.slice(1) || "arguments"} ${message}${
				Array.isArray(detail.allowedValues) ? `: ${detail.allowedValues.join(", ")}` : ""
			}`,
	);
	throw new InvalidArgumentsError(
		`Invalid arguments for ${name}: ${[...new Set(problems)].join("; ")}`,
	);
}
