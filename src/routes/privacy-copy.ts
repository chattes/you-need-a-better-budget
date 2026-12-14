// Privacy page text for the AI features. Written for a 6th grader: short sentences, plain words.
export const PRIVACY_AI_PARAGRAPHS = [
  'AI features are optional. They stay off until you add your own key in Settings > AI.',
  'The connection test sends one short message.',
  'Chat sends your question to the AI company you picked. It also sends some budget numbers and payee names. It sends them only for the question you asked.',
  'The dashboard summary sends category names, goal names and money totals to that AI company. It does not send payee names, notes or account names. It sends them only when a new summary is written.',
  'Statement import sends payee names. For PDF statements, it sends the text of each page.',
  'Your key is saved on your server, in scrambled (encrypted) form. To keep the scrambling secret apart from your data, set APP_SECRET on the server (a secret word you choose). You can delete the key at any time.'
] as const;
