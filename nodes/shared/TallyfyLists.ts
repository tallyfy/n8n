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
const DEFAULT_LIMIT = 50; // what the node and the trigger offer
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

/** The node's Filters as a query, and the one that `meta.visible_tasks_total` counts. Without a query there are none. */
interface Asked {
	query?: Query;
	visible?: Query;
}

/** What a Status asks for: the rows that meet a condition, every row, or no row at all. */
type Status = IDataObject | 'every' | 'none';

/** What a Sort By asks for: the order by one column, or an order of its own. */
type Sort = string | ((dir: string) => IDataObject[]);

export interface List {
	/** What the user calls them. */
	name: string;
	path: string;
	/** What every row meets, whatever the Filters are. */
	only?: IDataObject;
	/** The order without Sort By. */
	order: IDataObject[];
	/** Each Sort By option, and each word that Tallyfy's API has for an order. Any other leaves the order as it is. */
	sorts?: Record<string, Sort>;
	/** Each status to choose from. An error names them. */
	statuses?: Record<string, Status>;
	/** The words that Tallyfy's API has beside them. An expression can give one. */
	apiStatuses?: Record<string, Status>;
	/** What any other status asks for. Without it, any other is an error. */
	unknownStatus?: Status;
	/** A row matches several statuses, such as `issue,starred`, with all of them. Without it, one is enough. */
	needsEveryStatus?: boolean;
	/** The columns that Search looks in. */
	searchColumns?: string[];
	/** A Search that is an id, or a number such as `process-12`, finds the one it names. */
	idInSearch?: RegExp;
	/** A row matches the Tags filter with all of its tags, with any, or with one that has every text. */
	tags?: 'all' | 'any' | 'containing';
	/** The rows are tasks of processes. */
	inProcesses?: boolean;
	/** The rows that `meta.visible_tasks_total` counts, given the Status and Tags filter, and the Search. */
	visible?: (filter: IDataObject | undefined, found: Query) => Query;
}

/** A list by one of its dates, the newest first. */
export interface Newest {
	list: List;
	/** The Sort By that gives this order. The first column of it is the date. */
	sort: string;
	filter?: IDataObject;
}

const where = (column: string, operator: string, value?: IDataObject[string]): IDataObject => ({
	column,
	operator,
	value,
});
const by = (column: string, dir = 'asc'): IDataObject => ({ column, dir });
const anyOf = (filters: IDataObject[]): IDataObject => ({ logic: 'or', filters });
const not = (filter: IDataObject): IDataObject => ({ logic: 'not', filters: [filter] });

/** Every condition that is given, or undefined when none is. */
function allOf(...conditions: Array<IDataObject | undefined>): IDataObject | undefined {
	const filters = conditions.filter((condition) => condition !== undefined);
	return filters.length ? { logic: 'and', filters } : undefined;
}

const opposite = (dir: string) => (dir === 'asc' ? 'desc' : 'asc');
const ARCHIVED = where('archived', 'eq', true);

const state = (name: string) => where('state', 'eq', name);
const PAST_DUE = [state('active_visible'), where('deadline', 'is_not_empty'), not(state('on_time'))];

/** The Status that both the node and the trigger ask for. */
export const TASK_ACTIVE = state('active');
export const TASK_COMPLETED = where('status', 'eq', 'completed');
const TASK_STATUSES = { active: TASK_ACTIVE, completed: TASK_COMPLETED, issue: where('has_problem', 'eq', true) };
const TASK_API_STATUSES: Record<string, Status> = {
	all: 'every',
	complete: TASK_COMPLETED,
	incomplete: TASK_ACTIVE,
	not_started: where('status', 'eq', 'not-started'),
	in_progress: where('status', 'eq', 'in-progress'),
	auto_skipped: where('status', 'neq', 'auto-skipped'), // the API gives the others
	active_visible: state('active_visible'),
	has_problem: where('has_problem', 'eq', true),
	has_improvement: where('improvements_count', 'gt', 0),
	due_soon: state('due_soon'),
	on_time: state('on_time'),
	overdue: state('overdue'),
	due_date_passed: { logic: 'and', filters: PAST_DUE },
	stalled: { logic: 'and', filters: [...PAST_DUE, not(state('overdue'))] },
};
const NO_TASK = { logic: 'and', filters: [TASK_COMPLETED, where('status', 'eq', 'not-started')] }; // no task is both
const TASK_SORTS: Record<string, Sort> = {
	created_at: 'created_at',
	name: 'title',
	title: 'title',
	status: 'status',
	position: 'position',
	started_at: 'started_at',
	problems: 'problems_count',
	newest: () => [by('created_at', 'desc'), by('position')],
	completed_newest: () => [by('completed_at', 'desc'), by('position')],
	deadline: (dir) => [by('deadline', dir), by('position')],
	delayed: () => [by('deadline'), by('position')],
};

