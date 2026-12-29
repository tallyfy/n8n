import type { IDataObject, INodeExecutionData, INodeParameters } from 'n8n-workflow';
import { NodeHelpers, sleep } from 'n8n-workflow';
import { Tallyfy } from '../../nodes/Tallyfy/Tallyfy.node';
import { createContextMock } from '../helpers/mocks';
import { HttpFailure, QueryServer } from '../helpers/queryServer';
import type { Table } from '../helpers/queryServer';

/**
 * The lists the node reads through the query routes, against a server in memory. The node runs for
 * real, so what counts here is the items that come out, and the requests only where they matter.
 */

jest.mock('n8n-workflow', () => ({
	...jest.requireActual<object>('n8n-workflow'),
	sleep: jest.fn(async () => undefined),
}));

const TAG = { hr: 'a'.repeat(32), sales: 'b'.repeat(32), salesUk: 'c'.repeat(32) };

/** A record has more fields than a row can show. */
const whole = (row: IDataObject) => ({ id: row.id, name: row.name ?? row.title, only_in_the_record: `all of ${row.id}` });

function process(id: string, fields: IDataObject = {}): IDataObject {
	return {
		id, name: `Process ${id}`, status: 'active', archived: false, started_at: '2026-01-01T00:00:00Z',
		last_updated: '2026-01-01T00:00:00Z', tags: [], number: `process-${id}`, ...fields,
	};
}

function task(id: string, fields: IDataObject = {}): IDataObject {
	return {
		id, title: `Task ${id}`, status: 'not-started', state: 'active', has_problem: false, archived: false,
		process: null, position: 1, completed_at: null, created_at: '2026-01-01T00:00:00Z', tags: [], ...fields,
	};
}

function blueprint(id: string, fields: IDataObject = {}): IDataObject {
	return {
		id, title: `Blueprint ${id}`, summary: null, type: 'procedure', status: 'draft', is_pinned: false, starred: false,
		steps_count: 0, use_case: null, department: null, explanation_video: null, created_at: '2026-01-01T00:00:00Z',
		last_updated: '2026-01-01T00:00:00Z', archived_at: null, archived: false, can_read: true, tags: [], ...fields,
	};
}

const taskPath = (row: IDataObject) =>
	`${row.process ? `/runs/${(row.process as IDataObject).id}` : ''}/tasks/${row.id}`;

/** A small organization, with one row for each status of each list. */
function sample(): Record<string, Table> {
	const tasks = [
		task('t1', { process: { id: 'p1', label: 'Hire Ana' }, tags: [{ id: TAG.sales, label: 'Sales' }] }),
		task('t2', { status: 'completed', state: 'completed', completed_at: '2026-01-05T00:00:00Z' }),
		task('t3', { has_problem: true }),
		task('t4', { status: 'auto-skipped', state: 'hidden', process: { id: 'p1', label: 'Hire Ana' } }),
		task('t5', { archived: true, process: { id: 'p4', label: 'Old one' } }),
	];
	return {
		'/runs': {
			rows: [
				process('p1', { name: 'Hire Ana', tags: [{ id: TAG.hr }, { id: TAG.sales }], started_at: '2026-01-01T00:00:00Z' }),
				process('p2', { name: 'Sell to Bo', status: 'complete', tags: [{ id: TAG.sales }], started_at: '2026-01-02T00:00:00Z' }),
				process('p3', { name: 'Audit', status: 'issue', started_at: '2026-01-03T00:00:00Z' }),
				process('p4', { name: 'Old one', archived: true }),
			],
			record: (row) => ({
				...whole(row),
				archived_at: row.archived ? '2026-01-09' : null,
				tasks: { data: tasks.filter((one) => (one.process as IDataObject)?.id === row.id && one.status !== 'auto-skipped').map(whole) },
			}),
		},
		'/checklists': {
			rows: [
				blueprint('b1', { title: 'Alpha', status: 'completed', last_updated: '2026-01-03T00:00:00Z', tags: [{ id: TAG.hr }] }),
				blueprint('b2', { title: 'Beta', last_updated: '2026-01-02T00:00:00Z', tags: [{ id: TAG.sales }] }),
				blueprint('b3', { title: 'Gone', archived: true, archived_at: '2026-01-04T00:00:00Z', can_read: false }),
			],
			record: (row) => ({
				...whole(row),
				steps: { data: Array.from({ length: row.id === 'b1' ? 120 : 0 }, (_, i) => ({ id: `s${i + 1}`, position: i + 1 })) },
			}),
		},
		'/tasks': { rows: tasks, record: whole, recordPath: taskPath },
		'/guests/G1/tasks': {
			rows: [
				task('g1', { state: ['active', 'active_visible'] }),
				task('g2', { status: 'completed', state: ['completed'] }),
				task('g3', { state: ['active', 'active_visible'], has_problem: true }),
			],
			record: whole,
		},
		'/guests': {
			rows: [{ id: '1', email: 'bo+x@example.com', name: 'Bo', created_at: '2026-01-01' }],
			record: whole,
			recordPath: (row) => `/guests/${encodeURIComponent(String(row.email))}`,
		},
		'/tags': {
			rows: [
				{ id: TAG.hr, title: 'HR', created_at: '2026-01-01' },
				{ id: TAG.sales, title: 'Sales', created_at: '2026-01-02' },
				{ id: TAG.salesUk, title: 'Sales UK', created_at: '2026-01-03' },
			],
			record: whole,
		},
		'/groups': {
			rows: [
				{
					id: 'gr1', name: 'Legal', description: 'Lawyers', logo: null, created_at: '2026-01-01', last_updated: '2026-01-02',
					members: [{ id: '101', label: 'Ana' }], guests: [{ id: '7', label: 'bo@example.com' }],
				},
				{
					id: 'gr2', name: 'Finance', description: null, logo: null, created_at: '2026-01-02', last_updated: '2026-01-03',
					members: [], guests: [],
				},
			],
		},
		'/users': { rows: [{ id: '101', name: 'Ana Ito', email: 'ana@example.com', created_at: '2026-01-01' }] },
	};
}

