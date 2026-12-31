import type {
	IPollFunctions,
	IHookFunctions,
	IWebhookFunctions,
	IWebhookResponseData,
	IDataObject,
	INodeExecutionData,
	INodeType,
	INodeTypeDescription,
	IHttpRequestOptions,
	JsonObject,
} from 'n8n-workflow';
import { NodeApiError, NodeConnectionTypes, NodeOperationError } from 'n8n-workflow';

import { apiErrorText, httpStatusOf } from '../shared/http';
import { PROCESSES, TASKS, TASK_ACTIVE, TASK_COMPLETED, TallyfyLists, sizeOf, tasksOfMember } from '../shared/TallyfyLists';
import type { Newest, SendRequest } from '../shared/TallyfyLists';

const LAUNCHED: Newest = { list: PROCESSES, sort: '-created_at' };
const COMPLETED: Newest = { list: TASKS, sort: 'completed_newest', filter: TASK_COMPLETED };
const ASSIGNED: Newest = { list: tasksOfMember('me'), sort: 'newest', filter: TASK_ACTIVE };
const CREATED: Newest = { list: TASKS, sort: 'newest' };

/** The processes that were launched from one blueprint. */
const launchedFrom = (blueprintId: string): Newest => ({
	...LAUNCHED,
	filter: { column: 'template', operator: 'eq', value: blueprintId },
});

// Cap the number of ids we remember per event so workflow static data stays small.
const SEEN_CAP = 5000;

// The exact `event` strings the api-v2 webhook payloads carry (tallyfy/api-v2 #9561/#9562).
// Values are the wire format; the webhook() handler filters the inbound payload against these.
const WEBHOOK_EVENT_OPTIONS = [
	{
		name: 'Process Launched',
		value: 'process.launched',
		description: 'A new process (run) was launched',
	},
	{
		name: 'Process Completed',
		value: 'process.completed',
		description: 'A process (run) was completed',
	},
	{
		name: 'Task Completed',
		value: 'task.completed',
		description: 'A task was completed',
	},
	{
		name: 'Task Assigned',
		value: 'task.assigned',
		description: 'A task was assigned to a member',
	},
	{
		name: 'Comment Added',
		value: 'task.comment_added',
		description: 'A comment was added on a task',
	},
	{
		name: 'Issue Raised',
		value: 'task.issue_raised',
		description: 'An issue was raised on a task',
	},
	{
		name: 'Issue Resolved',
		value: 'task.issue_resolved',
		description: 'An issue was resolved on a task',
	},
];

// Shared request helper for the webhook lifecycle (subscribe / list / unsubscribe). Runs in
// the IHookFunctions context, which carries httpRequestWithAuthentication + getCredentials.
async function tallyfyApiRequest(
	this: IHookFunctions,
	method: 'GET' | 'POST' | 'DELETE',
	endpoint: string,
	body: IDataObject = {},
	qs: IDataObject = {},
): Promise<IDataObject> {
	const credentials = await this.getCredentials('tallyfyApi');
	const baseUrl = (credentials.baseUrl as string) || 'https://go.tallyfy.com/api';
	const options: IHttpRequestOptions = {
		method,
		url: `${baseUrl}${endpoint}`,
		headers: {
			'Accept': 'application/json',
			'Content-Type': 'application/json',
		},
		qs,
		body: Object.keys(body).length ? body : undefined,
	};
	return (await this.helpers.httpRequestWithAuthentication.call(
		this,
		'tallyfyApi',
		options,
	)) as IDataObject;
}

// Mode's default depends on the node version (#59, owner decision 2026-10-23). n8n stores a
// parameter only when it differs from the default, so a trigger saved on Polling under version 1
// has no `mode` stored at all. Changing version 1's default would therefore move every one of
// those triggers to Instant on upgrade. Version 1 keeps Polling; version 2, which n8n gives a
// newly added node, starts on Instant. The runtime fallbacks below read the same rule, so they
// never disagree with the description.
function defaultMode(typeVersion: number | undefined): string {
	return typeof typeVersion === 'number' && typeVersion >= 2 ? 'webhook' : 'polling';
}

