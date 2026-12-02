import type { INodeExecutionData } from 'n8n-workflow';
import { simplifyFeed } from '../../../Shared/lib/simplify';
import { NodeOperation } from '../ioperation';
import { FeedService } from '../../../Shared/services/Feed.service';

export class FeedStartOperation extends NodeOperation {
	async execute(): Promise<INodeExecutionData[]> {
		const feeds = new FeedService(this.ctx);
		const feedId = this.getId('feedId');
		const feed = await feeds.start(feedId, Boolean(this.get('resetCursor')));
		if (!feed) return [{ json: { id: feedId, started: true } }];
		return [{ json: this.wantsSimplify() ? simplifyFeed(feed) : feed }];
	}
}
