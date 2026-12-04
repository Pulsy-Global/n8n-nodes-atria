import type { IDataObject, IHookFunctions, JsonObject } from 'n8n-workflow';
import { NodeApiError, NodeOperationError } from 'n8n-workflow';
import { buildTriggerCreateFeedBody, feedToUpdateBody } from '../../Shared/lib/feed.dto';
import { locatorValue } from '../../Shared/lib/parameters';
import {
	feedBelongsToNode,
	feedDescription,
	feedHasToken,
	feedOwnershipToken,
	oldestFirst,
	preferOldest,
	sameFeedName,
	type FeedOwner,
} from '../../Shared/lib/feed-ownership';
import { withKeyLock } from '../../Shared/lib/lock';
import { STREAM_SHAPE, detectFilterShapeMismatch } from '../../Shared/lib/filter-shape';
import type { FeedDto } from '../../Shared/lib/dtos';
import { FeedService } from '../../Shared/services/Feed.service';
import { OutputService } from '../../Shared/services/Output.service';
import {
	WebhookService,
	type CreatedFeedConfig,
	type TriggerRegistrationState,
} from './Webhook.service';

/** n8n's httpRequest errors carry the status on `httpStatusCode` / `statusCode`. */
function isNotFound(error: unknown): boolean {
	const e = error as { httpStatusCode?: number; statusCode?: number };
	const status = e.httpStatusCode ?? e.statusCode;
	if (typeof status === 'number') return status === 404;
	return /\b404\b|not found/i.test((error as Error)?.message ?? '');
}

/** Fields that decide whether a self-created feed must be written again. */
const CREATED_FEED_FIELDS: Array<keyof CreatedFeedConfig> = [
	'name',
	'networkId',
	'dataType',
	'filterCode',
	'startBlock',
];

function createdFeedNeedsUpdate(
	stored: CreatedFeedConfig | undefined,
	current: CreatedFeedConfig,
): boolean {
	if (!stored) return true;
	return CREATED_FEED_FIELDS.some((field) => stored[field] !== current[field]);
}

/** Which feed a create-mode activation ends up driving, and who owns it. */
type ResolvedFeed = {
	feed: FeedDto;
	/**
	 * True when the feed belongs to this node (it was created by it, or carries its
	 * ownership token): only then may the node rewrite its configuration and pause
	 * it on teardown. A feed adopted from a name conflict stays the user's.
	 */
	owned: boolean;
	/** Other same-name feeds owned by this node — leftovers of earlier activations. */
	strays: FeedDto[];
};

/**
 * What the pass under the name lock came back with: a feed to drive, or a foreign
 * name that only the conflict policy is allowed to judge. Kept as a record rather
 * than resolving the conflict inside the lock so the attach happens outside it.
 */
type CreateOutcome = { feed?: FeedDto; conflict?: FeedDto[] };

/**
 * Webhook-lifecycle orchestration for the Atria Trigger: the bodies behind the
 * node's `webhookMethods` (checkExists / create / delete). On activation the
 * node creates a webhook output and attaches it to the selected existing feed;
 * with "Create New Feed" it creates and starts that feed instead. On
 * deactivation the output is detached and deleted, and a self-created feed is
 * paused — never deleted, and an existing feed is never paused.
 *
 * Feed naming is exclusive by construction (`resolveFeed`): a create-mode
 * activation adopts the feed its name already points at instead of POSTing
 * another one, so no sequence of publishes, restarts or lost state can leave two
 * same-name feeds behind.
 */
export class TriggerRegistrationService {
	private readonly webhook: WebhookService;
	private readonly feeds: FeedService;
	private readonly outputs: OutputService;

	constructor(private readonly hook: IHookFunctions) {
		this.webhook = new WebhookService(hook);
		this.feeds = new FeedService(hook);
		this.outputs = new OutputService(hook);
	}

	private get nodeName(): string {
		return this.hook.getNode().name;
	}

	/** Identifies this node's deferred-registration loop across hook instances. */
	private get registrationKey(): string {
		return this.webhook.registrationKey(this.nodeName);
	}

	private get workflowName(): string {
		return this.hook.getWorkflow().name ?? 'workflow';
	}

	/** The output is identified by name so retried registrations and teardown find it. */
	private resolveOutputName(): string {
		const options = (this.hook.getNodeParameter('options', {}) as IDataObject) ?? {};
		return (
			(options.outputName as string) || `n8n ${this.nodeName} - ${this.workflowName}`.slice(0, 255)
		);
	}