/** Runs one operation and gives its items, with the server that answered. */
async function run(params: Record<string, unknown>, server = new QueryServer(sample())) {
	const { ctx } = createContextMock({ params, httpImpl: server.handle });
	const result = (await new Tallyfy().execute.call(ctx)) as INodeExecutionData[][];
	return { items: result[0].map((item) => item.json), server };
}

const all = (resource: string, filters: IDataObject = {}, operation = 'getAll', more: IDataObject = {}) => ({
	resource, operation, returnAll: true, filters, ...more,
});
const limited = (resource: string, limit: number, filters: IDataObject = {}) => ({
	resource, operation: 'getAll', returnAll: false, limit, filters,
});
const ids = (items: IDataObject[]) => items.map((item) => item.id);

/** A server with this many processes, launched one after the other. */
const manyProcesses = (count: number) =>
	new QueryServer({
		'/runs': {
			rows: Array.from({ length: count }, (_, i) =>
				process(`p${String(i + 1).padStart(4, '0')}`, { started_at: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString() })),
			record: whole,
		},
	});

describe('Return All gives every item once', () => {
	it('reads page after page by the cursor, 100 rows at a time', async () => {
		const { items, server } = await run(all('process'), manyProcesses(250));
		expect(items).toHaveLength(250);
		expect(new Set(ids(items)).size).toBe(250);
		expect(ids(items).slice(0, 2)).toEqual(['p0001', 'p0002']);

		const pages = server.queries('/runs');
		expect(pages.map((page) => page.page_size)).toEqual([100, 100, 100]);
		expect(pages.map((page) => page.cursor !== undefined)).toEqual([false, true, true]);
		expect(pages.map((page) => page.count)).toEqual(['exact', undefined, undefined]); // a count costs time
		expect(server.reads).toHaveLength(250);
	});

	it('gives a row once when it comes on two pages', async () => {
		const server = manyProcesses(150);
		const { rows } = server.tables['/runs'];
		// While the first page is on its way, a new process takes a place before the ones that were read.
		server.before = (_request, count) => {
			if (count === 2) rows.push(process('p0000', { started_at: '2025-12-31T00:00:00Z' }));
		};
		const { items } = await run(all('process'), server);
		expect(ids(items).filter((id) => id === 'p0100')).toHaveLength(1);
		expect(new Set(ids(items)).size).toBe(items.length);
	});

	it('asks once when nothing is found, and gives no item', async () => {
		const { items, server } = await run(all('process', { q: 'no such name' }));
		expect(items).toEqual([]);
		expect(server.sent).toHaveLength(1);
	});
});