export class TallyfyTrigger implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'Tallyfy Trigger',
		name: 'tallyfyTrigger',
		// The same file fills both theme slots on purpose: the icon is a solid tile that reads on
		// light and dark canvases alike, so there is no separate dark artwork to point at.
		icon: { light: 'file:../../icons/tallyfy.svg', dark: 'file:../../icons/tallyfy.svg' },
		group: ['trigger'],
		// Version 2 changes one thing: Mode defaults to Instant instead of Polling (#59).
		version: [1, 2],
		defaultVersion: 2,
		// In Polling the canvas names the event in words; it showed the raw value, such as
		// "processLaunched", until 1.4.1. A test checks every Event option reads as its own name.
		subtitle:
			'={{$parameter["mode"] === "webhook" ? "Instant webhook" : $parameter["event"] === "processLaunched" ? "Polling: New Process Launched" : $parameter["event"] === "taskCompleted" ? "Polling: Task Completed" : $parameter["event"] === "taskAssigned" ? "Polling: Task Assigned To Me" : $parameter["event"] === "commentAdded" ? "Polling: Comment Or Issue Added" : "Polling"}}',
		description: 'Starts a workflow on Tallyfy events via an instant webhook subscription, or by polling as a fallback',
		defaults: {
			name: 'Tallyfy Trigger',
		},
		polling: true,
		inputs: [],
		outputs: [NodeConnectionTypes.Main],
		credentials: [
			{
				name: 'tallyfyApi',
				required: true,
			},
		],
		// The webhook exists only in Instant mode. n8n reads `polling: true` and `webhooks` from
		// the node type, not from the node's settings, so with a fixed method every Tallyfy
		// Trigger registered a webhook, and in Polling mode Fetch Test Event waited for a delivery
		// that never came instead of polling. n8n skips a webhook whose method resolves empty
		// (WebhookService.getNodeWebhooks, n8n 1.85.0 and 2.43.5), so in Polling there is none:
		// a test run polls, and activation subscribes nothing (#61).
		webhooks: [
			{
				name: 'default',
				httpMethod: '={{$parameter["mode"] === "webhook" ? "POST" : ""}}',
				responseMode: 'onReceived',
				path: 'webhook',
			},
		],
		properties: [
			// n8n puts its own Poll Times property first on every polling node type, with no display
			// options, and reads it whenever it activates a workflow holding this node, Instant
			// included. A Poll Times hidden in Instant mode would be dropped from the node's
			// parameters, and activation would stop with "Could not get parameter". So it stays, and
			// this notice under it says it does nothing in Instant mode (#61).
			{
				displayName: 'Poll Times only applies in Polling mode. In Instant mode Tallyfy sends each event as it happens, and this trigger does not poll.',
				name: 'instantModeNotice',
				type: 'notice',
				default: '',
				displayOptions: {
					show: {
						mode: ['webhook'],
					},
				},
			},
			// Mode is defined once per node version, the same parameter name gated by `@version`,
			// which is how n8n's own nodes change a default without touching saved workflows. The
			// two copies differ only in `default`; see defaultMode() for why (#59).
			{
				displayName: 'Mode',
				name: 'mode',
				type: 'options',
				noDataExpression: true,
				displayOptions: {
					show: {
						'@version': [1],
					},
				},
				options: [
					{
						name: 'Instant (Webhook)',
						value: 'webhook',
						description: 'Tallyfy sends each event to n8n as it happens. Needs a Tallyfy organization admin\'s credential and an n8n URL that Tallyfy can reach.',
					},
					{
						name: 'Polling',
						value: 'polling',
						description: 'Checks Tallyfy for new items on a schedule. Works for any member and needs no public URL.',
					},
				],
				default: 'polling',
				description: 'How this trigger receives Tallyfy events. Instant needs a Tallyfy organization admin\'s credential and an n8n URL that Tallyfy can reach. Polling works for any member and needs no public URL.',
			},
			{
				displayName: 'Mode',
				name: 'mode',
				type: 'options',
				noDataExpression: true,
				displayOptions: {
					show: {
						'@version': [{ _cnd: { gte: 2 } }],
					},
				},
				options: [
					{
						name: 'Instant (Webhook)',
						value: 'webhook',
						description: 'Tallyfy sends each event to n8n as it happens. Needs a Tallyfy organization admin\'s credential and an n8n URL that Tallyfy can reach.',
					},
					{
						name: 'Polling',
						value: 'polling',
						description: 'Checks Tallyfy for new items on a schedule. Works for any member and needs no public URL.',
					},
				],
				default: 'webhook',
				description: 'How this trigger receives Tallyfy events. Instant needs a Tallyfy organization admin\'s credential and an n8n URL that Tallyfy can reach. Polling works for any member and needs no public URL.',
			},

			// ===== INSTANT WEBHOOK MODE =====
			{
				displayName: 'Events',
				name: 'events',
				type: 'multiOptions',
				noDataExpression: true,
				displayOptions: {
					show: {
						mode: ['webhook'],
					},
				},
				options: WEBHOOK_EVENT_OPTIONS,
				default: [
					'process.launched',
					'process.completed',
					'task.completed',
					'task.assigned',
					'task.comment_added',
					'task.issue_raised',
					'task.issue_resolved',
				],
				required: true,
				description: 'Which Tallyfy events start the workflow. Other events delivered to the same webhook URL are ignored.',
			},

			// ===== POLLING MODE =====
			{
				displayName: 'Event',
				name: 'event',
				type: 'options',
				noDataExpression: true,
				displayOptions: {
					show: {
						mode: ['polling'],
					},
				},
				options: [
					{
						name: 'New Process Launched',
						value: 'processLaunched',
						description: 'Fires when a new process (run) is launched',
					},
					{
						name: 'Task Completed',
						value: 'taskCompleted',
						description: 'Fires when a task is completed',
					},
					{
						name: 'Task Assigned To Me',
						value: 'taskAssigned',
						description: 'Fires when a new active task is assigned to the connected user',
					},
					{
						name: 'Comment Or Issue Added',
						value: 'commentAdded',
						description: 'Fires when a comment or issue is added on a watched process (or template)',
					},
				],
				default: 'processLaunched',
			},

			// New Process Launched: optional template filter (that filter is honored by the API).
			{
				displayName: 'Template ID',
				name: 'checklistId',
				type: 'string',
				default: '',
				displayOptions: {
					show: {
						mode: ['polling'],
						event: ['processLaunched'],
					},
				},
				description: 'Optional: only fire for processes launched from this template (blueprint)',
			},

			// Comment Or Issue Added: there is no org-wide comment feed, so the trigger sweeps a
			// watched process (or all processes of a template) and dedups by thread id.
			{
				displayName: 'Watch',
				name: 'commentWatchType',
				type: 'options',
				options: [
					{
						name: 'A Single Process',
						value: 'run',
					},
					{
						name: 'All Processes Of A Template',
						value: 'template',
					},
				],
				default: 'run',
				displayOptions: {
					show: {
						mode: ['polling'],
						event: ['commentAdded'],
					},
				},
				description: 'Scope the comment sweep to keep each poll bounded',
			},
			{
				displayName: 'Process ID',
				name: 'watchRunId',
				type: 'string',
				default: '',
				required: true,
				displayOptions: {
					show: {
						mode: ['polling'],
						event: ['commentAdded'],
						commentWatchType: ['run'],
					},
				},
				description: 'The process (run) whose tasks are swept for new comments and issues',
			},
			{
				displayName: 'Template ID',
				name: 'watchChecklistId',
				type: 'string',
				default: '',
				required: true,
				displayOptions: {
					show: {
						mode: ['polling'],
						event: ['commentAdded'],
						commentWatchType: ['template'],
					},
				},
				description: 'Sweep the newest processes launched from this template for new comments and issues',
			},

			{
				displayName: 'Limit',
				name: 'limit',
				type: 'number',
				typeOptions: {
					minValue: 1,
					maxValue: 100,
				},
				default: 50,
				displayOptions: {
					show: {
						mode: ['polling'],
					},
				},
				description: 'Max number of results to return',
			},
		],
	};

	// Webhook subscription lifecycle: n8n calls these on workflow activation / deactivation.
	// In polling mode they are no-ops so a non-admin user can still run the node.
	webhookMethods = {
		default: {
			async checkExists(this: IHookFunctions): Promise<boolean> {
				const mode = this.getNodeParameter('mode', defaultMode(this.getNode().typeVersion)) as string;
				if (mode !== 'webhook') return true; // polling mode: nothing subscribed

				const credentials = await this.getCredentials('tallyfyApi');
				const organizationId = credentials.organizationId as string;
				const webhookUrl = this.getNodeWebhookUrl('default');
				const staticData = this.getWorkflowStaticData('node') as IDataObject;

				try {
					// Verify against the org's webhook watchers (api-v2 #9561).
					const resp = await tallyfyApiRequest.call(
						this,
						'GET',
						`/organizations/${organizationId}/watchers`,
						{},
						{ notification: 'webhook' },
					);
					const watchers = (resp.data as IDataObject[]) ||
						(Array.isArray(resp) ? (resp as unknown as IDataObject[]) : []);
					const existing = watchers.find(
						(w) =>
							w &&
							(String(w.webhook) === String(webhookUrl) ||
								String(w.webhook_url) === String(webhookUrl) ||
								String(w.url) === String(webhookUrl)),
					);
					if (existing && existing.id !== undefined) {
						staticData.watcherId = existing.id;
						return true;
					}
				} catch (error) {
					// Listing may be unavailable (endpoint not deployed, or the token lacks rights);
					// return false so create() runs and surfaces the authoritative admin/403 error.
					this.logger.debug('Tallyfy Trigger: could not list webhook watchers, so a new one will be created', {
						error: error instanceof Error ? error.message : String(error),
					});
					return false;
				}
				return false;
			},

			async create(this: IHookFunctions): Promise<boolean> {
				const mode = this.getNodeParameter('mode', defaultMode(this.getNode().typeVersion)) as string;
				if (mode !== 'webhook') return true; // polling mode: no subscription

				const credentials = await this.getCredentials('tallyfyApi');
				const organizationId = credentials.organizationId as string;
				const webhookUrl = this.getNodeWebhookUrl('default');
				const staticData = this.getWorkflowStaticData('node') as IDataObject;

				if (!webhookUrl) {
					throw new NodeOperationError(
						this.getNode(),
						'n8n did not provide a webhook URL to register with Tallyfy.',
					);
				}

				// The add-watcher endpoint is user-scoped, so resolve the current user id from /me.
				const me = await tallyfyApiRequest.call(this, 'GET', '/me');
				const meData = (me.data as IDataObject) || me;
				const userId = meData && meData.id !== undefined ? String(meData.id) : '';
				if (!userId) {
					throw new NodeOperationError(
						this.getNode(),
						'Could not determine the current Tallyfy user id from /me.',
					);
				}

				try {
					const resp = await tallyfyApiRequest.call(
						this,
						'POST',
						`/organizations/${organizationId}/users/${userId}/add-watcher`,
						{
							object_type: 'organization',
							object_id: organizationId,
							notification_type: 'webhook',
							frequency: 'electric',
							webhook: webhookUrl,
						},
					);
					const watcher = (resp.data as IDataObject) || resp;
					if (watcher && watcher.id !== undefined) {
						staticData.watcherId = watcher.id;
					}
					return true;
				} catch (error) {
					if (httpStatusOf(error) === 403) {
						// api-v2 refuses an organization-wide watcher with more than one 403. Only one of
						// them is about admin rights. Any other, such as "The object you want to watch does
						// not exist." when the organization ID no longer resolves, reaches the user in
						// Tallyfy's own words, so nobody goes looking for a permission that is fine. A 403
						// with no readable body keeps the admin message, as before (#59).
						const reason = apiErrorText(error);
						if (reason && !/admin/i.test(reason)) {
							throw new NodeOperationError(
								this.getNode(),
								`Tallyfy refused the webhook subscription: ${reason}`,
								{
									level: 'warning',
									description:
										'Check the Organization ID in your Tallyfy credential. If your organization changed, reconnect the credential, or switch Mode to Polling.',
								},
							);
						}
						throw new NodeOperationError(
							this.getNode(),
							'Instant webhook triggers require a Tallyfy organization admin; switch Mode to Polling.',
							{ level: 'warning' },
						);
					}
					// An API failure already arrives as a NodeApiError, and its constructor hands that
					// same instance back unchanged. Anything else becomes a NodeOperationError.
					if (error instanceof NodeApiError) {
						throw new NodeApiError(this.getNode(), error as unknown as JsonObject);
					}
					throw new NodeOperationError(this.getNode(), error as Error);
				}
			},

			async delete(this: IHookFunctions): Promise<boolean> {
				const mode = this.getNodeParameter('mode', defaultMode(this.getNode().typeVersion)) as string;
				if (mode !== 'webhook') return true; // polling mode: nothing to remove

				const credentials = await this.getCredentials('tallyfyApi');
				const organizationId = credentials.organizationId as string;
				const staticData = this.getWorkflowStaticData('node') as IDataObject;
				const watcherId = staticData.watcherId;
				if (watcherId === undefined || watcherId === null) return true; // never subscribed

				try {
					await tallyfyApiRequest.call(
						this,
						'DELETE',
						`/organizations/${organizationId}/remove-watcher/${watcherId}`,
					);
				} catch (error) {
					// Swallow so deactivation never blocks; the watcher may already be gone. Logged,
					// because if it is NOT gone Tallyfy keeps posting to a URL nobody listens on.
					this.logger.warn(`Tallyfy Trigger: could not remove webhook watcher ${String(watcherId)}`, {
						error: error instanceof Error ? error.message : String(error),
					});
				}
				delete staticData.watcherId;
				return true;
			},
		},
	};

	// Instant webhook handler: Tallyfy POSTs each event here. Filter by the selected events and
	// pass the matching payload straight through as the workflow's trigger data.
	async webhook(this: IWebhookFunctions): Promise<IWebhookResponseData> {
		const bodyData = this.getBodyData();
		const selectedEvents = (this.getNodeParameter('events', []) as string[]) || [];
		const event = (bodyData.event as string) || '';

		// If the user narrowed the event set and this event is not selected, acknowledge the
		// delivery (200) without starting the workflow. An empty selection passes everything.
		if (event && selectedEvents.length > 0 && !selectedEvents.includes(event)) {
			return { webhookResponse: { received: true, ignored: event } };
		}

		return {
			workflowData: [this.helpers.returnJsonArray(bodyData)],
		};
	}

	async poll(this: IPollFunctions): Promise<INodeExecutionData[][] | null> {
		// Only poll in polling mode; in webhook mode Tallyfy pushes events instead.
		const mode = this.getNodeParameter('mode', defaultMode(this.getNode().typeVersion)) as string;
		if (mode !== 'polling') return null;

		const credentials = await this.getCredentials('tallyfyApi');
		const baseUrl = (credentials.baseUrl as string) || 'https://go.tallyfy.com/api';
		const organizationId = credentials.organizationId as string;

		const event = this.getNodeParameter('event') as string;
		const limit = sizeOf(this.getNodeParameter('limit', 50));
		const staticData = this.getWorkflowStaticData('node') as IDataObject;
		const isManual = this.getMode() === 'manual';

		const request: SendRequest = async (method, path, body, qs) => {
			const options: IHttpRequestOptions = {
				method,
				url: `${baseUrl}/organizations/${organizationId}${path}`,
				headers: {
					'Accept': 'application/json',
				},
				qs,
				body,
			};
			return (await this.helpers.httpRequestWithAuthentication.call(
				this,
				'tallyfyApi',
				options,
			)) as IDataObject;
		};

		const lists = new TallyfyLists(this.getNode(), request);

		let items: IDataObject[] = [];
		let dedupScope = '';
		let commentsOf: string | undefined; // the process or the blueprint
		// A process or a task comes as a row with its id and its date. The trigger asks for the whole
		// items once more, and only for the ones it starts for.
		let source: Newest | undefined;

		if (event === 'processLaunched') {
			const checklistId = this.getNodeParameter('checklistId', '') as string;
			source = checklistId ? launchedFrom(checklistId) : LAUNCHED;
			dedupScope = `runs_${checklistId || 'all'}`;
		} else if (event === 'taskCompleted') {
			source = COMPLETED;
			dedupScope = 'tasks_completed';
		} else if (event === 'taskAssigned') {
			source = ASSIGNED;
			dedupScope = 'tasks_assigned';
		} else if (event === 'commentAdded') {
			// Comments live on tasks (task.threads.data[]); there is no org-wide feed.
			const watchType = this.getNodeParameter('commentWatchType') as string;
			commentsOf = this.getNodeParameter(watchType === 'run' ? 'watchRunId' : 'watchChecklistId') as string;
			let runIds = [commentsOf];
			if (watchType !== 'run') {
				const runs = await lists.newest(launchedFrom(commentsOf), limit);
				runIds = runs.map((run) => run.id as string);
			}

			const threads: IDataObject[] = [];
			for (const runId of runIds) {
				// The query route gives the number of comments on a task, not their text.
				const tasksResp = await lists.get(`/runs/${runId}/tasks`, { with: 'threads', per_page: 100 });
				const tasks = (tasksResp.data as IDataObject[]) || [];
				for (const task of tasks) {
					const wrapper = (task.threads as IDataObject) || {};
					const taskThreads = (wrapper.data as IDataObject[]) || [];
					for (const thread of taskThreads) {
						threads.push({ ...thread, run_id: runId, task_id: task.id });
					}
				}
			}
			items = threads;
			dedupScope = `comments_${watchType}`;
		}

		if (source) items = await lists.newest(source, limit);
		const whole = async (rows: IDataObject[]) => (source ? await lists.records(source.list, rows) : rows);

		// Manual (test) execution: show the newest items without persisting state.
		if (isManual) {
			if (!items.length) return null;
			return [this.helpers.returnJsonArray(await whole(items.slice(0, limit)))];
		}

		// De-duplicate client-side by object id (the API ignores every *_since date cursor).
		const seenKey = `seen_${event}_${dedupScope}`;
		const cap = Math.max(SEEN_CAP, items.length); // a process can have more comments than the cap
		const idsOf = (some: IDataObject[]) => some.map((item) => String(item.id)).filter((id) => id !== 'undefined');

		// The comments of every process have one key, so a second one tells whose they are. The state of
		// 1.4.2 does not have it, and is taken for the one that is watched now.
		let isAnother = false;
		if (commentsOf) {
			isAnother = (staticData[`${seenKey}_of`] ?? commentsOf) !== commentsOf;
			staticData[`${seenKey}_of`] = commentsOf;
		}

		// A list with as many items as the limit was cut off, so there can be older ones that nobody has
		// seen. One of them takes the last place when a process is archived or a task is reopened. So the
		// date of the oldest item is kept from the first poll on, and what is not after it is not new.
		//
		// A task can be assigned long after it was created, so its date does not tell whether it is new to
		// the user. There, the ids of all the older tasks are kept instead, and the key says that they are.
		const isAssigned = source === ASSIGNED;
		const dateOf = (item: IDataObject) => String((source && item.date) ?? '');
		const isCutOff = items.length >= limit;
		const cutOffAt = (known: IDataObject[]) => (isCutOff && known.map(dateOf).sort()[0]) || '';
		const sinceKey = `${seenKey}_${isAssigned ? 'all_older' : 'since'}`;

		// First poll: seed the seen-set so activation does not replay the whole backlog. A first poll
		// that finds nothing leaves an empty set, so the first item after it is a new one.
		const before = staticData[seenKey] as string[] | undefined;
		if (!before || isAnother) {
			const there = isAssigned && isCutOff ? await lists.newest(ASSIGNED, SEEN_CAP) : items;
			staticData[seenKey] = idsOf(there).slice(0, cap);
			staticData[sinceKey] = isAssigned ? '' : cutOffAt(items);
			return null;
		}

		// 1.4.2 kept no date, so it comes from the items that 1.4.2 has seen. Some of them can have left the
		// list by now: a task that expired is older than the ones that were completed since its deadline.
		let since = staticData[sinceKey] as string | undefined;
		let allMine: IDataObject[] = [];
		if (since === undefined) {
			const dated = isAssigned ? CREATED : source; // a task that is no longer the user's to do has its date too
			since = cutOffAt(dated && isCutOff && before.length ? await lists.newest(dated, before.length, before) : []);
			if (isAssigned && since) allMine = await lists.newest(ASSIGNED, SEEN_CAP);
			staticData[sinceKey] = isAssigned ? '' : since;
		}
		const isNew = (item: IDataObject) => !since || dateOf(item) > since;

		// Another poll can have come meanwhile, so what is seen is read only now. All of the user's tasks that
		// are not new go in front, the newest first, so the oldest ones fall out when there are too many.
		const seenBefore = new Set(staticData[seenKey] as string[]);
		const known = idsOf(allMine.filter((item) => !isNew(item) || seenBefore.has(String(item.id))));
		const seen = [...new Set([...known, ...seenBefore])].slice(0, cap);
		staticData[seenKey] = seen;
		const seenSet = new Set(seen);
		const isSeen = (item: IDataObject) => seenSet.has(String(item.id));
		const unseen = items.filter((item) => item && item.id !== undefined && !isSeen(item));
		if (!unseen.length) return null;

		// The ids of the whole list go in front, so that none falls out while its item is still on the list.
		// They are stored before the whole items are asked for, because the next poll can come meanwhile.
		// One that does not come is taken out again, so that a later poll finds it: the request failed,
		// or somebody archived it since.
		staticData[seenKey] = [...new Set([...idsOf(items), ...seen])].slice(0, cap);
		const starting = unseen.filter(isNew);
		let fresh: IDataObject[] = [];
		try {
			fresh = await whole(starting);
		} catch (error) {
			throw new NodeApiError(this.getNode(), error as JsonObject);
		} finally {
			const came = new Set(idsOf(fresh));
			const missing = new Set(idsOf(starting).filter((id) => !came.has(id)));
			staticData[seenKey] = (staticData[seenKey] as string[]).filter((id) => !missing.has(id));
		}
		return fresh.length ? [this.helpers.returnJsonArray(fresh)] : null;
	}
}
