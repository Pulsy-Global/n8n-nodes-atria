import type { IDataObject } from 'n8n-workflow';

/** Converts a fixedCollection of { header: [{ name, value }] } into a plain map. */
export function headersToMap(fixedCollection: unknown): IDataObject | undefined {
	const list = (fixedCollection as { header?: unknown } | null | undefined)?.header;
	if (!Array.isArray(list) || list.length === 0) return undefined;
	const map: IDataObject = {};
	for (const entry of list as Array<{ name?: string; value?: string }>) {
		if (entry?.name) map[entry.name] = entry.value ?? '';
	}
	return Object.keys(map).length ? map : undefined;
}

/**
 * Reads a resourceLocator parameter as its plain id string. n8n resolves the
 * locator during `getNodeParameter()`, but expressions (and older editors)
 * can hand back the raw `{ mode, value }` object, so both shapes are
 * accepted here rather than crashing the registration path on a type mix-up.
 */
export function locatorValue(raw: unknown): string {
	if (typeof raw === 'string') return raw.trim();
	if (raw && typeof raw === 'object') {
		const value = (raw as { value?: unknown }).value;
		if (typeof value === 'string') return value.trim();
	}
	return '';
}
