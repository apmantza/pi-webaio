// The web tools on the page: their settings, the form that makes them, and their cards in the transcript.

import { Button, Stack } from "@earendil-works/elanor-react";
import { agentTool, defineFacet, type ThingId, Translations } from "@earendil-works/pi-roam/v1";
import { MANAGE } from "@earendil-works/pi-roam/v1/harness";
import {
	CheckRow,
	ErrorLine,
	InputRow,
	type MakeProps,
	RowHeading,
	RowList,
	RowNote,
	SearchIcon,
	SwitchRow,
	type ThingSettingsProps,
	thingPage,
	useAction,
	useMakeState,
	useMessages,
	useOverriddenStart,
	useWatch,
	ValueRow,
} from "@earendil-works/pi-roam/v1/web";
import { LimitRow, ManageRow } from "@earendil-works/pi-roam/v1/web/harness";
import { type CardCall, type Label, type ToolCall, type ToolCard, toolCard } from "@earendil-works/pi-roam/v1/web/transcript";
import { useState } from "react";
import {
	changed,
	DEFAULT_OPTIONS,
	type Options,
	PROVIDERS,
	type Provider,
	type Switch,
	switched,
	TOOLS,
	type Tool,
	WebToolsKind,
} from "./contract.ts";
import { messages } from "./messages.ts";

const RESULT_PRESETS = [3, 5, 8, 10, 20] as const;
const READ = ["disabled", "options"] as const;
/** The options that are on or off; each has a message of its name and one of its name with `Line`. */
const TOGGLES = ["chrome", "paywallBypass"] as const;
/** The services' own names, the same in every language. */
const SERVICE_NAMES: Readonly<Record<Provider, string>> = {
	brave: "Brave Search",
	tinyfish: "TinyFish",
	firecrawl: "Firecrawl",
	parallel: "Parallel",
};

type Fields = { readonly disabled: Switch[]; readonly options: Options };
/** What a make takes. */
type Input = Options & { readonly disabled: Switch[] };
const FIRST: Fields = { disabled: [], options: DEFAULT_OPTIONS };

/** The rows both the settings and the make form show: a switch a tool, then the options. */
function Rows({
	fields: { disabled, options },
	onSwitch,
	onOptions,
	row: Row,
	pending,
}: {
	readonly fields: Fields;
	readonly onSwitch: ((tool: Switch, on: boolean) => void) | undefined;
	readonly onOptions: ((changes: Partial<Options>) => void) | undefined;
	readonly row: typeof SwitchRow | typeof CheckRow;
	readonly pending: boolean;
}) {
	const { t } = useMessages(messages);
	return (
		<>
			<RowNote>{t("toolsNote")}</RowNote>
			<RowList>
				{TOOLS.map((tool) => (
					<Row
						checked={!disabled.includes(tool)}
						description={t(`${tool}Line`)}
						key={tool}
						label={t(tool)}
						onChange={onSwitch && ((on: boolean) => onSwitch(tool, on))}
					/>
				))}
				<ManageRow off={disabled} onSwitch={onSwitch && ((on) => onSwitch(MANAGE, on))} row={Row} />
			</RowList>
			<RowHeading>{t("optionsHeading")}</RowHeading>
			<RowList>
				<LimitRow
					format={(count) => t("resultsCount", count)}
					label={t("resultsLabel")}
					onPick={onOptions && ((results) => onOptions({ results }))}
					pending={pending}
					presets={RESULT_PRESETS}
					value={options.results}
				/>
				{TOGGLES.map((name) => (
					<Row
						checked={options[name]}
						description={t(`${name}Line`)}
						key={name}
						label={t(name)}
						onChange={onOptions && ((on: boolean) => onOptions({ [name]: on }))}
					/>
				))}
			</RowList>
		</>
	);
}

function Make({ overrides, ...props }: MakeProps<Input>) {
	return overrides === undefined ? <MakeForm {...props} start={FIRST} /> : <MakeOver {...props} thing={overrides} />;
}

