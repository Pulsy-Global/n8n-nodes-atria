import type { INodeExecutionData } from 'n8n-workflow';
import { simplifyLibrary } from '../../../Shared/lib/simplify';
import { NodeOperation } from '../ioperation';
import { LibraryService } from '../../../Shared/services/Library.service';

export class LibraryListOperation extends NodeOperation {
	async execute(): Promise<INodeExecutionData[]> {
		const libraries = new LibraryService(this.ctx);
		const items = await libraries.list(Number(this.get('listLimit')), Boolean(this.get('returnAll')));
		const simplify = this.wantsSimplify();
		return items.map((template) => ({ json: simplify ? simplifyLibrary(template) : template }));
	}
}
