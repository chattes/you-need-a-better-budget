// Words in the dashboard summary card. Written for a 6th grader: short words, short sentences.
// {name} marks a value that the page fills in.
export const SUMMARY_COPY = {
  title: 'What is happening with my money',
  badgeAi: 'Written by your AI',
  badgeQuick: 'Quick summary. Add an AI key for a friendlier one.',
  badgeLoading: 'Quick summary. The AI text is loading.',
  updated: 'Updated {date}',
  stale: 'Your numbers changed. Press Refresh for a new summary.',
  refresh: 'Refresh',
  refreshing: 'Writing your summary…',
  noKey: 'Add an AI key in Settings to get a friendlier summary.',
  openSettings: 'Open Settings',
  sampleNote: 'Sample numbers are not sent to the AI.',
  otherMonth: 'The AI summary is for this month only. Go to this month to see it.',
  unreachable: 'The server cannot be reached. Your last summary is still here.',
  stopped: 'The summary stopped early. Try again.',
  failed: 'The summary could not be updated. Try again.'
} as const;