	private feedSourceMode(): 'existing' | 'create' {
		return this.hook.getNodeParameter('feedSource', 'existing') === 'create'
			? 'create'
			: 'existing';
	}

	/**
	 * Reads the create-mode parameters as plain values, so they can both build the
	 * request body and be compared with the stored config on a later activation.
	 */
	private resolveCreateConfig(): CreatedFeedConfig {
		const get = (name: string, fallback: string | number) =>
			this.hook.getNodeParameter(name, fallback) as string | number;
		const startFrom = String(get('createStartFrom', 'latest'));
		return {
			name: String(get('createName', '')),
			networkId: String(get('createNetworkId', '')),
			dataType: String(get('createDataType', 'BlockWithLogs')),
			filterCode: String(get('createFilterCode', '')),
			// Only "Specific Block" reads the number; "Latest Block" sends null
			startBlock: startFrom === 'block' ? Number(get('createStartBlock', 0)) : null,
		};
	}

	/** Who this node is, in the terms the ownership token is built from. */
	private feedOwner(): FeedOwner {
		const node = this.hook.getNode();
		return {
			workflowId: this.hook.getWorkflow().id ?? 'workflow',
			// `INode.id` survives a node rename; older graphs may not carry one.
			nodeId: node.id || node.name,
			nodeName: node.name,
			workflowName: this.workflowName,
		};
	}

	private nameConflictPolicy(): 'fail' | 'adopt' {
		const options = (this.hook.getNodeParameter('options', {}) as IDataObject) ?? {};
		return options.feedNameConflict === 'adopt' ? 'adopt' : 'fail';
	}

	private nameTakenError(feed: FeedDto, name: string): NodeOperationError {
		return new NodeOperationError(
			this.hook.getNode(),
			`A feed named "${name}" already exists (id ${feed.id}, network ${
				feed.networkId ?? 'unknown'
			}, status ${feed.status ?? 'unknown'}) and was not created by this node, so no feed was ` +
				`created. Give this node a unique "Feed Name", select the feed under "Feed Source › ` +
				`An Existing Feed", or set Options › Feed Name Conflict to "Use Existing Feed" to ` +
				`deliver to it as it is configured.`,
		);
	}

	/**
	 * Everything that makes a create-mode configuration impossible to activate,
	 * checked before a single request is sent. A failed activation never runs the
	 * teardown, so validating after the first write would leave an orphan webhook
	 * output behind in Atria for every attempt.
	 *
	 * The Data Type check is the one thing held back under the "Use Existing Feed"
	 * conflict policy: such an activation may write no configuration at all — it
	 * delivers through a feed somebody else configured, whose filter is not this
	 * node's business. The write paths check it regardless, so a feed this node
	 * creates or rewrites can never carry a filter that cannot match its type.
	 */
	private validateCreateConfig(config: CreatedFeedConfig): void {
		if (!config.name) {
			throw new NodeOperationError(this.hook.getNode(), 'Feed Name is required to create a feed');
		}
		if (!config.networkId) {
			throw new NodeOperationError(
				this.hook.getNode(),
				'No network selected for the new feed. Pick one or set "Network" with an expression.',
			);
		}
		if (config.startBlock !== null && !(config.startBlock > 0)) {
			throw new NodeOperationError(
				this.hook.getNode(),
				'Start Block must be a block number greater than 0. Switch "Start From" to "Latest Block" to skip backfill.',
			);
		}
		if (this.nameConflictPolicy() !== 'adopt') this.assertFilterShape(config);
	}

	/**
	 * Refuses to write a feed whose filter code cannot match the selected Data Type.
	 * Such a feed looks healthy: it runs, `main(stream)` returns `null` for every
	 * block because the property it reads does not exist in that payload, and the
	 * workflow never fires — which reads as "Atria delivers nothing" rather than as
	 * a configuration error. Reported only when the code touches *nothing* the
	 * selected type delivers, so defensive filters (`stream.logs ?? stream.block…`)
	 * and type-agnostic ones (`return stream;`) activate unchanged.
	 */
	private assertFilterShape(config: CreatedFeedConfig): void {
		const mismatch = detectFilterShapeMismatch(config.dataType, config.filterCode);
		if (!mismatch) return;

		const reads = mismatch.foreign.map((key) => `stream.${key}`).join(' and ');
		const provides = (STREAM_SHAPE[mismatch.dataType] ?? [])
			.filter((key) => key !== 'metadata')
			.map((key) => `stream.${key}`)
			.join(' and ');
		throw new NodeOperationError(
			this.hook.getNode(),
			`The filter code reads ${reads}, which the selected Data Type "${mismatch.dataType}" ` +
				`never delivers — the feed would run and return null for every block, so this ` +
				`workflow would never trigger. Set Data Type to "${mismatch.expected}", or rewrite ` +
				`the filter against what "${mismatch.dataType}" provides: ${provides}, plus ` +
				`stream.metadata (networkId, blockNumber, isReorg).`,
		);
	}