describe('An item is the whole record', () => {
	it.each([
		['process', {}, ['p1', 'p2', 'p3']],
		['blueprint', {}, ['b1', 'b2']],
		['task', {}, ['t1', 't2', 't3', 't4']],
		['guest', {}, ['1']],
		['tag', {}, [TAG.hr, TAG.sales, TAG.salesUk]],
	])('%s: every item has the fields that a row lacks', async (resource, filters, expected) => {
		const { items } = await run(all(resource, filters));
		expect(ids(items)).toEqual(expected);
		expect(items.map((item) => item.only_in_the_record)).toEqual(expected.map((id) => `all of ${id}`));
	});

	it('leaves out a record that is gone by the time it is read', async () => {
		const server = new QueryServer(sample());
		server.before = ({ path }) => {
			if (path === '/runs/p2') throw new HttpFailure('404', 'gone');
		};
		expect(ids((await run(all('process'), server)).items)).toEqual(['p1', 'p3']);
	});

	it('stops at any other error, and does not give a list that is short', async () => {
		const server = new QueryServer(sample());
		server.before = ({ path }) => {
			if (path === '/runs/p2') throw new HttpFailure('403', 'not yours');
		};
		await expect(run(all('process'), server)).rejects.toMatchObject({ httpCode: '403' });
	});

	it('gives a blueprint that the user may not open as the list shows it, and does not try to open it', async () => {
		const { items, server } = await run(all('blueprint', { status: 'archived' }));
		expect(items).toEqual([expect.objectContaining({ id: 'b3', title: 'Gone', can_read: false })]);
		expect(server.reads).toEqual([]);
	});

	it('gives groups from their rows, with the ids and addresses a workflow knows', async () => {
		const { items, server } = await run(all('group'));
		expect(items[0]).toEqual({
			id: 'gr1', name: 'Legal', description: 'Lawyers', logo: null, created_at: '2026-01-01', last_updated: '2026-01-02',
			members: [101], guests: ['bo@example.com'],
		});
		expect(server.sent).toHaveLength(1);
	});
});

describe('Tasks of one process are read together', () => {
	/** `count` tasks in process `p1`, one of them hidden by a rule, then one in `p2` and one on its own. */
	function tasksServer(count: number) {
		const rows = [
			...Array.from({ length: count }, (_, i) => task(`a${i + 1}`, { process: { id: 'p1' }, position: i + 1 })),
			task('b1', { process: { id: 'p2' } }),
			task('c1'),
		];
		rows[1].status = 'auto-skipped';
		return new QueryServer({
			'/runs': {
				rows: [process('p1'), process('p2')],
				record: (row) => ({
					...whole(row),
					tasks: { data: rows.filter((one) => (one.process as IDataObject)?.id === row.id && one.status !== 'auto-skipped').map(whole) },
				}),
			},
			'/tasks': { rows, record: whole, recordPath: taskPath },
		});
	}

	it('five tasks or more take one read, and the hidden one is read by its id', async () => {
		const { items, server } = await run(all('task'), tasksServer(5));
		expect(ids(items)).toEqual(['a1', 'a2', 'a3', 'a4', 'a5', 'b1', 'c1']);
		expect(items.every((item) => item.only_in_the_record === `all of ${item.id}`)).toBe(true);
		expect(server.reads).toEqual(['/runs/p1', '/runs/p1/tasks/a2', '/runs/p2/tasks/b1', '/tasks/c1']);
	});

	it('four tasks are read one by one', async () => {
		const { server } = await run(all('task'), tasksServer(4));
		expect(server.reads).not.toContain('/runs/p1');
		expect(server.reads).toHaveLength(6);
	});

	it('Process > Get Tasks gives every task in order, with the hidden ones, as one item', async () => {
		const { items } = await run({ resource: 'process', operation: 'getTasks', processId: 'p1' }, tasksServer(120));
		expect(items).toHaveLength(1);
		expect(ids(items[0].data as IDataObject[])).toEqual(Array.from({ length: 120 }, (_, i) => `a${i + 1}`));
		expect((items[0].meta as IDataObject).pagination).toMatchObject({ total: 120, count: 120, current_page: 1, total_pages: 1 });
	});

	it('Process > Get Tasks reads an archived process too', async () => {
		const { items } = await run({ resource: 'process', operation: 'getTasks', processId: 'p4' });
		expect(ids(items[0].data as IDataObject[])).toEqual(['t5']);
	});
});

