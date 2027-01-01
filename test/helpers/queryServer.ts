import type { IDataObject, IHttpRequestOptions } from 'n8n-workflow';

/**
 * A small Tallyfy for the lists: `POST {list}/query` over rows in memory, and the read of one item
 * by its id. It keeps the parts of the contract that a list depends on: 50 rows a page and at most
 * 100, a cursor that works only with the query it came from, archived rows left out until the
 * filter names them, the whole record of a row only when the query asks for it, and an error for a
 * query that the API refuses.
 */

const BASE = 'https://go.tallyfy.com/api/organizations/ORG123';

/** A list: what a row can show, and the whole record behind it, which is null when the item is gone. */
export interface Table {
	rows: IDataObject[];
	record: (row: IDataObject) => IDataObject | null;
}

export interface Sent {
	method: string;
	path: string;
	body?: IDataObject;
	qs?: IDataObject;
}

export class HttpFailure extends Error {
	constructor(readonly httpCode: string, message: string, readonly response?: IDataObject) {
		super(message);
	}
}

/** The member that the requests come from. A query calls them `me`. */
export const ME = 'user:7';
const AN_ASSIGNEE = /^(me|user:[1-9]\d{0,9})$/;

const idOf = (value: unknown) => (value as IDataObject | null)?.id ?? value;

/** What a cell holds: a list of ids for tags and members, else one value. */
const cell = (row: IDataObject, column: string): unknown[] =>
	Array.isArray(row[column]) ? (row[column] as unknown[]).map(idOf) : [idOf(row[column])];

const same = (a: unknown, b: unknown) => String(a).toLowerCase() === String(b).toLowerCase();

const OPERATORS: Record<string, (cells: unknown[], value: unknown) => boolean> = {
	eq: (cells, value) => cells.some((one) => same(one, value)),
	neq: (cells, value) => !cells.some((one) => same(one, value)),
	in: (cells, value) => cells.some((one) => (value as unknown[]).some((wanted) => same(one, wanted))),
	contains: (cells, value) =>
		cells.some((one) => String(one ?? '').toLowerCase().includes(String(value).toLowerCase())),
	starts_with: (cells, value) => cells.some((one) => String(one ?? '').startsWith(String(value))),
	gt: (cells, value) => cells.some((one) => Number(one) > Number(value)),
	is_not_empty: (cells) => cells.some((one) => one !== null && one !== undefined && one !== ''),
};

function conditionsOf(filter?: IDataObject): IDataObject[] {
	if (!filter) return [];
	if (Array.isArray(filter.filters) && !filter.filters.length) throw new HttpFailure('422', 'a group with no filter');
	return filter.filters ? (filter.filters as IDataObject[]).flatMap(conditionsOf) : [filter];
}

function matches(row: IDataObject, filter?: IDataObject): boolean {
	if (!filter) return true;
	const parts = filter.filters as IDataObject[] | undefined;
	if (!parts) {
		const value = filter.value === 'me' ? ME : filter.value;
		return OPERATORS[filter.operator as string](cell(row, filter.column as string), value);
	}
	if (filter.logic === 'not') return !matches(row, parts[0]);
	return filter.logic === 'or' ? parts.some((part) => matches(row, part)) : parts.every((part) => matches(row, part));
}

/** `archived` chooses which rows are read, so every row must meet it: it cannot be in an `or` or a `not`. */
function refuseArchivedIn(filter: IDataObject | undefined, choice = false): void {
	if (choice && filter?.column === 'archived') throw new HttpFailure('422', "'archived' is under an 'or' or a 'not'");
	for (const part of (filter?.filters ?? []) as IDataObject[]) refuseArchivedIn(part, choice || filter?.logic !== 'and');
}

export class QueryServer {
	readonly sent: Sent[] = [];

	/** Runs before each request, to change the data or to refuse the request. */
	before: (request: Sent, count: number) => void = () => undefined;

	/** The fields that a query takes. An API that does not know one of them refuses the query. */
	fields = ['v', 'columns', 'filter', 'sort', 'search', 'cursor', 'page_size', 'count', 'record'];

	/** What a query says about the number of rows. The API stops counting after a while, and then it gives no number, a guess or a part. */
	counted: (rows: number) => IDataObject = (count) => ({ count, countIsEstimate: false, countIsAtLeast: false });

	constructor(readonly tables: Record<string, Table>) {}

	/** Hand this to createContextMock as `httpImpl`. */
	readonly handle = async (_credential: string, options: IHttpRequestOptions): Promise<unknown> => {
		const request: Sent = {
			method: String(options.method),
			path: String(options.url).replace(BASE, ''),
			body: options.body as IDataObject | undefined,
			qs: options.qs as IDataObject | undefined,
		};
		this.sent.push(structuredClone(request));
		this.before(request, this.sent.length);
		return structuredClone(this.answer(request));
	};

