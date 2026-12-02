import { AtriaApiClient, encodePath, type AtriaContext } from '../lib/api-client';
import { listAll } from '../lib/pagination';
import type { LibraryDto } from '../lib/dtos';

/** All `/libraries` endpoints — deployable feed templates. */
export class LibraryService {
	private readonly client: AtriaApiClient;

	constructor(ctx: AtriaContext) {
		this.client = new AtriaApiClient(ctx);
	}

	/** Paged list honouring returnAll/limit via skip/top OData params. */
	async list(limit: number, returnAll: boolean): Promise<LibraryDto[]> {
		return listAll<LibraryDto>(this.client, '/libraries', limit, returnAll);
	}

	async getById(libraryId: string): Promise<LibraryDto> {
		return this.client.request<LibraryDto>({ method: 'GET', endpoint: `/libraries/${encodePath(libraryId)}` });
	}
}
