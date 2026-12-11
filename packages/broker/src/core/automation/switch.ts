// Automation (chains, triggers, automatic runs, custom agents) is built in the core but kept hidden: it starts paid work with no person present, so it is off until the owner of the install switches it on.
//
// The switch is not a stored setting that a route, an assistant's tool or a script token can change. The install reads it once, when `rovara up` starts (the owner's own act: an option or the
// environment of the process that runs it), and hands the core this seam. Off, nothing in this folder runs: no schedule is subscribed, no hook is answered, no route or page is mounted, and the
// commands answer as they did before the feature existed. A hosted product fills the same seam from its own deployment's flag.

/** Whether automation is on for this install. Read on every use, so a product whose flag can change does not need a restart. */
export interface AutomationSwitch {
  enabled(): boolean | Promise<boolean>;
}

/** True only when the switch says on. A switch that throws is off: a doubt never starts paid work. */
export async function automationIsOn(automation: AutomationSwitch | undefined): Promise<boolean> {
  if (automation === undefined) return false;
  try {
    return (await automation.enabled()) === true;
  } catch {
    return false;
  }
}
