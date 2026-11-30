/** Largest multipart body formData() may buffer in the 512m container. */
export const MULTIPART_BUFFER_MAX_BYTES = 40 * 1024 * 1024;

/**
 * Reject a multipart request before request.formData() buffers it.
 * A declared length over the cap is rejected. A missing length is rejected
 * unless the body is chunked (that caller still has to stream the body).
 * @returns {{error: string, status: number}|null}
 */
export function multipartLimitRejection(request, maxBytes = MULTIPART_BUFFER_MAX_BYTES) {
  const raw = request.headers?.get?.('content-length');
  const length = raw == null || raw === '' ? NaN : Number.parseInt(raw, 10);
  const chunked = /chunked/i.test(request.headers?.get?.('transfer-encoding') || '');
  const tooBig = Number.isFinite(length) && length > maxBytes;
  const missing = !Number.isFinite(length) && !chunked;
  if (!tooBig && !missing) return null;
  return {
    error: `Request body exceeds the ${maxBytes} byte multipart limit`,
    status: 413,
  };
}