/** The form over settings that apply already: it starts as they are. */
function MakeOver({ thing, ...props }: MakeProps<Input> & { readonly thing: ThingId }) {
	const { start } = useOverriddenStart(
		WebToolsKind,
		props.workspace,
		thing,
		READ,
		({ disabled, options }): Fields => ({ disabled: [...disabled], options }),
		FIRST,
	);
	return start === undefined ? null : <MakeForm {...props} start={start} />;
}

function MakeForm({ blocked, onState, start }: MakeProps<Input> & { readonly start: Fields }) {
	const [fields, setFields] = useState(start);
	useMakeState(onState, () => ({ kind: "ready", input: { disabled: fields.disabled, ...fields.options } }), [fields]);
	return (
		<Stack gap="xxSmall">
			<Rows
				fields={fields}
				onOptions={
					blocked ? undefined : (changes) => setFields((now) => ({ ...now, options: changed(now.options, changes) }))
				}
				onSwitch={
					blocked
						? undefined
						: (tool, on) => setFields((now) => ({ ...now, disabled: switched(now.disabled, tool, on) }))
				}
				pending={blocked}
				row={CheckRow}
			/>
		</Stack>
	);
}

type SettingsProps = ThingSettingsProps<typeof WebToolsKind>;

function Settings(props: SettingsProps) {
	// A half-typed key must not follow the reader to another workspace's settings.
	return <SettingsBody {...props} key={props.thing} />;
}

function SettingsBody({ held, readOnly }: SettingsProps) {
	const { t } = useMessages(messages);
	const disabled = useWatch(held.can.read?.disabled);
	const options = useWatch(held.can.read?.options);
	const keys = useWatch(held.can.read?.keys);
	const switching = useAction(held);
	const configuring = useAction(held);
	const edit = readOnly ? undefined : held.can.edit;
	const credentials = readOnly ? undefined : held.can.credentials;
	if (disabled === undefined || options === undefined || keys === undefined) return null;
	return (
		<Stack data-webaio-settings gap="xxSmall">
			<Rows
				fields={{ disabled: [...disabled], options }}
				onOptions={
					edit === undefined || configuring.pending
						? undefined
						: (changes) => void configuring.run((ctx) => edit.configure(changes, ctx))
				}
				onSwitch={
					edit === undefined || switching.pending
						? undefined
						: (tool, on) => void switching.run((ctx) => edit.switchTool({ tool, on }, ctx))
				}
				pending={configuring.pending}
				row={SwitchRow}
			/>
			<ErrorLine text={switching.error ?? configuring.error} />
			<RowHeading>{t("keysHeading")}</RowHeading>
			<RowNote>{t("keysNote")}</RowNote>
			{PROVIDERS.map((provider) => (
				<ServiceKey
					credentials={credentials}
					held={held}
					key={provider}
					provider={provider}
					saved={keys.includes(provider)}
				/>
			))}
		</Stack>
	);
}

function ServiceKey({
	held,
	credentials,
	provider,
	saved,
}: {
	readonly held: SettingsProps["held"];
	readonly credentials: SettingsProps["held"]["can"]["credentials"];
	readonly provider: Provider;
	readonly saved: boolean;
}) {
	const { t } = useMessages(messages);
	const [key, setKey] = useState("");
	const action = useAction(held);
	const save = async () => {
		if (credentials === undefined || key.trim() === "") return;
		const done = await action.run((ctx) => credentials.setKey({ provider, key }, ctx));
		if (done.kind === "done") setKey("");
	};
	return (
		<div data-webaio-key={provider}>
			<RowList>
				<ValueRow label={SERVICE_NAMES[provider]} value={t(saved ? "keySaved" : "keyMissing")} />
				{credentials === undefined ? null : (
					<InputRow
						label={t("keyNew", SERVICE_NAMES[provider])}
						onChange={setKey}
						onSubmit={() => void save()}
						secret
						value={key}
					/>
				)}
			</RowList>
			{credentials === undefined ? null : (
				<Stack direction="row" gap="xSmall">
					{key.trim() === "" ? null : (
						<Button onClick={() => void save()} pending={action.pending}>
							{t("keySave")}
						</Button>
					)}
					{saved ? (
						<Button
							hierarchy="secondary"
							onClick={() => void action.run((ctx) => credentials.clearKey({ provider }, ctx))}
							pending={action.pending}
						>
							{t("keyRemove")}
						</Button>
					) : null}
				</Stack>
			)}
			<ErrorLine text={action.error} />
		</div>
	);
}

