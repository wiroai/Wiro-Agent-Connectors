// Microsoft 365: Outlook mail and calendar, OneDrive and SharePoint files, and
// Teams messages, through Microsoft Graph v1.0 (https://graph.microsoft.com)
// as the person who signed in with their work or school account.
//
// Credentials:
// - `access_token`: a Microsoft Graph access token with delegated permissions,
//   from an OAuth sign-in (Microsoft identity platform v2). It lasts about an
//   hour; the host refreshes it.
// - `mail`, `calendar`, `files`, `teams` (optional): the parts the person
//   chose when signing in, so a mailbox can be connected without Teams. Each
//   part asks for its own permissions and covers its own tools (see PARTS in
//   graph.ts); without any of the four, every part is on and the token's
//   permissions decide.
//
// Microsoft has servers of its own for AI agents (Work IQ, over MCP). They
// need an administrator to set them up in each company, and usage-based billing
// or Copilot licences, so this connector uses Microsoft Graph itself, the API
// of the services a company already has.

import { defineConnector } from '../../core/index.js';
import { calendarTools } from './calendar.js';
import { fileTools } from './files.js';
import { compact, errorDetails, graph, graphPath, GRAPH_ORIGIN, LABEL, PARTS, partsOf, queryText } from './graph.js';
import { mailTools } from './mail.js';
import { teamsTools } from './teams.js';

const connector = defineConnector({
  vendor: 'microsoft-365',
  label: LABEL,
  origins: [GRAPH_ORIGIN],
  credentials: ['access_token', ...Object.keys(PARTS)],
  requiredCredentials: [['access_token']],
  credentialLabels: {
    access_token: 'Microsoft 365 access token',
    mail: 'Microsoft 365 mail access',
    calendar: 'Microsoft 365 calendar access',
    files: 'Microsoft 365 file access',
    teams: 'Microsoft 365 Teams access',
  },
  authHeaders: (credentials) => ({ authorization: `Bearer ${credentials['access_token']}` }),
  errorDetails,
  tools: [
    {
      name: 'get_profile',
      kind: 'read',
      title: 'Get the connected Microsoft 365 account',
      description: 'Returns the connected work or school account: its name, mail address and job title, and what the connection covers (mail, calendar, files, Teams).',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      async run(_args: Record<string, never>, h) {
        const { data } = await graph(h, { path: `${graphPath('me')}?${queryText({ $select: 'id,displayName,mail,userPrincipalName,jobTitle' })}` });
        const parts = partsOf(h.credentials);
        return compact({
          id: data?.id,
          displayName: data?.displayName,
          mail: data?.mail ?? data?.userPrincipalName,
          jobTitle: data?.jobTitle,
          covers: [
            parts.mail && 'Outlook mail',
            parts.calendar && 'Outlook calendar',
            parts.files && (parts.files === 'all' ? 'OneDrive and SharePoint files' : 'files in the person\'s own OneDrive'),
            parts.teams && (parts.teams === 'all' ? 'Teams chats and channels' : 'Teams chats'),
          ].filter(Boolean),
        });
      },
    },
    ...mailTools,
    ...calendarTools,
    ...fileTools,
    ...teamsTools,
  ],
});

export = connector;
