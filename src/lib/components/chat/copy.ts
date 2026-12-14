// Words in the chat screen. Written for a 6th grader: short words, short sentences.

export const COPY = {
  pageTitle: 'Ask about your budget',
  pageIntro:
    'Type a question in plain words. The AI reads your budget and answers. It cannot change anything.',
  newChat: 'New chat',
  chatsTitle: 'Your chats',
  noChats: 'No chats yet.',
  emptyTitle: 'Ask me about your money',
  emptyText: 'Pick a question below, or type your own.',
  starters: [
    'Where did my money go this month?',
    'Can I afford $200 for shoes?',
    'Why is my Remaining low?',
    'How are my goals doing?',
    'What is my net worth?'
  ],
  inputLabel: 'Your question',
  inputPlaceholder: 'Type your question',
  inputHint: 'Press Enter to send. Press Shift and Enter for a new line.',
  send: 'Send',
  stop: 'Stop',
  typing: 'Thinking…',
  you: 'You',
  helper: 'AI helper',
  stopped: 'You stopped this answer.',
  aiMissingTitle: 'Chat needs an AI key',
  aiMissingText: 'Add your own AI key in Settings > AI. Then come back here.',
  aiMissingLink: 'Open Settings > AI',
  tooLong: 'Your question is too long. Keep it under 2,000 characters.',
  emptyQuestion: 'Type a question first.',
  busy: 'One answer is still coming. Wait for it to finish.',
  full: 'This chat is full. Start a new chat to keep asking.',
  capReached: "You have used today's AI limit. Try again tomorrow.",
  retry: 'Try again',
  deleteChat: 'Delete chat',
  deleteConfirm: 'Delete this chat? You cannot get it back.',
  menu: 'Chats',
  hideChats: 'Hide chats',
  networkError: 'Could not reach the server. Check that it is running.',
  genericError: 'Something went wrong. Please try again.',
  toolLabels: {
    get_summary: 'Looking at your month…',
    spending_by_category: 'Looking at your spending…',
    list_transactions: 'Looking at your transactions…',
    budget_status: 'Looking at your budget…',
    goals_progress: 'Checking your goals…',
    net_worth: 'Checking your net worth…',
    can_i_afford: 'Checking that purchase…',
    explain_remaining: 'Working out your Remaining…'
  } as Record<string, string>,
  toolFallback: 'Looking at your budget…'
} as const;

/** Friendly label for a tool name. Unknown names get the general label. */
export function toolLabel(name: string): string {
  return COPY.toolLabels[name] ?? COPY.toolFallback;
}
