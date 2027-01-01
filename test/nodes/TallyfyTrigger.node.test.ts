import type {
	IDataObject,
	INode,
	INodeExecutionData,
	INodeParameters,
	INodeProperties,
	INodeTypes,
	IWebhookResponseData,
} from 'n8n-workflow';
import { NodeApiError, NodeHelpers, NodeOperationError, Workflow, cronNodeOptions, sleep } from 'n8n-workflow';
import { TallyfyTrigger } from '../../nodes/TallyfyTrigger/TallyfyTrigger.node';
import { createContextMock, requestAt } from '../helpers/mocks';
import { HttpFailure, ME, QueryServer } from '../helpers/queryServer';

jest.mock('n8n-workflow', () => ({
	...jest.requireActual<object>('n8n-workflow'),
	sleep: jest.fn(async () => undefined),
}));

const BASE = 'https://go.tallyfy.com/api';
const ORG = 'ORG123';

describe('TallyfyTrigger - polling', () => {
	it('does not poll (and makes no request) in webhook mode', async () => {
		const { ctx, httpMock } = createContextMock({
			triggerStyle: true,
			params: { mode: 'webhook' },
		});
		const result = await new TallyfyTrigger().poll.call(ctx);
		expect(result).toBeNull();
		expect(httpMock).not.toHaveBeenCalled();
	});
});

/** `HH:mm` on one day, as Tallyfy writes a date. */
const at = (time: string) => `2026-01-01T${time}:00Z`;

const launched = (id: string, time: string, blueprint = 'B1'): IDataObject => ({
	id, name: `Process ${id}`, started_at: at(time), status: 'active', archived: false, tags: [], template: { id: blueprint },
});

const completed = (id: string, time: string | null): IDataObject => ({
	id, title: `Task ${id}`, status: time ? 'completed' : 'not-started', process: { id: 'P1' }, archived: false, position: 1,
	completed_at: time && at(time),
});

/** A task to do for the connected user, unless `involves` says for whom. */
const assigned = (id: string, time: string, fields: IDataObject = {}): IDataObject => ({
	id, title: `Task ${id}`, status: 'not-started', state: ['active'], created_at: at(time), completed_at: null, position: 1,
	archived: false, involves: [ME], ...fields,
});

/** Completes these tasks, so they leave the list of what the user has to do. */
const complete = (...tasks: IDataObject[]) => tasks.forEach((task) => Object.assign(task, { status: 'completed', state: [] }));

/** A record has more fields than a row, such as the kick-off answers. */
const record = (row: IDataObject) => ({ id: row.id, prerun: [`answers of ${row.id}`] });

/** Tallyfy with these processes and tasks, and a trigger that keeps its state between polls. */
function polling(event: string, data: { runs?: IDataObject[]; tasks?: IDataObject[] }, params: IDataObject = {}, staticData: IDataObject = {}) {
	const server = new QueryServer({
		'/runs': { rows: data.runs ?? [], record },
		'/tasks': { rows: data.tasks ?? [], record },
	});
	const poll = async (mode = 'trigger'): Promise<unknown[]> => {
		const { ctx } = createContextMock({
			triggerStyle: true, mode, params: { mode: 'polling', event, limit: 50, ...params }, httpImpl: server.handle, staticData,
		});
		const result = await new TallyfyTrigger().poll.call(ctx);
		return result ? result[0].map((item) => item.json.id) : [];
	};
	return { server, poll, staticData };
}

