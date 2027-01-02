import type { INode, INodeExecutionData, INodeParameters } from 'n8n-workflow';
import { NodeApiError, NodeHelpers, NodeOperationError, Workflow } from 'n8n-workflow';
import { Tallyfy, seatPoolExhaustedMessage } from '../../nodes/Tallyfy/Tallyfy.node';
import { createContextMock, requestAt, credentialAt } from '../helpers/mocks';

const BASE = 'https://go.tallyfy.com/api';
/** Mirrors the node identity createContextMock hands back from getNode(). */
const NODE = {
	id: 'test-node',
	name: 'Tallyfy',
	type: 'n8n-nodes-tallyfy.tallyfy',
	typeVersion: 1,
	position: [0, 0] as [number, number],
	parameters: {},
};
const ORG = 'ORG123';

/** Run the node's execute() with the given params and captured HTTP responses. */
async function run(
	params: Record<string, unknown>,
	httpResponses?: unknown[],
): Promise<{ result: INodeExecutionData[][]; httpMock: ReturnType<typeof createContextMock>['httpMock'] }> {
	const { ctx, httpMock } = createContextMock({ params, httpResponses });
	const result = (await new Tallyfy().execute.call(ctx)) as INodeExecutionData[][];
	return { result, httpMock };
}

describe('Tallyfy node - request building', () => {
	describe('Process: Launch', () => {
		it('POSTs to /runs with checklist_id (not template_id) and name', async () => {
			const { httpMock } = await run({
				resource: 'process',
				operation: 'launch',
				blueprintId: 'BP1',
				processName: 'Q3 Onboarding',
				additionalFields: {},
			});
			const opts = requestAt(httpMock, 0);
			expect(credentialAt(httpMock, 0)).toBe('tallyfyApi');
			expect(opts.method).toBe('POST');
			expect(opts.url).toBe(`${BASE}/organizations/${ORG}/runs`);
			expect(opts.body).toEqual({ checklist_id: 'BP1', name: 'Q3 Onboarding' });
			// Auth + X-Tallyfy-Client are injected by the credential, so per-request headers carry
			// only Accept + Content-Type. The credential test covers the client header.
			expect(opts.headers).toMatchObject({
				Accept: 'application/json',
				'Content-Type': 'application/json',
			});
			expect((opts.headers as Record<string, string>)['X-Tallyfy-Client']).toBeUndefined();
		});
	});

	describe('Process: Launch with kickoff (prerun) values', () => {
		// The template GET (with=prerun) returns the field defs the node resolves against.
		const templateResp = {
			data: {
				prerun: [
					{ id: 'F_TEXT', alias: 'cust-name', label: 'Cust Name', field_type: 'text' },
					{
						id: 'F_DD',
						alias: 'plan',
						label: 'Plan',
						field_type: 'dropdown',
						options: [
							{ id: 1, text: 'Silver' },
							{ id: 2, text: 'Gold' },
						],
					},
					{
						id: 'F_MS',
						alias: 'addons',
						label: 'Addons',
						field_type: 'multiselect',
						options: [
							{ id: 1, text: 'SSO' },
							{ id: 2, text: 'Audit' },
							{ id: 3, text: 'SLA' },
						],
					},
					{
						id: 'F_RD',
						alias: 'tier',
						label: 'Tier',
						field_type: 'radio',
						options: [
							{ id: 1, text: 'Free' },
							{ id: 2, text: 'Paid' },
						],
					},
				],
			},
		};

		it('resolves each entry (by label/alias/id) and encodes prerun keyed by field id', async () => {
			const { httpMock } = await run(
				{
					resource: 'process',
					operation: 'launch',
					blueprintId: 'BP1',
					processName: 'Kickoff run',
					kickoffValues: {
						values: [
							{ field: 'Cust Name', value: 'Acme Inc' }, // by label -> scalar
							{ field: 'plan', value: 'Gold' }, // by alias -> dropdown {id,text}
							{ field: 'F_MS', value: 'SSO, SLA' }, // by id -> multiselect list
							{ field: 'Tier', value: 'Paid' }, // radio -> bare text
						],
					},
					additionalFields: {},
				},
				[templateResp, { data: { id: 'RUN1' } }],
			);

			// First call fetches the template kickoff fields...
			const tmplReq = requestAt(httpMock, 0);
			expect(tmplReq.method).toBe('GET');
			expect(tmplReq.url).toBe(`${BASE}/organizations/${ORG}/checklists/BP1`);
			expect(tmplReq.qs).toEqual({ with: 'prerun' });

			// ...then the launch POST carries the encoded prerun keyed by field id.
			const launchReq = requestAt(httpMock, 1);
			expect(launchReq.method).toBe('POST');
			expect(launchReq.url).toBe(`${BASE}/organizations/${ORG}/runs`);
			expect(launchReq.body).toEqual({
				checklist_id: 'BP1',
				name: 'Kickoff run',
				prerun: {
					F_TEXT: 'Acme Inc',
					F_DD: { id: 2, text: 'Gold' },
					F_MS: [
						{ id: 1, text: 'SSO', selected: true },
						{ id: 3, text: 'SLA', selected: true },
					],
					F_RD: 'Paid',
				},
			});
		});

		it('does NOT fetch the template or send prerun when no kickoff values are given', async () => {
			const { httpMock } = await run({
				resource: 'process',
				operation: 'launch',
				blueprintId: 'BP1',
				processName: 'Plain run',
				kickoffValues: {},
				additionalFields: {},
			});
			// Exactly one call (the launch); no template pre-fetch, no prerun key.
			expect(httpMock).toHaveBeenCalledTimes(1);
			expect(requestAt(httpMock, 0).body).toEqual({ checklist_id: 'BP1', name: 'Plain run' });
		});

		it('fails loudly when an entry matches no kickoff field', async () => {
			await expect(
				run(
					{
						resource: 'process',
						operation: 'launch',
						blueprintId: 'BP1',
						processName: 'Bad field',
						kickoffValues: { values: [{ field: 'does-not-exist', value: 'x' }] },
						additionalFields: {},
					},
					[templateResp],
				),
			).rejects.toThrow(/not found on template/);
		});

		it('fails loudly when a dropdown option text does not match', async () => {
			await expect(
				run(
					{
						resource: 'process',
						operation: 'launch',
						blueprintId: 'BP1',
						processName: 'Bad option',
						kickoffValues: { values: [{ field: 'Plan', value: 'Platinum' }] },
						additionalFields: {},
					},
					[templateResp],
				),
			).rejects.toThrow(/no dropdown option matches/);
		});

		it('matches a dropdown or multiselect option differing only by case or whitespace (#178) and sends the canonical text', async () => {
			const { httpMock } = await run(
				{
					resource: 'process',
					operation: 'launch',
					blueprintId: 'BP1',
					processName: 'Lenient kickoff',
					kickoffValues: {
						values: [
							{ field: 'plan', value: 'gold' }, // case-only diff -> canonical 'Gold'
							{ field: 'addons', value: ' sso ,SLA' }, // whitespace + case -> canonical 'SSO','SLA'
						],
					},
					additionalFields: {},
				},
				[templateResp, { data: { id: 'RUN2' } }],
			);

			// The launch POST carries each option's OWN canonical text, never the raw input.
			const launchReq = requestAt(httpMock, 1);
			expect(launchReq.body).toEqual({
				checklist_id: 'BP1',
				name: 'Lenient kickoff',
				prerun: {
					F_DD: { id: 2, text: 'Gold' },
					F_MS: [
						{ id: 1, text: 'SSO', selected: true },
						{ id: 3, text: 'SLA', selected: true },
					],
				},
			});
		});

		// #178 RADIO parity. Radio used to fall through to `return rawValue`, so a case- or
		// space-different value reached api-v2 verbatim and was rejected, while the same input
		// succeeded through the Tallyfy CLI, the MCP server and Celigo.
		//
		// This asserts the actual launch POST body, so it fails if the encoding regresses for
		// any reason rather than merely checking that a branch exists. Revert the radio branch
		// in Tallyfy.node.ts and this goes red; the surrounding cases stay green.
		it('matches a radio option differing only by case or whitespace (#178) and sends bare canonical text', async () => {
			const { httpMock } = await run(
				{
					resource: 'process',
					operation: 'launch',
					blueprintId: 'BP1',
					processName: 'Lenient radio',
					kickoffValues: {
						values: [
							{ field: 'tier', value: '  paid ' }, // case + whitespace -> canonical 'Paid'
						],
					},
					additionalFields: {},
				},
				[templateResp, { data: { id: 'RUN3' } }],
			);

			const launchReq = requestAt(httpMock, 1);
			// Radio is a BARE string, not the {id,text} pair dropdown uses.
			expect(launchReq.body).toEqual({
				checklist_id: 'BP1',
				name: 'Lenient radio',
				prerun: { F_RD: 'Paid' },
			});
		});

		it('passes an unmatched radio value through without throwing, unlike dropdown (#178)', async () => {
			// Deliberate asymmetry: no implementation of this encoder throws on an unmatched
			// radio value, so throwing here would invent a seventh behaviour. api-v2 remains
			// the backstop, exactly as before this change.
			const { httpMock } = await run(
				{
					resource: 'process',
					operation: 'launch',
					blueprintId: 'BP1',
					processName: 'Unmatched radio',
					kickoffValues: { values: [{ field: 'tier', value: 'Enterprise' }] },
					additionalFields: {},
				},
				[templateResp, { data: { id: 'RUN4' } }],
			);

			const launchReq = requestAt(httpMock, 1);
			expect(launchReq.body).toEqual({
				checklist_id: 'BP1',
				name: 'Unmatched radio',
				prerun: { F_RD: 'Enterprise' },
			});
		});

		// #178 OPTION-ID parity. The radio fix above landed with an option-id arm and the
		// dropdown/multiselect branches did not get one, so this node accepted an option id
		// for radio and THREW for dropdown: one caller, one template, one id, two answers
		// depending on the field type. Celigo and the MCP server have accepted ids on all
		// three types all along. Owner decision 2026-08-12: converge UP. The same change
		// landed in tallyfy/middleware for Zapier and Workato.
		//
		// This asserts the OBSERVABLE launch body, so it goes red if the encoding regresses
		// for any reason, not merely if a particular branch is edited.
		it('resolves an option ID on dropdown and multiselect, not only radio (#178)', async () => {
			const { httpMock } = await run(
				{
					resource: 'process',
					operation: 'launch',
					blueprintId: 'BP1',
					processName: 'Ids everywhere',
					kickoffValues: {
						values: [
							{ field: 'plan', value: '2' }, // dropdown by option id -> Gold
							{ field: 'addons', value: '1, 3' }, // multiselect by option ids -> SSO, SLA
							{ field: 'tier', value: '2' }, // radio by option id -> Paid (already worked)
						],
					},
					additionalFields: {},
				},
				[templateResp, { data: { id: 'RUN5' } }],
			);

			const launchReq = requestAt(httpMock, 1);
			expect(launchReq.body).toEqual({
				checklist_id: 'BP1',
				name: 'Ids everywhere',
				prerun: {
					F_DD: { id: 2, text: 'Gold' },
					F_MS: [
						{ id: 1, text: 'SSO', selected: true },
						{ id: 3, text: 'SLA', selected: true },
					],
					F_RD: 'Paid',
				},
			});
		});

		// tallyfy/middleware#240 AMBIGUOUS CHOICE PRECEDENCE.
		//
		// When one option's ID equals a DIFFERENT option's TEXT, the value is ambiguous. The old
		// encoder put the text arm and the id arm inside ONE Array.prototype.find, which evaluates
		// both arms against option A before it ever looks at option B, so OPTION ORDER decided the
		// winner and nothing said so. api-v2 accepts either encoding - its FormValuesValidator
		// cross-checks id against text and both pairs are internally consistent - so the caller
		// silently got the wrong option with no error raised anywhere.
		//
		// Owner decision 2026-08-14 on tallyfy/middleware#240, taken across all six connectors: run
		// a complete exact-TEXT pass over the whole option list, then a case-insensitive text pass,
		// and only then the ID pass. Rejecting the ambiguity outright was considered and rejected
		// as a behaviour regression, as was keeping first-match-wins.
		//
		// The set below is the issue's own: option 1 is {id: 9, text: 'Gold'} and option 2 is
		// {id: 1, text: '9'}, so the bare value '9' is BOTH option 1's id and option 2's text.
		// Under the old order it resolved to Gold; under the decided rule it resolves to the
		// option that literally reads '9'.
		//
		// Each of the three tests asserts the ENCODED launch body for ONE field type, so merging
		// any single branch's passes back together fails that branch's own distinct assertion and
		// leaves the other two green.
		const collidingTemplateResp = {
			data: {
				prerun: [
					{
						id: 'F_DD',
						alias: 'plan',
						label: 'Plan',
						field_type: 'dropdown',
						options: [
							{ id: 9, text: 'Gold' },
							{ id: 1, text: '9' },
						],
					},
					{
						id: 'F_MS',
						alias: 'addons',
						label: 'Addons',
						field_type: 'multiselect',
						options: [
							{ id: 9, text: 'Gold' },
							{ id: 1, text: '9' },
						],
					},
					{
						id: 'F_RD',
						alias: 'tier',
						label: 'Tier',
						field_type: 'radio',
						options: [
							{ id: 9, text: 'Gold' },
							{ id: 1, text: '9' },
						],
					},
				],
			},
		};

		it('prefers a DROPDOWN option matched by text over one matched by id when both exist (#240)', async () => {
			const { httpMock } = await run(
				{
					resource: 'process',
					operation: 'launch',
					blueprintId: 'BP1',
					processName: 'Ambiguous dropdown',
					kickoffValues: { values: [{ field: 'plan', value: '9' }] },
					additionalFields: {},
				},
				[collidingTemplateResp, { data: { id: 'RUN7' } }],
			);

			// Text wins: the option whose TEXT is '9', not the option whose ID is 9.
			// Before this change the body read { id: 9, text: 'Gold' }, chosen by list order alone.
			expect(requestAt(httpMock, 1).body).toEqual({
				checklist_id: 'BP1',
				name: 'Ambiguous dropdown',
				prerun: { F_DD: { id: 1, text: '9' } },
			});
		});

		it('prefers a MULTISELECT option matched by text over one matched by id when both exist (#240)', async () => {
			const { httpMock } = await run(
				{
					resource: 'process',
					operation: 'launch',
					blueprintId: 'BP1',
					processName: 'Ambiguous multiselect',
					kickoffValues: { values: [{ field: 'addons', value: '9' }] },
					additionalFields: {},
				},
				[collidingTemplateResp, { data: { id: 'RUN8' } }],
			);

			// Before this change: [{ id: 9, text: 'Gold', selected: true }].
			expect(requestAt(httpMock, 1).body).toEqual({
				checklist_id: 'BP1',
				name: 'Ambiguous multiselect',
				prerun: { F_MS: [{ id: 1, text: '9', selected: true }] },
			});
		});

		it('prefers a RADIO option matched by text over one matched by id when both exist (#240)', async () => {
			const { httpMock } = await run(
				{
					resource: 'process',
					operation: 'launch',
					blueprintId: 'BP1',
					processName: 'Ambiguous radio',
					kickoffValues: { values: [{ field: 'tier', value: '9' }] },
					additionalFields: {},
				},
				[collidingTemplateResp, { data: { id: 'RUN9' } }],
			);

			// Radio stays a BARE string, not the {id,text} pair. Before this change it read 'Gold'.
			expect(requestAt(httpMock, 1).body).toEqual({
				checklist_id: 'BP1',
				name: 'Ambiguous radio',
				prerun: { F_RD: '9' },
			});
		});

		// The radio exception is untouched by #240, which reorders radio's passes and changes
		// nothing else about it. No implementation of this encoder throws on an unmatched radio
		// value, so adding one would invent a seventh behaviour rather than converging on six.
		it('still passes an unmatched radio value through without throwing, after the #240 reorder', async () => {
			const { httpMock } = await run(
				{
					resource: 'process',
					operation: 'launch',
					blueprintId: 'BP1',
					processName: 'Still lenient radio',
					kickoffValues: { values: [{ field: 'tier', value: 'Platinum' }] },
					additionalFields: {},
				},
				[collidingTemplateResp, { data: { id: 'RUN10' } }],
			);

			expect(requestAt(httpMock, 1).body).toEqual({
				checklist_id: 'BP1',
				name: 'Still lenient radio',
				prerun: { F_RD: 'Platinum' },
			});
		});

		// The fixture above pins "id is not FIRST". It cannot pin "id is LAST", because its value
		// '9' matches an option's text EXACTLY, so pass 1 settles it and passes 2 and 3 never run.
		// Moving the id pass to sit BETWEEN the two text passes therefore leaves every test above
		// green - measured, not assumed: the reordered implementation ran 54/54 green.
		//
		// So this set exists to discriminate that specific mutation. Its value '2' matches NO
		// option's text exactly, matches option 2's text only after trim + lowercase (the #178
		// canonical pass), and equals option 1's id. Under the decided rule - BOTH text passes
		// before the id pass - it resolves to the option that reads ' 2 '. Under the mutation it
		// resolves to Silver.
		//
		// Whitespace in option text is the real case #178 was filed for, not a contrived one.
		const canonicalCollidingTemplateResp = {
			data: {
				prerun: [
					{
						id: 'F_DD2',
						alias: 'plan2',
						label: 'Plan2',
						field_type: 'dropdown',
						options: [
							{ id: 2, text: 'Silver' },
							{ id: 7, text: ' 2 ' },
						],
					},
					{
						id: 'F_MS2',
						alias: 'addons2',
						label: 'Addons2',
						field_type: 'multiselect',
						options: [
							{ id: 2, text: 'Silver' },
							{ id: 7, text: ' 2 ' },
						],
					},
					{
						id: 'F_RD2',
						alias: 'tier2',
						label: 'Tier2',
						field_type: 'radio',
						options: [
							{ id: 2, text: 'Silver' },
							{ id: 7, text: ' 2 ' },
						],
					},
				],
			},
		};

		it('runs the CANONICAL text pass before the id pass for DROPDOWN, not merely the exact one (#240)', async () => {
			const { httpMock } = await run(
				{
					resource: 'process',
					operation: 'launch',
					blueprintId: 'BP1',
					processName: 'Canonical before id dropdown',
					kickoffValues: { values: [{ field: 'plan2', value: '2' }] },
					additionalFields: {},
				},
				[canonicalCollidingTemplateResp, { data: { id: 'RUN11' } }],
			);

			// { id: 2, text: 'Silver' } here would mean the id pass overtook the canonical one.
			expect(requestAt(httpMock, 1).body).toEqual({
				checklist_id: 'BP1',
				name: 'Canonical before id dropdown',
				prerun: { F_DD2: { id: 7, text: ' 2 ' } },
			});
		});

		it('runs the CANONICAL text pass before the id pass for MULTISELECT, not merely the exact one (#240)', async () => {
			const { httpMock } = await run(
				{
					resource: 'process',
					operation: 'launch',
					blueprintId: 'BP1',
					processName: 'Canonical before id multiselect',
					kickoffValues: { values: [{ field: 'addons2', value: '2' }] },
					additionalFields: {},
				},
				[canonicalCollidingTemplateResp, { data: { id: 'RUN12' } }],
			);

			expect(requestAt(httpMock, 1).body).toEqual({
				checklist_id: 'BP1',
				name: 'Canonical before id multiselect',
				prerun: { F_MS2: [{ id: 7, text: ' 2 ', selected: true }] },
			});
		});

		it('runs the CANONICAL text pass before the id pass for RADIO, not merely the exact one (#240)', async () => {
			const { httpMock } = await run(
				{
					resource: 'process',
					operation: 'launch',
					blueprintId: 'BP1',
					processName: 'Canonical before id radio',
					kickoffValues: { values: [{ field: 'tier2', value: '2' }] },
					additionalFields: {},
				},
				[canonicalCollidingTemplateResp, { data: { id: 'RUN13' } }],
			);

			// Radio sends the option's own text, bare. 'Silver' would mean the id pass overtook.
			expect(requestAt(httpMock, 1).body).toEqual({
				checklist_id: 'BP1',
				name: 'Canonical before id radio',
				prerun: { F_RD2: ' 2 ' },
			});
		});

		// Scope guard: the id arm must not weaken the #177 fail-loud guarantee.
		it('still fails loudly when a value matches neither an option text nor an id (#178)', async () => {
			await expect(
				run(
					{
						resource: 'process',
						operation: 'launch',
						blueprintId: 'BP1',
						processName: 'Bad id',
						kickoffValues: { values: [{ field: 'plan', value: '999' }] },
						additionalFields: {},
					},
					[templateResp, { data: { id: 'RUN6' } }],
				),
			).rejects.toThrow(/no dropdown option matches/);
		});

		// n8n#30: the option-ID pass now tolerates surrounding whitespace in every branch,
		// matching what the text passes (canonicalChoiceEq, #178) already did. Before this, the
		// SAME padded id resolved on multiselect (splitList trims first), threw on dropdown (id
		// arm compared untrimmed), and silently passed through unresolved on radio (id arm
		// compared untrimmed; radio never throws) - see the issue's own before-and-after table.
		// Owner decision 2026-08-22, recorded on tallyfy/middleware#240: trim the id arm too,
		// everywhere. The known, accepted consequence: a padded value that happens to equal an
		// option's id now resolves where it used to throw (dropdown) or pass through unresolved
		// (radio) - that is the point of this change, not a side effect of it.
		//
		// This fixture deliberately has no option whose TEXT is '2' or ' 2 ', unlike the #240
		// canonical-collision fixture above, so these tests can only pass via the ID arm and
		// actually discriminate the #30 fix from the #178/#240 text-lenience already covered.
		const paddedIdTemplateResp = {
			data: {
				prerun: [
					{
						id: 'F_DD3',
						alias: 'plan3',
						label: 'Plan3',
						field_type: 'dropdown',
						options: [
							{ id: 2, text: 'Silver' },
							{ id: 5, text: 'Gold' },
						],
					},
					{
						id: 'F_MS3',
						alias: 'addons3',
						label: 'Addons3',
						field_type: 'multiselect',
						options: [
							{ id: 2, text: 'Silver' },
							{ id: 5, text: 'Gold' },
						],
					},
					{
						id: 'F_RD3',
						alias: 'tier3',
						label: 'Tier3',
						field_type: 'radio',
						options: [
							{ id: 2, text: 'Silver' },
							{ id: 5, text: 'Gold' },
						],
					},
				],
			},
		};

		it('DROPDOWN resolves a whitespace-padded option id, where it used to throw (#30)', async () => {
			const { httpMock } = await run(
				{
					resource: 'process',
					operation: 'launch',
					blueprintId: 'BP1',
					processName: 'Padded id dropdown',
					kickoffValues: { values: [{ field: 'plan3', value: ' 2 ' }] },
					additionalFields: {},
				},
				[paddedIdTemplateResp, { data: { id: 'RUN14' } }],
			);

			// Before #30 this threw `no dropdown option matches " 2 "`: the id arm compared the
			// untrimmed raw value and never matched option id 2. Neither option's text is '2' or
			// ' 2 ', so the text passes cannot be what resolves this - only the id arm's new trim.
			expect(requestAt(httpMock, 1).body).toEqual({
				checklist_id: 'BP1',
				name: 'Padded id dropdown',
				prerun: { F_DD3: { id: 2, text: 'Silver' } },
			});
		});

		it('MULTISELECT still resolves a whitespace-padded option id, unchanged by #30 (splitList already trimmed it, #178)', async () => {
			const { httpMock } = await run(
				{
					resource: 'process',
					operation: 'launch',
					blueprintId: 'BP1',
					processName: 'Padded id multiselect',
					kickoffValues: { values: [{ field: 'addons3', value: ' 2 ' }] },
					additionalFields: {},
				},
				[paddedIdTemplateResp, { data: { id: 'RUN15' } }],
			);

			// This one already passed before #30 - it is the reference behaviour the other two
			// branches now match, not a new result.
			expect(requestAt(httpMock, 1).body).toEqual({
				checklist_id: 'BP1',
				name: 'Padded id multiselect',
				prerun: { F_MS3: [{ id: 2, text: 'Silver', selected: true }] },
			});
		});

		it('RADIO resolves a whitespace-padded option id instead of passing the raw padded value through (#30)', async () => {
			const { httpMock } = await run(
				{
					resource: 'process',
					operation: 'launch',
					blueprintId: 'BP1',
					processName: 'Padded id radio',
					kickoffValues: { values: [{ field: 'tier3', value: ' 2 ' }] },
					additionalFields: {},
				},
				[paddedIdTemplateResp, { data: { id: 'RUN16' } }],
			);

			// Before #30 this returned the raw ' 2 ' unmatched (radio never throws, but api-v2
			// would reject the padded value). It now resolves to the option's own canonical text.
			expect(requestAt(httpMock, 1).body).toEqual({
				checklist_id: 'BP1',
				name: 'Padded id radio',
				prerun: { F_RD3: 'Silver' },
			});
		});

		// AC3: the radio no-throw exception is unrelated to #30 and must stay intact. A padded
		// value that matches nothing - not even after trimming - must still return the raw value
		// verbatim (padding included) and must still not throw.
		it('RADIO still passes an unmatched whitespace-padded value through raw without throwing (#30 adds no throw)', async () => {
			const { httpMock } = await run(
				{
					resource: 'process',
					operation: 'launch',
					blueprintId: 'BP1',
					processName: 'Unmatched padded radio',
					kickoffValues: { values: [{ field: 'tier3', value: ' nope ' }] },
					additionalFields: {},
				},
				[paddedIdTemplateResp, { data: { id: 'RUN17' } }],
			);

			expect(requestAt(httpMock, 1).body).toEqual({
				checklist_id: 'BP1',
				name: 'Unmatched padded radio',
				prerun: { F_RD3: ' nope ' },
			});
		});
	});

	describe('Task: Complete', () => {
		it('POSTs to org-scoped /completed-tasks with task_id for a one-off task', async () => {
			const { httpMock } = await run({
				resource: 'task',
				operation: 'complete',
				taskId: 'T1',
				additionalFields: {},
			});
			const opts = requestAt(httpMock, 0);
			expect(opts.method).toBe('POST');
			expect(opts.url).toBe(`${BASE}/organizations/${ORG}/completed-tasks`);
			expect(opts.body).toEqual({ task_id: 'T1' });
		});

		it('POSTs to the run-scoped /completed-tasks when a process id is supplied', async () => {
			const { httpMock } = await run({
				resource: 'task',
				operation: 'complete',
				taskId: 'T1',
				processId: 'P9',
				additionalFields: {},
			});
			const opts = requestAt(httpMock, 0);
			expect(opts.url).toBe(`${BASE}/organizations/${ORG}/runs/P9/completed-tasks`);
			expect(opts.body).toEqual({ task_id: 'T1' });
		});

		it('adds is_approved and comment when approving with a note', async () => {
			const { httpMock } = await run({
				resource: 'task',
				operation: 'complete',
				taskId: 'T1',
				approvalDecision: 'approve',
				additionalFields: { comment: 'Looks good' },
			});
			expect(requestAt(httpMock, 0).body).toEqual({
				task_id: 'T1',
				is_approved: true,
				comment: 'Looks good',
			});
		});
	});

	describe('Task: Update Properties', () => {
		it('PUTs /tasks/{id} with title, deadline and owners split from CSV', async () => {
			const { httpMock } = await run({
				resource: 'task',
				operation: 'updateProperties',
				taskId: 'T1',
				updateFields: { title: 'Renamed', deadline: '2026-02-01', assignUsers: 'u1, u2' },
			});
			const opts = requestAt(httpMock, 0);
			expect(opts.method).toBe('PUT');
			expect(opts.url).toBe(`${BASE}/organizations/${ORG}/tasks/T1`);
			expect(opts.body).toMatchObject({
				title: 'Renamed',
				deadline: '2026-02-01',
				owners: { users: ['u1', 'u2'], guests: [], groups: [] },
			});
		});

		// The API takes an `owners` of three empty lists as "no people" and removes everyone from
		// the task. It keeps what is left out.
		it('leaves owners out when no assignee is filled in, so the task keeps its people', async () => {
			const { httpMock } = await run({
				resource: 'task',
				operation: 'updateProperties',
				taskId: 'T1',
				updateFields: { title: 'Renamed', deadline: '2026-02-01', assignUsers: '' },
			});
			expect(requestAt(httpMock, 0).body).toEqual({ title: 'Renamed', deadline: '2026-02-01' });
		});
	});

	describe('ID Finder: Find Task', () => {
		it('GETs /tasks with the search term and simplifies the response to {id,name,type}', async () => {
			const { result, httpMock } = await run(
				{ resource: 'idFinder', operation: 'findTaskId', searchTerm: 'invoice' },
				[{ data: [{ id: 'T9', title: 'Invoice review' }] }],
			);
			const opts = requestAt(httpMock, 0);
			expect(opts.method).toBe('GET');
			expect(opts.url).toBe(`${BASE}/organizations/${ORG}/tasks`);
			expect(opts.qs).toEqual({ q: 'invoice', per_page: 10 });
			expect(result[0][0].json).toEqual({ id: 'T9', name: 'Invoice review', type: 'Task' });
		});
	});

	describe('User: Invite', () => {
		it('POSTs /users/invite with email and role fields', async () => {
			const { httpMock } = await run({
				resource: 'user',
				operation: 'invite',
				email: 'new@example.com',
				firstName: 'New',
				lastName: 'Member',
				role: 'light',
				message: 'Welcome aboard',
			});
			const opts = requestAt(httpMock, 0);
			expect(opts.method).toBe('POST');
			expect(opts.url).toBe(`${BASE}/organizations/${ORG}/users/invite`);
			expect(opts.body).toEqual({
				email: 'new@example.com',
				first_name: 'New',
				last_name: 'Member',
				role: 'light',
				message: 'Welcome aboard',
			});
		});
	});

	describe('Comment: Create', () => {
		it('POSTs /tasks/{id}/comment with content', async () => {
			const { httpMock } = await run({
				resource: 'comment',
				operation: 'create',
				taskId: 'T1',
				content: 'Please review',
			});
			const opts = requestAt(httpMock, 0);
			expect(opts.method).toBe('POST');
			expect(opts.url).toBe(`${BASE}/organizations/${ORG}/tasks/T1/comment`);
			expect(opts.body).toEqual({ content: 'Please review' });
		});
	});

	describe('Comment: Report Problem', () => {
		it('POSTs to the dedicated /problem endpoint (not a type field on /comment)', async () => {
			const { httpMock } = await run({
				resource: 'comment',
				operation: 'reportProblem',
				taskId: 'T1',
				content: 'Something is broken',
			});
			const opts = requestAt(httpMock, 0);
			expect(opts.method).toBe('POST');
			expect(opts.url).toBe(`${BASE}/organizations/${ORG}/tasks/T1/problem`);
			expect(opts.body).toEqual({ content: 'Something is broken' });
		});
	});

	describe('Search: Global', () => {
		it('GETs /search with the query, joined scopes and per_page', async () => {
			const { httpMock } = await run({
				resource: 'search',
				operation: 'global',
				searchQuery: 'contract',
				searchIn: ['task', 'process'],
			});
			const opts = requestAt(httpMock, 0);
			expect(opts.method).toBe('GET');
			expect(opts.url).toBe(`${BASE}/organizations/${ORG}/search`);
			expect(opts.qs).toEqual({ search: 'contract', on: 'task,process', per_page: 50 });
		});
	});

	describe('Blueprint: Get All', () => {
		it('GETs /checklists with filters and a limit when not returning all', async () => {
			const { httpMock } = await run({
				resource: 'blueprint',
				operation: 'getAll',
				returnAll: false,
				filters: { q: 'sales', status: 'active' },
				limit: 25,
			});
			const opts = requestAt(httpMock, 0);
			expect(opts.method).toBe('GET');
			expect(opts.url).toBe(`${BASE}/organizations/${ORG}/checklists`);
			// The API reads per_page and ignores limit (#55), so the limit travels as both.
			expect(opts.qs).toEqual({ q: 'sales', status: 'active', limit: 25, per_page: 25 });
		});

		// has_more_pages is honoured if an API ever sends it; Tallyfy's never has (#55, below).
		it('paginates through all pages when returnAll is true', async () => {
			const { result, httpMock } = await run(
				{ resource: 'blueprint', operation: 'getAll', returnAll: true, filters: {} },
				[
					{ data: [{ id: 'a' }], meta: { pagination: { has_more_pages: true } } },
					{ data: [{ id: 'b' }], meta: { pagination: { has_more_pages: false } } },
				],
			);
			// Output is the concatenation of all pages.
			expect(result[0].map((i) => i.json)).toEqual([{ id: 'a' }, { id: 'b' }]);
			// The loop is the only fetch path: page 1 then page 2, with no discarded
			// base request (page 1 is fetched exactly once). Regression lock for #5.
			expect(httpMock).toHaveBeenCalledTimes(2);
			expect(requestAt(httpMock, 0).qs).toMatchObject({ page: 1 });
			expect(requestAt(httpMock, 1).qs).toMatchObject({ page: 2 });
		});
	});

	describe('Tag: Tag Process', () => {
		it('POSTs to the shared /checklists/tags association endpoint with subject_type Run', async () => {
			const { httpMock } = await run({
				resource: 'tag',
				operation: 'tagProcess',
				subjectId: 'P1',
				tagId: 'TAG1',
			});
			const opts = requestAt(httpMock, 0);
			expect(opts.method).toBe('POST');
			expect(opts.url).toBe(`${BASE}/organizations/${ORG}/checklists/tags`);
			expect(opts.body).toEqual({
				subject_id: 'P1',
				subject_type: 'Run',
				tag_id: 'TAG1',
				tag_type: 'private',
			});
		});
	});

	describe('Form Field: Add Field (JSON coercion helper)', () => {
		it('parses a JSON-string fieldData param into the request body', async () => {
			const { httpMock } = await run({
				resource: 'formField',
				operation: 'addField',
				blueprintId: 'BP1',
				stepId: 'S1',
				fieldData: '{"label":"Full name","field_type":"text"}',
			});
			const opts = requestAt(httpMock, 0);
			expect(opts.method).toBe('POST');
			expect(opts.url).toBe(`${BASE}/organizations/${ORG}/checklists/BP1/steps/S1/captures`);
			expect(opts.body).toEqual({ label: 'Full name', field_type: 'text' });
		});
	});

	describe('Form Field: Update Value (type-dependent form_value)', () => {
		const base = { resource: 'formField', operation: 'updateValue', formFieldId: 'CV1', asGuest: false };

		it('PUTs a bare scalar and defaults to text when no field type is set', async () => {
			// Backward compatibility: workflows saved before the Field Type param existed
			// carry no fieldType and must keep sending exactly what they sent before.
			const { httpMock } = await run({ ...base, fieldValue: 'Hello' });
			const opts = requestAt(httpMock, 0);
			expect(opts.method).toBe('PUT');
			expect(opts.url).toBe(`${BASE}/organizations/${ORG}/form-field/value`);
			expect(opts.body).toEqual({ id: 'CV1', form_value: 'Hello' });
		});

		it('sends radio as bare option text, not as an object', async () => {
			const { httpMock } = await run({ ...base, fieldType: 'radio', fieldValue: 'Option B' });
			expect(requestAt(httpMock, 0).body).toEqual({ id: 'CV1', form_value: 'Option B' });
		});

		it('sends dropdown as an id and text pair, with a numeric id as a number', async () => {
			const { httpMock } = await run({
				...base,
				fieldType: 'dropdown',
				dropdownOptionId: '2',
				dropdownOptionText: 'Option B',
			});
			expect(requestAt(httpMock, 0).body).toEqual({
				id: 'CV1',
				form_value: { id: 2, text: 'Option B' },
			});
		});

		it('keeps a non-numeric dropdown option id as a string', async () => {
			const { httpMock } = await run({
				...base,
				fieldType: 'dropdown',
				dropdownOptionId: 'opt-a',
				dropdownOptionText: 'Option A',
			});
			expect((requestAt(httpMock, 0).body as Record<string, unknown>).form_value).toEqual({
				id: 'opt-a',
				text: 'Option A',
			});
		});

		it('sends multiselect as a list of option objects, preserving selected flags', async () => {
			const { httpMock } = await run({
				...base,
				fieldType: 'multiselect',
				fieldValueJson: '[{"id":1,"text":"A","selected":true},{"id":2,"text":"B","selected":true}]',
			});
			expect((requestAt(httpMock, 0).body as Record<string, unknown>).form_value).toEqual([
				{ id: 1, text: 'A', selected: true },
				{ id: 2, text: 'B', selected: true },
			]);
		});

		it('sends table rows as a list rather than collapsing them into an object', async () => {
			// The API requires the list length to equal the field's column count, so the
			// array must survive coercion intact.
			const { httpMock } = await run({
				...base,
				fieldType: 'table',
				fieldValueJson: '["Alpha","Beta"]',
			});
			expect((requestAt(httpMock, 0).body as Record<string, unknown>).form_value).toEqual([
				'Alpha',
				'Beta',
			]);
		});

		it('sends assignees as users, guests and groups lists of strings', async () => {
			const { httpMock } = await run({
				...base,
				fieldType: 'assignees_form',
				assigneesUsers: '12, 34',
				assigneesGuests: 'guest@example.com',
				assigneesGroups: 'grp1',
			});
			expect((requestAt(httpMock, 0).body as Record<string, unknown>).form_value).toEqual({
				users: ['12', '34'],
				guests: ['guest@example.com'],
				groups: ['grp1'],
			});
		});

		it('omits empty assignee groups instead of sending empty lists', async () => {
			const { httpMock } = await run({
				...base,
				fieldType: 'assignees_form',
				assigneesUsers: '12',
				assigneesGuests: '',
				assigneesGroups: '',
			});
			expect((requestAt(httpMock, 0).body as Record<string, unknown>).form_value).toEqual({
				users: ['12'],
			});
		});

		describe('an empty value and Clear The Answer (#83)', () => {
			/** One filled-in value for each Field Type, and what goes to Tallyfy for it. */
			const filled: Record<string, [Record<string, unknown>, unknown]> = {
				text: [{ fieldValue: 'Hello' }, 'Hello'],
				textarea: [{ fieldValue: 'Two\nlines' }, 'Two\nlines'],
				email: [{ fieldValue: 'guest@example.com' }, 'guest@example.com'],
				date: [{ fieldValue: '2027-01-04' }, '2027-01-04'],
				radio: [{ fieldValue: 'Option B' }, 'Option B'],
				dropdown: [{ dropdownOptionId: '2', dropdownOptionText: 'Option B' }, { id: 2, text: 'Option B' }],
				multiselect: [
					{ fieldValueJson: '[{"id":1,"text":"A","value":null}]' },
					[{ id: 1, text: 'A', value: null }],
				],
				table: [{ fieldValueJson: '[["a1",""],["",""]]' }, [['a1', ''], ['', '']]],
				file: [{ fieldValueJson: '[{"url":"https://example.com/a.pdf"}]' }, [{ url: 'https://example.com/a.pdf' }]],
				assignees_form: [{ assigneesUsers: '12', assigneesGuests: '', assigneesGroups: '' }, { users: ['12'] }],
			};
			const fieldTypes = Object.keys(filled);

			/** The inputs of each Field Type, as the error names them, and values with nothing in them. */
			const scalar = ['', '  ', null, undefined, NaN].map((fieldValue) => ({ fieldValue }));
			const empty: Record<string, [string, Array<Record<string, unknown>>]> = {
				text: ['Field Value', scalar],
				textarea: ['Field Value', scalar],
				email: ['Field Value', scalar],
				date: ['Field Value', [...scalar, { fieldValue: new Date('no date') }]],
				radio: ['Field Value', scalar],
				dropdown: [
					'Option ID and Option Text',
					['', ' ', null, undefined].map((option) => ({ dropdownOptionId: option, dropdownOptionText: option })),
				],
				multiselect: [
					'Value (JSON)',
					[{}, ...['', '[]', '{}', '[{}]', '[""]', 'null', []].map((fieldValueJson) => ({ fieldValueJson }))],
				],
				table: [
					'Value (JSON)',
					['[]', '["",""]', '[["",""],["",""]]', '[{"id":1,"label":"A","value":["",""]}]'].map(
						(fieldValueJson) => ({ fieldValueJson }),
					),
				],
				file: ['Value (JSON)', ['[]', '{}', null].map((fieldValueJson) => ({ fieldValueJson }))],
				assignees_form: [
					'Assignee Users, Assignee Guests or Assignee Groups',
					['', ' , '].map((ids) => ({ assigneesUsers: ids, assigneesGuests: ids, assigneesGroups: ids })),
				],
			};

			it('covers every Field Type that the node offers', () => {
				const offered = new Tallyfy().description.properties.find(({ name }) => name === 'fieldType');
				const values = (offered?.options ?? []).map((option) => (option as { value: string }).value);
				expect(values.length).toBeGreaterThan(0);
				expect([...fieldTypes].sort()).toEqual([...values].sort());
				expect(Object.keys(empty).sort()).toEqual([...values].sort());
			});

			it.each(fieldTypes)('%s: an empty value stops the step and sends nothing', async (fieldType) => {
				const [inputs, values] = empty[fieldType];
				for (const value of values) {
					const { ctx, httpMock } = createContextMock({ params: { ...base, fieldType, ...value } });
					await expect(new Tallyfy().execute.call(ctx)).rejects.toThrow(
						`Fill in ${inputs}, or turn on Clear The Answer.`,
					);
					expect(httpMock).not.toHaveBeenCalled();
				}
			});

			/** The description of the error for an empty value. */
			const describeEmpty = async (fieldType: string): Promise<string> => {
				const { ctx } = createContextMock({ params: { ...base, fieldType, ...empty[fieldType][1][0] } });
				const error = await new Tallyfy().execute.call(ctx).catch((e) => e);
				expect(error).toBeInstanceOf(NodeOperationError);
				return error.description;
			};

			it.each(fieldTypes)('%s: the error says what the switch does to the other items', async (fieldType) => {
				const description = await describeEmpty(fieldType);
				expect(description).toContain('clears the stored answer for every item');
				expect(description).toContain('Put the whole expression of your own value in place of $json.note, both times.');
				expect(description).toContain('An item whose value is undefined, because the field is missing, is not cleared and stops with this error.');
				const forTable = 'Value (JSON) also needs one entry for each of its columns. The switch alone does not clear it.';
				expect(description.includes(forTable)).toBe(fieldType === 'table');
			});

			it.each([
				['$json.note', { note: '' }, true],
				['$json.note', { note: '  ' }, true],
				['$json.note', { note: null }, true],
				['$json.note', { note: [] }, true],
				// A wrong name looks the same as a missing field, and it must not clear every item.
				['$json.note', { comment: 'Hello' }, false],
				['$json.note', { note: 'Hello' }, false],
				['$json.note', { note: '0' }, false],
				['$json.note', { note: 0 }, false],
				// A value of two fields is empty only when both are.
				['$json.street + $json.city', { street: '', city: '' }, true],
				['$json.street + $json.city', { street: '', city: 'Berlin' }, false],
				// Without the brackets in the example this gives the text "true", which turns the switch on.
				['$json.first || $json.second', { first: 'true' }, false],
			])('the example in the error, for the value %s, read by n8n for %j, gives %p', async (own, json, clears) => {
				const [example] = (await describeEmpty('text')).match(/\{\{.*\}\}/) ?? [];
				expect(example).toBeDefined();
				const nodeType = new Tallyfy();
				const workflow = new Workflow({
					nodes: [NODE as INode],
					connections: {},
					active: false,
					nodeTypes: {
						getByName: () => nodeType,
						getByNameAndVersion: () => nodeType,
						getKnownTypes: () => ({}),
					},
				});
				const value = workflow.expression.getParameterValue(
					`=${example?.split('$json.note').join(own)}`, null, 0, 0, NODE.name, [{ json }], 'manual', {},
				);
				expect(value).toBe(clears);
			});

			it.each(fieldTypes)('%s: the switch clears the answer, whatever the value is', async (fieldType) => {
				// A table is refused without one entry for each of its columns.
				const cleared = { multiselect: [], file: [], table: [[], []] }[fieldType] ?? null;
				const { httpMock } = await run({ ...base, fieldType, clearAnswer: true, ...filled[fieldType][0] });
				expect(requestAt(httpMock, 0).body).toEqual({ id: 'CV1', form_value: cleared });
			});

			it.each(fieldTypes)('%s: a value that is not empty goes out as it is', async (fieldType) => {
				const [value, sent] = filled[fieldType];
				for (const clearAnswer of [{}, { clearAnswer: false }, { clearAnswer: 'false' }]) {
					const { httpMock } = await run({ ...base, fieldType, ...clearAnswer, ...value });
					expect(requestAt(httpMock, 0).body).toEqual({ id: 'CV1', form_value: sent });
				}
			});

			it.each([0, '0', false, new Date('2027-01-04T00:00:00Z')])('takes %p for a value', async (fieldValue) => {
				const { httpMock } = await run({ ...base, fieldValue });
				expect(requestAt(httpMock, 0).body).toEqual({ id: 'CV1', form_value: fieldValue });
			});

			it('takes a number from an expression for Option ID', async () => {
				const params = { ...base, fieldType: 'dropdown', dropdownOptionId: 2, dropdownOptionText: 'Option B' };
				const { httpMock } = await run(params);
				expect(requestAt(httpMock, 0).body).toEqual({ id: 'CV1', form_value: { id: 2, text: 'Option B' } });
			});

			it('takes a table column that holds its cells as its value', async () => {
				const columns = [{ id: 1, label: 'A', value: ['', 'a2'] }, { id: 2, label: 'B', value: ['', ''] }];
				const { httpMock } = await run({ ...base, fieldType: 'table', fieldValueJson: columns });
				expect(requestAt(httpMock, 0).body).toEqual({ id: 'CV1', form_value: columns });
			});

			it('clears without the inputs that n8n hides, and as a guest', async () => {
				const { httpMock } = await run({
					...base,
					asGuest: true,
					guestCode: 'gc7Hq2Lm9Xa4',
					fieldType: 'dropdown',
					clearAnswer: 'true',
				});
				const opts = requestAt(httpMock, 0);
				expect(opts.url).toBe(`${BASE}/organizations/${ORG}/guests/gc7Hq2Lm9Xa4/form-field/value`);
				expect(opts.body).toEqual({ id: 'CV1', form_value: null });
			});

			it('n8n asks for a value only while the switch is off', () => {
				const { description } = new Tallyfy();
				/** What n8n makes of a saved step: its parameters, and the inputs it calls required and empty. */
				const load = (saved: Record<string, unknown>) => {
					const node = { ...NODE, parameters: { ...base, ...saved } } as INode;
					node.parameters = NodeHelpers.getNodeParameters(
						description.properties,
						node.parameters,
						true,
						false,
						node,
						description,
					) as INodeParameters;
					const issues = NodeHelpers.getNodeParametersIssues(description.properties, node, description);
					return { parameters: node.parameters, missing: Object.keys(issues?.parameters ?? {}) };
				};
				// A step that was saved before the switch existed keeps its value.
				expect(load({ fieldType: 'text', fieldValue: 'Hello' })).toMatchObject({
					parameters: { clearAnswer: false, fieldValue: 'Hello' },
					missing: [],
				});
				expect(load({ fieldType: 'text' }).missing).toEqual(['fieldValue']);
				expect(load({ fieldType: 'dropdown' }).missing).toEqual(['dropdownOptionId', 'dropdownOptionText']);
				for (const fieldType of fieldTypes) {
					const { parameters, missing } = load({ fieldType, clearAnswer: true, ...filled[fieldType][0] });
					expect(missing).toEqual([]);
					// Only a table still needs its value, for the number of its columns.
					const shown = Object.keys(filled[fieldType][0]).filter((name) => name in parameters);
					expect(shown).toEqual(fieldType === 'table' ? ['fieldValueJson'] : []);
				}
				// An expression decides for each item, so n8n keeps the value beside it.
				const perItem = { clearAnswer: "={{ $json.note === '' }}", fieldValue: '={{ $json.note }}' };
				expect(load({ fieldType: 'text', ...perItem })).toMatchObject({ parameters: perItem, missing: [] });
			});
		});

		it('POSTs to the guest endpoint with the guest code in the {guest} slot (#47)', async () => {
			// api-v2 binds {guest} by the guest's code, never by email.
			const { httpMock } = await run({
				...base,
				asGuest: true,
				guestCode: 'gc7Hq2Lm9Xa4',
				fieldType: 'dropdown',
				dropdownOptionId: '1',
				dropdownOptionText: 'Option A',
			});
			const opts = requestAt(httpMock, 0);
			expect(opts.method).toBe('POST');
			expect(opts.url).toBe(`${BASE}/organizations/${ORG}/guests/gc7Hq2Lm9Xa4/form-field/value`);
			expect(opts.body).toEqual({ id: 'CV1', form_value: { id: 1, text: 'Option A' } });
		});

		it('trims the guest code and encodes it as one path segment (#47)', async () => {
			const { httpMock } = await run({ ...base, asGuest: true, guestCode: '  a/b c  ', fieldValue: 'x' });
			expect(requestAt(httpMock, 0).url).toBe(`${BASE}/organizations/${ORG}/guests/a%2Fb%20c/form-field/value`);
		});

		it('refuses an email in Guest Code before calling the API (#47)', async () => {
			const { ctx, httpMock } = createContextMock({
				params: { ...base, asGuest: true, guestCode: 'guest@example.com', fieldValue: 'x' },
			});
			await expect(new Tallyfy().execute.call(ctx)).rejects.toThrow(NodeOperationError);
			await expect(new Tallyfy().execute.call(ctx)).rejects.toThrow(/looks like an email/);
			expect(httpMock).not.toHaveBeenCalled();
		});

		it('refuses a workflow that still carries only the old Guest Email parameter (#47)', async () => {
			const { ctx, httpMock } = createContextMock({
				params: { ...base, asGuest: true, guestEmail: 'guest@example.com', fieldValue: 'x' },
			});
			await expect(new Tallyfy().execute.call(ctx)).rejects.toThrow(/Guest Code is required/);
			expect(httpMock).not.toHaveBeenCalled();
		});

		it('returns the data object of the response, the value without its envelope (#47)', async () => {
			const value = { id: 'CV1', capture_id: 'F1', value: 'Hello' };
			const { result } = await run({ ...base, fieldValue: 'Hello' }, [{ data: value }]);
			expect(result[0]).toHaveLength(1);
			expect(result[0][0].json).toEqual(value);
		});

		it('keeps a response that has no data envelope as it is (an API without api-v2#8955) (#47)', async () => {
			const row = { id: 'CV1', value: '"Hello"', created_at: '2026-10-01 10:00:00' };
			const { result } = await run({ ...base, fieldValue: 'Hello' }, [row]);
			expect(result[0][0].json).toEqual(row);
		});
	});

	describe('Error handling', () => {
		it('surfaces the error as JSON when continueOnFail is on', async () => {
			const { ctx, httpMock } = createContextMock({
				params: { resource: 'process', operation: 'get', processId: 'P1' },
				httpResponses: [{ __throw: new Error('boom') }],
				continueOnFail: true,
			});
			const result = (await new Tallyfy().execute.call(ctx)) as INodeExecutionData[][];
			expect(httpMock).toHaveBeenCalledTimes(1);
			expect(result[0][0].json).toEqual({ error: 'boom' });
		});
	});

	// api-v2 #9206 refuses a seat-consuming action with 409 + a NESTED envelope.
	// Three operations here can hit it: User > Invite / Update Role / Enable.
	//
	// These tests build a REAL NodeApiError from a REAL axios-shaped error,
	// because the first version of this suite invented its own error shape and
	// every test passed against an implementation that never fired in
	// production. A fake here is not a shortcut, it is the bug.
	describe('Seat pool exhausted (api-v2 #9206)', () => {
		const BODY = {
			error: {
				code: 'SEAT_POOL_EXHAUSTED',
				message: 'Your organization has reached its committed full seat limit.',
				details: { pool_type: 'full' },
			},
		};

		/**
		 * What the node actually catches. httpRequestWithAuthentication is
		 * axios-backed and rethrows as `new NodeApiError(node, axiosError)`, so
		 * the envelope arrives at `context.data` and axios' own copy sits at
		 * `response.data`. NodeApiError resets `cause` to undefined via its bare
		 * class field, so nothing is reachable by walking `cause`.
		 */
		function realApiError(body: unknown): Error {
			const axiosError = Object.assign(new Error('Request failed with status code 409'), {
				isAxiosError: true,
				response: { status: 409, data: body },
			});
			return new NodeApiError(NODE, axiosError as never);
		}

		/** Legacy `this.helpers.request` shape, kept so both conventions stay covered. */
		function legacyRequestError(body: unknown): Error {
			const err = new Error('409 - Conflict') as Error & { response?: unknown };
			err.response = { body };
			return err;
		}

		const INVITE = {
			resource: 'user',
			operation: 'invite',
			email: 'new@example.com',
			firstName: 'New',
			lastName: 'Person',
			role: 'standard',
			message: 'Welcome aboard',
		};

		it('reads the envelope off the error n8n really throws', async () => {
			const { ctx } = createContextMock({
				params: INVITE,
				httpResponses: [{ __throw: realApiError(BODY) }],
			});
			await expect(new Tallyfy().execute.call(ctx)).rejects.toThrow(
				/committed full seat limit[\s\S]*No full seats are left/,
			);
		});

		it('also reads the legacy request-library shape', async () => {
			const { ctx } = createContextMock({
				params: INVITE,
				httpResponses: [{ __throw: legacyRequestError(BODY) }],
			});
			await expect(new Tallyfy().execute.call(ctx)).rejects.toThrow(/No full seats are left/);
		});

		it('throws a warning-level node error, not a plain Error that would page us', async () => {
			const { ctx } = createContextMock({
				params: INVITE,
				httpResponses: [{ __throw: realApiError(BODY) }],
			});
			// workflow-execute reports a plain non-axios Error to Sentry. A seat cap
			// is the customer's billing state, so it must never take that branch.
			const thrown = await new Tallyfy()
				.execute.call(ctx)
				.then(() => undefined)
				.catch((e: unknown) => e as Record<string, unknown>);

			expect(thrown).toBeInstanceOf(NodeOperationError);
			expect(thrown!.level).toBe('warning');
			// This node loops over items, so per-item attribution has to survive.
			expect((thrown!.context as Record<string, unknown>).itemIndex).toBe(0);
			// Nothing is lost: the original envelope is still on the error.
			expect(JSON.stringify(thrown!.context)).toContain('SEAT_POOL_EXHAUSTED');
		});

		it('uses the readable message on the continueOnFail path too', async () => {
			const { ctx } = createContextMock({
				params: INVITE,
				httpResponses: [{ __throw: realApiError(BODY) }],
				continueOnFail: true,
			});
			const result = (await new Tallyfy().execute.call(ctx)) as INodeExecutionData[][];
			expect(result[0][0].json.error).toMatch(/No full seats are left/);
		});

		it('names the light pool when that is the one that is full', async () => {
			const light = { error: { ...BODY.error, details: { pool_type: 'light' } } };
			const { ctx } = createContextMock({
				params: INVITE,
				httpResponses: [{ __throw: realApiError(light) }],
				continueOnFail: true,
			});
			const result = (await new Tallyfy().execute.call(ctx)) as INodeExecutionData[][];
			expect(result[0][0].json.error).toMatch(/No light seats are left/);
		});

		it('leaves every other error exactly as n8n produced it', async () => {
			const { ctx } = createContextMock({
				params: INVITE,
				httpResponses: [{ __throw: new Error('boom') }],
				continueOnFail: true,
			});
			const result = (await new Tallyfy().execute.call(ctx)) as INodeExecutionData[][];
			expect(result[0][0].json).toEqual({ error: 'boom' });
		});

		it('does not hijack an unrelated 409 from the same endpoint', async () => {
			// Matching on status alone would swallow every other conflict.
			const other = realApiError({ error: { code: 'SOMETHING_ELSE', message: 'Other conflict.' } });
			const { ctx } = createContextMock({
				params: INVITE,
				httpResponses: [{ __throw: other }],
				continueOnFail: true,
			});
			const result = (await new Tallyfy().execute.call(ctx)) as INodeExecutionData[][];
			expect(result[0][0].json.error).not.toMatch(/seats are left/);
		});
	});

	describe('seatPoolExhaustedMessage (unit)', () => {
		const ENVELOPE = {
			error: {
				code: 'SEAT_POOL_EXHAUSTED',
				message: 'Full seat limit reached.',
				details: { pool_type: 'full' },
			},
		};

		it('finds the envelope when the body is a JSON STRING', () => {
			const err = { cause: { response: { body: JSON.stringify(ENVELOPE) } } };
			expect(seatPoolExhaustedMessage(err)).toMatch(/No full seats are left/);
		});

		it('accepts an already-unwrapped envelope', () => {
			// The bare inner object, with no `error` wrapper at all. The previous
			// version of this test passed the WRAPPED shape and so proved nothing
			// about the name it carries.
			expect(seatPoolExhaustedMessage(ENVELOPE.error)).toMatch(/No full seats are left/);
			expect(seatPoolExhaustedMessage({ error: ENVELOPE.error })).toMatch(/No full seats are left/);
		});

		it('finds the envelope on a top-level body', () => {
			expect(seatPoolExhaustedMessage({ body: ENVELOPE })).toMatch(/No full seats are left/);
		});

		it('ignores the message text, so only the code can trigger it', () => {
			// The message is localized server-side. Matching on it would break the
			// moment someone translates it, and would fire on unrelated errors.
			const err = { error: { code: 'SOMETHING_ELSE', message: 'committed full seat limit reached' } };
			expect(seatPoolExhaustedMessage(err)).toBeUndefined();
		});

		it('ignores the status, so a plain 409 does not trigger it', () => {
			const err = { status: 409, statusCode: 409, httpCode: '409', message: '409 - Conflict' };
			expect(seatPoolExhaustedMessage(err)).toBeUndefined();
		});

		it('never renders "undefined seats" when pool_type is missing', () => {
			// No `message` either, so this pins BOTH fallbacks. With the message
			// present the reason fallback was untested and could emit "undefined".
			const err = { error: { code: 'SEAT_POOL_EXHAUSTED' } };
			const msg = seatPoolExhaustedMessage(err)!;
			expect(msg).not.toMatch(/undefined/);
			expect(msg).toMatch(/No available seats are left/);
		});

		it('returns undefined for a different 409 so its own message survives', () => {
			const err = { error: { code: 'SOMETHING_ELSE', message: 'Other conflict.' } };
			expect(seatPoolExhaustedMessage(err)).toBeUndefined();
		});

		it('returns undefined for non-objects and terminates on a cyclic cause', () => {
			expect(seatPoolExhaustedMessage(null)).toBeUndefined();
			expect(seatPoolExhaustedMessage('nope')).toBeUndefined();
			// Self-referential `cause`. If the walk is ever relaxed into `while (node)`
			// this hangs the workflow, so the assertion here is really "it returns".
			const cyclic: Record<string, unknown> = { message: 'x' };
			cyclic.cause = cyclic;
			expect(seatPoolExhaustedMessage(cyclic)).toBeUndefined();
		});

		// The bound is what makes the cyclic case above terminate, so pin its exact
		// value. A cycle can only demonstrate an unbounded walk by hanging; a finite
		// chain proves the same guard while still finishing.
		it('walks four levels of cause and stops', () => {
			const nest = (depth: number): Record<string, unknown> =>
				depth === 0 ? { ...ENVELOPE } : { message: 'wrapper', cause: nest(depth - 1) };

			expect(seatPoolExhaustedMessage(nest(3))).toMatch(/No full seats are left/);
			expect(seatPoolExhaustedMessage(nest(4))).toBeUndefined();
		});
	});
});

