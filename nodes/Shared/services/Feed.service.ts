import type { IDataObject } from 'n8n-workflow';
import { AtriaApiClient, encodePath, odataLiteral, type AtriaContext } from '../lib/api-client';
import { listAll } from '../lib/pagination';
import { feedToUpdateBody } from '../lib/feed.dto';
import { oldestFirst, sameFeedName } from '../lib/feed-ownership';
import type { AtriaPage, CreateFeedDto, FeedDto } from '../lib/dtos';
import { ACTIVE_FEED_STATUSES, FEED_LOOKUP_TOP, FEED_NAME_SEARCH_TOP } from '../constants';

/**
 * All `/feeds` endpoints — used by the Atria node's Feed resource and by the
 * Atria Trigger's registration lifecycle.
 */
export class FeedService {
	private readonly client: AtriaApiClient;

	constructor(ctx: AtriaContext) {
		this.client = new AtriaApiClient(ctx);
	}

	/** Paged list honouring returnAll/limit via skip/top OData params. */
	async list(qs: IDataObject, limit: number, returnAll: boolean): Promise<FeedDto[]> {
		return listAll<FeedDto>(this.client, '/feeds', limit, returnAll, qs);
	}

	async getById(feedId: string): Promise<FeedDto> {
		return this.client.request<FeedDto>({ method: 'GET', endpoint: `/feeds/${encodePath(feedId)}` });
	}

	async create(body: CreateFeedDto): Promise<FeedDto> {
		return this.client.request<FeedDto>({ method: 'POST', endpoint: '/feeds', body });
	}

	async update(feedId: string, body: CreateFeedDto): Promise<FeedDto> {
		return this.client.request<FeedDto>({ method: 'PUT', endpoint: `/feeds/${encodePath(feedId)}`, body });
	}

	/** Rebuilds a full update body from a fetched feed and applies overrides. */
	async updateFromDto(feed: FeedDto, overrides: Partial<CreateFeedDto> = {}): Promise<FeedDto> {
		return this.update(feed.id, feedToUpdateBody(feed, overrides));
	}

	async delete(feedId: string): Promise<void> {
		await this.client.request<void>({ method: 'DELETE', endpoint: `/feeds/${encodePath(feedId)}` });
	}

	async start(feedId: string, resetCursor = false): Promise<FeedDto | null> {
		return this.client.request<FeedDto | null>({
			method: 'POST',
			endpoint: `/feeds/${encodePath(feedId)}/start`,
			qs: { resetCursor },
		});
	}

	async pause(feedId: string): Promise<FeedDto | null> {
		return this.client.request<FeedDto | null>({ method: 'POST', endpoint: `/feeds/${encodePath(feedId)}/pause` });
	}

	/** Recent delivery results of a feed, normalised to an array. */
	async getResults(feedId: string, limit: number): Promise<IDataObject[]> {
		const results = await this.client.request<IDataObject | IDataObject[]>({
			method: 'GET',
			endpoint: `/feeds/${encodePath(feedId)}/results`,
			qs: { limit },
		});
		return Array.isArray(results) ? results : [results];
	}

	async test(body: IDataObject): Promise<IDataObject | null> {
		return this.client.request<IDataObject | null>({ method: 'POST', endpoint: '/feeds/test', body });
	}

	/**
	 * Every feed attached to `outputId` — plural, because a feed list can hold
	 * more than one (several feeds may deliver to one output), and teardown has to
	 * detach all of them or the output cannot be deleted cleanly.
	 */
	async listAttachedToOutput(outputId: string, top = FEED_LOOKUP_TOP): Promise<FeedDto[]> {
		// Server-side $filter so a larger account cannot hide the match beyond the
		// first `top` rows; deployments that reject $filter fall back to the old
		// top-N scan (see AtriaApiClient.requestFiltered). Exact match checked below.
		const response = await this.client.requestFiltered<AtriaPage<FeedDto>>(
			{
				method: 'GET',
				endpoint: '/feeds',
				qs: { $filter: `outputIds/any(o:o eq ${odataLiteral(outputId)})` },
			},
			{ top },
		);
		return (response?.items ?? []).filter((f) => (f.outputIds ?? []).includes(outputId));
	}

	/**
	 * Every feed whose name equals `name` (case-insensitively), oldest first.
	 *
	 * This read is what makes `create` mode idempotent without workflow static
	 * data: before any `POST /feeds` the trigger asks Atria whether the name is
	 * already taken, and the ownership token in `description` tells "my feed from
	 * an earlier activation" apart from somebody else's.
	 */
	async findAllByName(name: string, top = FEED_NAME_SEARCH_TOP): Promise<FeedDto[]> {
		const needle = name.trim().toLowerCase();
		if (!needle) return [];
		const response = await this.client.requestFiltered<AtriaPage<FeedDto>>(
			{
				method: 'GET',
				endpoint: '/feeds',
				qs: { $filter: `tolower(name) eq tolower(${odataLiteral(name)})` },
			},
			{ search: name, top },
		);
		return oldestFirst(
			(response?.items ?? []).filter((f) => sameFeedName(String(f.name ?? ''), name)),
		);
	}

	/** Starts the feed unless it is already Running/Pending (idempotent). */
	async ensureStarted(feedId: string): Promise<void> {
		const feed = await this.getById(feedId);
		if (feed?.status && ACTIVE_FEED_STATUSES.includes(feed.status)) return;
		await this.start(feedId);
	}

	/** Pauses the feed only when it is Running/Pending. Throws are left to the caller. */
	async pauseIfActive(feedId: string): Promise<void> {
		const feed = await this.getById(feedId);
		if (!feed?.status || !ACTIVE_FEED_STATUSES.includes(feed.status)) return;
		await this.pause(feedId);
	}
}