describe('TallyfyTrigger - polling for processes and completed tasks', () => {
	it('starts for nothing on the first poll, then once for each new process', async () => {
		const runs = [launched('1', '09:00'), launched('2', '10:00')];
		const { poll, staticData, server } = polling('processLaunched', { runs });
		expect(await poll()).toEqual([]);
		expect(staticData.seen_processLaunched_runs_all).toEqual(['2', '1']);

		runs.push(launched('3', '11:00'));
		expect(await poll()).toEqual(['3']);
		expect(await poll()).toEqual([]);
		// A poll looks at ids and dates. Only the new one is asked for whole, in one more query.
		const whole = { column: 'id', operator: 'in', value: ['3'] };
		expect(server.sent.map(({ body }) => (body?.record ? body.filter : body?.columns))).toEqual([
			['started_at'], ['started_at'], whole, ['started_at'],
		]);
	});

	it('leaves out one that was deleted between the poll and its record', async () => {
		const runs = [launched('1', '09:00')];
		const { poll, server } = polling('processLaunched', { runs });
		await poll();
		runs.push(launched('2', '10:00'), launched('3', '11:00'), launched('4', '12:00'));
		server.tables['/runs'].record = (row) => (row.id === '2' ? null : record(row));
		server.before = ({ body }) => {
			if (body?.record) runs.splice(3, 1); // 4 is gone from the list, and 2 from under it
		};
		expect(await poll()).toEqual(['3']);
	});

	it('starts later for one that was archived between the poll and its record, once it is back', async () => {
		const runs = [launched('1', '09:00')];
		const { poll, server, staticData } = polling('processLaunched', { runs });
		await poll();
		runs.push(launched('2', '10:00'), launched('3', '11:00'));
		server.before = ({ body }) => {
			if (body?.record) runs[1].archived = true;
		};
		expect(await poll()).toEqual(['3']);
		expect(staticData.seen_processLaunched_runs_all).toEqual(['3', '1']);
		server.before = () => undefined;
		expect(await poll()).toEqual([]);
		runs[1].archived = false;
		expect(await poll()).toEqual(['2']);
		expect(await poll()).toEqual([]);
	});

	it('starts with the whole record, newest first', async () => {
		const runs = [launched('1', '09:00')];
		const { server, staticData } = polling('processLaunched', { runs });
		const { ctx } = createContextMock({
			triggerStyle: true, params: { mode: 'polling', event: 'processLaunched', limit: 50 }, httpImpl: server.handle, staticData,
		});
		await new TallyfyTrigger().poll.call(ctx);
		runs.push(launched('2', '10:00'), launched('3', '11:00'));
		const result = (await new TallyfyTrigger().poll.call(ctx)) as INodeExecutionData[][];
		expect(result[0].map((item) => item.json)).toEqual([
			{ id: '3', prerun: ['answers of 3'] },
			{ id: '2', prerun: ['answers of 2'] },
		]);
	});

	it('Task Completed starts for completed tasks only, newest completion first', async () => {
		const tasks = [completed('1', '09:00'), completed('2', null), completed('3', null)];
		const { poll, server } = polling('taskCompleted', { tasks }, { limit: 25 });
		expect(await poll()).toEqual([]);
		Object.assign(tasks[2], completed('3', '10:00'));
		Object.assign(tasks[1], completed('2', '11:00'));
		expect(await poll()).toEqual(['2', '3']);
		expect(server.queries('/tasks')[0]).toMatchObject({ page_size: 25, sort: [{ column: 'completed_at', dir: 'desc' }, { column: 'position' }] });
	});

	it('starts for the tasks of one second in the order of their steps', async () => {
		const tasks: IDataObject[] = [];
		const done = polling('taskCompleted', { tasks });
		const mine = polling('taskAssigned', { tasks });
		expect([await done.poll(), await mine.poll()]).toEqual([[], []]);
		// The ids are in the other order, because the API gives equal rows in the order of their ids.
		const steps = [['c', 1], ['a', 3], ['b', 2]] as const;
		tasks.push(...steps.map(([id, position]) => ({ ...completed(`done ${id}`, '10:00'), position, state: [], involves: [ME], created_at: at('10:00') })));
		expect(await done.poll()).toEqual(['done c', 'done b', 'done a']);
		tasks.push(...steps.map(([id, position]) => assigned(id, '10:00', { position })));
		expect(await mine.poll()).toEqual(['c', 'b', 'a']);
	});

	it('watches one blueprint when it has one', async () => {
		const runs = [launched('1', '09:00')];
		const { poll } = polling('processLaunched', { runs }, { checklistId: 'B2' });
		expect(await poll()).toEqual([]);
		runs.push(launched('2', '10:00'), launched('3', '10:30', 'B2'));
		expect(await poll()).toEqual(['3']);
	});

	it('starts for the first item ever, after polls that found nothing', async () => {
		const runs: IDataObject[] = [];
		const { poll } = polling('processLaunched', { runs });
		expect(await poll()).toEqual([]);
		expect(await poll()).toEqual([]);
		runs.push(launched('1', '09:00'));
		expect(await poll()).toEqual(['1']);
	});

	it('a test run gives the newest items and stores nothing', async () => {
		const runs = [launched('1', '09:00'), launched('2', '10:00'), launched('3', '11:00')];
		const { poll, staticData } = polling('processLaunched', { runs }, { limit: 2 });
		expect(await poll('manual')).toEqual(['3', '2']);
		expect(staticData).toEqual({});
	});

	it('tries the same items again when one of them could not be read', async () => {
		const runs = [launched('1', '09:00')];
		const { poll, server, staticData } = polling('processLaunched', { runs });
		await poll();
		runs.push(launched('2', '10:00'));
		server.before = ({ body }) => {
			if (body?.record) throw new HttpFailure('500', 'down for a moment');
		};
		await expect(poll()).rejects.toMatchObject({ httpCode: '500' });
		expect(staticData.seen_processLaunched_runs_all).toEqual(['1']);
		server.before = () => undefined;
		expect(await poll()).toEqual(['2']);
	});

	it('starts for a new one when every seen one on the list is completed again after it', async () => {
		const tasks = [completed('0', '08:00'), completed('1', '10:00'), completed('2', '10:30'), completed('3', null)];
		const { poll } = polling('taskCompleted', { tasks }, { limit: 2 });
		expect(await poll()).toEqual([]);
		Object.assign(tasks[3], completed('3', '11:00'));
		Object.assign(tasks[1], completed('1', '12:00'));
		expect(await poll()).toEqual(['3']); // the list is 1 and 3 now
	});

	// Tallyfy saves a task that expires some minutes late, with its deadline as the date.
	it.each([50, 2])('starts for a task that expired before the last one it started for, with a Limit of %s', async (limit) => {
		const tasks = [completed('1', '09:00'), completed('2', '09:30')];
		const { poll } = polling('taskCompleted', { tasks }, { limit });
		expect(await poll()).toEqual([]);
		tasks.push(completed('3', '10:03'));
		expect(await poll()).toEqual(['3']);
		tasks.push(completed('4', '10:01'));
		expect(await poll()).toEqual(['4']);
		expect(await poll()).toEqual([]);
	});

	it('starts for a task that expired before the first poll and is saved after it', async () => {
		const tasks = [completed('1', '09:00'), completed('2', '09:30'), completed('3', '09:40')];
		const full = polling('taskCompleted', { tasks }, { limit: 3 });
		const notFull = polling('taskCompleted', { tasks }, { limit: 4 });
		expect(await full.poll()).toEqual([]);
		expect(await notFull.poll()).toEqual([]);
		tasks.push(completed('4', '09:35'));
		expect(await full.poll()).toEqual(['4']);
		tasks[3] = completed('4', '08:00'); // older than every one that was there
		expect(await notFull.poll()).toEqual(['4']);
	});

	it('does not start for what was there before the first poll, however it comes into the list', async () => {
		const runs = ['1', '2', '3', '4', '5'].map((id) => launched(id, `0${id}:00`));
		const { server, staticData, poll } = polling('processLaunched', { runs }, { limit: 2 });
		expect(await poll()).toEqual([]);
		expect(server.sent).toHaveLength(1); // the date is enough, it never reads the whole list
		runs[4].archived = true;
		expect(await poll()).toEqual([]);
		runs[3].archived = true;
		runs.push(launched('6', '09:00'));
		expect(await poll()).toEqual(['6']);
		const { ctx } = createContextMock({ // and with a higher Limit
			triggerStyle: true, params: { mode: 'polling', event: 'processLaunched', limit: 50 }, httpImpl: server.handle, staticData,
		});
		expect(await new TallyfyTrigger().poll.call(ctx)).toBeNull();
	});

	// An expression can give any number.
	it.each([[200, 100], [2.5, 2]])('takes a Limit of %s for %s, which is what the page gives', async (limit, size) => {
		const runs = Array.from({ length: size + 1 }, (_, i) => launched(String(i + 100), `${10 + Math.floor(i / 60)}:${String(i % 60).padStart(2, '0')}`));
		const { poll } = polling('processLaunched', { runs }, { limit });
		expect(await poll()).toEqual([]);
		runs[size].archived = true; // so the oldest one takes the last place
		expect(await poll()).toEqual([]);
	});

	it.each([null, '', undefined, 0, 'many'])('starts for every new item when the Limit is %p', async (limit) => {
		const runs = [launched('1', '09:00')];
		const { poll } = polling('processLaunched', { runs }, { limit });
		expect(await poll()).toEqual([]);
		runs.push(launched('2', '10:00'), launched('3', '11:00'), launched('4', '12:00'));
		expect(await poll()).toEqual(['4', '3', '2']);
	});

	it('starts once when two polls overlap', async () => {
		const runs = [launched('1', '09:00')];
		const { poll, staticData } = polling('processLaunched', { runs });
		await poll();
		runs.push(launched('2', '10:00'));
		expect((await Promise.all([poll(), poll()])).flat()).toEqual(['2']);
		expect(staticData.seen_processLaunched_runs_all).toEqual(['2', '1']);
	});
});

// An active workflow keeps its state when the package is updated, so the ids that 1.4.2 stored must
// count as seen, and an item from before them must not start the workflow.
describe('TallyfyTrigger - polling after 5,000 other items', () => {
	it.each([
		['processLaunched', 'seen_processLaunched_runs_all', 'runs', launched],
		['taskCompleted', 'seen_taskCompleted_tasks_completed', 'tasks', completed],
		['taskAssigned', 'seen_taskAssigned_tasks_assigned', 'tasks', assigned],
	])('%s does not start again for one that is still on the list', async (event, seen, list, make) => {
		const items = [make('stays', '09:00')];
		const others = Array.from({ length: 4_999 }, (_, i) => `gone${i}`); // they came after it, and left the list again
		const { poll, staticData } = polling(event, { [list]: items }, {}, { [seen]: [...others, 'stays'] });
		items.push(make('new', '10:00'));
		expect(await poll()).toEqual(['new']);
		expect(staticData[seen]).toHaveLength(5_000);
		expect(await poll()).toEqual([]);
	});
});

