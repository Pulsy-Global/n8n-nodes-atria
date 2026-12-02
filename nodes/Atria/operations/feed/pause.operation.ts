import type { INodeExecutionData } from 'n8n-workflow';
import { simplifyFeed } from '../../../Shared/lib/simplify';
import { NodeOperation } from '../ioperation';
import { FeedService } from '../../../Shared/services/Feed.service';

export class FeedPauseOperation extends NodeOperation {
	async execute(): Promise<INodeExecutionData[]> {
		const feeds = new FeedService(this.ctx);
		const feedId = this.getId('feedId');
		const feed = await feeds.pause(feedId);
		if (!feed) return [{ json: { id: feedId, paused: true } }];
		return [{ json: this.wantsSimplify() ? simplifyFeed(feed) : feed }];
	}
}
