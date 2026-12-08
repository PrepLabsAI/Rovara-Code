// The Bedrock model-id patterns the key store checks a company's models against, and the gateway's transports check each call against.
// One definition: bedrock-converse.ts and bedrock-transport.ts in the gateway import them from here.
/** A non-Claude Bedrock model or system inference profile id (`<provider>.<model>` or `<geo>.<provider>.<model>`). */
export const BEDROCK_CONVERSE_ID = /^(?!global\.)(?!(?:(?:us|eu|apac|jp|au|ca)\.)?anthropic\.)(?:(?:us|eu|apac|jp|au|ca)\.)?[a-z][a-z0-9-]{1,30}\.[a-z0-9][a-z0-9.:-]{0,100}$/u;
/** A Bedrock Claude model or system inference profile id: `anthropic.<model>`, `<geo>.anthropic.<model>` or `global.anthropic.<model>` (only a BYO connection that allows global routing names one), optional `:<n>`. */
export const BEDROCK_CLAUDE_ID = /^(?:[a-z]{2,4}\.|global\.)?anthropic\.claude-[a-z0-9-]{1,80}(?::\d{1,3})?$/u;
/**
 * A non-Claude `global.` system inference profile (`global.amazon.ergo-1.0`). Only a company's OWN Bedrock connection that allows global routing may name one (bedrock-byo.ts); Rovara's own Bedrock account never does,
 * so BEDROCK_CONVERSE_ID above still refuses it and the transports accept it only when their option says so.
 */
export const BEDROCK_GLOBAL_CONVERSE_ID = /^global\.(?!anthropic\.)[a-z][a-z0-9-]{1,30}\.[a-z0-9][a-z0-9.:-]{0,100}$/u;
