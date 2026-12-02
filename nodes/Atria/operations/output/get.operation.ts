import type { INodeExecutionData } from 'n8n-workflow';
import { simplifyOutput } from '../../../Shared/lib/simplify';
import { NodeOperation } from '../ioperation';
import { OutputService } from '../../../Shared/services/Output.service';

export class OutputGetOperation extends NodeOperation {
	async execute(): Promise<INodeExecutionData[]> {
		const outputs = new OutputService(this.ctx);
		const output = await outputs.getById(this.getId('outputId'));
		return [{ json: this.wantsSimplify() ? simplifyOutput(output) : output }];
	}
}
