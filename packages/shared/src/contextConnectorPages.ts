/**
 * Each connector's own page on claude.ai, as linked from claude.com/connectors, so nobody has to
 * search for it. Only the Connect panel opens them: Context names an app and never sees its page.
 */
const CLAUDE_PAGES = {
  gmail: "https://claude.ai/directory/2701e52f-b826-4aaf-8b25-11f2a97c98b0",
  google_calendar: "https://claude.ai/directory/2a838eaa-f7b4-4bc2-bd47-c326f3c813c5",
  microsoft_365: "https://claude.ai/directory/ce0c9cda-5ea5-44c5-9cf2-40810dfa6582",
  slack: "https://claude.ai/directory/597f662f-36de-437e-836e-5a81013cbfbe",
} as const;

interface ContextApp {
  readonly name: string;
  readonly connector: string;
  readonly page: string;
  readonly also?: ReadonlyArray<string>;
}

/** The apps setup asks for, by the names people use and the connector each one comes from. */
const CLAUDE_APPS: ReadonlyArray<ContextApp> = [
  { name: "Gmail", connector: "Gmail", page: CLAUDE_PAGES.gmail },
  { name: "Google Calendar", connector: "Google Calendar", page: CLAUDE_PAGES.google_calendar },
  {
    name: "Outlook",
    connector: "Microsoft 365",
    page: CLAUDE_PAGES.microsoft_365,
    also: [
      "Outlook Email",
      "Microsoft Outlook",
      "Microsoft Outlook Email",
      "Outlook Calendar",
      "Microsoft Outlook Calendar",
      "Microsoft 365",
      "SharePoint",
      "OneDrive",
    ],
  },
  {
    name: "Teams",
    connector: "Microsoft 365",
    page: CLAUDE_PAGES.microsoft_365,
    also: ["Microsoft Teams"],
  },
  { name: "Slack", connector: "Slack", page: CLAUDE_PAGES.slack },
];

/**
 * ChatGPT's own apps, from Codex's `app/list`. Each page ends in the id Codex reports the app by.
 * Slack isn't on ChatGPT's list, Teams is omitted until Codex has write-guards and send-card
 * support, and Outlook's mail and calendar are apps of their own.
 */
const CHATGPT = {
  gmail: {
    name: "Gmail",
    connector: "Gmail",
    page: "https://chatgpt.com/apps/gmail/connector_2128aebfecb84f64a069897515042a44",
  },
  google_calendar: {
    name: "Google Calendar",
    connector: "Google Calendar",
    page: "https://chatgpt.com/apps/google-calendar/connector_947e0d954944416db111db556030eea6",
  },
  outlook: {
    name: "Outlook",
    connector: "Microsoft Outlook Email",
    page: "https://chatgpt.com/apps/microsoft-outlook-email/connector_4aaab2856305417b993eca9a216aaf6e",
    also: ["Outlook Email", "Microsoft Outlook", "Microsoft Outlook Email"],
  },
  outlook_calendar: {
    name: "Outlook Calendar",
    connector: "Microsoft Outlook Calendar",
    page: "https://chatgpt.com/apps/microsoft-outlook-calendar/connector_e6a7394682e24467ac68c60696f275a4",
    also: ["Microsoft Outlook Calendar"],
  },
} satisfies Record<string, ContextApp>;

const APPS: Record<"claude" | "chatgpt", ReadonlyArray<ContextApp>> = {
  claude: CLAUDE_APPS,
  chatgpt: Object.values(CHATGPT),
};
export type ContextAppService = keyof typeof APPS;

const goesBy = (name: string) => {
  const wanted = name.trim().toLowerCase();
  return (app: ContextApp) =>
    [app.name, ...(app.also ?? [])].some((known) => known.toLowerCase() === wanted);
};

/** The apps this service can connect that go by any of these names. Others are left out. */
export const findContextApps = (names: ReadonlyArray<string>, service: ContextAppService) => {
  const matches = names.map(goesBy);
  return APPS[service].filter((app) => matches.some((match) => match(app)));
};

export interface ResolvedContextAppOffer extends ContextApp {
  readonly availableOnService: boolean;
  readonly requiredService: ContextAppService;
}

/**
 * Resolves offered app names for display on `service`, falling back to the other service so
 * historical offers stay visible if the user switches providers later.
 */
export const resolveContextAppOffers = (
  names: ReadonlyArray<string>,
  service: ContextAppService,
): ReadonlyArray<ResolvedContextAppOffer> => {
  const other: ContextAppService = service === "claude" ? "chatgpt" : "claude";
  const seen = new Set<string>();
  const resolved: ResolvedContextAppOffer[] = [];
  for (const name of names) {
    const match = goesBy(name);
    const currentApp = APPS[service].find(match);
    if (currentApp !== undefined) {
      if (!seen.has(currentApp.name)) {
        seen.add(currentApp.name);
        resolved.push({ ...currentApp, availableOnService: true, requiredService: service });
      }
      continue;
    }
    const otherApp = APPS[other].find(match);
    if (otherApp !== undefined && !seen.has(otherApp.name)) {
      seen.add(otherApp.name);
      resolved.push({ ...otherApp, availableOnService: false, requiredService: other });
    }
  }
  return resolved;
};

/** Whether either service can connect an app that goes by this name. */
export const isContextApp = (name: string) =>
  Object.values(APPS).some((apps) => apps.some(goesBy(name)));

/** What this ChatGPT app is called here, by the id Codex reports it under. */
export const chatGptConnectorName = (id: string) =>
  APPS.chatgpt.find((app) => app.page.endsWith(`/${id}`))?.connector;

/** The apps setup offers, by the service that connects them. ChatGPT omits Slack and Teams. */
export const CONTEXT_SETUP_APPS = {
  claude: {
    gmail: { connector: "Gmail", page: CLAUDE_PAGES.gmail },
    outlook: { connector: "Microsoft 365", page: CLAUDE_PAGES.microsoft_365 },
    google_calendar: { connector: "Google Calendar", page: CLAUDE_PAGES.google_calendar },
    slack: { connector: "Slack", page: CLAUDE_PAGES.slack },
    teams: { connector: "Microsoft 365", page: CLAUDE_PAGES.microsoft_365 },
  },
  chatgpt: CHATGPT,
};
