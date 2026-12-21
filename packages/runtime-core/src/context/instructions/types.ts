/** Only the built-in policy and the Turn's calendar date enter recovery storage. */
export interface TurnInstructionSnapshot {
  readonly policy: string;
  readonly temporalEnvironment: string;
}
