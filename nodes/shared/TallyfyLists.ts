import { NodeApiError, sleep } from 'n8n-workflow';
import type { IDataObject, INode, JsonObject } from 'n8n-workflow';

import { connectionBroke, httpStatusOf } from './http';

/**
 * Tallyfy's lists, read through the query routes: `POST organizations/{org}/{list}/query`.
 * Guide: https://tallyfy.com/products/pro/integrations/open-api/table-query-engine/
 *
 * A list is read in two steps. The query route finds the rows, page after page by its cursor, and
 * a row holds only the columns it was asked for. Then each record is read by its id, so that an
 * item has every field, such as a process's kick-off answers. Groups and the ID Finder need
 * nothing beyond the columns, so they stop after the first step.
 */

const PAGE_SIZE = 100; // the most rows one page gives
const FOUND_BY_NAME = 10; // the most the ID Finder gives
const READS_AT_ONCE = 5;
const QUICK_READS = 100; // as many as one page
const READ_TIME = 200; // after those, 5 a second: the API takes 600 requests a minute from a member
const RETRY_WAIT = 20_000; // requests are counted by the minute, so four tries outlast a full one
const TRIES = 4;
const WORTH_ONE_READ = 5; // this many tasks of one process come faster with the process
const IDS_IN_A_CONDITION = 100;
const CONDITIONS_IN_A_FILTER = 40;

/** Sends one request as the connected user. The path starts after `/organizations/{org}`. */
export type SendRequest = (
	method: 'GET' | 'POST',
	path: string,
	body?: IDataObject,
	qs?: IDataObject,
) => Promise<IDataObject>;

/** The node's Filters, with the values a saved workflow holds. */
export interface ListFilters {
	q?: string;
	status?: string;
	tag?: string;
	sort?: string;
}

/** What to ask a query route for. */
interface Query {
	filter?: IDataObject;
	search?: string;
	sort?: IDataObject[];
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
	columns: string[];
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
	/** Where the whole record is. */
	recordPath: (row: IDataObject) => string;
	/** Makes the item from the row alone, where the columns hold all of it. */
	toItem?: (row: IDataObject) => IDataObject;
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
	// More than it takes to read one, for the blueprints that the user may see but not open.
	columns: [
		'title', 'summary', 'type', 'status', 'is_pinned', 'starred', 'steps_count', 'use_case', 'department',
		'explanation_video', 'created_at', 'last_updated', 'archived_at', 'can_read',
	],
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
	recordPath: (row) => `/checklists/${row.id}`,
};

export const PROCESSES: List = {
	name: 'Processes',
	path: '/runs',
	columns: ['name', 'started_at'],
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
	recordPath: (row) => `/runs/${row.id}`,
};

export const TASKS: List = {
	name: 'Tasks',
	path: '/tasks',
	columns: ['title', 'process', 'completed_at'],
	order: [by('id')],
	sortColumns: TASK_SORT_COLUMNS,
	statuses: { ...TASK_STATUSES, archived: ARCHIVED },
	searchColumns: ['title'],
	tags: 'containing',
	inProcesses: true,
	visible: (filter) => allOf(filter, where('status', 'neq', 'auto-skipped')),
	recordPath: (row) => `${row.process ? `/runs/${processOf(row)}` : ''}/tasks/${row.id}`,
};

/** The tasks of one guest are a list of their own, under the code in the guest's link. */
export function tasksOfGuest(guestCode: string): List {
	const path = `/guests/${guestCode}/tasks`;
	return {
		name: "A guest's tasks",
		path,
		columns: ['title'],
		order: [by('id')],
		sortColumns: TASK_SORT_COLUMNS,
		statuses: TASK_STATUSES,
		searchColumns: ['title'],
		visible: () => where('state', 'eq', 'active_visible'),
		recordPath: (row) => `${path}/${row.id}`,
	};
}

export const GUESTS: List = {
	name: 'Guests',
	path: '/guests',
	columns: ['email'],
	order: [by('id')],
	sortColumns: { created_at: 'created_at', name: 'name' },
	searchColumns: ['email'],
	recordPath: (row) => `/guests/${encodeURIComponent(String(row.email))}`,
};