const PINNED_FIRST = by('is_pinned', 'desc');

export const BLUEPRINTS: List = {
	name: 'Blueprints',
	path: '/checklists',
	order: [PINNED_FIRST, by('last_updated', 'desc')],
	sorts: {
		created_at: 'created_at',
		name: 'title',
		updated_at: 'last_updated',
		title: (dir) => [PINNED_FIRST, by('title', dir)],
		updated: (dir) => [PINNED_FIRST, by('last_updated', opposite(dir))],
		popular: (dir) => [PINNED_FIRST, by('processes_count', opposite(dir))],
	},
	statuses: {
		active: 'every', // archived ones are left out anyway
		archived: ARCHIVED,
		completed: where('status', 'eq', 'completed'),
		draft: where('status', 'neq', 'completed'),
	},
	apiStatuses: {
		started: where('status', 'eq', 'started'),
		in_progress: where('status', 'eq', 'in_progress'),
		almost_completed: where('status', 'eq', 'almost_completed'),
	},
	unknownStatus: 'none', // such as Issue, which a workflow can hold
	searchColumns: ['title'],
	idInSearch: /^([0-9a-f]{32}|#?template-\d+)$/i,
	tags: 'any',
};

export const PROCESSES: List = {
	name: 'Processes',
	path: '/runs',
	order: [by('started_at')],
	sorts: {
		created_at: 'started_at',
		name: 'name',
		updated_at: 'last_activity_at', // finishing a task does not move last_updated
		type: 'type',
		due_date: () => [by('due')],
	},
	statuses: {
		active: where('status', 'eq', 'active'),
		archived: ARCHIVED,
		completed: where('status', 'eq', 'complete'),
		issue: where('status', 'eq', 'issue'),
	},
	apiStatuses: {
		complete: where('status', 'eq', 'complete'),
		problem: where('status', 'in', ['problem', 'issue']),
		improvement: where('improvements_count', 'gt', 0),
		delayed: where('overdue', 'eq', true),
		starred: where('starred', 'eq', true),
	},
	needsEveryStatus: true,
	searchColumns: ['name'],
	idInSearch: /^([0-9a-f]{32}|#?process-\d+)$/i,
	tags: 'all',
};

export const TASKS: List = {
	name: 'Tasks',
	path: '/tasks',
	order: [by('id')],
	sorts: { ...TASK_SORTS, top_secret: 'top_secret' },
	statuses: { ...TASK_STATUSES, archived: ARCHIVED },
	apiStatuses: TASK_API_STATUSES,
	searchColumns: ['title'],
	tags: 'containing',
	inProcesses: true,
	visible: (filter) => ({ filter: allOf(filter, where('status', 'neq', 'auto-skipped')) }),
};

/** The member that User ID names. 1.4.2 also took zeros in front of the number and a slash behind it. */
export function memberId(text: unknown): string {
	const id = String(text).trim().replace(/^0+|\/+$/g, '');
	if (!/^\d{1,10}$/.test(id)) throw new Error(`User ID takes the number of a member, such as 12345, and not "${text ?? ''}".`);
	return id;
}

/** The tasks that a member has to do, alone or in a group: `me` is the connected user, and `user:12` the member with that id. */
export function tasksOfMember(member: string): List {
	return {
		...TASKS,
		name: "A member's tasks",
		only: where('involves', 'eq', member),
		statuses: TASK_STATUSES,
		apiStatuses: { ...TASK_API_STATUSES, archived: NO_TASK }, // the API gave a member no archived task
		visible: (filter, found) => ({ ...found, filter: allOf(filter, found.filter, state('active_visible')) }),
	};
}

/** The tasks of one guest are a list of their own, under the code in the guest's link. */
export function tasksOfGuest(guestCode: string): List {
	return {
		name: "A guest's tasks",
		path: `/guests/${guestCode}/tasks`,
		order: [by('id')],
		sorts: TASK_SORTS,
		statuses: TASK_STATUSES,
		apiStatuses: { ...TASK_API_STATUSES, archived: 'none' }, // a guest sees no archived task
		searchColumns: ['title'],
		visible: () => ({ filter: state('active_visible') }),
	};
}

export const GUESTS: List = {
	name: 'Guests',
	path: '/guests',
	order: [by('id')],
	sorts: {
		created_at: 'created_at',
		name: 'name',
		created: 'created_at',
		email: 'email',
		last_accessed_at: 'last_accessed_at',
	},
	searchColumns: ['email'],
};

const byCount = (column: string): Sort => (dir) => [by(column, dir), by('created_at')];

export const TAGS: List = {
	name: 'Tags',
	path: '/tags',
	order: [by('created_at')],
	sorts: {
		created_at: 'created_at',
		name: 'title',
		title: 'title',
		color: 'color',
		auto_generated: 'auto_generated',
		active_processes: byCount('active_processes'),
		active_templates: byCount('active_templates'),
		archived_processes: byCount('archived_processes'),
		archived_templates: byCount('archived_templates'),
	},
	// Words of Tallyfy's API, which only an expression can give. It has archivedTemplates too, but no
	// column counts the same templates, so that one is an error.
	statuses: {
		special: anyOf(['procedure', 'form', 'document', 'ImportedFromLibrary'].map((title) => where('title', 'eq', title))),
		auto_generated: where('auto_generated', 'eq', true),
		without_auto_process_tags: not(anyOf(['from:', 'task:', 'step:'].map((text) => where('title', 'starts_with', text)))),
		active_templates: where('active_templates', 'gt', 0),
		active_processes: where('active_processes', 'gt', 0),
		archived_processes: where('archived_processes', 'gt', 0),
	},
	// The options of the node have no effect on tags.
	apiStatuses: { active: 'every', archived: 'every', completed: 'every', draft: 'every', issue: 'every' },
	needsEveryStatus: true,
	searchColumns: ['title'],
};

export const GROUPS: List = {
	name: 'Groups',
	path: '/groups',
	order: [by('created_at')],
	sorts: { created_at: 'created_at', name: 'name', updated_at: 'last_updated' },
	searchColumns: ['name', 'description'],
};

export const MEMBERS: List = {
	name: 'Members',
	path: '/users',
	order: [by('created_at')],
	sorts: {
		created_at: 'created_at',
		name: 'name',
		created: 'created_at',
		first_name: 'name',
		email: 'email',
		role: 'role',
		last_accessed_at: 'last_accessed_at',
	},
	searchColumns: ['name', 'email'],
};

/** A Limit as a page size, from 1 to 100. An expression can give null, a text or a number below 1. */
export const sizeOf = (limit: unknown) =>
	Math.min(Math.abs(Math.trunc(Number(limit))) || DEFAULT_LIMIT, PAGE_SIZE);

/** The whole items of these rows, in the same order. One that the user can no longer read has a record of null. */
function recordsOf(rows: IDataObject[]): IDataObject[] {
	if (rows.some((row) => row.record === undefined)) {
		throw new Error('Tallyfy gave this list without the whole items. Try again later.');
	}
	return rows.map((row) => row.record as IDataObject | null).filter((record) => record !== null);
}

/** The parts of a comma-separated text. An expression can give a number or nothing for it. */
const partsOf = (text: unknown): string[] =>
	String(text ?? '').split(',').map((part) => part.trim()).filter(Boolean);

/** The entry for a word. Tallyfy's API takes `due_soon`, `due-soon` and `dueSoon` for the same. */
function named<T>(entries: Record<string, T>, word: string): T | undefined {
	const plain = (text: string) => text.toLowerCase().replace(/[-_ ]/g, '');
	return Object.entries(entries).find(([name]) => plain(name) === plain(word))?.[1];
}

/**
 * What a list makes of one Status. One that it does not have is an error where Tallyfy would give
 * every item, because a list that ignores its filter looks the same as one that applied it
 * (tallyfy/n8n#63).
 */
function statusIn(list: List, word: string): Status {
	const status = named({ ...list.statuses, ...list.apiStatuses }, word) ?? list.unknownStatus;
	if (status === undefined) {
		const options = Object.keys(list.statuses ?? {}).join(', ');
		throw new Error(`${list.name} have no status "${word}". Choose one of: ${options}.`);
	}
	return status;
}

/** What the Status filter asks for. Guests, groups and members have no status, and ignore it. */
function statusOf(list: List, text: unknown): Status {
	const statuses = list.apiStatuses ? partsOf(text).map((word) => statusIn(list, word)) : [];
	if (statuses.length < 2) return statuses[0] ?? 'every';
	if (statuses.includes(ARCHIVED) && !list.needsEveryStatus) {
		// The API reads either the archived ones or the others.
		throw new Error(`${list.name} take the status "archived" only on its own.`);
	}
	const [decides, addsNothing]: Status[] = list.needsEveryStatus ? ['none', 'every'] : ['every', 'none'];
	if (statuses.includes(decides)) return decides;
	const conditions = statuses.filter((status) => typeof status === 'object');
	if (!conditions.length) return addsNothing;
	return list.needsEveryStatus ? { logic: 'and', filters: conditions } : anyOf(conditions);
}

/** The order that Sort By asks for, or undefined when the list does not know it. */
function sortBy(list: List, text: unknown): IDataObject[] | undefined {
	const order = partsOf(text).flatMap((word) => {
		const dir = word.startsWith('-') ? 'desc' : 'asc';
		const sort = named(list.sorts ?? {}, word);
		return typeof sort === 'string' ? [by(sort, dir)] : (sort?.(dir) ?? []);
	});
	// The API takes a column once, and the first one is the one that counts.
	const columns = order.map(({ column }) => column);
	return order.length ? order.filter(({ column }, i) => columns.indexOf(column) === i) : undefined;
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
		const { query } = await this.ask(list, filters);
		return query ? recordsOf(await this.everyRow(list, query)) : [];
	}

	/** The first items, 100 at most: `data` and `meta`, as Get Many gives them without Return All. */
	async first(list: List, limit: unknown, filters: ListFilters = {}): Promise<IDataObject> {
		const size = sizeOf(limit);
		const { query, visible } = await this.ask(list, filters);
		const { rows, total } = query ? await this.page(list, { ...query, count: true }, size) : { rows: [], total: 0 };
		const data = recordsOf(rows);
		const meta: IDataObject = { pagination: pageOf(data, total, size) };
		if (list.visible) {
			meta.visible_tasks_total = visible ? (await this.page(list, { ...visible, count: true }, 1)).total : 0;
		}
		return { data, meta };
	}

	/** The first items that a search for this text gives. Its `meta` is shown only when there are none. */
	async findByName(list: List, text: string): Promise<IDataObject> {
		const query = { ...(await this.search(list, text)), record: true };
		const data = recordsOf((await this.page(list, query, FOUND_BY_NAME)).rows);
		return { data, meta: { pagination: pageOf(data, data.length, FOUND_BY_NAME) } };
	}

	/** The newest rows, each as its `id` and its `date`. */
	async newest({ list, sort, filter }: Newest, most: number): Promise<IDataObject[]> {
		const order = sortBy(list, sort) as IDataObject[];
		const date = order[0].column as string;
		const query = { filter, sort: order, columns: [date] };
		const rows: IDataObject[] = [];
		let cursor: string | undefined;
		do {
			const page = await this.page(list, query, Math.min(most, PAGE_SIZE), cursor);
			rows.push(...page.rows.map((row) => ({ id: row.id, date: row[date] })));
			cursor = page.next;
		} while (cursor && rows.length < most);
		return rows;
	}

	/** The same for the first 100 of these ids. Archived rows come only when all of them are archived. */
	async newestAmong(ids: string[], source: Newest): Promise<IDataObject[]> {
		const those = where('id', 'in', ids.slice(0, PAGE_SIZE));
		const rows = await this.newest({ ...source, filter: allOf(source.filter, those) }, PAGE_SIZE);
		return rows.length ? rows : await this.newest({ ...source, filter: allOf(source.filter, those, ARCHIVED) }, PAGE_SIZE);
	}

	/** Fails when nobody in the organization has this id. */
	async checkMember(id: string): Promise<void> {
		const { rows } = await this.page(MEMBERS, { filter: where('id', 'eq', id) }, 1);
		if (!rows.length) throw new Error(`No member has the ID ${id}.`);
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

	private async ask(list: List, filters: ListFilters): Promise<Asked> {
		const status = statusOf(list, filters.status);
		const condition = typeof status === 'object' ? status : undefined;
		const tags = await this.tagged(list, filters.tag);
		if (tags === 'none') return {}; // no tag has the name
		const found = await this.search(list, filters.q, status === ARCHIVED ? ARCHIVED : undefined);
		const visible = list.visible?.(allOf(condition, tags), found);
		if (status === 'none') return { visible };
		const query = { ...found, filter: allOf(condition, tags, found.filter), sort: sortBy(list, filters.sort), record: true };
		return { query, visible };
	}

	private async search(list: List, text?: string | null, archived?: IDataObject): Promise<Query> {
		const wanted = String(text ?? '').trim();
		if (!wanted || !list.searchColumns) return {};
		if (list.idInSearch?.test(wanted)) return { search: wanted };
		const matches = list.searchColumns.map((column) => where(column, 'contains', wanted));
		if (list.inProcesses) {
			// A task is also found by the name of its process. When more processes have the text than fit in
			// the filter, the API's own search does it. That one finds a task by its description too.
			const inTheName = { filter: allOf(where('name', 'contains', wanted), archived) };
			const processes = await this.rowsUpTo(IDS_IN_A_FILTER, PROCESSES, inTheName);
			if (!processes) return { search: wanted };
			matches.push(...namesOneOf('process', processes));
		}
		return { filter: anyOf(matches) };
	}

	/** The rows with the tags that a comma-separated text names, by title or by id. */
	private async tagged(list: List, text?: string | null): Promise<IDataObject | undefined | 'none'> {
		const names = partsOf(text);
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

	/** All rows, page after page. */
	private async everyRow(list: List, query: Query): Promise<IDataObject[]> {
		return (await this.rowsUpTo(Infinity, list, query)) as IDataObject[];
	}

	/**
	 * All rows, or undefined when there are more than `most`. The count that comes with the first page
	 * says so at once, unless it is not known. By id, as a row that changes place meanwhile can come twice.
	 */
	private async rowsUpTo(most: number, list: List, query: Query): Promise<IDataObject[] | undefined> {
		const rows = new Map<unknown, IDataObject>();
		let cursor: string | undefined;
		do {
			const page = await this.page(list, { ...query, count: !cursor && most < Infinity }, PAGE_SIZE, cursor);
			for (const row of page.rows) rows.set(row.id, row);
			if (Math.max(page.atLeast, rows.size) > most) return undefined;
			cursor = page.next;
		} while (cursor);
		return [...rows.values()];
	}

	private async page(list: List, query: Query, size: number, cursor?: string) {
		const filter = list.only ? allOf(list.only, query.filter) : query.filter;
		const answer = await this.request('POST', `${list.path}/query`, {
			v: 1,
			columns: query.columns ?? [],
			...(query.record && { record: true }),
			page_size: size,
			sort: query.sort ?? list.order,
			...(filter && { filter }),
			...(query.search && { search: query.search }),
			...(query.count && { count: 'exact' }),
			...(cursor && { cursor }),
		});
		const rows = answer.data as IDataObject[];
		const { hasMore, nextCursor, count, countIsEstimate, countIsAtLeast } = answer.meta as IDataObject;
		// The API stops counting a long list after a moment, and then it gives no number, a guess or a part.
		const counted = countIsEstimate ? null : ((count ?? null) as number | null);
		return {
			rows,
			atLeast: counted ?? rows.length,
			total: hasMore || cursor ? (countIsAtLeast ? null : counted) : rows.length,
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