/** Each tool's card: its icon, its words done and running, what it counts, and its part of a run's summary. */
const CARDS = {
	search: { kind: "search", done: "cardSearched", running: "cardSearching", count: "countResults", sum: "sumSearch" },
	fetch: { kind: "read", done: "cardFetched", running: "cardFetching", count: "countPages", sum: "sumFetch" },
	content: { kind: "read", done: "cardContent", running: "cardContenting", count: undefined, sum: "sumContent" },
	result: { kind: "read", done: "cardResult", running: "cardResulting", count: undefined, sum: "sumResult" },
	map: { kind: "search", done: "cardMapped", running: "cardMapping", count: "countPages", sum: "sumMap" },
	pull: { kind: "file", done: "cardPulled", running: "cardPulling", count: "countPages", sum: "sumPull" },
	query: { kind: "search", done: "cardQueried", running: "cardQuerying", count: "countPassages", sum: "sumQuery" },
	research: { kind: "agent", done: "cardResearched", running: "cardResearching", count: "countSources", sum: "sumResearch" },
} as const satisfies Record<Tool, { kind: Label["kind"]; done: string; running: string; count: string | undefined; sum: string }>;

/** The arguments that say what a call is about, for one that has no subject yet. */
const ABOUT = ["query", "question", "url", "urls", "id"] as const;

/** What a call is about: its subject's, else its arguments' (the model's words: a trust boundary). */
function aboutOf({ subject, args }: CardCall): string {
	if (typeof subject?.about === "string") return subject.about;
	if (args.kind !== "object") return "";
	for (const name of ABOUT) {
		const value = args.value[name];
		const first = Array.isArray(value) ? value[0] : value;
		if (typeof first === "string") return first.slice(0, 300);
	}
	return "";
}

const recordOf = (value: unknown): Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

function cardOf(tool: Tool): ToolCard {
	const { kind, done, running, count, sum } = CARDS[tool];
	return {
		describe: (call) => {
			const object = aboutOf(call);
			const found = call.subject?.count;
			return {
				kind,
				verb: messages.message(done, object),
				object,
				...(count !== undefined && typeof found === "number" ? { extra: messages.message(count, found) } : {}),
			};
		},
		running: (call) => {
			const object = aboutOf(call);
			return { kind, verb: messages.message(running, object), object };
		},
		description: (call: ToolCall) => {
			const { done: finished, total, count: found } = recordOf(call.details);
			if (typeof finished === "number" && typeof total === "number") return messages.message("progress", finished, total);
			return count !== undefined && typeof found === "number" ? messages.message(count, found) : undefined;
		},
		// The folder the files went to, which opens in the Files pane.
		file: (call) => {
			const folder = call.args.kind === "object" ? call.args.value.folder : undefined;
			return typeof folder === "string" ? folder : undefined;
		},
		summary: (number, place) => ({ message: messages.message(sum, number, place), count: number }),
	};
}

export default defineFacet((_host, self) => {
	thingPage(self, WebToolsKind, {
		title: messages.message("kindTitle"),
		icon: SearchIcon,
		views: [],
		configuration: true,
		hiddenLine: messages.message("toolsHidden"),
		settings: { component: Settings },
		make: { component: Make },
	});
	for (const tool of TOOLS) toolCard(self, agentTool(WebToolsKind.name, tool), cardOf(tool));
	self.contribute(Translations, messages.translations);
});