// tallyfy/n8n#55. Every Tallyfy list reads per_page and ignores limit, and reports
// meta.pagination.current_page and total_pages with no has_more_pages. Measured on staging on
// 2026-10-23 across eleven list endpoints; production's recurring-jobs answered the same keys.
describe('Tallyfy node - list paging (#55)', () => {
	/** A page as the API sends it: Fractal's pagination keys, and no has_more_pages. */
	const page = (ids: string[], current: number, total: number) => ({
		data: ids.map((id) => ({ id })),
		meta: { pagination: { total: 0, count: ids.length, per_page: 100, current_page: current, total_pages: total, links: {} } },
	});

	it('Return All walks every page by total_pages, 100 at a time', async () => {
		const { result, httpMock } = await run(
			{ resource: 'blueprint', operation: 'getAll', returnAll: true, filters: { q: 'sales' } },
			[page(['a'], 1, 3), page(['b'], 2, 3), page(['c'], 3, 3)],
		);
		expect(result[0].map((i) => i.json)).toEqual([{ id: 'a' }, { id: 'b' }, { id: 'c' }]);
		expect(httpMock).toHaveBeenCalledTimes(3);
		expect(requestAt(httpMock, 0).qs).toEqual({ per_page: 100, q: 'sales', page: 1 });
		expect(requestAt(httpMock, 2).qs).toEqual({ per_page: 100, q: 'sales', page: 3 });
	});

	it('Return All stops at the last page and on an empty page', async () => {
		const one = await run(
			{ resource: 'process', operation: 'getAll', returnAll: true, filters: {} },
			[page(['a'], 1, 1), page(['never'], 2, 2)],
		);
		expect(one.httpMock).toHaveBeenCalledTimes(1);
		const empty = await run(
			{ resource: 'task', operation: 'getAll', returnAll: true, filters: {} },
			[page([], 1, 4), page(['never'], 2, 4)],
		);
		expect(empty.httpMock).toHaveBeenCalledTimes(1);
		expect(empty.result[0]).toEqual([]);
	});

	it.each([
		['getMyTasks', {}, '/me/tasks'],
		['getUserTasks', { userId: 'U1' }, '/users/U1/tasks'],
		['getGuestTasks', { guestId: 'G1' }, '/guests/G1/tasks'],
	])('%s pages through every page when Return All is on', async (operation, extra, path) => {
		const { result, httpMock } = await run(
			{ resource: 'task', operation, returnAll: true, filters: {}, ...extra },
			[page(['a'], 1, 2), page(['b'], 2, 2)],
		);
		expect(httpMock).toHaveBeenCalledTimes(2);
		expect(requestAt(httpMock, 0).url).toBe(`${BASE}/organizations/${ORG}${path}`);
		expect(requestAt(httpMock, 1).qs).toMatchObject({ per_page: 100, page: 2 });
		expect(result[0].map((i) => i.json)).toEqual([{ id: 'a' }, { id: 'b' }]);
	});

	it('sends the Limit as per_page on the task lists too, and keeps the response as it was', async () => {
		const response = page(['a', 'b'], 1, 5);
		const { result, httpMock } = await run(
			{ resource: 'task', operation: 'getMyTasks', returnAll: false, limit: 2, filters: {} },
			[response],
		);
		expect(requestAt(httpMock, 0).qs).toEqual({ limit: 2, per_page: 2 });
		// Without Return All the node still outputs the response itself, one item.
		expect(result[0].map((i) => i.json)).toEqual([response]);
	});

	it('leaves a list that already sets per_page alone', async () => {
		const { httpMock } = await run({ resource: 'idFinder', operation: 'findTaskId', searchTerm: 'invoice' });
		expect(requestAt(httpMock, 0).qs).toEqual({ q: 'invoice', per_page: 10 });
	});
});

