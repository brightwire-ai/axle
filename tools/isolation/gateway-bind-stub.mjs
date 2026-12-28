/**
 * Replaces the native in-process gateway bind for this fixture process only.
 * The memory filter asks the gateway for spawned-session keys when
 * tools.sessions.visibility is "all". That call must not reach a live gateway.
 */
globalThis.__axleFixtureGatewayStubLoaded = true;

export function bindAgentToolGatewayRequest() {
  const count = Number(globalThis.__axleFixtureGatewayBinds ?? 0) + 1;
  globalThis.__axleFixtureGatewayBinds = count;
  return async () => {
    const error = new Error('fixture-refused-gateway');
    error.code = 'FIXTURE_NO_GATEWAY';
    throw error;
  };
}