describe('TallyfyTrigger - polling goes on from the state that 1.4.2 stored', () => {
	it('starts for the next new process and for none that 1.4.2 has seen', async () => {
		const runs = [launched('1', '09:00'), launched('2', '10:00')];
		const { poll } = polling('processLaunched', { runs }, {}, { seen_processLaunched_runs_all: ['2', '1'] });
		expect(await poll()).toEqual([]);
		runs.push(launched('3', '11:00'));
		expect(await poll()).toEqual(['3']);
	});

	it('does the same for completed tasks, and for one blueprint', async () => {
		const tasks = [completed('1', '09:00'), completed('2', '10:00')];
		const byTask = polling('taskCompleted', { tasks }, {}, { seen_taskCompleted_tasks_completed: ['1'] });
		expect(await byTask.poll()).toEqual(['2']);
		const runs = [launched('1', '09:00'), launched('2', '10:00')];
		const byBlueprint = polling('processLaunched', { runs }, { checklistId: 'B1' }, { seen_processLaunched_runs_B1: ['1'] });
		expect(await byBlueprint.poll()).toEqual(['2']);
	});

	it('does not start for an older item that moves up when a newer one leaves the list', async () => {
		const runs = [launched('1', '08:00'), launched('2', '09:00'), launched('3', '10:00'), launched('0', '07:00')];
		const { poll, staticData, server } = polling('processLaunched', { runs }, { limit: 2 }, { seen_processLaunched_runs_all: ['3', '2'] });
		runs[2].archived = true;
		expect(await poll()).toEqual([]);
		expect(server.sent.filter(({ body }) => body?.record)).toEqual([]); // nothing to ask for whole
		expect(staticData.seen_processLaunched_runs_all).toEqual(['2', '1', '3']); // it counts as seen from now on
		runs[1].archived = true;
		expect(await poll()).toEqual([]); // the next one moves up, one poll later
		runs.push(launched('4', '11:00'));
		expect(await poll()).toEqual(['4']);
	});

	it('starts for a task that expired before every seen one that is still on the list', async () => {
		const tasks = [completed('1', '09:00'), completed('2', '10:03'), completed('3', '10:01')];
		const { poll, server } = polling('taskCompleted', { tasks }, { limit: 2 }, { seen_taskCompleted_tasks_completed: ['2', '1'] });
		expect(await poll()).toEqual(['3']);
		expect(await poll()).toEqual([]);
		expect(server.sent).toHaveLength(4); // only the first poll looks for the date of the oldest
	});

	it('starts for every one after polls of 1.4.2 that found nothing', async () => {
		const tasks = [completed('1', '09:00'), completed('2', '10:00')];
		const { poll } = polling('taskCompleted', { tasks }, { limit: 2 }, { seen_taskCompleted_tasks_completed: [] });
		expect(await poll()).toEqual(['2', '1']);
	});

	it('starts once when the first two polls overlap', async () => {
		const tasks = [completed('1', '09:00'), completed('2', '10:03'), completed('3', '10:05')];
		const { poll } = polling('taskCompleted', { tasks }, { limit: 2 }, { seen_taskCompleted_tasks_completed: ['2', '1'] });
		expect((await Promise.all([poll(), poll()])).flat()).toEqual(['3']);
	});

	it('does not start for old ones of the same second, of which 1.4.2 had others on its list', async () => {
		const tasks = ['1', '2', '3', '4'].map((id) => completed(id, '09:59'));
		tasks.push(completed('5', '10:00'));
		const { poll } = polling('taskCompleted', { tasks }, { limit: 3 }, { seen_taskCompleted_tasks_completed: ['5', '4', '3'] });
		expect(await poll()).toEqual([]);
	});

	it.each([false, true])('does not start for an older task when a seen one is open again, seen ones archived: %s', async (archived) => {
		const tasks = [completed('0', '08:00'), completed('1', '09:00'), completed('2', '10:00'), completed('3', null)];
		tasks[2].archived = tasks[3].archived = archived;
		const { poll } = polling('taskCompleted', { tasks }, { limit: 2 }, { seen_taskCompleted_tasks_completed: ['3', '2'] });
		expect(await poll()).toEqual([]);
	});

	it.each([
		['processLaunched', 'runs', launched, 'seen_processLaunched_runs_all'],
		['taskCompleted', 'tasks', completed, 'seen_taskCompleted_tasks_completed'],
	])('%s: does not start for an old one when every seen one is archived by now', async (event, name, make, seen) => {
		const rows = [make('1', '08:00'), make('2', '09:00'), make('3', '10:00'), make('4', '11:00'), make('5', '12:00')];
		const { poll } = polling(event, { [name]: rows }, { limit: 2 }, { [seen]: ['4', '3'] });
		rows[3].archived = rows[2].archived = true;
		rows[0].archived = true; // and one that 1.4.2 has not seen
		expect(await poll()).toEqual(['5']);
		rows[4].archived = true;
		expect(await poll()).toEqual([]);
	});

	it('starts later for one that 1.4.2 skipped, as 1.4.2 does', async () => {
		const tasks = [completed('1', '08:00'), completed('2', '09:00'), completed('3', '10:00'), completed('4', '11:00')];
		const { poll } = polling('taskCompleted', { tasks }, { limit: 2 }, { seen_taskCompleted_tasks_completed: ['4', '3', '1'] });
		expect(await poll()).toEqual([]);
		tasks[3].archived = true;
		expect(await poll()).toEqual(['2']);
	});

	it('goes on when 1.4.2 has seen more than one query takes', async () => {
		const seen = Array.from({ length: 101 }, (_, i) => `gone${i}`);
		const tasks = [completed('1', '09:00'), completed('2', '10:00'), completed('3', '11:00')];
		const { poll } = polling('taskCompleted', { tasks }, { limit: 2 }, { seen_taskCompleted_tasks_completed: ['2', ...seen] });
		expect(await poll()).toEqual(['3']);
	});

	it('starts for a new one when a seen one is completed again after it', async () => {
		const tasks = [completed('1', '10:00'), completed('2', null)];
		const { poll } = polling('taskCompleted', { tasks }, {}, { seen_taskCompleted_tasks_completed: ['1'] });
		Object.assign(tasks[1], completed('2', '11:00'));
		Object.assign(tasks[0], completed('1', '12:00'));
		expect(await poll()).toEqual(['2']);
	});

	it('does not start for one that shares the second of the oldest that was seen', async () => {
		// Several were launched in the same second, and only some of them fitted in the list.
		const runs = [launched('1', '09:00'), launched('2', '09:00'), launched('3', '09:00'), launched('4', '10:00')];
		const { poll } = polling('processLaunched', { runs }, { limit: 3 }, { seen_processLaunched_runs_all: ['4', '3', '2'] });
		expect(await poll()).toEqual([]);
	});

	it('starts for one that shares the second of all that were seen', async () => {
		const runs = [launched('1', '09:00')];
		const { poll } = polling('processLaunched', { runs }, {}, { seen_processLaunched_runs_all: ['1'] });
		runs.push(launched('2', '09:00'));
		expect(await poll()).toEqual(['2']);
	});
});