describe('A limited list stays one item with data and meta', () => {
	it('gives the first items and counts all of them', async () => {
		const { items } = await run(limited('process', 2));
		expect(items).toHaveLength(1);
		expect(ids(items[0].data as IDataObject[])).toEqual(['p1', 'p2']);
		expect(items[0].meta).toEqual({
			pagination: { total: 3, count: 2, per_page: 2, current_page: 1, total_pages: 2, links: {} },
		});
	});

	it('gives 100 items at most', async () => {
		const { items, server } = await run(limited('process', 500), manyProcesses(120));
		expect(items[0].data).toHaveLength(100);
		expect(server.queries('/runs')).toHaveLength(1);
	});

	it('tasks keep visible_tasks_total, which leaves out the ones that a rule has hidden', async () => {
		const { items } = await run(limited('task', 1));
		expect(items[0].meta).toMatchObject({ pagination: { total: 4 }, visible_tasks_total: 3 });
	});
});

// tallyfy/n8n#63: Completed and Draft were sent under names that the API does not know, and it
// ignored them. So each option is checked by the condition that is sent and by what comes back.
describe('The Status filter (#63)', () => {
	it.each([
		['blueprint', 'active', undefined, ['b1', 'b2']], // archived ones are left out anyway
		['blueprint', 'archived', 'archived eq true', ['b3']],
		['blueprint', 'completed', 'status eq completed', ['b1']],
		['blueprint', 'draft', 'status neq completed', ['b2']],
		['process', 'active', 'status eq active', ['p1']],
		['process', 'archived', 'archived eq true', ['p4']],
		['process', 'completed', 'status eq complete', ['p2']],
		['process', 'issue', 'status eq issue', ['p3']],
		['task', 'active', 'state eq active', ['t1', 't3']],
		['task', 'archived', 'archived eq true', ['t5']],
		['task', 'completed', 'status eq completed', ['t2']],
		['task', 'issue', 'has_problem eq true', ['t3']],
		['task of a guest', 'active', 'state eq active', ['g1', 'g3']],
		['task of a guest', 'completed', 'status eq completed', ['g2']],
		['task of a guest', 'issue', 'has_problem eq true', ['g3']],
	])('%s: %s asks for %s', async (list, status, condition, expected) => {
		const ofGuest = list === 'task of a guest';
		const { items, server } = await run(
			ofGuest ? all('task', { status }, 'getGuestTasks', { guestId: 'G1' }) : all(list, { status }),
		);
		expect(ids(items)).toEqual(expected);
		const filter = server.sent[0].body?.filter as { filters: IDataObject[] } | undefined;
		expect(filter?.filters.map(({ column, operator, value }) => `${column} ${operator} ${value}`).join()).toBe(condition);
	});

	it.each([
		['getMyTasks', 'active', 'active'],
		['getMyTasks', 'completed', 'complete'],
		['getMyTasks', 'issue', 'has_problem'],
		['getUserTasks', 'active', 'active'],
		['getUserTasks', 'completed', 'complete'],
		['getUserTasks', 'issue', 'has_problem'],
	])('%s sends %s as %s', async (operation, status, sent) => {
		const { ctx, httpMock } = createContextMock({
			params: { resource: 'task', operation, userId: 'U1', returnAll: false, limit: 5, filters: { status } },
			httpResponses: [{ data: [] }],
		});
		await new Tallyfy().execute.call(ctx);
		expect(httpMock.captured[0].options.qs).toMatchObject({ status: sent });
	});

	it.each([
		['process', 'getAll', 'draft', 'Processes have no status "draft". Choose one of: active, archived, completed, issue.'],
		['task', 'getAll', 'draft', 'Tasks have no status "draft"'],
		['blueprint', 'getAll', 'issue', 'Blueprints have no status "issue"'],
		['process', 'getAll', 'no-such-status', 'Processes have no status "no-such-status"'],
		['task', 'getMyTasks', 'archived', 'A member\'s tasks have no status "archived"'],
		['task', 'getUserTasks', 'draft', 'A member\'s tasks have no status "draft"'],
		['task', 'getGuestTasks', 'archived', 'A guest\'s tasks have no status "archived"'],
	])('%s %s says so when it has no status "%s", and asks for nothing', async (resource, operation, status, message) => {
		const server = new QueryServer(sample());
		const params = { ...all(resource, { status }, operation), guestId: 'G1', userId: 'U1' };
		await expect(run(params, server)).rejects.toThrow(message);
		expect(server.sent).toEqual([]);
	});

	it('keeps the option values that a saved workflow holds, and n8n still loads them', () => {
		const { description } = new Tallyfy();
		const load = (resource: string) =>
			NodeHelpers.getNodeParameters(
				description.properties,
				{ ...all(resource, { status: 'completed', tag: 'HR' }) } as INodeParameters,
				true,
				false,
				{ typeVersion: 1 },
				description,
			) as INodeParameters;
		for (const resource of ['process', 'blueprint', 'task']) {
			expect(load(resource).filters).toEqual({ status: 'completed', tag: 'HR' });
		}
		// These lists have no status and no tags to filter by, so n8n does not offer either there.
		for (const resource of ['guest', 'tag', 'group', 'user']) {
			expect(load(resource).filters).toEqual({});
		}
	});

	it.each(['guest', 'tag', 'group'])('%s ignores a Status and a Tags value that was saved', async (resource) => {
		const { items } = await run(all(resource, { status: 'completed', tag: 'HR' }));
		expect(items.length).toBeGreaterThan(0);
	});
});

