import type { z } from 'zod';
import type { ToolAnnotations } from './tool-annotations';

/** What planning derives from one tool's definition, before any per-caller part. */
export interface PreparedToolSchema {
  /** Input shape; callers copy it before adding per-caller fields. */
  shape: Record<string, z.ZodType>;
  /** Permissive output shape, or null when the tool has no object output schema. */
  outShape: Record<string, z.ZodType> | null;
  annotations: ToolAnnotations;
}

interface Entry {
  inputs: readonly unknown[];
  value: PreparedToolSchema;
}

/**
 * Keeps the schemas prepared for a tool between requests, in this process.
 *
 * A stateless MCP request plans the server's whole tool set, and for every
 * tool it turns the JSON Schema into a Zod shape and derives the annotations.
 * A workspace with more than 1,000 tools spent about 40 ms on that for every
 * request, including each `tools/call`, and its bursts kept one MCP process
 * busy. The result depends only on the tool's definition, so it is computed
 * once and reused.
 *
 * An entry is reused only while every input it was built from is the same
 * object as before: the registry replaces a tool's object when the tool or
 * its connector changes, so an edit is picked up on the next request.
 *
 * Least recently used entries go first once `capacity` is passed; one entry
 * holds about 13 KB, so the default bounds the cache near 65 MB per process.
 */
export class ToolSchemaCache {
  private readonly entries = new Map<string, Entry>();

  constructor(private readonly capacity = 5000) {}

  get size(): number {
    return this.entries.size;
  }

  get(key: string, inputs: readonly unknown[], build: () => PreparedToolSchema): PreparedToolSchema {
    const hit = this.entries.get(key);
    if (hit && sameInputs(hit.inputs, inputs)) {
      // Map keeps insertion order: move the entry to the most recent end.
      this.entries.delete(key);
      this.entries.set(key, hit);
      return hit.value;
    }
    const value = build();
    this.entries.delete(key);
    this.entries.set(key, { inputs, value });
    if (this.entries.size > this.capacity) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    return value;
  }
}

function sameInputs(a: readonly unknown[], b: readonly unknown[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
