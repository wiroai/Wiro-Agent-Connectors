# Microsoft 365

A person's [Microsoft 365](https://www.microsoft.com/en-us/microsoft-365) work or school account, through [Microsoft Graph v1.0](https://learn.microsoft.com/en-us/graph/overview): Outlook mail (find, read with attachments, draft, reply, send, file), the Outlook calendar (free times with colleagues, meetings with Teams links), files in OneDrive and SharePoint (find, read Word, Excel and PowerPoint files as text, download, upload) and Teams messages (read and search chats and channels, send). One connection is one person, and it can cover any of these four parts and leave the others out.

Microsoft has MCP servers of its own for Microsoft 365, [Work IQ](https://learn.microsoft.com/en-us/microsoft-365/copilot/extensibility/work-iq/). They need an administrator's setup in each company, and usage-based billing or Copilot licences. This connector uses Microsoft Graph itself, the API of the services a company already has.

| Connector | What it can do | Auth | Status |
| --- | --- | --- | --- |
| `microsoft-365` | [Microsoft 365](https://www.microsoft.com/en-us/microsoft-365) for one person: Outlook mail (find, read with attachments, draft, reply, send, file), free times with colleagues and meetings with Teams links, OneDrive and SharePoint files (Word, Excel and PowerPoint read as text, downloads, uploads), and Teams chats and channels (read, search, send). Each part can be left out | Microsoft OAuth access token | Available |

| Connector | Environment variables | Where to get them |
| --- | --- | --- |
| `microsoft-365` | `MICROSOFT_365_ACCESS_TOKEN`; optional `MICROSOFT_365_MAIL`, `MICROSOFT_365_CALENDAR`, `MICROSOFT_365_FILES`, `MICROSOFT_365_TEAMS` | A Microsoft Graph access token with the delegated permissions of the parts you use, from your own app in Microsoft Entra. See below. |

## Credentials

| Credential | Variable | Required | What it is |
| --- | --- | --- | --- |
| `access_token` | `MICROSOFT_365_ACCESS_TOKEN` | yes | A Microsoft Graph access token with delegated permissions, from the person's OAuth sign-in. |
| `mail` | `MICROSOFT_365_MAIL` | no | `on`: the connection covers Outlook mail. |
| `calendar` | `MICROSOFT_365_CALENDAR` | no | `on`: the connection covers the Outlook calendar. |
| `files` | `MICROSOFT_365_FILES` | no | `own`: the files in the person's own OneDrive. `all`: every file they can open in OneDrive and SharePoint. |
| `teams` | `MICROSOFT_365_TEAMS` | no | `chats`: their Teams chats. `all`: their chats and the channels of their teams. |

The last four name the parts the person chose when signing in, and a part left out stays out: its tools stop before anything is sent, even when the token would allow more, and it often does: Microsoft puts every permission the company has approved for the app into the token, not only those of this sign-in. With none of the four set, every part is on and the token's permissions decide.

### Permissions, part by part

Ask for the permissions of the parts you use and no others. All of them are delegated: the connector sees what the person sees, and nothing more.

| Part | Delegated permissions | Who agrees |
| --- | --- | --- |
| Every connection | `User.Read`, and `offline_access` for a host that refreshes the token | The person |
| `mail`: `on` | `Mail.ReadWrite`, `Mail.Send` | An administrator, in most companies |
| `calendar`: `on` | `Calendars.ReadWrite` | An administrator, in most companies |
| `files`: `own` | `Files.ReadWrite` | The person, or an administrator when the app is another company's and its publisher is not verified |
| `files`: `all` | `Files.ReadWrite.All` | An administrator, in most companies |
| `teams`: `chats` | `Chat.Read`, `ChatMessage.Send` | An administrator, in most companies |
| `teams`: `all` | those two, `Team.ReadBasic.All`, `Channel.ReadBasic.All`, `ChannelMessage.Read.All`, `ChannelMessage.Send` | An administrator, in every company |

Under the consent policy that Microsoft manages, people cannot agree to an app reading their mail, calendar, chats or SharePoint files by themselves: an administrator agrees once, for everyone in the company. Each company can set [a policy of its own](https://learn.microsoft.com/en-us/entra/identity/enterprise-apps/manage-app-consent-policies).

### Get a token, step by step

1. Sign in to the [Microsoft Entra admin center](https://entra.microsoft.com) and go to **Entra ID → App registrations → New registration** (older menus: **Identity → Applications → App registrations**). Give the app a name, pick the supported account types (your organization only, or any organization if people of other companies sign in too) and click **Register**.
2. Under **Manage → Authentication**, click **Add a platform**, choose **Web**, enter the redirect URI of the host that signs in with the app, and click **Configure**.
3. Under **API permissions**, click **Add a permission → Microsoft Graph → Delegated permissions**, tick the permissions of the parts you use from the table above, and click **Add permissions**. Then an administrator clicks **Grant admin consent**.
4. Under **Certificates & secrets → Client secrets**, click **New client secret** and copy its **Value**: it is shown only once. A secret lasts 24 months at most.
5. A host that signs in with your app gets the token itself, with the **Application (client) ID**, the **Directory (tenant) ID** and the secret. By hand, for a try: open [Graph Explorer](https://developer.microsoft.com/en-us/graph/graph-explorer), sign in, open your profile there, choose **Consent to permissions** and agree to the ones you need, and copy the token from the **Access token** tab.

A Microsoft Graph access token lasts about an hour, and the CLI does not refresh it.

### Revoke it

- The person: in [My Apps](https://myapps.microsoft.com), open the menu of the app's tile, choose **Manage your application** and revoke its permissions.
- An administrator, for the whole company: in the Microsoft Entra admin center, under **Entra ID → Enterprise apps → All applications**, open the app and, under **Properties**, click **Delete**; or take single permissions back under **Permissions**.

A token already given out keeps working until it expires, about an hour later.

## Tools

| Tool | Kind | What it does |
| --- | --- | --- |
| `get_profile` | read | The connected account's name, mail address and job title, and the parts the connection covers. A quick check that the sign-in works. |
| `list_mail_messages` | read | Messages, newest first, by folder, unread state, time or conversation, or by an Outlook search such as `from:alex subject:invoice`: sender, recipients, subject, time, a preview and whether each is read. |
| `get_mail_message` | read | One message: its body as text (or as HTML), without the mail quoted below it when asked, and its attachments with their ids. A long body comes in parts that join up (`content_offset`). |
| `get_mail_attachment` | read | An attachment's text (a Word, Excel or PowerPoint file, a text file, an attached message), or with `format: "file"` the file itself for the host. |
| `list_mail_folders` | read | The mail folders with their ids and their numbers of messages and unread ones, and the folders inside one. |
| `create_mail_draft` | create | Saves a new mail or a reply that quotes the original as a draft, in plain text or HTML. Nothing is sent. |
| `send_mail_draft` | create | Sends a saved draft as it is. |
| `send_mail` | create | Sends a new mail or a reply, to the sender or to everyone on the message, right away. |
| `mark_mail_as_read` | update | Marks up to 20 messages read, or unread with `read: false`. |
| `move_mail_messages` | update | Moves up to 20 messages to another folder: the archive, one of the person's own, or Deleted Items. |
| `find_free_slots` | read | Times when the person and up to 19 colleagues are all free, inside everyone's working hours or the hours given, with each one's busy times. Up to 60 days per call, with a cursor. |
| `list_events` | read | The calendar's events in time order, each date of a repeating event by itself, filtered by words in the subject, the place or the people, with a cursor. |
| `get_event` | read | One event with its text, the attendees' answers, the Teams link, the reminder and how it repeats. |
| `create_event` | create | Creates an event or a meeting: attendees get an invitation, `online_meeting` adds a Teams link, `repeat` makes a series. |
| `update_event` | update | Moves or changes an event, one date of a series or the whole series: only what is given changes, and attendees are told. |
| `delete_event` | delete | Deletes an event; the attendees of a meeting the person organizes get a cancellation. |
| `list_files` | read | Files and folders by name and content across OneDrive and SharePoint, or what is in a folder, with a cursor. |
| `read_file` | read | A file's text, by its id or its link: Word, Excel sheet by sheet, PowerPoint, and text files. A long text comes in parts (`content_offset`). |
| `download_file` | read | Hands a file to the host as a file, after checking its size against the host's file limit (25 MiB in the stdio CLI). |
| `upload_file` | create | Saves a new file from a public https URL (up to 50 MB) or from text. It never replaces one: `if_exists` decides between stopping and another name. |
| `list_chats` | read | The person's Teams chats, newest first, with their members and last message, found by a colleague's name or the topic. |
| `list_chat_messages` | read | The messages of one chat, newest first, with their files and what they quote. |
| `search_messages` | read | Teams messages by words, sender or date, in chats and channels, with the place each one is in. Microsoft allows it only with the permissions for both. |
| `send_chat_message` | create | Sends a message to a chat as the person. |
| `list_channels` | read | The teams the person is in, or the channels of one of them. |
| `list_channel_messages` | read | The posts of a channel, those with the latest activity first, with their newest replies, or all replies of one post. |
| `send_channel_message` | create | Posts in a channel, or answers a post there, as the person. |

## Limits

- One connection is one person. It reads and writes what that person can, in their own mailbox and calendar: shared mailboxes and other people's calendars are left out, except for the busy times `find_free_slots` reads. Files in SharePoint follow the person's own rights there.
- Mail and Teams messages take no attached files: put a link to the file in the text. Mail is never deleted for good (`move_mail_messages` can move it to Deleted Items), and mailbox settings and rules are not touched.
- Calendar times are those of the person's own Outlook calendar, unless `time_zone` names another place. An agent that was never told where the person is tends to pass on its own UTC, so UTC counts as no zone given when reading, and a change with such times is refused before anything is sent, unless the calendar is on UTC itself. A time in UTC is written with a `Z`, and `now+120m` starts an event two hours from now. When Outlook knows no zone for the calendar, results are in UTC and say so, and a change asks for the zone.
- `find_free_slots` searches at most 60 days per call, and `list_events` 366. The busy times of people outside the company usually cannot be read; the result says whose are missing.
- A Teams link cannot be taken away from a meeting once it has one, and the text of a Teams meeting cannot be changed here, since it holds the link to join.
- Files are read as text up to 50 MB; of a large Office file only the parts with words are downloaded, each of them up to 24 MB unpacked, and of a text file the first 4 MB are read. Text past 10,000,000 characters is left out. PDFs, pictures, files with a password and Office files from before 2007 (`.doc`, `.xls`, `.ppt`) are not read as text. Attachments and files reach the host as files only where it takes them.
- A file search across SharePoint finds by relevance, the first 500 files. Microsoft can need a while until it finds a new or changed file; its folder shows it at once.
- A search with a connection to the person's own OneDrive alone takes plain words, without terms such as `filetype:xlsx`. It shows the files and folders with the words in their names first, from the drive's own list, so a new one is there at once. Files with the words only inside them follow as far as Microsoft's search of one drive finds them, and it can miss some. In a OneDrive of more than 2,000 files and folders, the names of the first 2,000 and of those that changed in the last 30 days are looked through.
- `list_chats` looks for a name or a topic among the 150 chats with the newest messages. Teams' own notices in a chat (someone joined, a call ended) are left out of its messages.
- The chat tools take the id of a chat only. Microsoft takes a channel's id there too, but a channel needs `MICROSOFT_365_TEAMS` set to `all`, and has tools of its own.
- Microsoft Graph limits how often an app may ask, per person and per company. Such an answer comes back with `retryAfter`; nothing is retried. A write with an unclear outcome comes back as unknown, with the read tool to check.