describe('TallyfyTrigger - polling for comments', () => {
	it('reads the comments of the newest processes of a blueprint, and starts once for each new one', async () => {
		const runs = [launched('1', '09:00'), launched('2', '10:00'), launched('3', '11:00', 'B2')];
		const comments: Record<string, IDataObject[]> = { 1: [{ id: 'c1' }], 2: [] };
		const server = new QueryServer({ '/runs': { rows: runs, record } });
		const asked: string[] = [];
		const { ctx } = createContextMock({
			triggerStyle: true,
			params: { mode: 'polling', event: 'commentAdded', commentWatchType: 'checklist', watchChecklistId: 'B1', limit: 50 },
			httpImpl: async (credential, options) => {
				const run = /runs\/(\d)\/tasks$/.exec(String(options.url))?.[1];
				if (!run) return await server.handle(credential, options);
				asked.push(run);
				expect(options.qs).toEqual({ with: 'threads', per_page: 100 });
				return { data: [{ id: `t${run}`, threads: { data: comments[run] } }] };
			},
		});
		const trigger = new TallyfyTrigger();
		expect(await trigger.poll.call(ctx)).toBeNull();
		expect(asked).toEqual(['2', '1']);
		comments[2].push({ id: 'c2', content: 'Hello' });
		const result = (await trigger.poll.call(ctx)) as INodeExecutionData[][];
		expect(result[0].map((item) => item.json)).toEqual([{ id: 'c2', content: 'Hello', run_id: '2', task_id: 't2' }]);
		expect(await trigger.poll.call(ctx)).toBeNull();
	});

	/** The trigger on the comments of one process. */
	const watching = (comments: Record<string, IDataObject[]>, staticData: IDataObject) => async (run: string) => {
		const { ctx } = createContextMock({
			triggerStyle: true,
			params: { mode: 'polling', event: 'commentAdded', commentWatchType: 'run', watchRunId: run, limit: 50 },
			httpImpl: async (_credential, options) => ({
				data: [{ id: 't', threads: { data: comments[/runs\/(\w)\/tasks$/.exec(String(options.url))?.[1] ?? ''] } }],
			}),
			staticData,
		});
		const result = await new TallyfyTrigger().poll.call(ctx);
		return result ? result[0].map((item) => item.json.id) : [];
	};

	it.each([
		['had none', []],
		['had some', [{ id: 'a1' }]],
	])('does not start for the old comments of another process, when the first one %s', async (_title, first) => {
		const comments: Record<string, IDataObject[]> = { A: first, B: [{ id: 'b1' }, { id: 'b2' }] };
		const poll = watching(comments, {});
		expect(await poll('A')).toEqual([]);
		expect(await poll('B')).toEqual([]);
		comments.B.push({ id: 'b3' });
		expect(await poll('B')).toEqual(['b3']);
	});

	it('starts for none of the old comments when a process has more than 5,000', async () => {
		const comments = { A: Array.from({ length: 5_100 }, (_, i) => ({ id: `a${i}` })) };
		const poll = watching(comments, {});
		expect(await poll('A')).toEqual([]);
		expect(await poll('A')).toEqual([]);
		comments.A.push({ id: 'new' });
		expect(await poll('A')).toEqual(['new']);
		expect(await poll('A')).toEqual([]);
	});

	it('starts for none of them when some of more than 5,000 leave the list and come back', async () => {
		const all = Array.from({ length: 5_500 }, (_, i) => ({ id: `a${i}` }));
		const comments = { A: [...all] };
		const poll = watching(comments, {});
		expect(await poll('A')).toEqual([]);
		for (const gone of [1, 500]) {
			comments.A = all.slice(gone); // somebody deleted a comment, or archived a process of the blueprint
			expect(await poll('A')).toEqual([]);
		}
		comments.A = [...all, { id: 'new' }];
		expect(await poll('A')).toEqual(['new']);
		expect(await poll('A')).toEqual([]);
	});

	it('goes on from the comments that 1.4.2 has seen', async () => {
		const comments = { A: [{ id: 'a1' }, { id: 'a2' }] };
		const poll = watching(comments, { seen_commentAdded_comments_run: ['a1'] });
		expect(await poll('A')).toEqual(['a2']);
		expect(await poll('A')).toEqual([]);
	});
});

describe('TallyfyTrigger - instant webhook subscription lifecycle', () => {
	it('checkExists queries the watchers endpoint and adopts a matching subscription', async () => {
		const webhookUrl = 'https://n8n.example.com/webhook/abc';
		const { ctx, httpMock, staticData } = createContextMock({
			triggerStyle: true,
			params: { mode: 'webhook' },
			webhookUrl,
			httpResponses: [{ data: [{ id: 'W1', webhook: webhookUrl }] }],
		});
		const exists = await new TallyfyTrigger().webhookMethods.default.checkExists.call(ctx);
		expect(exists).toBe(true);
		const opts = requestAt(httpMock, 0);
		expect(opts.method).toBe('GET');
		expect(opts.url).toBe(`${BASE}/organizations/${ORG}/watchers`);
		expect(opts.qs).toEqual({ notification: 'webhook' });
		expect(staticData.watcherId).toBe('W1');
	});

	it('create resolves the user via /me then POSTs add-watcher (never a /webhooks endpoint)', async () => {
		const webhookUrl = 'https://n8n.example.com/webhook/abc';
		const { ctx, httpMock, staticData } = createContextMock({
			triggerStyle: true,
			params: { mode: 'webhook' },
			webhookUrl,
			httpResponses: [
				{ data: { id: 'USER1' } }, // GET /me
				{ data: { id: 'WATCH1' } }, // POST add-watcher
			],
		});
		const created = await new TallyfyTrigger().webhookMethods.default.create.call(ctx);
		expect(created).toBe(true);

		// First call resolves the current user.
		expect(requestAt(httpMock, 0)).toMatchObject({ method: 'GET', url: `${BASE}/me` });

		// Second call registers the watcher on the user-scoped add-watcher endpoint.
		const sub = requestAt(httpMock, 1);
		expect(sub.method).toBe('POST');
		expect(sub.url).toBe(`${BASE}/organizations/${ORG}/users/USER1/add-watcher`);
		expect(sub.body).toEqual({
			object_type: 'organization',
			object_id: ORG,
			notification_type: 'webhook',
			frequency: 'electric',
			webhook: webhookUrl,
		});

		expect(staticData.watcherId).toBe('WATCH1');
		// The verified contract has NO /webhooks subscription API; the node must not call one.
		expect(httpMock.mock.calls.every((c) => !c[1].url.includes('/webhooks'))).toBe(true);
	});

	it('delete removes the watcher via the remove-watcher endpoint and clears stored state', async () => {
		const { ctx, httpMock, staticData } = createContextMock({
			triggerStyle: true,
			params: { mode: 'webhook' },
			staticData: { watcherId: 'WATCH1' },
			httpResponses: [{}],
		});
		const deleted = await new TallyfyTrigger().webhookMethods.default.delete.call(ctx);
		expect(deleted).toBe(true);
		expect(requestAt(httpMock, 0)).toMatchObject({
			method: 'DELETE',
			url: `${BASE}/organizations/${ORG}/remove-watcher/WATCH1`,
		});
		expect(staticData.watcherId).toBeUndefined();
	});

	it('surfaces a clear admin-required error when Tallyfy returns 403 on subscribe', async () => {
		const { ctx } = createContextMock({
			triggerStyle: true,
			params: { mode: 'webhook' },
			webhookUrl: 'https://n8n.example.com/webhook/abc',
			httpResponses: [
				{ data: { id: 'USER1' } }, // GET /me
				{ __throw: { httpCode: '403' } }, // POST add-watcher -> forbidden
			],
		});
		await expect(
			new TallyfyTrigger().webhookMethods.default.create.call(ctx),
		).rejects.toThrow(/organization admin/i);
	});

	it('subscription methods are no-ops in polling mode (no request made)', async () => {
		const { ctx, httpMock } = createContextMock({
			triggerStyle: true,
			params: { mode: 'polling' },
		});
		const trigger = new TallyfyTrigger();
		expect(await trigger.webhookMethods.default.checkExists.call(ctx)).toBe(true);
		expect(await trigger.webhookMethods.default.create.call(ctx)).toBe(true);
		expect(await trigger.webhookMethods.default.delete.call(ctx)).toBe(true);
		expect(httpMock).not.toHaveBeenCalled();
	});
});

