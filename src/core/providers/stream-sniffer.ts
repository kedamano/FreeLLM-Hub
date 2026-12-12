/**
 * Free gateways under load sometimes ignore `stream: true` and return a complete
 * non-streaming JSON response — or they label a genuine SSE frame sequence with
 * `Content-Type: application/json`. Both shapes arrive through the same `Response.body`
 * reader, so the only reliable way to tell them apart is the actual body content.
 *
 * `sniffStreamBody` reads the first chunk from the reader, decides which shape the
 * body has, and either hands the bytes back for normal SSE parsing or returns the
 * fully-parsed JSON object so the adapter can convert it to a single StreamChunk.
 */

export interface SniffResult {
  /** SSE bytes read during sniffing — replay into the parse buffer. */
  prefix?: string;
  /** Complete parsed JSON object when the body was a non-streaming response. */
  parsed?: unknown;
}

/**
 * Sniffs the response body to determine whether it is an SSE frame sequence or a
 * single non-streaming JSON object, regardless of the Content-Type header.
 *
 * On the SSE path the sniffed bytes are returned as `prefix` for the caller to
 * replay into its line-parsing loop. On the JSON path all remaining chunks are
 * drained, the full payload is parsed, and the result is returned via `parsed`.
 */
export async function sniffStreamBody(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  decoder: TextDecoder
): Promise<SniffResult> {
  const { done, value } = await reader.read();
  if (done || !value || value.byteLength === 0) {
    return { prefix: '' };
  }

  const prefix = decoder.decode(value, { stream: true });

  // SSE frames start with `data:` (or comment lines `:`). Match anywhere in the
  // prefix because the first chunk may contain several complete frames.
  if (/^data:/m.test(prefix) || /^:\s?/m.test(prefix)) {
    return { prefix };
  }

  // The body is not SSE — it is most likely a complete non-streaming JSON response
  // that the upstream sent despite the stream request. Drain the rest of the body
  // so we have the full payload, then parse it.
  let fullText = prefix;
  while (true) {
    const next = await reader.read();
    if (next.done) break;
    fullText += decoder.decode(next.value, { stream: true });
  }

  try {
    const parsed = JSON.parse(fullText);
    if (parsed && typeof parsed === 'object') {
      return { parsed };
    }
  } catch {
    // Neither SSE nor valid JSON — let the caller's existing parser handle it.
  }

  return { prefix };
}