	/** The queries of one list, in the order they came. */
	queries(path: string): IDataObject[] {
		return this.sent.filter((one) => one.path === `${path}/query`).map((one) => one.body as IDataObject);
	}

	/** The paths that were read with GET. */
	get reads(): string[] {
		return this.sent.filter((one) => one.method === 'GET').map((one) => one.path);
	}

	private answer({ method, path, body, qs }: Sent): IDataObject {
		if (method === 'POST' && path.endsWith('/query')) {
			return this.query(this.tables[path.replace('/query', '')], body as IDataObject);
		}
		for (const [listPath, table] of Object.entries(this.tables)) {
			const row = table.rows.find((one) => `${listPath}/${one.id}` === path);
			const record = row && table.record(row);
			if (!record) continue;
			// Steps come with their blueprint only when asked for.
			if (qs?.with !== 'steps') delete record.steps;
			return { data: record };
		}
		throw new HttpFailure('404', `nothing at ${method} ${path}`);
	}

	private query(table: Table, body: IDataObject): IDataObject {
		const unknown = Object.keys(body).find((field) => !this.fields.includes(field));
		if (unknown) {
			const detail = `'${unknown}' is not part of the query contract.`;
			throw new HttpFailure('422', 'Request failed with status code 422', { data: { title: 'Unknown field', detail } });
		}
		const size = (body.page_size ?? 50) as number;
		const conditions = conditionsOf(body.filter as IDataObject);
		const sort = (body.sort ?? []) as IDataObject[];
		const columns = body.columns as string[];
		const known = new Set(table.rows.flatMap((row) => Object.keys(row)));
		for (const column of [...columns, ...conditions.map((c) => c.column), ...sort.map((s) => s.column)] as string[]) {
			if (table.rows.length && !known.has(column)) throw new HttpFailure('422', `unknown column ${column}`);
		}
		if (body.v !== 1 || !Number.isInteger(size) || size < 1 || size > 100) throw new HttpFailure('422', 'bad query');
		if (conditions.length > 50) throw new HttpFailure('422', 'more than 50 conditions');
		if (sort.length > 5 || new Set(sort.map((one) => one.column)).size < sort.length) throw new HttpFailure('422', 'bad sort');
		refuseArchivedIn(body.filter as IDataObject);
		for (const { column, operator, value } of conditions) {
			if (!OPERATORS[operator as string]) throw new HttpFailure('422', `unknown operator ${operator}`);
			if (column === 'id' && typeof value === 'number') throw new HttpFailure('422', 'an id is a text');
			if (column === 'involves' && !AN_ASSIGNEE.test(String(value))) {
				throw new HttpFailure('422', 'no assignee', { data: { detail: "An assignee is written 'user:<id>'." } });
			}
			if (Array.isArray(value) && (value.length < 1 || value.length > 100)) throw new HttpFailure('422', 'not 1 to 100 values');
		}

		const { cursor, count, ...question } = body;
		const [from, asked] = cursor ? (JSON.parse(cursor as string) as [number, string]) : [0, JSON.stringify(question)];
		if (asked !== JSON.stringify(question)) throw new HttpFailure('422', 'this cursor belongs to another query');

		const archived = conditions.some((condition) => condition.column === 'archived');
		const found = table.rows
			.filter((row) => (archived || !row.archived) && matches(row, body.filter as IDataObject))
			.filter((row) => !body.search || [row.id, row.number].some((one) => same(one, body.search))
				|| OPERATORS.contains([row.title, row.name, row.description, (row.process as IDataObject)?.label], body.search))
			.sort((a, b) => {
				for (const { column, dir } of [...sort, { column: 'id', dir: 'asc' }] as Array<Record<string, string>>) {
					const [x, y] = [a[column] ?? null, b[column] ?? null];
					if (x === y) continue;
					if (x === null || y === null) return x === null ? 1 : -1; // an empty value comes last, either way
					return (x < y ? -1 : 1) * (dir === 'desc' ? -1 : 1);
				}
				return 0;
			});
		const page = found.slice(from, from + size);
		const hasMore = from + size < found.length;
		return {
			data: page.map((row) => ({
				...Object.fromEntries(['id', ...columns].map((column) => [column, row[column] ?? null])),
				...(body.record && { record: table.record(row) }),
			})),
			meta: {
				hasMore,
				nextCursor: hasMore ? JSON.stringify([from + size, asked]) : null,
				...(count === 'exact' && this.counted(found.length)),
			},
		} as IDataObject;
	}
}
