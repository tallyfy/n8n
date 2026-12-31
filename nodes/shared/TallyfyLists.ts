import { NodeApiError, sleep } from 'n8n-workflow';
import type { IDataObject, INode, JsonObject } from 'n8n-workflow';

import { apiErrorText, connectionBroke, httpStatusOf } from './http';

/**
 * Tallyfy's lists, read through the query routes: `POST organizations/{org}/{list}/query`.
 * Guide: https://tallyfy.com/products/pro/integrations/open-api/table-query-engine/
 *
 * A row holds its id and the columns it was asked for, which are only some of what an item has. So
 * whatever a workflow gets is the `record` of a row: the whole item, with every field, such as a
 * process's kick-off answers. What the node only looks up, such as the tags to filter by, it asks
 * for without records.
 */

const PAGE_SIZE = 100; // the most rows one page gives
const FOUND_BY_NAME = 10; // the most the ID Finder gives
const RETRY_WAIT = 20_000; // requests are counted by the minute, so four tries outlast a full one
const TRIES = 4;
const IDS_IN_A_CONDITION = 100;
const CONDITIONS_IN_A_FILTER = 40; // the API takes 50, and the other Filters need some of them
const IDS_IN_A_FILTER = IDS_IN_A_CONDITION * CONDITIONS_IN_A_FILTER;

/** Sends one request as the connected user. The path starts after `/organizations/{org}`. */
export type SendRequest = (
	method: 'GET' | 'POST',
	path: string,
	body?: IDataObject,
	qs?: IDataObject,
) => Promise<IDataObject>;

/** The node's Filters, with the values a saved workflow holds. An expression can make one null. */
export interface ListFilters {
	q?: string | null;
	status?: string | null;
	tag?: string | null;
	sort?: string | null;
}

/** What to ask a query route for. */
interface Query {
	filter?: IDataObject;
	search?: string;
	sort?: IDataObject[];
	/** What a row shows beside its id. */
	columns?: string[];
	/** Gives each row the whole item as `record`. */
	record?: boolean;
	/** Counts all the rows there are, which costs time. */
	count?: boolean;
}

/** The node's Filters as a query, and the rows `meta.visible_tasks_total` counts with them. */
interface Asked {
	query: Query;
	visible?: IDataObject;
}

export interface List {
	/** What the user calls them. */
	name: string;
	path: string;
	/** The order without Sort By. */
	order: IDataObject[];
	/** The column behind each Sort By option. Where there is none, the order stays as it is. */
	sortColumns?: Record<string, string>;
	/** What each Status option asks for. `undefined` is every row, since archived ones are left out. */
	statuses?: Record<string, IDataObject | undefined>;
	/** The columns that Search looks in. */
	searchColumns?: string[];
	/** A Search that is an id, or a number such as `process-12`, finds the one it names. */
	idInSearch?: RegExp;
	/** A row matches the Tags filter with all of its tags, with any, or with one that has every text. */
	tags?: 'all' | 'any' | 'containing';
	/** The rows are tasks of processes. */
	inProcesses?: boolean;
	/** The rows that `meta.visible_tasks_total` counts, given the Status and Tags filter. */
	visible?: (filter?: IDataObject) => IDataObject | undefined;
}

const where = (column: string, operator: string, value: IDataObject[string]): IDataObject => ({
	column,
	operator,
	value,
});
const by = (column: string, dir = 'asc'): IDataObject => ({ column, dir });
const anyOf = (filters: IDataObject[]): IDataObject => ({ logic: 'or', filters });

/** Every condition that is given, or undefined when none is. */
function allOf(...conditions: Array<IDataObject | undefined>): IDataObject | undefined {
	const filters = conditions.filter((condition) => condition !== undefined);
	return filters.length ? { logic: 'and', filters } : undefined;
}

const TASK_STATUSES = {
	active: where('state', 'eq', 'active'),
	completed: where('status', 'eq', 'completed'),
	issue: where('has_problem', 'eq', true),
};
const TASK_SORT_COLUMNS = { created_at: 'created_at', name: 'title' };
const ARCHIVED = where('archived', 'eq', true);

