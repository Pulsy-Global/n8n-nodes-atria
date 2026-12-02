import type { INodeProperties, INodePropertyOptions } from 'n8n-workflow';
import { locatorParameter, simplifyParameter } from '../../Shared/lib/property-modes';

/** Library operations offered in the UI — also drives the `library:*` registry keys. */
export const LIBRARY_OPERATIONS = [
	{
		name: 'Get',
		value: 'get',
		description: 'Get a library template, including its filter/function config shape',
	},
	{ name: 'Get Many', value: 'list', description: 'List available feed templates' },
] as const satisfies readonly INodePropertyOptions[];

export type LibraryOperation = (typeof LIBRARY_OPERATIONS)[number]['value'];

export const libraryProperties: INodeProperties[] = [
	{
		displayName: 'Operation',
		name: 'operation',
		type: 'options',
		noDataExpression: true,
		displayOptions: { show: { resource: ['library'] } },
		options: [...LIBRARY_OPERATIONS],
		default: 'list',
	},
	{
		...locatorParameter({
			displayName: 'Library Template',
			name: 'libraryId',
			displayOptions: { show: { resource: ['library'], operation: ['get'] } },
			description: 'The feed template to inspect',
		}),
		// Raw response carries the full filter/function config; use it as the
		// starting point for a feed's own filter code (the trigger's
		// "Create New Feed" mode has the editor).
		description:
			'The feed template to inspect. "Get" returns its filter/function config — use those keys as the starting point for filter code in the Atria Trigger\'s "Create New Feed" mode',
	},
	simplifyParameter({
		show: { resource: ['library'], operation: ['get', 'list'] },
	}),
];
