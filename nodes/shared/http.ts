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