export const BLUEPRINTS: List = {
	name: 'Blueprints',
	path: '/checklists',
	order: [by('is_pinned', 'desc'), by('last_updated', 'desc')],
	sortColumns: { created_at: 'created_at', name: 'title', updated_at: 'last_updated' },
	statuses: {
		active: undefined,
		archived: ARCHIVED,
		completed: where('status', 'eq', 'completed'),
		draft: where('status', 'neq', 'completed'),
	},
	searchColumns: ['title'],
	idInSearch: /^([0-9a-f]{32}|#?template-\d+)$/i,
	tags: 'any',
};

export const PROCESSES: List = {
	name: 'Processes',
	path: '/runs',
	order: [by('started_at')],
	sortColumns: { created_at: 'started_at', name: 'name', updated_at: 'last_updated' },
	statuses: {
		active: where('status', 'eq', 'active'),
		archived: ARCHIVED,
		completed: where('status', 'eq', 'complete'),
		issue: where('status', 'eq', 'issue'),
	},
	searchColumns: ['name'],
	idInSearch: /^([0-9a-f]{32}|#?process-\d+)$/i,
	tags: 'all',
};

export const TASKS: List = {
	name: 'Tasks',
	path: '/tasks',
	order: [by('id')],
	sortColumns: TASK_SORT_COLUMNS,
	statuses: { ...TASK_STATUSES, archived: ARCHIVED },
	searchColumns: ['title'],
	tags: 'containing',
	inProcesses: true,
	visible: (filter) => allOf(filter, where('status', 'neq', 'auto-skipped')),
};

/** The tasks of one guest are a list of their own, under the code in the guest's link. */
export function tasksOfGuest(guestCode: string): List {
	return {
		name: "A guest's tasks",
		path: `/guests/${guestCode}/tasks`,
		order: [by('id')],
		sortColumns: TASK_SORT_COLUMNS,
		statuses: TASK_STATUSES,
		searchColumns: ['title'],
		visible: () => where('state', 'eq', 'active_visible'),
	};
}

export const GUESTS: List = {
	name: 'Guests',
	path: '/guests',
	order: [by('id')],
	sortColumns: { created_at: 'created_at', name: 'name' },
	searchColumns: ['email'],
};

export const TAGS: List = {
	name: 'Tags',
	path: '/tags',
	order: [by('created_at')],
	sortColumns: { created_at: 'created_at', name: 'title' },
	searchColumns: ['title'],
};

export const GROUPS: List = {
	name: 'Groups',
	path: '/groups',
	order: [by('created_at')],
	sortColumns: { created_at: 'created_at', name: 'name', updated_at: 'last_updated' },
	searchColumns: ['name', 'description'],
};

export const MEMBERS: List = {
	name: 'Members',
	path: '/users',
	order: [by('created_at')],
	sortColumns: { created_at: 'created_at', name: 'name' },
	searchColumns: ['name', 'email'],
};

/** A Limit as a page size, which is a whole number from 1 to 100. */
export const sizeOf = (limit: number) => Math.min(Math.max(Math.floor(limit), 1), PAGE_SIZE);

/** The whole items of these rows, in the same order. One that the user can no longer read has a record of null. */
function recordsOf(rows: IDataObject[]): IDataObject[] {
	if (rows.some((row) => row.record === undefined)) {
		throw new Error('Tallyfy gave this list without the whole items. Try again later.');
	}
	return rows.map((row) => row.record as IDataObject | null).filter((record) => record !== null);
}

/**
 * What a list makes of a Status option. An option that it does not have is an error, because a list
 * that ignores its filter looks the same as one that applied it (tallyfy/n8n#63).
 */
export function statusIn<T>(list: { name: string; statuses?: Record<string, T> }, option: string): T | undefined {
	const statuses = list.statuses ?? {};
	if (!(option in statuses)) {
		throw new Error(`${list.name} have no status "${option}". Choose one of: ${Object.keys(statuses).join(', ')}.`);
	}
	return statuses[option];
}

/** The order that a Sort By option asks for, or undefined when the list has no column for it. */
function sortBy(list: List, option?: string | null): IDataObject[] | undefined {
	const column = option && list.sortColumns?.[option.replace('-', '')];
	return column ? [by(column, option.startsWith('-') ? 'desc' : 'asc')] : undefined;
}

/** The rows that name one of these, with 100 ids to a condition. */
function namesOneOf(column: string, rows: IDataObject[]): IDataObject[] {
	const ids = rows.map((row) => String(row.id));
	const conditions: IDataObject[] = [];
	for (let i = 0; i < ids.length; i += IDS_IN_A_CONDITION) {
		conditions.push(where(column, 'in', ids.slice(i, i + IDS_IN_A_CONDITION)));
	}
	if (conditions.length > CONDITIONS_IN_A_FILTER) {
		throw new Error(`${ids.length} names have this text in them, which is too many to filter by. Use a longer text.`);
	}
	return conditions;
}

/** `meta.pagination` of a list that is given as one page. A total that is not known is null. */
function pageOf(items: IDataObject[], total: number | null, perPage: number): IDataObject {
	return {
		total,
		count: items.length,
		per_page: perPage,
		current_page: 1,
		total_pages: total === null ? null : Math.max(Math.ceil(total / perPage), 1),
		links: {},
	};
}

const AN_ID = /^[0-9a-f]{32}$/i;

/** Too many requests, or the API failed. A long list takes many pages, and any of them can fail. */
function mayPass(error: unknown): boolean {
	const status = httpStatusOf(error) ?? 0;
	return status === 429 || status >= 500 || connectionBroke(error);
}

/** Reads lists for the node and the trigger. */
export class TallyfyLists {
	constructor(
		private readonly node: INode,
		private readonly send: SendRequest,
	) {}

	/** Every item of a list, once. */
	async all(list: List, filters: ListFilters = {}): Promise<IDataObject[]> {
		const asked = await this.ask(list, filters);
		return asked ? recordsOf(await this.everyRow(list, asked.query)) : [];
	}

	/** The first items, 100 at most: `data` and `meta`, as Get Many gives them without Return All. */
	async first(list: List, limit: number, filters: ListFilters = {}): Promise<IDataObject> {
		const size = sizeOf(limit);
		const asked = await this.ask(list, filters);
		const { rows, total } = asked ? await this.page(list, { ...asked.query, count: true }, size) : { rows: [], total: 0 };
		const data = recordsOf(rows);
		const meta: IDataObject = { pagination: pageOf(data, total, size) };
		if (list.visible) {
			meta.visible_tasks_total = asked ? (await this.page(list, { filter: asked.visible, count: true }, 1)).total : 0;
		}
		return { data, meta };
	}

	/** The first items that a search for this text gives. Its `meta` is shown only when there are none. */
	async findByName(list: List, text: string): Promise<IDataObject> {
		const query = { ...(await this.search(list, text)), record: true };
		const data = recordsOf((await this.page(list, query, FOUND_BY_NAME)).rows);
		return { data, meta: { pagination: pageOf(data, data.length, FOUND_BY_NAME) } };
	}

	/** The newest rows by one of the list's dates, with that date. */
	async newest(list: List, dateColumn: string, limit: number, filter?: IDataObject): Promise<IDataObject[]> {
		return (await this.page(list, { filter, sort: [by(dateColumn, 'desc')], columns: [dateColumn] }, sizeOf(limit))).rows;
	}

	/** The whole items of rows that `newest` gave, in the same order. One that is gone by now is left out. */
	async records(list: List, rows: IDataObject[]): Promise<IDataObject[]> {
		if (!rows.length) return [];
		const filter = where('id', 'in', rows.map((row) => String(row.id)));
		const page = await this.page(list, { filter, record: true }, PAGE_SIZE);
		const found = new Map(page.rows.map((row) => [row.id, row]));
		return recordsOf(rows.map((row) => found.get(row.id)).filter((row) => row !== undefined));
	}

	/** A list that has no query route, as the API gives it. */
	async get(path: string, qs: IDataObject): Promise<IDataObject> {
		return await this.request('GET', path, undefined, qs);
	}

	/** Every task of a process, in order, with the ones that a rule has hidden. */
	async tasksOfProcess(processId: string): Promise<IDataObject> {
		// The tasks of an archived process are archived too, and a wrong id is an error here.
		const process = (await this.request('GET', `/runs/${processId}`)).data as IDataObject;
		const filter = allOf(where('process', 'eq', processId), process.archived_at ? ARCHIVED : undefined);
		const data = recordsOf(await this.everyRow(TASKS, { filter, sort: [by('position')], record: true }));
		return { data, meta: { pagination: pageOf(data, data.length, Math.max(data.length, PAGE_SIZE)) } };
	}

	/** Every step of a blueprint, in order. */
	async stepsOfBlueprint(blueprintId: string): Promise<IDataObject> {
		const blueprint = await this.request('GET', `/checklists/${blueprintId}`, undefined, { with: 'steps' });
		const data = ((blueprint.data as IDataObject).steps as IDataObject).data as IDataObject[];
		return { data, meta: { pagination: pageOf(data, data.length, Math.max(data.length, PAGE_SIZE)) } };
	}

	// -------- the node's Filters --------

	/** What the Filters ask for, or undefined when they name a tag that does not exist. */
	private async ask(list: List, filters: ListFilters): Promise<Asked | undefined> {
		const status = filters.status && list.statuses ? statusIn(list, filters.status) : undefined;
		const tags = await this.tagged(list, filters.tag);
		if (tags === 'none') return undefined;
		const { filter, search } = await this.search(list, filters.q, status === ARCHIVED ? ARCHIVED : undefined);
		return {
			query: { filter: allOf(status, tags, filter), search, sort: sortBy(list, filters.sort), record: true },
			visible: list.visible?.(allOf(status, tags)),
		};
	}

	private async search(list: List, text?: string | null, archived?: IDataObject): Promise<Query> {
		const wanted = String(text ?? '').trim();
		if (!wanted || !list.searchColumns) return {};
		if (list.idInSearch?.test(wanted)) return { search: wanted };
		const matches = list.searchColumns.map((column) => where(column, 'contains', wanted));
		if (list.inProcesses) {
			// A task is also found by the name of its process. When more processes have the text than fit in
			// the filter, the API's own search does it. That one finds a task by its description too.
			const named = { filter: allOf(where('name', 'contains', wanted), archived) };
			const processes = await this.everyRow(PROCESSES, named, IDS_IN_A_FILTER);
			if (processes.length > IDS_IN_A_FILTER) return { search: wanted };
			matches.push(...namesOneOf('process', processes));
		}
		return { filter: anyOf(matches) };
	}

	/** The rows with the tags that a comma-separated text names, by title or by id. */
	private async tagged(list: List, text?: string | null): Promise<IDataObject | undefined | 'none'> {
		const names = String(text ?? '').split(',').map((name) => name.trim()).filter(Boolean);
		if (!names.length || !list.tags) return undefined;
		const operator = list.tags === 'containing' ? 'contains' : 'eq';
		const named = names.map((name) =>
			anyOf([where('title', operator, name), ...(AN_ID.test(name) ? [where('id', 'eq', name)] : [])]),
		);
		const wanted = { all: named, any: [anyOf(named)], containing: [allOf(...named)] }[list.tags];
		const conditions: IDataObject[] = [];
		for (const filter of wanted) {
			const tags = await this.everyRow(TAGS, { filter });
			if (!tags.length) return 'none';
			conditions.push(anyOf(namesOneOf('tags', tags)));
		}
		return allOf(...conditions);
	}

	// -------- requests --------

	/**
	 * All rows, page after page. By id, as a row that changes place meanwhile can come twice. With `most`
	 * it stops as soon as there are more than that.
	 */
	private async everyRow(list: List, query: Query, most = Infinity): Promise<IDataObject[]> {
		const rows = new Map<unknown, IDataObject>();
		let cursor: string | undefined;
		do {
			const page = await this.page(list, query, PAGE_SIZE, cursor);
			for (const row of page.rows) rows.set(row.id, row);
			cursor = page.next;
		} while (cursor && rows.size <= most);
		return [...rows.values()];
	}

	private async page(list: List, query: Query, size: number, cursor?: string) {
		const answer = await this.request('POST', `${list.path}/query`, {
			v: 1,
			columns: query.columns ?? [],
			...(query.record && { record: true }),
			page_size: size,
			sort: query.sort ?? list.order,
			...(query.filter && { filter: query.filter }),
			...(query.search && { search: query.search }),
			...(query.count && { count: 'exact' }),
			...(cursor && { cursor }),
		});
		const rows = answer.data as IDataObject[];
		const { hasMore, nextCursor, count, countIsEstimate, countIsAtLeast } = answer.meta as IDataObject;
		// The API stops counting a long list after a moment, and then it gives no number, a guess or a part.
		const counted = countIsEstimate || countIsAtLeast ? null : ((count ?? null) as number | null);
		return {
			rows,
			total: hasMore || cursor ? counted : rows.length,
			next: hasMore ? (nextCursor as string) : undefined,
		};
	}

	/**
	 * Sends a request, and sends it again after a while when the API could not take it. They all read.
	 * n8n does not show what the API says about a query that it refuses, so the error says it here.
	 */
	private async request(...args: Parameters<SendRequest>): Promise<IDataObject> {
		for (let attempt = 1; ; attempt++) {
			try {
				return await this.send(...args);
			} catch (error) {
				if (!mayPass(error) || attempt === TRIES) {
					const failure = new NodeApiError(this.node, error as JsonObject);
					const reason = httpStatusOf(error) === 422 ? apiErrorText(error) : '';
					if (reason) failure.message = `Tallyfy refused this request: ${reason}`;
					throw failure;
				}
				await sleep(RETRY_WAIT);
			}
		}
	}
}
