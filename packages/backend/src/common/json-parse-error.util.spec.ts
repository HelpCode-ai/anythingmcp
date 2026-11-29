import { jsonParseErrorKind } from './json-parse-error.util';

const kindOf = (input: string): string => {
  try {
    JSON.parse(input);
  } catch (e) {
    return jsonParseErrorKind(e);
  }
  throw new Error('parsed');
};

describe('jsonParseErrorKind', () => {
  it('never repeats any part of the input', () => {
    for (const input of [
      'sk_live_abcdef123456',
      '{"key": sk_live_abcdef123456}',
      '   <?xml version="1.0"?><password>hunter2hunter2</password>',
      '{"a": 1} trailing-secret',
      '{"pw": "line\nbreak-secret"}',
    ]) {
      const kind = kindOf(input);
      expect(kind).not.toMatch(/sk_live|hunter2|secret|xml/);
    }
  });

  it('keeps the kind of error', () => {
    expect(kindOf('{"a": ')).toBe('it ends too early');
    expect(kindOf('')).toBe('it ends too early');
    expect(kindOf('{"a": "abc')).toBe('a string is not closed');
    expect(kindOf('{"a": 1')).toBe('a comma or closing bracket is missing');
    expect(kindOf('[1 2]')).toBe('a comma or closing bracket is missing');
    expect(kindOf('{"a" 1}')).toBe('a colon after a property name is missing');
    expect(kindOf('{"a": 1} x')).toBe('there is text after the JSON value');
    expect(kindOf("{'a': 1}")).toBe('a property name is missing or not in double quotes');
    expect(kindOf('{"a": "x\ny"}')).toBe('a string holds an unescaped control character');
    expect(kindOf('nope')).toBe('it is not valid JSON');
  });

  it('accepts anything thrown', () => {
    expect(jsonParseErrorKind('boom')).toBe('it is not valid JSON');
    expect(jsonParseErrorKind(undefined)).toBe('it is not valid JSON');
  });
});