describe('Tallyfy node - property definitions', () => {
	// Regression lock for tallyfy/n8n#1: the status filter must offer the process "issue" status
	// (api-v2#5110 / #9466). This is a static description assertion - no credentials or network, so
	// it does NOT depend on an issue-status process existing (that backend is not in production yet).
	it('exposes an "issue" option on the status filter without dropping the existing ones', () => {
		const properties = new Tallyfy().description.properties;
		const filters = properties.find((p) => p.name === 'filters') as
			| { options?: Array<{ name: string; options?: Array<{ value: string }> }> }
			| undefined;
		expect(filters).toBeDefined();

		const statusOption = (filters!.options || []).find((o) => o.name === 'status');
		expect(statusOption).toBeDefined();

		const values = (statusOption!.options || []).map((o) => o.value);
		expect(values).toContain('issue');
		// The pre-existing presets must remain (guards against an accidental removal).
		expect(values).toEqual(
			expect.arrayContaining(['active', 'completed', 'archived', 'draft', 'issue']),
		);
	});
});

// tallyfy/n8n#4: the @n8n/node-cli re-scaffold turned on the rules that require n8n's own error
// classes and item linking. These lock what that changed. Messages are asserted EXACTLY, because
// the class changed and the text must not have: continueOnFail output and anything matching on
// the message would otherwise move with it.
describe('Tallyfy node - n8n error classes and item linking (#4)', () => {
	const TEMPLATE = {
		data: {
			title: 'T',
			prerun: [
				{
					id: 'F_DD',
					label: 'Plan',
					field_type: 'dropdown',
					options: [{ id: 1, text: 'Silver' }],
				},
				{
					id: 'F_MS',
					label: 'Addons',
					field_type: 'multiselect',
					options: [{ id: 1, text: 'SSO' }],
				},
				{ id: 'KF1', label: 'Kick', field_type: 'text' },
			],
		},
	};
	const LAUNCH = {
		resource: 'process',
		operation: 'launch',
		blueprintId: 'BP1',
		processName: 'Run',
		additionalFields: {},
	};

	async function failure(
		params: Record<string, unknown>,
		httpResponses: unknown[],
		inputItems?: INodeExecutionData[],
	): Promise<Record<string, unknown> & Error> {
		const { ctx } = createContextMock({ params, httpResponses, inputItems });
		return new Tallyfy()
			.execute.call(ctx)
			.then(() => {
				throw new Error('expected execute() to reject');
			})
			.catch((e: unknown) => e as Record<string, unknown> & Error);
	}

	it.each([
		[
			'a kickoff entry naming no field',
			{ ...LAUNCH, kickoffValues: { values: [{ field: 'nope', value: 'x' }] } },
			[TEMPLATE],
			'Kickoff field "nope" not found on template BP1. Use the "Get kickoff fields" operation to list valid fields.',
		],
		[
			'a dropdown value matching no option',
			{ ...LAUNCH, kickoffValues: { values: [{ field: 'Plan', value: 'Platinum' }] } },
			[TEMPLATE],
			'Kickoff field "Plan": no dropdown option matches "Platinum"',
		],
		[
			'a multiselect value matching no option',
			{ ...LAUNCH, kickoffValues: { values: [{ field: 'Addons', value: 'SSO, Platinum' }] } },
			[TEMPLATE],
			'Kickoff field "Addons": no multiselect option matches "Platinum"',
		],
		[
			'Update Dropdown Options on a field the step does not have',
			{
				resource: 'formField',
				operation: 'updateDropdownOptions',
				blueprintId: 'BP1',
				stepId: 'S1',
				captureFieldId: 'CF9',
				dropdownOptions: 'A,B',
			},
			[{ data: { captures: [{ id: 'CF1' }] } }],
			'Form field CF9 not found in step S1',
		],
		[
			'Update Kickoff Field on a field the template does not have',
			{
				resource: 'formField',
				operation: 'updateKickoffField',
				blueprintId: 'BP1',
				kickoffFieldId: 'KF9',
				fieldData: '{"label":"x"}',
			},
			[TEMPLATE],
			'Kickoff field KF9 not found on template BP1',
		],
		[
			'Reorder Kickoff Fields naming a field the template does not have',
			{
				resource: 'formField',
				operation: 'reorderKickoffField',
				blueprintId: 'BP1',
				fieldOrder: 'KF1,KF9',
			},
			[TEMPLATE],
			'Kickoff field KF9 not found on template BP1',
		],
	])('throws a warning-level NodeOperationError for %s, message unchanged', async (_label, params, responses, message) => {
		const thrown = await failure(params, responses);
		expect(thrown).toBeInstanceOf(NodeOperationError);
		expect(thrown.message).toBe(message);
		expect(thrown.level).toBe('warning');
		expect((thrown.context as Record<string, unknown>).itemIndex).toBe(0);
	});

	it('names the item that failed, not the first one, when several items run', async () => {
		const withoutKf1 = { data: { title: 'T', prerun: [{ id: 'KF2', field_type: 'text' }] } };
		const thrown = await failure(
			{
				resource: 'formField',
				operation: 'updateKickoffField',
				blueprintId: 'BP1',
				kickoffFieldId: 'KF1',
				fieldData: '{"label":"x"}',
			},
			// item 0: GET template (has KF1), PUT; item 1: GET template (no KF1) -> throws
			[structuredClone(TEMPLATE), { data: {} }, withoutKf1],
			[{ json: {} }, { json: {} }],
		);
		expect(thrown).toBeInstanceOf(NodeOperationError);
		expect((thrown.context as Record<string, unknown>).itemIndex).toBe(1);
	});

	it('rethrows an API failure as the very same NodeApiError, so its HTTP details survive', async () => {
		const axiosError = Object.assign(new Error('Request failed with status code 404'), {
			isAxiosError: true,
			response: { status: 404, data: { message: 'Not found' } },
		});
		const apiError = new NodeApiError(NODE, axiosError as never);
		const thrown = await failure(
			{ resource: 'process', operation: 'get', processId: 'P1' },
			[{ __throw: apiError }],
		);
		expect(thrown).toBe(apiError);
	});

	it('wraps any other failure in a NodeOperationError for that item, keeping its message', async () => {
		const thrown = await failure(
			{ resource: 'process', operation: 'get', processId: 'P1' },
			[{ __throw: new Error('boom') }],
		);
		expect(thrown).toBeInstanceOf(NodeOperationError);
		expect(thrown.message).toBe('boom');
		expect((thrown.context as Record<string, unknown>).itemIndex).toBe(0);
	});

	it('links every output item to the input item that produced it', async () => {
		const { ctx } = createContextMock({
			params: { resource: 'process', operation: 'get', processId: 'P1' },
			httpResponses: [{ data: { id: 'P1' } }, { data: { id: 'P2' } }],
			inputItems: [{ json: {} }, { json: {} }],
		});
		const result = (await new Tallyfy().execute.call(ctx)) as INodeExecutionData[][];
		expect(result[0]).toHaveLength(2);
		expect(result[0].map((item) => item.pairedItem)).toEqual([{ item: 0 }, { item: 1 }]);
	});

	it('links each element of a list response to its input item too', async () => {
		const { ctx } = createContextMock({
			params: { resource: 'comment', operation: 'list', taskId: 'T1', processId: 'P1' },
			httpResponses: [{ data: { threads: { data: [{ id: 'C1' }, { id: 'C2' }] } } }],
		});
		const result = (await new Tallyfy().execute.call(ctx)) as INodeExecutionData[][];
		expect(result[0].map((item) => item.json.id)).toEqual(['C1', 'C2']);
		expect(result[0].map((item) => item.pairedItem)).toEqual([{ item: 0 }, { item: 0 }]);
	});

	it('links the continueOnFail error item as well', async () => {
		const { ctx } = createContextMock({
			params: { resource: 'process', operation: 'get', processId: 'P1' },
			httpResponses: [{ __throw: new Error('boom') }],
			continueOnFail: true,
		});
		const result = (await new Tallyfy().execute.call(ctx)) as INodeExecutionData[][];
		expect(result[0][0]).toEqual({ json: { error: 'boom' }, pairedItem: { item: 0 } });
	});
});

describe('Tallyfy node - description flags from the re-scaffold (#4)', () => {
	const description = new Tallyfy().description;

	it('is usable as an AI Agent tool', () => {
		expect(description.usableAsTool).toBe(true);
	});

	it('still has exactly one main input and one main output', () => {
		expect(description.inputs).toEqual(['main']);
		expect(description.outputs).toEqual(['main']);
	});

	it('shows the tag colour as a colour picker under the same parameter name', () => {
		const tagColor = description.properties.find((p) => p.name === 'tagColor');
		expect(tagColor).toMatchObject({ type: 'color', default: '' });
	});
});
