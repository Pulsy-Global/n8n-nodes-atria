import type { INodeProperties, INodePropertyMode } from 'n8n-workflow';

/** Atria entity ids are UUIDs; the "By ID" mode validates against this. */
const UUID_REGEX = '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';

/**
 * Builds a Resource Locator parameter with a single validated "By ID" mode —
 * the entity id is a UUID typed straight into the field (or an expression).
 * With one mode the editor renders a plain validated input instead of a mode
 * dropdown. At runtime `getNodeParameter()` resolves the locator to its plain
 * id string (see `locatorValue()` in parameters.ts for the defensive read
 * used in expression-prone spots).
 */
export function locatorParameter(config: {
	displayName: string;
	name: string;
	description: string;
	displayOptions?: INodeProperties['displayOptions'];
}): INodeProperties {
	// `default` is not part of INodePropertyMode, but the community-node lint
	// rules require it on every parameter object (mode entries included).
	// Declaring the array untyped keeps the excess property out of the fresh
	// literal check while the return type still guards consumers.
	const modes: Array<INodePropertyMode & { default?: unknown }> = [
		{
			displayName: 'By ID',
			name: 'id',
			type: 'string',
			default: '',
			placeholder: 'e.g. 3fa85f64-5717-4562-b3fc-2c963f66afa6',
			validation: [
				{
					type: 'regex',
					properties: {
						regex: UUID_REGEX,
						errorMessage: `Not a valid ${config.displayName.toLowerCase()} id — expected a UUID`,
					},
				},
			],
		},
	];
	return {
		displayName: config.displayName,
		name: config.name,
		type: 'resourceLocator',
		required: true,
		// `__rl` is the marker n8n's resourceLocator type guards (isResourceLocatorValue)
		// check for; core nodes all declare it in the default as well.
		default: { __rl: true, mode: 'id', value: '' },
		...(config.displayOptions ? { displayOptions: config.displayOptions } : {}),
		description: config.description,
		modes,
	};
}

/**
 * The shared "Simplify" switch for operations whose raw responses carry
 * multi-KB filter/function code, nested config objects or delivery plumbing
 * (n8n UX guideline: >10 fields ⇒ offer a simplified output, default off).
 */
export function simplifyParameter(displayOptions: INodeProperties['displayOptions']): INodeProperties {
	return {
		displayName: 'Simplify',
		name: 'simplify',
		type: 'boolean',
		displayOptions,
		default: false,
		description: 'Whether to return a simplified version of the response instead of the raw data',
	};
}