describe('TallyfyTrigger - instant webhook event filtering', () => {
	it('passes a selected event through as workflow data', async () => {
		const { ctx } = createContextMock({
			triggerStyle: true,
			params: { events: ['task.completed', 'process.launched'] },
			bodyData: { event: 'task.completed', task: { id: 'T1' } },
		});
		const result = (await new TallyfyTrigger().webhook.call(ctx)) as IWebhookResponseData;
		expect(result.webhookResponse).toBeUndefined();
		expect(result.workflowData![0][0].json).toEqual({ event: 'task.completed', task: { id: 'T1' } });
	});

	it('acknowledges but ignores an event the user did not select', async () => {
		const { ctx } = createContextMock({
			triggerStyle: true,
			params: { events: ['process.launched'] },
			bodyData: { event: 'task.completed' },
		});
		const result = (await new TallyfyTrigger().webhook.call(ctx)) as IWebhookResponseData;
		expect(result.workflowData).toBeUndefined();
		expect(result.webhookResponse).toEqual({ received: true, ignored: 'task.completed' });
	});

	it('passes everything through when no events are selected', async () => {
		const { ctx } = createContextMock({
			triggerStyle: true,
			params: { events: [] },
			bodyData: { event: 'task.assigned' },
		});
		const result = (await new TallyfyTrigger().webhook.call(ctx)) as IWebhookResponseData;
		expect(result.workflowData).toBeDefined();
		expect(result.workflowData![0][0].json).toEqual({ event: 'task.assigned' });
	});
});

// tallyfy/n8n#4: n8n's verified-node rules forbid a webhook lifecycle method from swallowing an
// error silently or rethrowing a raw one. These lock what the fix changed and what it did not.
describe('TallyfyTrigger - lifecycle errors are logged or wrapped (#4)', () => {
	const NODE = {
		id: 'test-node',
		name: 'Tallyfy',
		type: 'n8n-nodes-tallyfy.tallyfy',
		typeVersion: 1,
		position: [0, 0] as [number, number],
		parameters: {},
	};

	it('checkExists still answers false when the watcher list fails, and now logs why', async () => {
		const { ctx } = createContextMock({
			triggerStyle: true,
			params: { mode: 'webhook' },
			webhookUrl: 'https://n8n.example.com/webhook/abc',
			httpResponses: [{ __throw: new Error('listing unavailable') }],
		});
		const exists = await new TallyfyTrigger().webhookMethods.default.checkExists.call(ctx);
		expect(exists).toBe(false);
		expect(ctx.logger.debug).toHaveBeenCalledTimes(1);
		expect(ctx.logger.debug.mock.calls[0][1]).toEqual({ error: 'listing unavailable' });
	});

	it('delete still never blocks deactivation, and now warns that the watcher may remain', async () => {
		const { ctx, staticData } = createContextMock({
			triggerStyle: true,
			params: { mode: 'webhook' },
			staticData: { watcherId: 'WATCH1' },
			httpResponses: [{ __throw: new Error('remove failed') }],
		});
		const deleted = await new TallyfyTrigger().webhookMethods.default.delete.call(ctx);
		expect(deleted).toBe(true);
		expect(staticData.watcherId).toBeUndefined();
		expect(ctx.logger.warn).toHaveBeenCalledTimes(1);
		expect(ctx.logger.warn.mock.calls[0][0]).toContain('WATCH1');
	});

	it('create rethrows a non-403 API failure as the very same NodeApiError', async () => {
		const axiosError = Object.assign(new Error('Request failed with status code 500'), {
			isAxiosError: true,
			response: { status: 500, data: { message: 'Server error' } },
		});
		const apiError = new NodeApiError(NODE, axiosError as never);
		const { ctx } = createContextMock({
			triggerStyle: true,
			params: { mode: 'webhook' },
			webhookUrl: 'https://n8n.example.com/webhook/abc',
			httpResponses: [{ data: { id: 'USER1' } }, { __throw: apiError }],
		});
		await expect(new TallyfyTrigger().webhookMethods.default.create.call(ctx)).rejects.toBe(apiError);
	});

	it('create wraps any other failure in a NodeOperationError with the same message', async () => {
		const { ctx } = createContextMock({
			triggerStyle: true,
			params: { mode: 'webhook' },
			webhookUrl: 'https://n8n.example.com/webhook/abc',
			httpResponses: [{ data: { id: 'USER1' } }, { __throw: new Error('socket hang up') }],
		});
		const thrown = await new TallyfyTrigger()
			.webhookMethods.default.create.call(ctx)
			.then(() => undefined)
			.catch((e: unknown) => e as Error);
		expect(thrown).toBeInstanceOf(NodeOperationError);
		expect(thrown!.message).toBe('socket hang up');
	});

	it('is a trigger with one main output and the shared icon in both theme slots', () => {
		const description = new TallyfyTrigger().description;
		expect(description.inputs).toEqual([]);
		expect(description.outputs).toEqual(['main']);
		expect(description.icon).toEqual({
			light: 'file:../../icons/tallyfy.svg',
			dark: 'file:../../icons/tallyfy.svg',
		});
	});
});