	async checkExists(): Promise<boolean> {
		const staticData = this.hook.getWorkflowStaticData('global');
		const state = this.webhook.getRegistrationState(staticData, this.nodeName);
		if (!state?.outputId) return false;

		// Manual runs get their own throw-away output so a test never touches production
		if (this.webhook.isManualRun()) return false;

		try {
			const current = await this.outputs.getById(state.outputId);
			const desired = this.webhook.resolveDeliveryUrl();
			// Re-activating with a changed URL (tunnel, proxy, new host) must update the output
			if (desired && typeof current?.config?.url === 'string' && current.config.url !== desired) {
				return false;
			}
			// Create mode: n8n skips create() when this returns true and skips the
			// teardown when it returns false, so the answer must describe the
			// *registration*, not the ownership. A feed adopted from somebody else's
			// name is fully registered even though the node will never rewrite or pause
			// it; saying "not registered" here would leave that output in Atria forever,
			// delivering at a dead URL after the workflow is switched off. Edited
			// parameters (usually the filter code) are the only thing to report as stale.
			if (
				this.feedSourceMode() === 'create' &&
				createdFeedNeedsUpdate(state.createdFeedConfig, this.resolveCreateConfig())
			) {
				return false;
			}
			return true;
		} catch {
			// A transient failure (5xx, network blip) or a deleted output must not wipe
			// the retained createdFeedId — that is what keeps the next create() from
			// duplicating the self-created feed. Same teardown semantics.
			this.clearRegistrationState(staticData, state.createdFeedId);
			return false;
		}
	}

	async create(): Promise<boolean> {
		const manualRun = this.webhook.isManualRun();

		const deliveryUrl = this.webhook.resolveDeliveryUrl();
		if (!deliveryUrl) {
			throw new NodeOperationError(
				this.hook.getNode(),
				'Could not determine the delivery URL. Set "Delivery URL" in the node options or configure a public webhook URL for this n8n instance.',
			);
		}

		const usesOwnUrl = deliveryUrl === this.hook.getNodeWebhookUrl('default');

		// "Listen for test event" registers a one-shot URL. Pointing Atria at it would let
		// the output probe consume the single waiting slot and would attach a URL that dies
		// seconds later to a live feed. With an explicit external Delivery URL there is no
		// such conflict, so the node still registers and cleans it up afterwards.
		if (manualRun && usesOwnUrl) {
			this.hook.logger.info?.(
				'Atria Trigger: manual execution — nothing is registered in Atria. Activate the workflow for real deliveries, or post a sample payload to the test URL above.',
			);
			return true;
		}

		// Nothing is written for a configuration that cannot work. Teardown never runs
		// after a failed activation, so validating here (rather than at the first
		// `POST`) is what keeps a misconfigured node from leaving outputs behind in
		// Atria — and it means the deferred path below never starts for it either.
		if (this.feedSourceMode() === 'create') this.validateCreateConfig(this.resolveCreateConfig());

		// The production route is not served yet while n8n publishes/activates, so Atria's
		// probe would fail and abort the publish. Register in the background instead.
		if (usesOwnUrl && !(await this.webhook.probeOwnUrl(deliveryUrl))) {
			this.hook.logger.info?.(
				`Atria Trigger: webhook route ${deliveryUrl} is not served yet — retrying registration in the background.`,
			);
			this.webhook.scheduleRegistration(this.registrationKey, (url) =>
				this.registerAtria({ manualRun: false, deliveryUrl: url }),
			);
			return true;
		}

		return await this.registerAtria({ manualRun, deliveryUrl });
	}

