// Test-side stand-in for the phone (K6): the real client keeps the server-issued device token from the entry
// reply (localStorage) and sends it on every start. This wrapper does the same for unit tests, so a test that
// does not care about devices behaves like the real phone, while a test that passes its own options to
// startSession (e.g. `{}` for "no token", or a forged token) is left exactly as written.
export function withDeviceTokens(game) {
  const tokens = new Map(); // entryId -> deviceToken
  const remember = (res) => {
    const id = res?.body?.entry?.id;
    if (id && res.body.deviceToken) tokens.set(id, res.body.deviceToken);
    return res;
  };
  return new Proxy(game, {
    get(target, prop) {
      if (prop === 'createEntry') {
        return async (input) => remember(await target.createEntry(input));
      }
      if (prop === 'startSession') {
        return (entryId, mode, ...rest) =>
          rest.length > 0
            ? target.startSession(entryId, mode, ...rest)
            : target.startSession(entryId, mode, { deviceToken: tokens.get(entryId) });
      }
      const v = target[prop];
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
}
