export interface MemoryDatum {
  id: string;
  category: string;
  confidence: number;
  content: string;
}

export interface ActivatedSkillInstruction {
  name: string;
  body: string;
}

/** A skill advertised to the model in `<available_skills>`. The renderer owns
 * the markup; a contributor only supplies the structured name/description, so it
 * can never inject raw system instructions through this channel. */
export interface SkillListing {
  name: string;
  description: string;
}

/** Only the built-in policy and the Turn's calendar date enter recovery storage. */
export interface TurnInstructionSnapshot {
  readonly policy: string;
  readonly temporalEnvironment: string;
}