describe('The Tags filter takes names and ids', () => {
	it.each([
		['a process with one tag, by name', 'process', 'sales', ['p1', 'p2']],
		['a process with one tag, by id', 'process', TAG.sales, ['p1', 'p2']],
		['a process needs all of them', 'process', `HR, ${TAG.sales}`, ['p1']],
		['a blueprint needs one of them', 'blueprint', 'HR, Sales', ['b1', 'b2']],
		['a blueprint takes a whole name only', 'blueprint', 'Sal', []],
		['a task is found by a part of the name', 'task', 'Sal', ['t1']],
		['a task needs one tag with every name in it', 'task', 'Sal, UK', []],
		['a name that no tag has', 'process', 'nothing', []],
		['commas alone are no filter', 'process', ' , ', ['p1', 'p2', 'p3']],
	])('%s', async (_name, resource, tag, expected) => {
		expect(ids((await run(all(resource, { tag }))).items)).toEqual(expected);
	});

	it('gives an empty item, with meta, when no tag has the name', async () => {
		const { items } = await run(limited('task', 5, { tag: 'nothing' }));
		expect(items).toEqual([{
			data: [],
			meta: {
				pagination: { total: 0, count: 0, per_page: 5, current_page: 1, total_pages: 1, links: {} },
				visible_tasks_total: 0,
			},
		}]);
	});
});

describe('Search', () => {
	it.each([
		['a process by a part of its name', 'process', 'hire', ['p1']],
		['a process by its number', 'process', 'process-12', []],
		['a blueprint by a part of its name', 'blueprint', 'ET', ['b2']],
		['a task by its name', 'task', 'task t2', ['t2']],
		['a task by the name of its process', 'task', 'hire ana', ['t1', 't4']],
		['a guest by the address', 'guest', 'bo+', ['1']],
		['a tag by its name', 'tag', 'uk', [TAG.salesUk]],
		['a group by its description', 'group', 'lawyer', ['gr1']],
	])('finds %s', async (_name, resource, q, expected) => {
		expect(ids((await run(all(resource, { q }))).items)).toEqual(expected);
	});

	it('sends an id or a number as a search, which finds the one it names', async () => {
		for (const q of ['process-12', '#process-12', 'd'.repeat(32)]) {
			const { server } = await run(all('process', { q }));
			expect(server.queries('/runs')[0]).toMatchObject({ search: q });
		}
	});

	it('finds an archived task by the name of its archived process', async () => {
		expect(ids((await run(all('task', { q: 'old one', status: 'archived' }))).items)).toEqual(['t5']);
	});

	it('splits the ids of many processes over conditions that a filter takes', async () => {
		const server = manyProcesses(250);
		server.tables['/tasks'] = { rows: [task('t1', { process: { id: 'p0250' } })], record: whole, recordPath: taskPath };
		expect(ids((await run(all('task', { q: 'process' }), server)).items)).toEqual(['t1']);
	});
});

describe('Sort By', () => {
	it.each([
		['process', 'name', ['p3', 'p1', 'p2']],
		['process', '-created_at', ['p3', 'p2', 'p1']],
		['blueprint', '-name', ['b2', 'b1']],
		['blueprint', 'updated_at', ['b2', 'b1']],
		['task', '-name', ['t4', 't3', 't2', 't1']],
		['tag', '-name', [TAG.salesUk, TAG.sales, TAG.hr]],
		['group', 'name', ['gr2', 'gr1']],
		// Tags have no date of a change, so the usual order stays.
		['tag', '-updated_at', [TAG.hr, TAG.sales, TAG.salesUk]],
	])('%s by %s', async (resource, sort, expected) => {
		expect(ids((await run(all(resource, { sort }))).items)).toEqual(expected);
	});
});

