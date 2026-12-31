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
		id, title: `Blueprint ${id}`, status: 'draft', is_pinned: false, created_at: '2026-01-01T00:00:00Z',
		last_updated: '2026-01-01T00:00:00Z', archived: false, tags: [], ...fields,
	};
}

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
			record: (row) => ({ ...whole(row), archived_at: row.archived ? '2026-01-09' : null }),
		},
		'/checklists': {
			rows: [
				blueprint('b1', { title: 'Alpha', status: 'completed', last_updated: '2026-01-03T00:00:00Z', tags: [{ id: TAG.hr }] }),
				blueprint('b2', { title: 'Beta', last_updated: '2026-01-02T00:00:00Z', tags: [{ id: TAG.sales }] }),
				blueprint('b3', { title: 'Gone', archived: true }),
			],
			record: (row) => ({
				...whole(row),
				steps: { data: Array.from({ length: row.id === 'b1' ? 120 : 0 }, (_, i) => ({ id: `s${i + 1}`, position: i + 1 })) },
			}),
		},
		'/tasks': { rows: tasks, record: whole },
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
					id: 'gr1', name: 'Legal', description: 'Lawyers', created_at: '2026-01-01', last_updated: '2026-01-02',
				},
				{ id: 'gr2', name: 'Finance', description: null, created_at: '2026-01-02', last_updated: '2026-01-03' },
			],
			record: whole,
		},
		'/users': {
			rows: [
				{ id: '101', name: 'Ito Ana', email: 'ana@example.com', created_at: '2026-01-01' },
				{ id: '102', name: 'Bo Ek', email: 'bo@example.com', created_at: '2026-01-02' },
			],
			// The id is a number in the record and a text in the row, and the record has no `name`.
			record: ({ id, email }) => ({ id: Number(id), email, only_in_the_record: `all of ${id}` }),
		},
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
		expect(pages.map((page) => page.count)).toEqual([undefined, undefined, undefined]); // a count costs time
		expect(pages.map((page) => page.record)).toEqual([true, true, true]);
		expect(server.sent).toHaveLength(3); // the records come with the pages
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
		['group', {}, ['gr1', 'gr2']],
		['user', {}, [101, 102]],
	])('%s: an item is the record of its row, with nothing added', async (resource, filters, expected) => {
		const { items } = await run(all(resource, filters));
		expect(ids(items)).toEqual(expected);
		expect(items.map((item) => item.only_in_the_record)).toEqual(expected.map((id) => `all of ${id}`));
		expect(items.some((item) => 'record' in item)).toBe(false);
	});

	it('a limited list and the tasks of a guest have it too', async () => {
		const tag = (await run(limited('tag', 1))).items[0].data as IDataObject[];
		expect(tag).toEqual([{ id: TAG.hr, name: 'HR', only_in_the_record: `all of ${TAG.hr}` }]);
		const { items } = await run(all('task', {}, 'getGuestTasks', { guestId: 'G1' }));
		expect(items.map((item) => item.only_in_the_record)).toEqual(['all of g1', 'all of g2', 'all of g3']);
	});

	it('leaves out an item that was deleted while its page was read', async () => {
		const server = new QueryServer(sample());
		server.tables['/runs'].record = (row) => (row.id === 'p2' ? null : whole(row));
		expect(ids((await run(all('process'), server)).items)).toEqual(['p1', 'p3']);
	});

	it('asks for whole records only when it gives them', async () => {
		const { server } = await run(limited('task', 5, { q: 'hire', tag: 'Sales' }));
		const asked = server.sent.map(({ path, body }) => [path, body?.record ?? false, body?.columns]);
		expect(asked).toEqual([
			['/tags/query', false, []], // which tags have this name
			['/runs/query', false, []], // which processes have this name
			['/tasks/query', true, []],
			['/tasks/query', false, []], // the count for visible_tasks_total
		]);
	});

	it('says what the API said when it does not know whole records, and gives no empty items', async () => {
		const server = new QueryServer(sample());
		server.fields = server.fields.filter((field) => field !== 'record');
		await expect(run(all('process'), server)).rejects.toMatchObject({
			httpCode: '422',
			message: "Tallyfy refused this request: 'record' is not part of the query contract.",
		});
		expect(server.sent).toHaveLength(1);
	});

	it('leaves the message of any other refusal to n8n', async () => {
		const server = new QueryServer(sample());
		server.before = () => { throw new HttpFailure('403', 'no', { data: { message: 'Not yours' } }); };
		await expect(run(all('process'), server)).rejects.toMatchObject({ httpCode: '403', message: expect.stringMatching(/^Forbidden/) });
	});

	it('stops when a row comes without its record', async () => {
		const server = new QueryServer(sample());
		server.tables['/runs'].record = (() => undefined) as never;
		await expect(run(all('process'), server)).rejects.toThrow('Tallyfy gave this list without the whole items.');
	});
});

