import type { INodeExecutionData } from 'n8n-workflow';
import { simplifyLibrary } from '../../../Shared/lib/simplify';
import { NodeOperation } from '../ioperation';
import { LibraryService } from '../../../Shared/services/Library.service';

export class LibraryGetOperation extends NodeOperation {
	async execute(): Promise<INodeExecutionData[]> {
		const libraries = new LibraryService(this.ctx);
		const template = await libraries.getById(this.getId('libraryId'));
		return [{ json: this.wantsSimplify() ? simplifyLibrary(template) : template }];
	}
}