	/** Teardown behind `webhookMethods.delete`. */
	async deactivate(): Promise<boolean> {
		// Stop a deferred registration before it can create an output / start a feed
		// after this teardown — the first thing, so even a failing cleanup below
		// cannot leave an unowned running feed behind.
		this.webhook.cancelRegistration(this.registrationKey);

		const staticData = this.hook.getWorkflowStaticData('global');
		const state = this.webhook.getRegistrationState(staticData, this.nodeName) ?? {};

		// A manual execution must not tear down the registration of the active workflow
		if (this.webhook.isManualRun() && !state.createdInManualRun) return true;

		let createdFeedId = state.createdFeedId;

		let outputId = state.outputId;
		if (!outputId) {
			outputId = (await this.outputs.findByName(this.resolveOutputName()).catch(() => undefined))
				?.id;
		}
		if (!outputId) {
			await this.pauseCreatedFeed(createdFeedId);
			this.clearRegistrationState(staticData, createdFeedId);
			return true;
		}

		// Teardown is best-effort: a lookup failure must not abort `delete`, or n8n
		// leaves the workflow stuck in "deactivate failed" with the output alive.
		// Every feed delivering to this output is detached, not just the first one:
		// the duplicate-name strays an older release may have left behind would
		// otherwise keep POSTing to a URL that is about to disappear.
		let attached: FeedDto[] = [];
		try {
			attached = await this.feeds.listAttachedToOutput(outputId);
		} catch (error) {
			this.hook.logger.warn?.(
				'Atria Trigger: could not look up the feeds attached to the output — detaching skipped',
				{ error: (error as Error).message },
			);
		}
		// Static data is not the only proof of what this node created: the ownership
		// token says the same thing and cannot be lost. Without it, a teardown after
		// amnesia would delete the output and leave the node's own feed running,
		// POSTing forever at a URL that no longer exists.
		const owner = this.feedOwner();
		const paused = new Set<string>();
		for (const feed of attached) {
			const remaining = (feed.outputIds ?? []).filter((id) => id !== outputId);
			try {
				await this.feeds.updateFromDto(feed, { outputIds: remaining });
			} catch (error) {
				this.hook.logger.warn?.('Atria Trigger: failed to detach webhook output from feed', {
					feedId: feed.id,
					error: (error as Error).message,
				});
				continue;
			}
			// Pausing is owed only by feeds this node created, and only once nothing
			// else consumes them: a feed still attached to a second output belongs to
			// another environment sharing this Atria account.
			if (!remaining.length && feedBelongsToNode(feed, owner)) {
				await this.pauseCreatedFeed(feed.id);
				paused.add(feed.id);
			}
		}

		try {
			await this.outputs.delete(outputId);
		} catch (error) {
			// 404 = already gone (deleted in Atria meanwhile); anything else is a real
			// problem the user should hear about — but teardown still continues.
			if (!isNotFound(error)) {
				this.hook.logger.warn?.('Atria Trigger: failed to delete the webhook output', {
					error: (error as Error).message,
				});
			}
		}

		// Only a feed this node created is paused — an existing feed the user attached
		// to (or adopted through the name-conflict option) keeps running. The feed
		// itself is never deleted. When the state had lost the id, the token just
		// proved which feed this node made, so the retained key gets it back and the
		// next activation has its fast path again.
		if (!createdFeedId && paused.size) createdFeedId = [...paused][0];
		await this.pauseCreatedFeed(createdFeedId);

		this.clearRegistrationState(staticData, createdFeedId);
		return true;
	}

	/**
	 * Teardown clears every key `create()` stored — `outputId` (the output is deleted),
	 * `url`, `feedId` and `createdFeedConfig` (re-read or re-derived on the next
	 * activation).
	 *
	 * Keeping `createdFeedId` is deliberate, against the usual rule that a webhook
	 * lifecycle leaves no static data behind: it is the fast path by which a
	 * re-activation reuses its paused self-created feed instead of starting it again.
	 * It is *not* the duplicate-feed guard — static data is only persisted on
	 * activation and after production executions, so this key can be lost, and
	 * `resolveFeed()` then finds the same feed by name and ownership token. With no id
	 * to retain the whole state key is removed.
	 */
	private clearRegistrationState(staticData: IDataObject, createdFeedId?: string): void {
		this.webhook.setRegistrationState(
			staticData,
			this.nodeName,
			createdFeedId ? { createdFeedId } : undefined,
		);
	}

	private async pauseCreatedFeed(feedId?: string): Promise<void> {
		if (!feedId) return;
		try {
			await this.feeds.pauseIfActive(feedId);
		} catch (error) {
			this.hook.logger.warn?.('Atria Trigger: failed to pause the self-created feed', {
				error: (error as Error).message,
			});
		}
	}