// #59 (owner decision 2026-10-23): Instant is the default only for a trigger created on node
// version 2. These resolve the node's parameters with n8n-workflow's own getNodeParameters, the
// function n8n runs to fill in defaults when it loads a workflow and to strip them when it saves
// one, so they show what n8n itself does with each version, not what the description says.
describe('TallyfyTrigger - node versions and the Mode default (#59)', () => {
	const description = new TallyfyTrigger().description;
	const ALL_EVENTS = [
		'process.launched',
		'process.completed',
		'task.completed',
		'task.assigned',
		'task.comment_added',
		'task.issue_raised',
		'task.issue_resolved',
	];

	// What a node of this version runs with, after n8n fills in every default.
	function loaded(typeVersion: number, stored: INodeParameters = {}): INodeParameters {
		const params = NodeHelpers.getNodeParameters(
			description.properties,
			stored,
			true,
			false,
			{ typeVersion },
			description,
		);
		expect(params).not.toBeNull();
		return params as INodeParameters;
	}

	// What n8n writes to the saved workflow: only the values that differ from the defaults.
	function saved(typeVersion: number, values: INodeParameters): INodeParameters {
		const params = NodeHelpers.getNodeParameters(
			description.properties,
			values,
			false,
			false,
			{ typeVersion },
			description,
		);
		expect(params).not.toBeNull();
		return params as INodeParameters;
	}

	it('offers versions 1 and 2, and n8n creates a new trigger on version 2', () => {
		expect(description.version).toEqual([1, 2]);
		expect(description.defaultVersion).toBe(2);
	});

	it('version 1 still defaults to Polling and shows the polling fields', () => {
		const params = loaded(1);
		expect(params.mode).toBe('polling');
		expect(params.event).toBe('processLaunched');
		expect(params.events).toBeUndefined();
	});

	it('version 2 defaults to Instant and shows the webhook events', () => {
		const params = loaded(2);
		expect(params.mode).toBe('webhook');
		expect(params.events).toEqual(ALL_EVENTS);
		expect(params.event).toBeUndefined();
	});

	it('a trigger saved on Polling under version 1 stores no mode, and still loads as Polling', () => {
		// This is why version 1's default could not change: n8n stores nothing for a value that
		// equals the default, so the saved workflow cannot say it chose Polling.
		const stored = saved(1, { mode: 'polling', event: 'taskCompleted', limit: 50 });
		expect(stored).toEqual({ event: 'taskCompleted' });
		expect(loaded(1, stored).mode).toBe('polling');
	});

	it('a mode someone picked is stored and kept on either version', () => {
		const v1Instant = saved(1, { mode: 'webhook' });
		expect(v1Instant.mode).toBe('webhook');
		expect(loaded(1, v1Instant).mode).toBe('webhook');

		const v2Polling = saved(2, { mode: 'polling' });
		expect(v2Polling.mode).toBe('polling');
		expect(loaded(2, v2Polling).mode).toBe('polling');
	});

	it('the two Mode definitions differ only in their default and the version they show for', () => {
		const modes = description.properties.filter((p) => p.name === 'mode');
		expect(modes).toHaveLength(2);
		const strip = (mode: (typeof modes)[number]) => {
			const copy: Record<string, unknown> = { ...mode };
			delete copy.default;
			delete copy.displayOptions;
			return copy;
		};
		expect(strip(modes[0])).toEqual(strip(modes[1]));
		expect(modes.map((m) => m.default)).toEqual(['polling', 'webhook']);
	});

	it('no Mode description says the webhook backend is still rolling out', () => {
		const text = JSON.stringify(description.properties.filter((p) => p.name === 'mode'));
		expect(text).toMatch(/organization admin/);
		expect(text).not.toMatch(/rolling/i);
	});

	// If n8n ever hands the node no mode at all, the fallback must match the version's default.
	it('with no mode at all, a version 1 trigger polls and never subscribes', async () => {
		const { ctx, httpMock } = createContextMock({
			triggerStyle: true,
			typeVersion: 1,
			mode: 'trigger',
			params: { event: 'processLaunched', limit: 50 },
			webhookUrl: 'https://n8n.example.com/webhook/abc',
			httpResponses: [{ data: [{ id: '1' }], meta: { count: 1, hasMore: false } }],
		});
		const trigger = new TallyfyTrigger();
		expect(await trigger.webhookMethods.default.create.call(ctx)).toBe(true);
		expect(httpMock).not.toHaveBeenCalled();
		expect(await trigger.poll.call(ctx)).toBeNull();
		expect(httpMock).toHaveBeenCalledTimes(1);
		expect(requestAt(httpMock, 0).url).toBe(`${BASE}/organizations/${ORG}/runs/query`);
	});

	it('with no mode at all, a version 2 trigger subscribes and never polls', async () => {
		const { ctx, httpMock, staticData } = createContextMock({
			triggerStyle: true,
			typeVersion: 2,
			mode: 'trigger',
			params: {},
			webhookUrl: 'https://n8n.example.com/webhook/abc',
			httpResponses: [{ data: { id: 'USER1' } }, { data: { id: 'WATCH2' } }],
		});
		const trigger = new TallyfyTrigger();
		expect(await trigger.poll.call(ctx)).toBeNull();
		expect(httpMock).not.toHaveBeenCalled();
		expect(await trigger.webhookMethods.default.create.call(ctx)).toBe(true);
		expect(requestAt(httpMock, 1).url).toBe(`${BASE}/organizations/${ORG}/users/USER1/add-watcher`);
		expect(staticData.watcherId).toBe('WATCH2');
	});
});

// #59: api-v2 refuses an organization-wide watcher with more than one 403, and only one of them is
// about admin rights (WatchersAccess on api-v2 production). The others reach the user as Tallyfy's
// own sentence. Each body below is the exact text production sends.
describe('TallyfyTrigger - 403s on subscribe say what Tallyfy said (#59)', () => {
	const NODE = {
		id: 'test-node',
		name: 'Tallyfy Trigger',
		type: 'n8n-nodes-tallyfy.tallyfyTrigger',
		typeVersion: 2,
		position: [0, 0] as [number, number],
		parameters: {},
	};
	const NOT_FOUND = 'The object you want to watch does not exist.';
	const ADMIN = 'Access denied: organization-wide watchers require an admin role.';

	// The error n8n's httpRequestWithAuthentication throws for a non-2xx answer: a NodeApiError
	// built from the HTTP client's error, which it keeps as `cause`. api-v2 sends these 403
	// bodies as plain text, so `data` is the bare sentence.
	function forbidden(data: unknown): NodeApiError {
		const httpError = Object.assign(new Error('Request failed with status code 403'), {
			isAxiosError: true,
			response: { status: 403, data },
		});
		return new NodeApiError(NODE, httpError as never);
	}

	async function createFailure(thrown: unknown): Promise<NodeOperationError> {
		const { ctx } = createContextMock({
			triggerStyle: true,
			typeVersion: 2,
			params: { mode: 'webhook' },
			webhookUrl: 'https://n8n.example.com/webhook/abc',
			httpResponses: [{ data: { id: 'USER1' } }, { __throw: thrown }],
		});
		const error = await new TallyfyTrigger()
			.webhookMethods.default.create.call(ctx)
			.then(() => undefined)
			.catch((e: unknown) => e);
		expect(error).toBeInstanceOf(NodeOperationError);
		return error as NodeOperationError;
	}

	it('passes "the object you want to watch does not exist" through, with no word about admins', async () => {
		const error = await createFailure(forbidden(NOT_FOUND));
		expect(error.message).toBe(`Tallyfy refused the webhook subscription: ${NOT_FOUND}`);
		expect(error.message).not.toMatch(/admin/i);
		expect(error.description).toMatch(/Organization ID/);
	});

	it('reads the sentence from a JSON body too', async () => {
		const error = await createFailure(forbidden({ message: 'Watcher does not exist' }));
		expect(error.message).toBe('Tallyfy refused the webhook subscription: Watcher does not exist');
	});

	it('reads the sentence when the transport error itself carries the body', async () => {
		const raw = Object.assign(new Error('Tallyfy API 403'), { statusCode: 403, response: NOT_FOUND });
		const error = await createFailure(raw);
		expect(error.message).toBe(`Tallyfy refused the webhook subscription: ${NOT_FOUND}`);
	});

	it('keeps the admin message for the admin refusal', async () => {
		const error = await createFailure(forbidden(ADMIN));
		expect(error.message).toBe(
			'Instant webhook triggers require a Tallyfy organization admin; switch Mode to Polling.',
		);
	});

	it('keeps the admin message when the 403 has no readable body', async () => {
		const html = '<html><body><h1>403 Forbidden</h1></body></html>';
		expect((await createFailure(forbidden(html))).message).toMatch(/organization admin/);
		expect((await createFailure(forbidden(''))).message).toMatch(/organization admin/);
	});
});

