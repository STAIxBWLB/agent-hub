/** A hub guard proved this request was refused before any task or board effect (screen telemetry is allowed). Never wrap arbitrary failures in this type. */
export class PreEffectToolRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PreEffectToolRefusal";
  }
}

/**
 * #2002 S1, #1409: a failure the hub itself worded after its effect may already exist (a managed commit or push it made). The message is
 * hub-authored, so a hub receipt may show it to the peer; a generic subprocess or storage error may not, because its text can carry stderr.
 */
export class PostEffectFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PostEffectFailure";
  }
}