	/**
	 * A feed this node created that this activation no longer drives. Its id is about
	 * to leave static data and its name may no longer be the one the node asks for, so
	 * no later lookup would find it: without this it would keep delivering to the very
	 * output the workflow listens on, beside the feed now in use. Paused, never
	 * deleted — an abandoned feed keeps its cursor and can be adopted again by name.
	 */
	private async retireOwnedFeed(feedId: string | undefined, drivingId: string): Promise<void> {
		if (!feedId || feedId === drivingId) return;
		try {
			await this.feeds.pauseIfActive(feedId);
			this.hook.logger.warn?.(
				`Atria Trigger: this node no longer drives the feed it created (${feedId}) — it was ` +
					`paused so it cannot deliver beside the current one. Delete it in Atria when it is ` +
					`no longer needed.`,
			);
		} catch (error) {
			this.hook.logger.warn?.('Atria Trigger: could not pause the feed this node created', {
				feedId,
				error: (error as Error).message,
			});
		}
	}

	/**
	 * Creates (or reuses) the webhook output and connects it to a feed: the
	 * existing one selected in the node parameters, or a newly created feed in
	 * "Create New Feed" mode.
	 */
	private async registerAtria(ctx: {
		manualRun: boolean;
		deliveryUrl: string;
	}): Promise<boolean> {
		const staticData = this.hook.getWorkflowStaticData('global');
		const { manualRun, deliveryUrl } = ctx;

		// Read the state here rather than receiving it from `create()`: the deferred
		// registration (scheduleRegistration) runs this after the background retry loop,
		// possibly well after a teardown, and `deactivate()` deliberately keeps
		// `createdFeedId` in static data so a re-activation reuses that feed. Capturing
		// the state at `create()` time (or not at all, as the deferred path did) made
		// `registerCreatedFeed` miss the retained id and create a duplicate feed.
		const state = this.webhook.getRegistrationState(staticData, this.nodeName);

		const outputName = this.resolveOutputName();

		// 1. the webhook output — reuse it by id or by name so retries never duplicate
		const { outputId, created: outputCreated } = await this.ensureWebhookOutput(
			state,
			deliveryUrl,
			outputName,
			`Created by n8n Atria Trigger (workflow: ${this.workflowName}, node: ${this.nodeName})`,
		);

		if (this.feedSourceMode() === 'create') {
			return await this.registerCreatedFeed({
				state,
				manualRun,
				deliveryUrl,
				outputId,
				outputCreated,
			});
		}

		const feedId = locatorValue(this.hook.getNodeParameter('feedId'));
		if (!feedId) {
			await this.rollbackOutput(outputId, outputCreated);
			throw new NodeOperationError(
				this.hook.getNode(),
				'No feed selected. Enter the id (UUID) of an existing Atria feed in the "Feed" field.',
			);
		}

		// 2. attach the output to the feed, preserving whatever it already had
		const feed = await this.feeds.getById(feedId).catch(() => undefined);
		if (!feed) {
			await this.rollbackOutput(outputId, outputCreated);
			throw new NodeOperationError(
				this.hook.getNode(),
				`Feed ${feedId} not found. Create it in Atria first, then attach this trigger to it.`,
			);
		}
		const currentOutputIds = feed.outputIds ?? [];
		if (!currentOutputIds.includes(outputId)) {
			try {
				await this.feeds.update(
					feed.id,
					feedToUpdateBody(feed, {
						outputIds: Array.from(new Set([...currentOutputIds, outputId])),
					}),
				);
			} catch (error) {
				await this.rollbackOutput(outputId, outputCreated);
				throw error instanceof NodeApiError || error instanceof NodeOperationError
					? error
					: new NodeApiError(this.hook.getNode(), error as JsonObject);
			}
		}

		// A feed this node created before, now left behind in favour of the selected
		// one. It is attached to this same output, so unused-and-running would double
		// every delivery; its id also leaves the state here, so nothing else would
		// ever pause it. Selecting the node's own feed keeps the id, and teardown.
		await this.retireOwnedFeed(state?.createdFeedId, feed.id);

		this.webhook.setRegistrationState(staticData, this.nodeName, {
			feedId: feed.id,
			createdFeedId: state?.createdFeedId === feed.id ? feed.id : undefined,
			outputId,
			url: deliveryUrl,
			createdInManualRun: manualRun,
		});
		return true;
	}