export const TAGS: List = {
	name: 'Tags',
	path: '/tags',
	columns: ['title'],
	order: [by('created_at')],
	sortColumns: { created_at: 'created_at', name: 'title' },
	searchColumns: ['title'],
	recordPath: (row) => `/tags/${row.id}`,
};

export const GROUPS: List = {
	name: 'Groups',
	path: '/groups',
	columns: ['name', 'description', 'logo', 'members', 'guests', 'created_at', 'last_updated'],
	order: [by('created_at')],
	sortColumns: { created_at: 'created_at', name: 'name', updated_at: 'last_updated' },
	searchColumns: ['name', 'description'],
	recordPath: (row) => `/groups/${row.id}`,
	toItem: (row) => ({
		...row,
		members: (row.members as IDataObject[]).map((member) => Number(member.id)),
		guests: (row.guests as IDataObject[]).map((guest) => String(guest.label)), // the e-mail address
	}),
};

export const MEMBERS: List = {
	name: 'Members',
	path: '/users',
	columns: ['email'],
	order: [by('created_at')],
	searchColumns: ['name', 'email'],
	recordPath: (row) => `/users/${row.id}`,
	toItem: (row) => ({ ...row, id: Number(row.id) }),
};

/** A Limit as a page size, which is a whole number from 1 to 100. */
const sizeOf = (limit: number) => Math.min(Math.max(Math.floor(limit), 1), PAGE_SIZE);

function processOf(task: IDataObject): string | undefined {
	return (task.process as IDataObject | null)?.id as string | undefined;
}

/** The tasks that came with a process. */
function tasksIn(process: IDataObject | undefined): IDataObject[] {
	return ((process?.tasks as IDataObject)?.data ?? []) as IDataObject[];
}

