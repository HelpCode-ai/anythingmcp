/**
 * Pure helpers for the response-mapping part of the tool editor: editor
 * state <-> ResponseTransform. Kept free of React and next-intl so they can
 * be tested outside the browser.
 */
import type { ResponseTransform } from '../../lib/api';

export interface ResponseMappingState {
  mode: 'off' | 'select' | 'jmespath';
  /** JSON text of the `select` template (mode: select). */
  selectJson: string;
  /** One path per line (mode: select). */
  excludeText: string;
  /** JMESPath expression (mode: jmespath). */
  expression: string;
  fallbackToRaw: boolean;
  maxBytes: number;
}

export const EMPTY_MAPPING_STATE: ResponseMappingState = {
  mode: 'off',
  selectJson: '',
  excludeText: '',
  expression: '',
  fallbackToRaw: true,
  maxBytes: 0,
};

export function parseTransformToState(
  transform: ResponseTransform | null | undefined,
): ResponseMappingState {
  if (!transform) return EMPTY_MAPPING_STATE;
  const mode: ResponseMappingState['mode'] =
    transform.mode === 'off'
      ? 'off'
      : transform.mode === 'jmespath' || (!transform.mode && transform.expression)
        ? 'jmespath'
        : 'select';
  return {
    mode,
    selectJson: transform.select ? JSON.stringify(transform.select, null, 2) : '',
    excludeText: (transform.exclude ?? []).join('\n'),
    expression: transform.expression ?? '',
    fallbackToRaw: transform.fallbackToRaw !== false,
    maxBytes: typeof transform.maxBytes === 'number' ? transform.maxBytes : 0,
  };
}

/** Returns null when the mapping is off or empty (⇒ raw response is returned). */
export function stateToTransform(state: ResponseMappingState): ResponseTransform | null {
  if (state.mode === 'off') return null;

  const exclude = state.excludeText
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

  const transform: ResponseTransform = { mode: state.mode };

  if (state.mode === 'jmespath') {
    if (!state.expression.trim()) return null;
    transform.expression = state.expression.trim();
  } else {
    const select = safeParseObject(state.selectJson);
    if (select) transform.select = select;
    if (exclude.length > 0) transform.exclude = exclude;
    if (!transform.select && !transform.exclude) return null;
  }

  if (!state.fallbackToRaw) transform.fallbackToRaw = false;
  if (state.maxBytes > 0) transform.maxBytes = state.maxBytes;
  return transform;
}

function safeParseObject(raw: string): Record<string, unknown> | null {
  if (!raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** True when the operator typed something that doesn't parse yet. */
export function mappingStateInvalid(state: ResponseMappingState): boolean {
  return state.mode === 'select' && !!state.selectJson.trim() && !safeParseObject(state.selectJson);
}