	/**
	 * Undoes this activation's output when a later step fails. n8n never runs the
	 * teardown hook after a failed activation, so an output created here and left
	 * behind would be invisible to every later run — and it points at a URL that may
	 * never serve anything. Only an output this call created is removed.
	 */
	private async rollbackOutput(outputId: string, created: boolean): Promise<void> {
		if (created) await this.outputs.delete(outputId).catch(() => undefined);
	}

	/**
	 * The output must exist before a feed can reference it — Atria probes the URL
	 * while saving an output, and a feed is saved with its output ids. `created`
	 * tells the caller whether the output may be rolled back if the feed step fails.
	 */
	private async ensureWebhookOutput(
		state: TriggerRegistrationState | undefined,
		deliveryUrl: string,
		outputName: string,
		outputDescription: string,
	): Promise<{ outputId: string; created: boolean }> {
		let output = state?.outputId
			? await this.outputs.getById(state.outputId).catch(() => undefined)
			: undefined;
		if (!output) output = await this.outputs.findByName(outputName);
		let outputId = output?.id;
		if (output && typeof output?.config?.url === 'string' && output.config.url !== deliveryUrl) {
			await this.outputs.updateWebhookOutputUrl(output.id, output, deliveryUrl);
		}
		if (!outputId) {
			outputId = await this.outputs.createWebhookOutput({
				name: outputName,
				description: outputDescription,
				url: deliveryUrl,
			});
			return { outputId, created: true };
		}
		return { outputId, created: false };
	}

	/**
	 * Creates the feed from the node parameters, or adopts the one this node
	 * created before, attaches the webhook output and starts it.
	 */
	private async registerCreatedFeed(ctx: {
		state?: TriggerRegistrationState;
		manualRun: boolean;
		deliveryUrl: string;
		outputId: string;
		outputCreated: boolean;
	}): Promise<boolean> {
		const staticData = this.hook.getWorkflowStaticData('global');
		const { state, manualRun, deliveryUrl, outputId, outputCreated } = ctx;

		const config = this.resolveCreateConfig();
		this.validateCreateConfig(config);

		const owner = this.feedOwner();

		// 2. the feed — one per (node, name), never a second one next to an existing
		//    feed of the same name. A failed feed step must not leave the output this
		//    call created behind, so the whole resolution/rewrite is one rollback unit.
		let resolved: ResolvedFeed;
		try {
			resolved = await this.resolveFeed({ config, owner, outputId, state });
		} catch (error) {
			await this.rollbackOutput(outputId, outputCreated);
			throw error instanceof NodeOperationError
				? error
				: new NodeApiError(this.hook.getNode(), error as JsonObject);
		}

		try {
			await this.feeds.ensureStarted(resolved.feed.id);
		} catch (error) {
			// A feed that never started is as stranded as an output no feed uses:
			// undo this call's output so activation fails clean and can be retried.
			// The feed itself stays — `resolveFeed` finds it again by name, so a retry
			// starts the same feed instead of creating another one.
			await this.rollbackOutput(outputId, outputCreated);
			throw new NodeApiError(this.hook.getNode(), error as JsonObject, {
				message:
					'The feed was saved but could not be started. Activate the workflow again to retry.',
			});
		}

		await this.reportStrays(resolved, outputId);

		this.webhook.setRegistrationState(staticData, this.nodeName, {
			feedId: resolved.feed.id,
			// Only an owned feed is remembered as "ours to pause" — an adopted one is
			// the user's and survives this workflow's teardown untouched. The parameters
			// are stored either way: they are how the next activation notices that the
			// node asks for another name or network now and has to resolve the feed again.
			createdFeedId: resolved.owned ? resolved.feed.id : undefined,
			createdFeedConfig: config,
			outputId,
			url: deliveryUrl,
			createdInManualRun: manualRun,
		});
		return true;
	}

