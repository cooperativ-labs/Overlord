import {
  type CodecSpec,
  normalizeNativeEvent
} from '@overlord/core/service/agent-session/pure/codec';
import type { NormalizedEvent } from '@overlord/core/service/agent-session/pure/envelope';

import { readBoundedUtf8File, readBoundedUtf8FromDescriptor } from '../local-file-storage.js';

/** Hard ceiling on the payload we will read from stdin. */
export const MAX_AGENT_SESSION_PAYLOAD_BYTES = 1024 * 1024;

/**
 * Read the native payload without ever holding an unbounded string.
 *
 * Streaming from stdin rather than argv is a security property (argv is world-readable in `ps`)
 * and a correctness one (argv has a size limit and mangles NUL bytes). The size ceiling is here
 * because the payload is untrusted input from a process we do not control.
 */
export function readBoundedStdin(
  maxBytes = MAX_AGENT_SESSION_PAYLOAD_BYTES,
  fileDescriptor = 0
): string | null {
  const raw = readBoundedUtf8FromDescriptor(fileDescriptor, maxBytes);
  return raw ? raw : null;
}

/**
 * Read a native payload from the declared runtime flag.
 *
 * Callback hooks stream on stdin (`-`). File and stdin reads share the same byte ceiling.
 */
export function readBoundedPayloadFile(payloadFile: string | null | undefined): string | null {
  if (!payloadFile || payloadFile === '-') return readBoundedStdin();
  const raw = readBoundedUtf8File(payloadFile, MAX_AGENT_SESSION_PAYLOAD_BYTES);
  return raw ? raw : null;
}

/**
 * Parse a native payload, tolerating everything.
 *
 * A malformed payload is dropped after no diagnostic at all. It is tempting to log the payload
 * that failed to parse — that is precisely the raw native content §9 forbids persisting, and a
 * parse failure is not a good enough reason to make an exception on the one path where the
 * content is most likely to be something unexpected.
 */
export function parseNativePayload(raw: string | null): unknown {
  if (raw === null) return null;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

/**
 * Normalize a native payload into an envelope using the adapter's compiled codec.
 *
 * Exported for the parity tests, which need to assert what the runtime produces without
 * standing up a backend.
 */
export function normalizeForAdapter({
  codec,
  payload,
  nativeEventName,
  now = new Date()
}: {
  codec: CodecSpec;
  payload: unknown;
  nativeEventName?: string | null;
  now?: Date;
}): NormalizedEvent | null {
  try {
    return normalizeNativeEvent({
      codec,
      payload,
      nativeEventName: nativeEventName ?? null,
      occurredAt: now.toISOString()
    });
  } catch {
    // A codec that throws produces no event rather than a malformed one. The alternative —
    // emitting a partial envelope — puts a card in a feed that says something we did not derive.
    return null;
  }
}