/** The processes that several of these tasks belong to. */
function sharedProcesses(tasks: IDataObject[]): string[] {
	const counts = new Map<string, number>();
	for (const task of tasks) {
		const id = processOf(task);
		if (id) counts.set(id, (counts.get(id) ?? 0) + 1);
	}
	return [...counts].filter(([, count]) => count >= WORTH_ONE_READ).map(([id]) => id);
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
function sortBy(list: List, option = ''): IDataObject[] | undefined {
	const column = list.sortColumns?.[option.replace('-', '')];
	return column ? [by(column, option.startsWith('-') ? 'desc' : 'asc')] : undefined;
}

/** The rows that name one of these. A condition takes 100 ids, and a filter 50 conditions. */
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

/** `meta.pagination` of a list that is given as one page. */
function pageOf(items: IDataObject[], total: number, perPage: number): IDataObject {
	return {
		total,
		count: items.length,
		per_page: perPage,
		current_page: 1,
		total_pages: Math.max(Math.ceil(total / perPage), 1),
		links: {},
	};
}

const AN_ID = /^[0-9a-f]{32}$/i;

/** Too many requests, or the API failed. A long list is many requests, so one of them can well fail. */
function mayPass(error: unknown): boolean {
	const status = httpStatusOf(error) ?? 0;
	return status === 429 || status >= 500 || connectionBroke(error);
}

/** Reads lists for one execution. It counts its reads, to keep them under the API's limit. */
export class TallyfyLists {
	private reads = 0;

	private nextReadAt = 0;

	constructor(
		private readonly node: INode,
		private readonly send: SendRequest,
	) {}

	/** Every item of a list, once. */
	async all(list: List, filters: ListFilters = {}): Promise<IDataObject[]> {
		const asked = await this.ask(list, filters);
		return asked ? await this.items(list, await this.everyRow(list, asked.query)) : [];
	}

	/** The first items, 100 at most: `data` and `meta`, as Get Many gives them without Return All. */
	async first(list: List, limit: number, filters: ListFilters = {}): Promise<IDataObject> {
		const size = sizeOf(limit);
		const asked = await this.ask(list, filters);
		const { rows, total } = asked ? await this.page(list, asked.query, size) : { rows: [], total: 0 };
		const data = await this.items(list, rows);
		const meta: IDataObject = { pagination: pageOf(data, total, size) };
		if (list.visible) {
			meta.visible_tasks_total = asked ? (await this.page(list, { filter: asked.visible }, 1)).total : 0;
		}
		return { data, meta };
	}

	/** The first rows with a text in their name. They have an id and a name, not every field. */
	async findByName(list: List, text: string): Promise<IDataObject> {
		const { rows, total } = await this.page(list, await this.search(list, text), FOUND_BY_NAME);
		const data = list.toItem ? rows.map(list.toItem) : rows;
		return { data, meta: { pagination: pageOf(data, total, FOUND_BY_NAME) } };
	}

	/** The newest rows by one of the list's dates. `records` reads those that a trigger starts for. */
	async newest(list: List, dateColumn: string, limit: number, filter?: IDataObject): Promise<IDataObject[]> {
		return (await this.page(list, { filter, sort: [by(dateColumn, 'desc')] }, sizeOf(limit))).rows;
	}

	/** A list that has no query route, as the API gives it. */
	async get(path: string, qs: IDataObject): Promise<IDataObject> {
		return await this.request('GET', path, undefined, qs);
	}

	/** Every task of a process, in order, with the ones that a rule has hidden. */
	async tasksOfProcess(processId: string): Promise<IDataObject> {
		const process = await this.request('GET', `/runs/${processId}`, undefined, { with: 'tasks' });
		const run = process.data as IDataObject;
		const filter = allOf(where('process', 'eq', processId), run.archived_at ? ARCHIVED : undefined);
		const rows = await this.everyRow(TASKS, { filter, sort: [by('position')] });
		const data = await this.records(TASKS, rows, tasksIn(run));
		return { data, meta: { pagination: pageOf(data, data.length, Math.max(data.length, PAGE_SIZE)) } };
	}

	/** Every step of a blueprint, in order. */
	async stepsOfBlueprint(blueprintId: string): Promise<IDataObject> {
		const blueprint = await this.request('GET', `/checklists/${blueprintId}`, undefined, { with: 'steps' });
		const data = ((blueprint.data as IDataObject).steps as IDataObject).data as IDataObject[];
		return { data, meta: { pagination: pageOf(data, data.length, Math.max(data.length, PAGE_SIZE)) } };
	}

	/**
	 * The whole record of every row, in the same order, but for the ones in `alreadyRead`. A record
	 * that is gone by now is left out. A blueprint that is listed but that the user may not open,
	 * such as an archived one, stays as the list gave it.
	 */
	async records(list: List, rows: IDataObject[], alreadyRead: IDataObject[] = []): Promise<IDataObject[]> {
		const closed = rows.filter((row) => row.can_read === false);
		const known = new Map(
			[...alreadyRead, ...closed].map((record): [unknown, IDataObject | undefined] => [record.id, record]),
		);
		if (list.inProcesses) {
			const processes = sharedProcesses(rows.filter((row) => !known.has(row.id)));
			const read = await this.readEach(processes.map((id) => `/runs/${id}`), { with: 'tasks' });
			for (const task of read.flatMap(tasksIn)) known.set(task.id, task);
		}
		const missing = rows.filter((row) => !known.has(row.id));
		const read = await this.readEach(missing.map((row) => list.recordPath(row)));
		missing.forEach((row, i) => known.set(row.id, read[i]));
		return rows.map((row) => known.get(row.id)).filter((record) => record !== undefined);
	}

	private async items(list: List, rows: IDataObject[]): Promise<IDataObject[]> {
		return list.toItem ? rows.map(list.toItem) : await this.records(list, rows);
	}

	// -------- the node's Filters --------

	/** What the Filters ask for, or undefined when they name a tag that does not exist. */
	private async ask(list: List, filters: ListFilters): Promise<Asked | undefined> {
		const status = filters.status && list.statuses ? statusIn(list, filters.status) : undefined;
		const tags = await this.tagged(list, filters.tag);
		if (tags === 'none') return undefined;
		const { filter, search } = await this.search(list, filters.q, status === ARCHIVED ? ARCHIVED : undefined);
		return {
			query: { filter: allOf(status, tags, filter), search, sort: sortBy(list, filters.sort) },
			visible: list.visible?.(allOf(status, tags)),
		};
	}

	private async search(list: List, text = '', archived?: IDataObject): Promise<Query> {
		const wanted = String(text).trim();
		if (!wanted || !list.searchColumns) return {};
		if (list.idInSearch?.test(wanted)) return { search: wanted };
		const matches = list.searchColumns.map((column) => where(column, 'contains', wanted));
		if (list.inProcesses) {
			// A task is also found by the name of its process.
			const processes = await this.everyRow(PROCESSES, { filter: allOf(where('name', 'contains', wanted), archived) });
			matches.push(...namesOneOf('process', processes));
		}
		return { filter: anyOf(matches) };
	}

	/** The rows with the tags that a comma-separated text names, by title or by id. */
	private async tagged(list: List, text = ''): Promise<IDataObject | undefined | 'none'> {
		const names = String(text).split(',').map((name) => name.trim()).filter(Boolean);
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

	/** All rows, page after page. By id, as a row that changes place meanwhile can come twice. */
	private async everyRow(list: List, query: Query): Promise<IDataObject[]> {
		const rows = new Map<unknown, IDataObject>();
		let cursor: string | undefined;
		do {
			const page = await this.page(list, query, PAGE_SIZE, cursor);
			for (const row of page.rows) rows.set(row.id, row);
			cursor = page.next;
		} while (cursor);
		return [...rows.values()];
	}

	private async page(list: List, query: Query, size: number, cursor?: string) {
		const answer = await this.request('POST', `${list.path}/query`, {
			v: 1,
			columns: list.columns,
			page_size: size,
			sort: query.sort ?? list.order,
			...(query.filter && { filter: query.filter }),
			...(query.search && { search: query.search }),
			...(cursor ? { cursor } : { count: 'exact' }),
		});
		const meta = answer.meta as IDataObject;
		return {
			rows: answer.data as IDataObject[],
			total: Number(meta.count),
			next: meta.hasMore ? (meta.nextCursor as string) : undefined,
		};
	}

	/** Reads each path, in order. What is not there any more gives undefined. */
	private async readEach(paths: string[], qs?: IDataObject): Promise<Array<IDataObject | undefined>> {
		const records: Array<IDataObject | undefined> = [];
		for (let i = 0; i < paths.length; i += READS_AT_ONCE) {
			const batch = paths.slice(i, i + READS_AT_ONCE);
			await this.pace(batch.length);
			records.push(...(await Promise.all(batch.map(async (path) => await this.read(path, qs)))));
		}
		return records;
	}

	private async read(path: string, qs?: IDataObject): Promise<IDataObject | undefined> {
		try {
			return (await this.request('GET', path, undefined, qs)).data as IDataObject;
		} catch (error) {
			if (httpStatusOf(error) === 404) return undefined;
			throw new NodeApiError(this.node, error as JsonObject);
		}
	}

	/** Waits for the turn of the next reads. The first 100 of an execution do not wait. */
	private async pace(count: number): Promise<void> {
		this.reads += count;
		if (this.reads <= QUICK_READS) return;
		const now = Date.now();
		const turn = Math.max(this.nextReadAt, now);
		this.nextReadAt = turn + count * READ_TIME;
		await sleep(turn - now);
	}

	/** Sends a request, and sends it again after a while when the API could not take it. They all read. */
	private async request(...args: Parameters<SendRequest>): Promise<IDataObject> {
		for (let attempt = 1; ; attempt++) {
			try {
				return await this.send(...args);
			} catch (error) {
				if (!mayPass(error) || attempt === TRIES) {
					throw new NodeApiError(this.node, error as JsonObject);
				}
				await sleep(RETRY_WAIT);
			}
		}
	}
}