	/**
	 * Decides which feed a create-mode activation drives. The name is asked of
	 * Atria on every activation, because that is the only place the answer cannot
	 * go missing: `createdFeedId` in workflow static data is persisted on
	 * activation and after production executions, so a deferred registration that
	 * writes it afterwards, a workflow that never delivers, or an import into a
	 * second instance can all lose it — and every one of those used to end in
	 * another feed with the same name.
	 *
	 * Order of claims on an existing name:
	 *   1. a same-name feed this node owns — by its ownership token, or by the id
	 *      it remembers (`createdFeedId`), whichever the read turns up,
	 *   2. otherwise a feed this node owns under another name: it is renamed onto
	 *      the requested name, unless a foreign feed holds it → the conflict policy,
	 *   3. a foreign same-name feed → fail, or attach to it under the
	 *      "Use Existing Feed" option,
	 *   4. nothing → create, inside a name lock whose re-read sends a feed that appeared
	 *      in the meantime through the same option rather than deciding it itself.
	 */
	private async resolveFeed(args: {
		config: CreatedFeedConfig;
		owner: FeedOwner;
		outputId: string;
		state?: TriggerRegistrationState;
	}): Promise<ResolvedFeed> {
		const { config, owner, outputId, state } = args;
		const byName = await this.feeds.findAllByName(config.name);
		const known = state?.createdFeedId
			? await this.feeds.getById(state.createdFeedId).catch(() => undefined)
			: undefined;

		const ours = this.unique([
			// An id the node remembers is ours by definition, even if its description
			// was edited in the dashboard since — and it may answer to a different name
			// than the node asks for now, which the rewrite below turns into a rename.
			known,
			...byName.filter((feed) => feedBelongsToNode(feed, owner)),
		]);

		if (ours.length) {
			// A feed already answering to the requested name is the one to drive —
			// preferring the remembered id here instead would rename it onto that name
			// and put two of our own feeds under it.
			const target =
				ours.find((feed) => sameFeedName(feed.name, config.name)) ??
				known ??
				preferOldest(ours);
			if (!target) throw new NodeOperationError(this.hook.getNode(), 'Could not resolve the feed');

			// Renaming our feed onto a name a foreign feed holds would overwrite that
			// feed's identity — same decision as for a create, so run it through the
			// conflict policy instead of renaming. (A same-name feed of ours would have
			// become the target above, so anything found here is not ours.)
			if (!sameFeedName(target.name, config.name) && byName.length) {
				return await this.handleNameConflict(byName, owner, config, outputId, ours);
			}
			// The node's own config is about to govern this feed, so the filter code has
			// to be readable in the payload its Data Type produces. (An adopted feed
			// above is skipped: its filter is somebody else's.)
			this.assertFilterShape(config);
			const feed = await this.applyDesiredConfig(target, config, owner, outputId, state);
			return { feed, owned: true, strays: ours.filter((mine) => mine.id !== feed.id) };
		}

		if (byName.length) return await this.handleNameConflict(byName, owner, config, outputId);

		// 4. nothing owns the name — create, but not twice. The lock serialises this
		//    node's own concurrent passes (a deferred registration retry alongside a
		//    second activation, or two nodes with one name) and the read inside it
		//    covers what the earlier read missed while this call was in flight.
		const raced = await withKeyLock(
			`atria-feed:${config.name.trim().toLowerCase()}`,
			async (): Promise<CreateOutcome> => {
				const found = await this.feeds.findAllByName(config.name);
				const racedOurs = this.unique(found.filter((feed) => feedBelongsToNode(feed, owner)));
				if (racedOurs.length) return { feed: preferOldest(racedOurs) };
				// A foreign feed that appeared between the two reads is the very same
				// situation the first read hands to the conflict policy. Refusing it
				// here unconditionally would make the answer depend on the lock's
				// timing rather than on the option the user set.
				if (found.length) return { conflict: found };
				// Same rule as for a rewrite: never POST a filter code that cannot match
				// the Data Type it will run against.
				this.assertFilterShape(config);
				return {
					feed: await this.feeds.create(
						buildTriggerCreateFeedBody({
							...config,
							outputIds: [outputId],
							description: feedDescription(owner),
						}),
					),
				};
			},
		);

		// The attach is done outside the lock: nothing is being created anymore, and
		// `ours` is empty by construction here, so there is no stray to retire either.
		if (raced.conflict) {
			return await this.handleNameConflict(raced.conflict, owner, config, outputId);
		}
		if (!raced.feed) {
			throw new NodeOperationError(this.hook.getNode(), `Feed "${config.name}" could not be created`);
		}
		return { feed: raced.feed, owned: true, strays: [] };
	}

