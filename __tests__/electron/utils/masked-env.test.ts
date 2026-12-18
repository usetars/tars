import { describe, it, expect } from 'vitest';
import { maskEnv, unmaskEnv } from '../../../electron/utils/masked-env';
import { SECRET_MASK } from '../../../electron/services/settings-secrets';

/**
 * An env as the window sees it (masked) and as a save writes it (the Audit's I1 and M1 on #962, and P1: no secret comes
 * back to the window in clear, and none is lost or corrupted by coming back masked). Written before the code. The ways
 * it can fail:
 *  U1. A non-empty value goes out in clear, whatever its type (a number written by hand in the JSON).
 *  U2. An empty value is masked: the form would show a value where there is none. A key is hidden.
 *  U3. The mask sent back is written, instead of the value saved under that key, of any type (the Audit's M1: a number
 *      masked going out was refused coming back).
 *  U4. The mask sent for a key with nothing saved is written, or another key's value goes there: refused, naming it.
 *  U5. (I1) A mask the user edited in part (seven dots, the mask and more) is written as the value: refused, naming it.
 *  U6. Over-correction: a typed value, a cleared one, or a key taken away is not as sent; a value with one bullet in it
 *      (a password may have one) is refused.
 *  U7. An env that is not an object (null, a list) throws, or is answered as one.
 */

describe('maskEnv', () => {
  it('U1, U2. masks every non-empty value, any type; leaves an empty one and every key', () => {
    expect(maskEnv({ A: 'sk-1', B: '', C: 42, D: true })).toEqual({ A: SECRET_MASK, B: '', C: SECRET_MASK, D: SECRET_MASK });
  });
  it('U7. anything but an object is an empty env', () => {
    for (const odd of [null, undefined, 'x', ['a']]) expect(maskEnv(odd)).toEqual({});
  });
});

describe('unmaskEnv', () => {
  const stored = { API_KEY: 'sk-live', PORT: 8080, EMPTY: '' };

  it('U3. a mask sent back is the value saved under its key, any type', () => {
    expect(unmaskEnv({ API_KEY: SECRET_MASK, PORT: SECRET_MASK }, stored)).toEqual({ env: { API_KEY: 'sk-live', PORT: 8080 } });
  });

  it('U4. a mask for a key with nothing saved is refused, naming it', () => {
    const answer = unmaskEnv({ API_TOKEN: SECRET_MASK, EMPTY: SECRET_MASK }, stored);
    expect(answer).toHaveProperty('error');
    expect((answer as { error: string }).error).toMatch(/API_TOKEN, EMPTY/);
    expect(unmaskEnv({ API_KEY: SECRET_MASK }, undefined)).toHaveProperty('error');
  });

  it('U5. a mask edited in part is refused, naming the key', () => {
    for (const edited of [SECRET_MASK.slice(1), `${SECRET_MASK}abc`, `x${SECRET_MASK}`, '\u2022\u2022']) {
      const answer = unmaskEnv({ API_KEY: edited }, stored);
      expect((answer as { error?: string }).error, JSON.stringify(edited)).toMatch(/API_KEY/);
    }
  });

  it('U6. a typed value, a cleared one and a key taken away are as sent; one bullet is a character like another', () => {
    expect(unmaskEnv({ API_KEY: 'sk-new', EMPTY: '', NOTE: 'a\u2022b' }, stored)).toEqual({ env: { API_KEY: 'sk-new', EMPTY: '', NOTE: 'a\u2022b' } });
  });

  it('U7. an env that is not an object is an empty one', () => {
    expect(unmaskEnv(null, stored)).toEqual({ env: {} });
  });
});
