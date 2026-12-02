import type { IDataObject } from 'n8n-workflow';
import type { FeedDto, LibraryDto, OutputDto } from './dtos';

/**
 * "Simplify" projections for the operations whose raw responses carry
 * multi-KB filter/function code, nested config objects or delivery
 * plumbing. Every simplified shape stays under ten fields, most-used
 * first, per the n8n UX guidelines.
 */

/** Feed identity and run state — drops the (potentially huge) code and rarely-touched knobs. */
export function simplifyFeed(feed: FeedDto): IDataObject {
	return {
		id: feed.id,
		name: feed.name,
		status: feed.status,
		networkId: feed.networkId,
		dataType: feed.dataType,
		startBlock: feed.startBlock,
		endBlock: feed.endBlock,
		description: feed.description,
		outputIds: feed.outputIds,
		tagIds: feed.tagIds,
	};
}

/** Output flattened to identity + endpoint. `config.headers` (custom secrets) is never included. */
export function simplifyOutput(output: OutputDto): IDataObject {
	return {
		id: output.id,
		name: output.name,
		description: output.description,
		type: output.type,
		url: output.config?.url,
		method: output.config?.method,
		timeoutSeconds: output.config?.timeoutSeconds,
	};
}

/** Template summary — the full filter/function config shapes are the raw response's point, so simplify leaves them out. */
export function simplifyLibrary(template: LibraryDto): IDataObject {
	return {
		id: template.id,
		name: template.name,
		description: template.description,
		networkId: template.networkId,
		dataType: template.dataType,
	};
}

/** Delivery row minus bookkeeping (deploy id, payload size, delivery targets). */
const RESULT_FIELDS = ['blockNumber', 'data', 'feedId', 'isTestExecution', 'status', 'error', 'createdAt'];

export function simplifyDeliveryResult(row: IDataObject): IDataObject {
	const json: IDataObject = {};
	for (const field of RESULT_FIELDS) {
		if (row[field] !== undefined) json[field] = row[field];
	}
	return json;
}
