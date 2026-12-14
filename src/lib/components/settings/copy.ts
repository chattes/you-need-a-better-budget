// Words in the AI and Server settings tabs. Written for a 6th grader: short words, short sentences.
// {name} marks a value that the page fills in. The readability test fills each one with a sample word.

export const AI_COPY = {
  intro: 'AI features are optional. They stay off until you add a key.',
  statusOn: 'AI is on. Key saved, ends in ••••{last4}.',
  statusUnreadable: 'Your saved AI key cannot be read. The secret changed. Enter the key again.',
  statusOff: 'AI is off. No key saved.',
  providerLabel: 'Provider',
  baseUrlLabel: 'Base URL',
  baseUrlHint:
    'For OpenRouter, use https://openrouter.ai/api/v1. For a model on this computer, use http://localhost:11434/v1.',
  modelLabel: 'Model',
  modelHintAnthropic: 'Example: claude-haiku-5-5',
  modelHintOther: 'Example: openai/gpt-4o-mini',
  keyLabel: 'API key',
  keyHintUnreadable: 'Enter the key again. The saved key cannot be read.',
  keyHintDefault: 'Paste it once. It is not shown again.',
  save: 'Save',
  testConnection: 'Test connection',
  removeKey: 'Remove key',
  saved: 'Saved.',
  connectionWorks: 'The test worked. The AI replied in {ms} ms.',
  keyRemoved: 'Key removed. AI features are off.',
  serverUnreachable: 'The server cannot be reached. Check that the server is running.',
  somethingWrong: 'Something went wrong. Try again.',
  privacyTitle: 'Your AI key',
  privacyTest: 'Test connection sends one short message to the AI company you picked. It does this only when you press the button.',
  privacyChat:
    'Chat sends your question to that AI company. It also sends some budget numbers and payee names, only for the question you asked. Statement import sends payee names. For PDF statements, it sends the text of each page.',
  privacySummary:
    'The dashboard summary sends category names, goal names and money totals to that AI company. It does not send payee names, notes or account names. It sends them only when a new summary is written.',
  privacyKey:
    'Your key is saved on your server, in scrambled (encrypted) form. To keep the scrambling secret apart from your data, set APP_SECRET on the server (a secret word you choose). The app never shows your full key again. You can delete it at any time, and the AI features turn off.',
  privacyNoKey: 'Without a key, the budget, CSV import, and rules still work. Nothing is sent to an AI company.'
} as const;

export const SERVER_COPY = {
  intro:
    'Your budget is kept in this browser and on your server. Sync sends and gets changes both ways. If both sides changed the same item, the newer change is kept.',
  server: 'Server',
  connected: 'Connected',
  notReachable: 'Not reachable',
  checking: 'Checking…',
  lastSynced: 'Last synced',
  never: 'Never',
  notSentYet: 'Waiting to send',
  changeWord: 'change',
  changesWord: 'changes',
  samplePaused: 'Sync is paused while sample data is loaded.',
  syncNow: 'Sync now',
  checkServer: 'Check server',
  sampleFirst: 'Sample data is loaded. Clear it first, then sync.',
  offline: 'The server is not reachable. You are working offline.',
  syncFailed: 'Sync failed. Try again.',
  syncDone: 'Sync done. Got {pulled} changes. {pushed} changes sent.',
  changedElsewhere: 'Changed on another device ({entity}, {id}…). We kept the server version.',
  notSaved: '{count} changes could not be saved. Reason: {reasons}',
  retry: 'Retry',
  dropped: 'One {entity} change was dropped after 5 tries. Reason: {reason}'
} as const;

/** Fills {name} marks in a template. A missing value becomes an empty string. */
export function fill(template: string, values: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (_, key: string) => String(values[key] ?? ''));
}
