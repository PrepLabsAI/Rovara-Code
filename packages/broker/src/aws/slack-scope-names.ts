// What each bot scope Rovara asks of a Slack workspace lets it do, in words a person reads (the company's Slack connection says "missing" with these). Nothing here comes from Slack or a person.
export const SLACK_SCOPE_NAMES: Readonly<Record<string, string>> = {
  "app_mentions:read": "See messages that mention Rovara",
  "canvases:write": "Write plans to Slack canvases",
  "channels:history": "Read messages in public channels Rovara is in",
  "channels:join": "Join public channels",
  "channels:read": "See public channels",
  "chat:write": "Post messages",
  "commands": "Use the /rovara command",
  "files:read": "Read files shared with Rovara",
  "groups:history": "Read messages in private channels Rovara is in",
  "groups:read": "See private channels Rovara is in",
  "im:history": "Read direct messages to Rovara",
  "im:write": "Send direct messages",
  "reactions:write": "Add the eyes reaction to messages it has seen",
  "users:read": "See who is in the workspace",
  "users:read.email": "Match people by email address",
};

/** A scope's name as a person reads it; a scope with no entry is shown as Slack names it. */
export const slackScopeName = (scope: string): string => SLACK_SCOPE_NAMES[scope] ?? scope;
