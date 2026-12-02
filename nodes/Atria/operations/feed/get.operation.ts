import type { INodeExecutionData } from 'n8n-workflow';
import { simplifyFeed } from '../../../Shared/lib/simplify';
import { NodeOperation } from '../ioperation';
import { FeedService } from '../../../Shared/services/Feed.service';

export class FeedGetOperation extends NodeOperation {
	async execute(): Promise<INodeExecutionData[]> {
		const feeds = new FeedService(this.ctx);
		const feed = await feeds.getById(this.getId('feedId'));
		return [{ json: this.wantsSimplify() ? simplifyFeed(feed) : feed }];
	}
}
