// The text of a PDF. `unpdf` carries a build of PDF.js without the native
// drawing library and fonts that the full one installs (about 110 MB).

/**
 * Reads one PDF. After `destroy()` a read that was still going on may never
 * settle, so a caller that cancels races it with its signal.
 */
export interface PdfReader {
	load(): Promise<void>;
	getText(): Promise<{ text: string; total: number }>;
	destroy(): Promise<void>;
}

export type PdfReaderCtor = new (options: { data: Uint8Array }) => PdfReader;

/** Vertical distance, in points, from which text is on another line. */
const LINE_GAP = 4.6;
/** Horizontal distance, in points, from which text is in another column. */
const COLUMN_GAP = 7;

/** Loads the PDF library on first use; most pages are not PDFs. */
export async function loadPdfReader(): Promise<PdfReaderCtor> {
	const pdfjs = await (await import("unpdf")).getResolvedPDFJS();
	type LoadingTask = ReturnType<typeof pdfjs.getDocument>;
	type PdfPage = Awaited<
		ReturnType<Awaited<LoadingTask["promise"]>["getPage"]>
	>;

	/**
	 * A page's text with a line break between lines and a tab between columns.
	 * `unpdf`'s own text has no tabs, so tables lose their columns. The rules
	 * are those of `pdf-parse`, which this replaces.
	 */
	async function pageText(page: PdfPage): Promise<string> {
		const viewport = page.getViewport({ scale: 1 });
		const { items } = await page.getTextContent();
		let text = "";
		let last: { endX: number; y: number } | undefined;
		let lineHeight = 0;
		for (const item of items) {
			if (!("str" in item)) continue;
			const [x, y] = viewport.convertToViewportPoint(
				item.transform[4],
				item.transform[5],
			) as [number, number];
			let str = item.str;
			if (last) {
				const down = Math.abs(last.y - y);
				if (down > LINE_GAP) {
					const breaksItself =
						str.startsWith("\n") || (str.trim() === "" && item.hasEOL);
					if (!text.endsWith("\n") && !breaksItself && down - 1 > lineHeight) {
						text += "\n";
						lineHeight = 0;
					}
				} else if (down < LINE_GAP && Math.abs(last.endX - x) > COLUMN_GAP) {
					str = `\t${str}`;
				}
			}
			text += str;
			last = { endX: x + item.width, y };
			lineHeight = Math.max(lineHeight, item.height);
			if (item.hasEOL) text += "\n";
			if (item.hasEOL || str.endsWith("\n")) lineHeight = 0;
		}
		return text;
	}

	return class implements PdfReader {
		private readonly task: LoadingTask;

		constructor({ data }: { data: Uint8Array }) {
			// verbosity 0: errors only, so a damaged font prints nothing.
			this.task = pdfjs.getDocument({ data, useSystemFonts: true, verbosity: 0 });
			// A failed load is reported by load() and getText().
			this.task.promise.catch(() => {});
		}

		async load(): Promise<void> {
			await this.task.promise;
		}

		async getText(): Promise<{ text: string; total: number }> {
			const doc = await this.task.promise;
			const total = doc.numPages;
			let text = "";
			for (let number = 1; number <= total; number++) {
				const page = await doc.getPage(number);
				text += `${await pageText(page)}\n\n-- ${number} of ${total} --\n\n`;
				page.cleanup();
			}
			return { text, total };
		}

		async destroy(): Promise<void> {
			await this.task.destroy();
		}
	};
}
