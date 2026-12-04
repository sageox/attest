/**
 * Session resources facade (ADR-002): executor factories reach the shared
 * browser and subprocess runner only through `resources.require(name)`.
 */

// Brand-only: methods here would commit daemon internals to the public
// contract (ADR-002).
export interface BrowserResource {
  readonly kind: "browser";
}

export interface SubprocessResource {
  readonly kind: "subprocess";
}

export interface SessionResourceMap {
  browser: BrowserResource;
  subprocess: SubprocessResource;
}

export type SessionResourceName = keyof SessionResourceMap;

export interface SessionResources {
  require<N extends SessionResourceName>(name: N): SessionResourceMap[N];
  /**
   * The session's approved env bindings (name to value). Resolve `{ fromEnv }`
   * config references here, never from the host `process.env`: the host env
   * can lack an approved binding, and an undeclared host var would escape the
   * session's secret-redaction set.
   */
  readonly env: Readonly<Record<string, string>>;
  /**
   * The secret values among {@link env}. Text an executor sends off the
   * session (to a model provider) masks only these; masking plain config
   * there would rewrite the text being judged. Absent means unclassified:
   * treat every env value as secret.
   */
  secretValues?: readonly string[];
}

/** Thrown when a factory requires a resource the session did not create. */
export class MissingSessionResourceError extends Error {
  readonly resource: SessionResourceName;

  constructor(resource: SessionResourceName) {
    super(
      `session resource "${resource}" is not available in this session; executor factories may only borrow resources the session created`,
    );
    this.name = "MissingSessionResourceError";
    this.resource = resource;
  }
}

/** Accepts a partial map so test fakes can model a session that created only
 *  some resources. */
export function createFixedSessionResources(
  resources: Partial<SessionResourceMap>,
  env: Record<string, string> = {},
  /** Omitted: the env is unclassified, and consumers treat every value as secret. */
  secretValues?: readonly string[],
): SessionResources {
  return {
    require<N extends SessionResourceName>(name: N): SessionResourceMap[N] {
      const resource = resources[name];
      if (resource === undefined) throw new MissingSessionResourceError(name);
      return resource;
    },
    env,
    ...(secretValues !== undefined ? { secretValues } : {}),
  };
}