// #61. These evaluate the trigger's own expressions the way n8n does: a real n8n-workflow Workflow,
// whose constructor fills in each version's defaults, resolving them with
// workflow.expression.getSimpleParameterValue, the call n8n's WebhookService.getNodeWebhooks uses
// for a webhook's method and the editor uses for the canvas subtitle.
describe('TallyfyTrigger - what n8n resolves for each Mode and version (#61)', () => {
	const NODE_NAME = 'Tallyfy Trigger';

	function resolve(typeVersion: number, parameters: INodeParameters, value: unknown, fallback?: unknown): unknown {
		const trigger = new TallyfyTrigger();
		const nodeTypes = {
			getByName: () => trigger,
			getByNameAndVersion: () => trigger,
			getKnownTypes: () => ({}),
		} as unknown as INodeTypes;
		const node: INode = {
			id: 'node-1',
			name: NODE_NAME,
			type: 'n8n-nodes-tallyfy.tallyfyTrigger',
			typeVersion,
			position: [0, 0],
			parameters,
		};
		const workflow = new Workflow({ id: 'wf-1', nodes: [node], connections: {}, active: false, nodeTypes });
		const filled = workflow.getNode(NODE_NAME);
		expect(filled).not.toBeNull();
		return workflow.expression.getSimpleParameterValue(
			filled!,
			value as string,
			'internal',
			{},
			undefined,
			fallback as string,
		);
	}

	const description = new TallyfyTrigger().description;
	const httpMethod = description.webhooks![0].httpMethod;

	// n8n splits the resolved method on commas and skips every empty entry, so an empty string means
	// the node has no webhook (WebhookService.getNodeWebhooks in n8n 1.85.0 and 2.43.5).
	const registeredMethods = (method: unknown) =>
		String(method)
			.split(',')
			.filter((m) => m !== '')
			.map((m) => m.trim());

	it.each([
		[1, {}, ''],
		[1, { mode: 'polling' }, ''],
		[1, { mode: 'webhook' }, 'POST'],
		[2, {}, 'POST'],
		[2, { mode: 'webhook' }, 'POST'],
		[2, { mode: 'polling' }, ''],
	])('version %s with %j resolves the webhook method to "%s"', (typeVersion, stored, expected) => {
		const method = resolve(typeVersion, stored, httpMethod, 'GET');
		expect(method).toBe(expected);
		expect(registeredMethods(method)).toEqual(expected ? ['POST'] : []);
	});

	it('keeps the webhook path, so an Instant trigger registers where it did before', () => {
		expect(description.webhooks).toHaveLength(1);
		expect(description.webhooks![0]).toMatchObject({ name: 'default', path: 'webhook', responseMode: 'onReceived' });
	});

	const pollingEventOptions = () => {
		const event = description.properties.find((p) => p.name === 'event');
		expect(event?.options?.length).toBeGreaterThan(0);
		return event!.options as unknown as Array<{ name: string; value: string }>;
	};

	it.each([1, 2])('on version %s the Polling subtitle reads as each Event option\'s name', (typeVersion) => {
		for (const option of pollingEventOptions()) {
			expect(resolve(typeVersion, { mode: 'polling', event: option.value }, description.subtitle)).toBe(
				`Polling: ${option.name}`,
			);
		}
	});

	it('the subtitle follows each version\'s default Mode, and never shows a raw value', () => {
		expect(resolve(1, {}, description.subtitle)).toBe('Polling: New Process Launched');
		expect(resolve(2, {}, description.subtitle)).toBe('Instant webhook');
		expect(resolve(1, { mode: 'webhook' }, description.subtitle)).toBe('Instant webhook');
		expect(resolve(2, { mode: 'polling', event: 'taskAssigned' }, description.subtitle)).not.toMatch(/taskAssigned/);
	});
});

// #61. n8n's loader puts its own Poll Times property first on every polling node type, with no
// display options (applySpecialNodeParameters in n8n-core's directory loader), and activation reads
// it for every node with a poll() method, Instant included, with no fallback. This copies that
// property exactly, so the tests show what n8n does with it on this trigger.
describe('TallyfyTrigger - Poll Times stays, and a notice says it does nothing in Instant (#61)', () => {
	const description = new TallyfyTrigger().description;
	const n8nPollTimes: INodeProperties = {
		displayName: 'Poll Times',
		name: 'pollTimes',
		type: 'fixedCollection',
		typeOptions: { multipleValues: true, multipleValueButtonText: 'Add Poll Time' },
		default: { item: [{ mode: 'everyMinute' }] },
		description: 'Time at which polling should occur',
		placeholder: 'Add Poll Time',
		options: cronNodeOptions,
	};

	function loaded(properties: INodeProperties[], typeVersion: number, stored: INodeParameters): INodeParameters {
		const params = NodeHelpers.getNodeParameters(properties, stored, true, false, { typeVersion }, description);
		expect(params).not.toBeNull();
		return params as INodeParameters;
	}

	it('the trigger declares no Poll Times of its own, so n8n\'s stays the only one', () => {
		expect(description.properties.filter((p) => p.name === 'pollTimes')).toHaveLength(0);
	});

	it.each([
		[1, { mode: 'webhook' }],
		[2, {}],
	])('version %s in Instant (%j) still carries Poll Times, which activation reads', (typeVersion, stored) => {
		const params = loaded([n8nPollTimes, ...description.properties], typeVersion, stored);
		expect(params.mode).toBe('webhook');
		expect(params.pollTimes).toEqual({ item: [{ mode: 'everyMinute' }] });
	});

	it('hiding Poll Times in Instant mode would drop it, which is why it is not hidden', () => {
		const hidden: INodeProperties = { ...n8nPollTimes, displayOptions: { show: { mode: ['polling'] } } };
		expect(loaded([hidden, ...description.properties], 2, {}).pollTimes).toBeUndefined();
		expect(loaded([hidden, ...description.properties], 2, { mode: 'polling' }).pollTimes).toBeDefined();
	});

	it.each([
		[1, {}, false],
		[1, { mode: 'webhook' }, true],
		[2, {}, true],
		[2, { mode: 'polling' }, false],
	])('version %s with %j shows the Instant notice: %s', (typeVersion, stored, shown) => {
		const params = loaded(description.properties, typeVersion, stored);
		expect('instantModeNotice' in params).toBe(shown);
	});
});

