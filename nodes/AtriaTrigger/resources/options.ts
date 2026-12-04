import type { INodeProperties } from 'n8n-workflow';

/** The "Options" collection: output naming, delivery URL override, header exposure. */
export const triggerOptionsProperties: INodeProperties[] = [
	{
		displayName: 'Options',
		name: 'options',
		type: 'collection',
		placeholder: 'Add option',
		default: {},
		options: [
			{
				displayName: 'Output Name',
				name: 'outputName',
				type: 'string',
				default: '',
				description: 'Name of the webhook output created for this workflow. Defaults to "n8n &lt;node name&gt; - &lt;workflow name&gt;".',
			},
			{
				displayName: 'Delivery URL',
				name: 'deliveryUrl',
				type: 'string',
				default: '',
				description:
					'Where Atria should deliver results. Leave empty to use this n8n instance\'s webhook URL. Any absolute http(s) URL works, including external sinks such as https://webhook.site/… — but note that deliveries then never reach this node.',
				placeholder: 'https://example.com/webhook',
			},
			{
				displayName: 'Include Delivery Headers',
				name: 'includeHeaders',
				type: 'boolean',
				default: false,
				description:
					'Whether X-Atria-* request headers are exposed on the output item as a "headers" field',
			},
			{
				displayName: 'Feed Name Conflict',
				name: 'feedNameConflict',
				type: 'options',
				options: [
					{
						name: 'Fail Activation',
						value: 'fail',
						description:
							'Stop with an error naming the feed — the safe default, and what makes an unintended name collision visible',
					},
					{
						name: 'Use Existing Feed',
						value: 'adopt',
						description:
							'Deliver through the existing feed as it is configured: this output is attached to it, its filter code, network and cursor are left alone. For sharing one feed between instances or workflows on purpose.',
					},
				],
				default: 'fail',
				description:
					'What to do when a feed with this "Feed Name" already exists and was not created by this node. Either way a second feed of that name is never created. Only used in "Create New Feed" mode.',
			},
		],
	},
];
