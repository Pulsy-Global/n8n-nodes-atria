import type { INodeExecutionData } from 'n8n-workflow';
import { simplifyDeliveryResult } from '../../../Shared/lib/simplify';
import { NodeOperation } from '../ioperation';
import { FeedService } from '../../../Shared/services/Feed.service';

export class FeedGetResultsOperation extends NodeOperation {
	async execute(): Promise<INodeExecutionData[]> {
		const feeds = new FeedService(this.ctx);
		const list = await feeds.getResults(this.getId('feedId'), Number(this.get('limit')));
		const simplify = this.wantsSimplify();
		return list.map((result) => {
			let json = { ...result };
			if (typeof json.data === 'string') {
				try {
					json.data = JSON.parse(json.data);
				} catch {
					/* keep raw string */
				}
			}
			if (simplify) json = simplifyDeliveryResult(json);
			return { json };
		});
	}
}