describe('TallyfyTrigger - Task Assigned To Me', () => {
	const SEEN = 'seen_taskAssigned_tasks_assigned';
	const five = () => ['1', '2', '3', '4', '5'].map((id) => assigned(id, `0${id}:00`));
	const fiveThousand = () => Array.from({ length: 5_000 }, (_, i) =>
		assigned(`t${i}`, `${String(Math.floor(i / 60)).padStart(3, '0')}:${String(i % 60).padStart(2, '0')}`));

	it('starts for the tasks that the connected user has to do, and for nobody else\'s (#61)', async () => {
		const tasks = [assigned('1', '09:00')];
		const { poll, server } = polling('taskAssigned', { tasks }, { limit: 25 });
		expect(await poll()).toEqual([]);
		tasks.push(assigned('2', '10:00'), assigned('3', '11:00', { involves: ['user:8'] }), assigned('4', '12:00', { involves: ['user:8', ME] }));
		tasks.push(assigned('5', '13:00', { status: 'completed', state: [] }));
		expect(await poll()).toEqual(['4', '2']);
		expect(await poll()).toEqual([]);
		// A poll looks at ids and dates. Only the new ones are asked for whole, in one more query.
		expect(server.sent.map(({ path, body }) => [path, body?.page_size, body?.record ?? false])).toEqual([
			['/tasks/query', 25, false], ['/tasks/query', 25, false], ['/tasks/query', 100, true], ['/tasks/query', 25, false],
		]);
	});

	it('does not start for an old task that moves up, however many there are', async () => {
		const tasks = Array.from({ length: 250 }, (_, i) => assigned(String(i), `${10 + Math.floor(i / 60)}:${String(i % 60).padStart(2, '0')}`));
		const { poll, server } = polling('taskAssigned', { tasks }, { limit: 2 });
		expect(await poll()).toEqual([]);
		expect(server.sent).toHaveLength(4); // the newest 2, and once the ids of all 250
		complete(...tasks.slice(2));
		expect(await poll()).toEqual([]);
		tasks.push(assigned('new', '20:00'));
		expect(await poll()).toEqual(['new']);
	});

	it('does not start for one that was there at the first poll and is completed and open again', async () => {
		const tasks = five();
		const { poll } = polling('taskAssigned', { tasks }, { limit: 2 });
		expect(await poll()).toEqual([]);
		complete(...tasks.slice(1));
		expect(await poll()).toEqual([]);
		tasks[2] = assigned('3', '03:00');
		expect(await poll()).toEqual([]);
	});

	it('starts for a task that is older than all the others, when somebody assigns it now', async () => {
		const tasks = [...five(), assigned('old', '00:30', { involves: [] })];
		const { poll } = polling('taskAssigned', { tasks }, { limit: 2 });
		expect(await poll()).toEqual([]);
		tasks[5].involves = [ME];
		complete(...tasks.slice(1, 5));
		expect(await poll()).toEqual(['old']);
	});

	it('does not start for one that somebody else gets before it is asked for whole, but later when it comes back', async () => {
		const tasks = [assigned('1', '09:00')];
		const { poll, server } = polling('taskAssigned', { tasks });
		expect(await poll()).toEqual([]);
		tasks.push(assigned('2', '10:00'), assigned('3', '11:00'));
		server.before = ({ body }) => {
			if (body?.record) tasks[1].involves = ['user:8'];
		};
		expect(await poll()).toEqual(['3']);
		server.before = () => undefined;
		tasks[1].involves = [ME];
		expect(await poll()).toEqual(['2']);
	});

	it.each(['a new workflow', 'the state of 1.4.2'])('starts for none of 5,000 open tasks, from %s', async (from) => {
		const tasks = fiveThousand();
		const newest = ['t4999', 't4998'];
		const { poll, staticData } = polling('taskAssigned', { tasks }, { limit: 2 }, from === 'a new workflow' ? {} : { [SEEN]: newest });
		expect(await poll()).toEqual([]);
		expect(staticData[SEEN]).toHaveLength(5_000);
		tasks.push(assigned('new', '100:00'));
		expect(await poll()).toEqual(['new']);
		expect(await poll()).toEqual([]);
		complete(...tasks.slice(3, 4_999)); // so the oldest ones move up, all at once
		expect(await poll()).toEqual([]);
		complete(tasks[5_000], tasks[4_999]);
		expect(await poll()).toEqual([]);
	});

	it('starts for the first task ever, after polls that found nothing', async () => {
		const tasks = [assigned('1', '09:00', { involves: ['user:8'] })];
		const { poll } = polling('taskAssigned', { tasks }, { limit: 1 });
		expect(await poll()).toEqual([]);
		tasks.push(assigned('2', '10:00'));
		expect(await poll()).toEqual(['2']);
	});

	it('a test run gives the newest tasks, and stores nothing', async () => {
		const { poll, staticData, server } = polling('taskAssigned', { tasks: five() }, { limit: 2 });
		expect(await poll('manual')).toEqual(['5', '4']);
		expect(staticData).toEqual({});
		expect(server.sent).toHaveLength(2);
	});

	it('asks again when there were too many requests', async () => {
		const { poll, server } = polling('taskAssigned', { tasks: five() });
		server.before = (_request, count) => {
			if (count === 1) throw new HttpFailure('429', 'too many requests');
		};
		expect(await poll('manual')).toEqual(['5', '4', '3', '2', '1']);
		expect(sleep).toHaveBeenCalledWith(20_000);
	});

	// 1.4.2 stored the ids alone. A version after it stored an empty date beside them.
	describe.each([['1.4.2', {}], ['the version after it', { [`${SEEN}_since`]: '' }]])('goes on from the state of %s', (_version, more) => {
		const from = (seen: string[], tasks: IDataObject[], limit = 2) => polling('taskAssigned', { tasks }, { limit }, { [SEEN]: seen, ...more });

		it('starts for the next new task, and for none that was there', async () => {
			const tasks = five();
			const { poll, staticData } = from(['5', '4'], tasks);
			expect(await poll()).toEqual([]);
			complete(tasks[4]);
			expect(await poll()).toEqual([]); // 3 moves up
			complete(tasks[3], tasks[2]);
			tasks.push(assigned('6', '11:00'));
			expect(await poll()).toEqual(['6']);
			expect(staticData[SEEN]).toEqual(['6', '2', '4', '3', '5', '1']);
		});

		it('starts for no old one when the seen ones left the list before the first poll', async () => {
			const tasks = five();
			complete(tasks[4]);
			tasks[3].involves = ['user:8'];
			const { poll } = from(['5', '4'], tasks);
			expect(await poll()).toEqual([]);
			expect(await poll()).toEqual([]);
		});

		it('starts for no old one when the seen ones are archived by now', async () => {
			const tasks = [...five(), assigned('6', '11:00')];
			tasks[4].archived = tasks[3].archived = true;
			const { poll } = from(['5', '4'], tasks);
			expect(await poll()).toEqual(['6']);
			complete(tasks[5], tasks[2]);
			expect(await poll()).toEqual([]); // 1 moves up
		});

		it('starts for one that was assigned while the package was updated', async () => {
			const tasks = [...five(), assigned('6', '11:00')];
			const { poll } = from(['5', '4'], tasks);
			expect(await poll()).toEqual(['6']);
			expect(await poll()).toEqual([]);
		});

		it('starts for an old task that is assigned after the update', async () => {
			const tasks = [...five(), assigned('old', '00:30', { involves: [] })];
			const { poll } = from(['5', '4'], tasks);
			expect(await poll()).toEqual([]);
			tasks[5].involves = [ME];
			complete(...tasks.slice(0, 5));
			expect(await poll()).toEqual(['old']);
		});

		it('starts later for one that was skipped, because more came at once than the Limit takes', async () => {
			for (const involves of [[ME], ['user:8']]) { // the oldest one can be somebody else's by now
				const tasks = five();
				const { poll } = from(['5', '4', '1'], tasks); // 2 and 3 came between two polls, together with 4 and 5
				tasks[0].involves = involves;
				expect(await poll()).toEqual([]);
				complete(tasks[4]);
				expect(await poll()).toEqual(['3']);
			}
		});

		it('starts for every one after polls that found nothing', async () => {
			expect(await from([], five()).poll()).toEqual(['5', '4']);
		});

		it('starts for every unseen one when all of them are on the list', async () => {
			const tasks = five();
			const { poll, server } = from(['5', '4'], tasks, 50);
			expect(await poll()).toEqual(['3', '2', '1']);
			expect(server.sent).toHaveLength(2);
		});

		it('starts once when the first two polls overlap', async () => {
			const tasks = [...five(), assigned('6', '11:00')];
			const { poll, staticData } = from(['5', '4'], tasks);
			expect((await Promise.all([poll(), poll()])).flat()).toEqual(['6']);
			expect((staticData[SEEN] as string[]).sort()).toEqual(['1', '2', '3', '4', '5', '6']);
		});

		it('keeps one that it has seen and that is not among the newest now, in a state that is full', async () => {
			const tasks = fiveThousand();
			const gone = Array.from({ length: 10 }, (_, i) => `gone${i}`);
			const { poll } = from([...gone, 't4999', 't4998', 't4997', 't4996'], tasks);
			expect(await poll()).toEqual([]);
			complete(tasks[4_999], tasks[4_998]);
			expect(await poll()).toEqual([]); // 4997 moves up
		});

		it('keeps the old ones in a state that is full', async () => {
			const tasks = five();
			const { poll, staticData } = from(['5', '4', ...Array.from({ length: 4_998 }, (_, i) => `gone${i}`)], tasks);
			expect(await poll()).toEqual([]);
			complete(tasks[4], tasks[3]);
			expect(await poll()).toEqual([]);
			expect(staticData[SEEN]).toHaveLength(5_000);
		});
	});
});
