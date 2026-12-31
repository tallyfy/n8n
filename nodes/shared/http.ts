import type { IDataObject } from 'n8n-workflow';

/** The HTTP status an error carries, wherever the wrapper put it, or undefined. */
export function httpStatusOf(error: unknown): number | undefined {
	if (typeof error !== 'object' || error === null) return undefined;
	const err = error as Record<string, unknown>;
	const response = err.response as Record<string, unknown> | undefined;
	for (const candidate of [err.httpCode, err.statusCode, err.status, response?.status, response?.statusCode]) {
		const status = Number(candidate);
		if (Number.isInteger(status) && status >= 100 && status <= 599) return status;
	}
	return undefined;
}

const BROKEN_CONNECTION = ['ECONNRESET', 'ECONNABORTED', 'ETIMEDOUT', 'EPIPE', 'EAI_AGAIN'];

/**
 * Whether no answer came because the connection broke or took too long. n8n keeps the code of such an
 * error in `httpCode`. A wrong address and a stopped execution are errors of another kind.
 */
export function connectionBroke(error: unknown): boolean {
	const { code, httpCode } = (error ?? {}) as Record<string, unknown>;
	return BROKEN_CONNECTION.includes(String(httpCode ?? code));
}

/**
 * The text Tallyfy sent with a failed request. n8n wraps the HTTP client's error in a NodeApiError
 * and keeps the original as `cause`, so the body is at cause.response.data. NodeApiError does not
 * lift every body into its message: not the bare sentence (text/html) that refuses a watcher, nor
 * the `detail` that says what is wrong with a query. Gives '' when there is no short, readable
 * body, such as an HTML error page from a proxy.
 */
export function apiErrorText(error: unknown): string {
	if (!error || typeof error !== 'object') return '';
	const e = error as IDataObject;
	const cause = (e.cause as IDataObject) || {};
	const causeResponse = (cause.response as IDataObject) || {};
	const response = e.response;
	const responseObject = response && typeof response === 'object' ? (response as IDataObject) : {};
	const context = (e.context as IDataObject) || {};
	const candidates: unknown[] = [causeResponse.data, responseObject.data, response, context.data];
	for (const candidate of candidates) {
		let text = '';
		if (typeof candidate === 'string') {
			text = candidate;
		} else if (candidate && typeof candidate === 'object') {
			const { message, detail } = candidate as IDataObject;
			text = [message, detail].find((one) => typeof one === 'string') ?? '';
		}
		text = text.trim();
		if (text && text.length <= 300 && !text.startsWith('<')) return text;
	}
	return '';
}