	/**
	 * A name that is already taken and not ours: refuse, or attach to the existing
	 * feed without touching its configuration (Options › Feed Name Conflict). The
	 * option is what lets two instances, or two workflows, deliberately share one
	 * feed instead of each quietly minting its own copy of it.
	 */
	private async handleNameConflict(
		byName: FeedDto[],
		owner: FeedOwner,
		config: CreatedFeedConfig,
		outputId: string,
		leftovers: FeedDto[] = [],
	): Promise<ResolvedFeed> {
		const foreign = oldestFirst(byName.filter((feed) => !feedBelongsToNode(feed, owner)));
		if (!foreign.length) {
			throw this.nameTakenError(byName[0] as FeedDto, config.name);
		}
		const first = foreign[0] as FeedDto;
		if (this.nameConflictPolicy() === 'fail') throw this.nameTakenError(first, config.name);

		const currentOutputIds = first.outputIds ?? [];
		const feed = currentOutputIds.includes(outputId)
			? first
			: await this.feeds.update(
					first.id,
					feedToUpdateBody(first, { outputIds: Array.from(new Set([...currentOutputIds, outputId])) }),
				);
		this.hook.logger.info?.(
			`Atria Trigger: feed name "${config.name}" is taken — delivering via the existing feed ${feed.id} unchanged.`,
		);
		// Feeds this node used to drive are now abandoned: reported/paused as strays,
		// since no lookup under the new name will ever reach them again.
		return { feed, owned: false, strays: leftovers.filter((mine) => mine.id !== feed.id) };
	}

	/**
	 * Writes the node's current parameters into a feed it owns. A `PUT` on a
	 * Running feed redeploys it server-side, so the rewrite is skipped when
	 * nothing the node controls differs; the first rewrite after a lost state also
	 * stamps the ownership token, which is what makes the next activation able to
	 * recognise this feed without static data.
	 */
	private async applyDesiredConfig(
		feed: FeedDto,
		config: CreatedFeedConfig,
		owner: FeedOwner,
		outputId: string,
		state: TriggerRegistrationState | undefined,
	): Promise<FeedDto> {
		const needsToken = !feedHasToken(feed, feedOwnershipToken(owner));
		const outputMissing = !(feed.outputIds ?? []).includes(outputId);
		// No stored config means the state is gone (or this feed predates the token):
		// write once so the feed is guaranteed to match the node again.
		const configStale = createdFeedNeedsUpdate(state?.createdFeedConfig, config);

		if (!needsToken && !outputMissing && !configStale) return feed;

		return await this.feeds.update(
			feed.id,
			buildTriggerCreateFeedBody({
				...config,
				outputIds: Array.from(new Set([...(feed.outputIds ?? []), outputId])),
				description: feedDescription(owner),
			}),
		);
	}

	/**
	 * Same-name feeds this node owns besides the one it drives: strays left behind
	 * by activations that lost their state. Never deleted. A stray whose only
	 * output is this node's cannot be serving anyone else, so it is paused and
	 * reported; one attached to another output (a second environment using the same
	 * Atria account) is only reported, because pausing it would break that one.
	 */
	private async reportStrays(resolved: ResolvedFeed, outputId: string): Promise<void> {
		if (!resolved.strays.length) return;

		const paused: string[] = [];
		const untouched: string[] = [];
		for (const stray of resolved.strays) {
			const attached = stray.outputIds ?? [];
			// `[].every(…)` is true, so an output-less stray (a feed created by an
			// activation that died before it could attach anything) is paused too.
			if (!attached.every((id) => id === outputId)) {
				untouched.push(stray.id);
				continue;
			}
			try {
				await this.feeds.pauseIfActive(stray.id);
				paused.push(stray.id);
			} catch (error) {
				this.hook.logger.warn?.('Atria Trigger: could not pause a duplicate feed', {
					feedId: stray.id,
					error: (error as Error).message,
				});
				untouched.push(stray.id);
			}
		}

		this.hook.logger.warn?.(
			`Atria Trigger: "${resolved.feed.name}" already existed ${
				paused.length ? `— paused ${paused.join(', ')}; ` : '— '
			}driving ${resolved.feed.id}. Delete the leftovers in Atria${
				untouched.length ? ` (left running, they serve other outputs: ${untouched.join(', ')})` : ''
			}.`,
		);
	}

	/** Identity-deduplicated feed list, order preserved. */
	private unique(feeds: Array<FeedDto | undefined>): FeedDto[] {
		const seen = new Set<string>();
		const list: FeedDto[] = [];
		for (const feed of feeds) {
			if (!feed?.id || seen.has(feed.id)) continue;
			seen.add(feed.id);
			list.push(feed);
		}
		return list;
	}
}