describe('Process > Get Tasks', () => {
	it('gives every task in order, with the ones that a rule has hidden, as one item', async () => {
		const rows = Array.from({ length: 120 }, (_, i) => task(`a${i + 1}`, { process: { id: 'p1' }, position: i + 1 }));
		rows[1].status = 'auto-skipped';
		const server = new QueryServer({
			'/runs': { rows: [process('p1')], record: whole },
			'/tasks': { rows: [task('b1', { process: { id: 'p2' } }), ...rows], record: whole },
		});
		const { items } = await run({ resource: 'process', operation: 'getTasks', processId: 'p1' }, server);
		expect(items).toHaveLength(1);
		const tasks = items[0].data as IDataObject[];
		expect(tasks.map((item) => item.only_in_the_record)).toEqual(rows.map(({ id }) => `all of ${id}`));
		expect((items[0].meta as IDataObject).pagination).toMatchObject({ total: 120, count: 120, current_page: 1, total_pages: 1 });
		expect(server.sent).toHaveLength(3); // the process, and two pages of tasks
	});

	it('reads an archived process too', async () => {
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

	it('users have it too', async () => {
		const { items, server } = await run(limited('user', 1));
		expect(items).toEqual([{
			data: [{ id: 101, email: 'ana@example.com', only_in_the_record: 'all of 101' }],
			meta: { pagination: { total: 2, count: 1, per_page: 1, current_page: 1, total_pages: 2, links: {} } },
		}]);
		expect(server.reads).toEqual([]);
	});

	it('tasks keep visible_tasks_total, which leaves out the ones that a rule has hidden', async () => {
		const { items } = await run(limited('task', 1));
		expect(items[0].meta).toMatchObject({ pagination: { total: 4 }, visible_tasks_total: 3 });
	});

	it.each([
		['no number', { count: null, countIsEstimate: null, countIsAtLeast: null }],
		['a guess', { count: 206, countIsEstimate: true, countIsAtLeast: false }],
		['a part', { count: 10_000, countIsEstimate: false, countIsAtLeast: true }],
	])('says that the total is not known when the API gives %s, and never 0', async (_answer, counted) => {
		const server = new QueryServer(sample());
		server.counted = () => counted;
		const { items } = await run(limited('task', 2), server);
		expect(items[0].data).toHaveLength(2);
		expect(items[0].meta).toEqual({
			pagination: { total: null, count: 2, per_page: 2, current_page: 1, total_pages: null, links: {} },
			visible_tasks_total: null,
		});
	});

	it('knows the total without a number when all of them are on the page', async () => {
		const server = new QueryServer(sample());
		server.counted = () => ({ count: null, countIsEstimate: null, countIsAtLeast: null });
		const { items } = await run(limited('process', 5), server);
		expect((items[0].meta as IDataObject).pagination).toMatchObject({ total: 3, total_pages: 1 });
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
		const load = (resource: string, operation = 'getAll') =>
			NodeHelpers.getNodeParameters(
				description.properties,
				{ ...all(resource, { q: 'Ana', status: 'completed', tag: 'HR' }, operation) } as INodeParameters,
				true,
				false,
				{ typeVersion: 1 },
				description,
			) as INodeParameters;
		for (const resource of ['process', 'blueprint', 'task']) {
			expect(load(resource).filters).toEqual({ q: 'Ana', status: 'completed', tag: 'HR' });
		}
		// These lists have no status and no tags to filter by, so n8n does not offer either there.
		for (const resource of ['guest', 'tag', 'group', 'user']) {
			expect(load(resource).filters).toEqual({ q: 'Ana' });
		}
		// The tasks of one person have a status, but Tallyfy can't filter them by tags.
		for (const operation of ['getGuestTasks', 'getMyTasks']) {
			expect(load('task', operation).filters).toEqual({ q: 'Ana', status: 'completed' });
		}
		// Get User Tasks has no search, and folders have no filters at all.
		expect(load('task', 'getUserTasks').filters).toEqual({ status: 'completed' });
		expect(load('folder')).not.toHaveProperty('filters');
	});

	it.each(['guest', 'tag', 'group', 'user'])('%s ignores a Status and a Tags value that was saved', async (resource) => {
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
		['a user by the name', 'user', 'ek', [102]],
		['a user by the address', 'user', 'ana@', [101]],
	])('finds %s', async (_name, resource, q, expected) => {
		expect(ids((await run(all(resource, { q }))).items)).toEqual(expected);
	});

	it.each([null, undefined, '', ' '])('a filter that an expression makes %p is left out, as before', async (nothing) => {
		const filters = { q: nothing, status: nothing?.trim(), tag: nothing, sort: nothing } as IDataObject;
		expect(ids((await run(all('process', filters))).items)).toEqual(['p1', 'p2', 'p3']);
		const found = await run({ resource: 'idFinder', operation: 'findProcessId', searchTerm: nothing });
		expect(found.items).toHaveLength(3);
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
		server.tables['/tasks'] = { rows: [task('t1', { process: { id: 'p0250' } })], record: whole };
		expect(ids((await run(all('task', { q: 'process' }), server)).items)).toEqual(['t1']);
	});

	it('leaves the search to the API when more processes have the text than a filter takes', async () => {
		const server = manyProcesses(4_200);
		const inProcess = { process: { id: 'p4200', label: 'Process p4200' } };
		server.tables['/tasks'] = { rows: [task('t1', { description: 'Close the process' }), task('t2'), task('t3', inProcess)], record: whole };
		expect(ids((await run(all('task', { q: 'process' }), server)).items)).toEqual(['t1', 't3']);
		expect(server.queries('/runs')).toHaveLength(41); // and does not read them to the end
		expect(server.queries('/tasks')).toEqual([expect.objectContaining({ search: 'process' })]);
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
		['user', 'name', [102, 101]],
		['user', '-created_at', [102, 101]],
		// Tags cannot be sorted by the date of their last change, so the usual order stays.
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
		// A user's record has no `name`, so the name is the e-mail address, as before.
		['findUserId', 'ito', { id: 101, name: 'ana@example.com', type: 'User' }],
	])('%s', async (operation, searchTerm, expected) => {
		const { items } = await run({ resource: 'idFinder', operation, searchTerm });
		expect(items).toEqual([expected]);
	});

	it('gives the first 10, and an empty list when nothing is found', async () => {
		const found = await run({ resource: 'idFinder', operation: 'findProcessId', searchTerm: 'process' }, manyProcesses(30));
		expect(found.items).toHaveLength(10);
		const none = await run({ resource: 'idFinder', operation: 'findProcessId', searchTerm: 'no such name' });
		expect(none.items).toEqual([
			{ data: [], meta: { pagination: { total: 0, count: 0, per_page: 10, current_page: 1, total_pages: 1, links: {} } } },
		]);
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

describe('When the API cannot answer', () => {
	it.each(['429', '500', '530', 'ECONNRESET', 'ECONNABORTED'])('waits and asks again after a %s', async (code) => {
		const server = manyProcesses(150);
		server.before = (_request, count) => {
			if (count === 2) throw new HttpFailure(code, 'not now'); // the second page
		};
		expect((await run(all('process'), server)).items).toHaveLength(150);
		expect((sleep as jest.Mock).mock.calls).toEqual([[20_000]]);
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

	it('gives no short list when a later page fails', async () => {
		const server = manyProcesses(150);
		server.before = (_request, count) => {
			if (count === 2) throw new HttpFailure('403', 'not yours');
		};
		await expect(run(all('process'), server)).rejects.toMatchObject({ httpCode: '403' });
	});
});