describe('The ID Finder keeps its answer', () => {
	it.each([
		['findProcessId', 'hire', { id: 'p1', name: 'Hire Ana', type: 'Process' }],
		['findTaskId', 'task t2', { id: 't2', name: 'Task t2', type: 'Task' }],
		['findBlueprintId', 'alpha', { id: 'b1', name: 'Alpha', type: 'Blueprint' }],
		['findGroupId', 'legal', { id: 'gr1', name: 'Legal', type: 'Group' }],
		// A number, and the e-mail address as the name, as before.
		['findUserId', 'ito', { id: 101, name: 'ana@example.com', type: 'User' }],
	])('%s', async (operation, searchTerm, expected) => {
		const { items, server } = await run({ resource: 'idFinder', operation, searchTerm });
		expect(items).toEqual([expected]);
		expect(server.reads).toEqual([]);
	});

	it('gives the first 10, and an empty list when nothing is found', async () => {
		const found = await run({ resource: 'idFinder', operation: 'findProcessId', searchTerm: 'process' }, manyProcesses(30));
		expect(found.items).toHaveLength(10);
		const none = await run({ resource: 'idFinder', operation: 'findProcessId', searchTerm: 'no such name' });
		expect(none.items).toEqual([expect.objectContaining({ data: [] })]);
	});
});

describe('Blueprint > List Steps', () => {
	it('gives every step in order, as one item, with one request', async () => {
		const { items, server } = await run({ resource: 'blueprint', operation: 'listSteps', blueprintId: 'b1' });
		expect(items).toHaveLength(1);
		expect((items[0].data as IDataObject[]).map((step) => step.position)).toEqual(Array.from({ length: 120 }, (_, i) => i + 1));
		expect((items[0].meta as IDataObject).pagination).toMatchObject({ total: 120, current_page: 1, total_pages: 1 });
		expect(server.sent).toEqual([{ method: 'GET', path: '/checklists/b1', qs: { with: 'steps' } }]);
	});

	it('gives an empty list for a blueprint with no steps', async () => {
		const { items } = await run({ resource: 'blueprint', operation: 'listSteps', blueprintId: 'b2' });
		expect(items[0].data).toEqual([]);
	});
});

describe('The API\'s limit of requests a minute', () => {
	const waits = () => (sleep as jest.Mock).mock.calls.map(([time]) => time as number);

	it('reads the first 100 records without a wait, and the ones after it 5 a second', async () => {
		await run(all('process'), manyProcesses(100));
		expect(waits()).toEqual([]);
		await run(all('process'), manyProcesses(130));
		expect(waits()).toHaveLength(6);
		// The clock does not move here, so the last of 30 reads waits its turn: five batches of 5 at 200 ms.
		expect(Math.max(...waits())).toBeGreaterThan(4500);
		expect(Math.max(...waits())).toBeLessThanOrEqual(5000);
	});

	it.each(['429', '500', '530', 'ECONNRESET', 'ECONNABORTED'])('waits and asks again after a %s', async (code) => {
		const server = new QueryServer(sample());
		server.before = (_request, count) => {
			if (count === 2) throw new HttpFailure(code, 'not now');
		};
		expect(ids((await run(all('process'), server)).items)).toEqual(['p1', 'p2', 'p3']);
		expect(waits()).toEqual([20_000]);
	});

	it('gives up after four tries', async () => {
		const busy = new QueryServer(sample());
		busy.before = () => { throw new HttpFailure('429', 'too many requests'); };
		await expect(run(all('process'), busy)).rejects.toMatchObject({ httpCode: '429' });
		expect(busy.sent).toHaveLength(4);
	});

	// Not yours, no such address, and an execution that someone stopped.
	it.each(['403', 'ENOTFOUND', 'ERR_CANCELED'])('tries once when the failure is %s', async (code) => {
		const server = new QueryServer(sample());
		server.before = () => { throw new HttpFailure(code, 'no'); };
		await expect(run(all('process'), server)).rejects.toThrow();
		expect(server.sent).toHaveLength(1);
	});
});
